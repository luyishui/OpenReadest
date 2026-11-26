import { beforeEach, describe, expect, it, vi } from 'vitest';

import { downloadFile } from '@/libs/storage';
import { needsProxy, probeAuth, probeFilename } from '@/app/opds/utils/opdsReq';
import {
  downloadBookFromURL,
  downloadProviderBook,
  downloadSourceBook,
} from '@/services/opds/sourceDownload';
import type { Book } from '@/types/book';
import type { AppService } from '@/types/system';
import type { BookSourceProvider } from '@/services/bookSources/types';

vi.mock('@/libs/storage', () => ({ downloadFile: vi.fn() }));
vi.mock('@/libs/document', () => ({ getFileExtFromMimeType: () => 'epub' }));
vi.mock('@/app/opds/utils/opdsReq', () => ({
  getProxiedURL: (url: string) => url,
  needsProxy: vi.fn(() => false),
  probeAuth: vi.fn(),
  probeFilename: vi.fn(),
  shouldSkipTlsVerification: () => false,
}));
vi.mock('@/app/opds/utils/opdsUtils', () => ({
  getFileExtFromPath: () => '',
  MIME: { HTML: 'text/html' },
  parseMediaType: () => null,
  resolveURL: (href: string, base: string) => new URL(href, base).toString(),
}));

const downloadFileMock = vi.mocked(downloadFile);
const probeFilenameMock = vi.mocked(probeFilename);
const probeAuthMock = vi.mocked(probeAuth);

const createAppService = () => {
  const appService = {
    createDir: vi.fn(async () => undefined),
    deleteDir: vi.fn(async () => undefined),
    resolveFilePath: vi.fn(async (path: string) => `Cache/${path}`),
    copyFile: vi.fn(async (src: string, dst: string) => {
      void src;
      void dst;
    }),
    deleteFile: vi.fn(async () => undefined),
    importBook: vi.fn(async (_path: string, library: Book[]) => {
      const book = { hash: 'book-hash' } as Book;
      library.splice(0, 0, book);
      return book;
    }),
  } as unknown as AppService;
  return appService;
};

const download = (
  appService: AppService,
  library: Book[] | (() => Book[]),
  url: string,
  format?: string,
) =>
  downloadBookFromURL({
    appService,
    url,
    library,
    format,
  });

describe('downloadBookFromURL', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(needsProxy).mockReturnValue(false);
    probeFilenameMock.mockResolvedValue('');
    downloadFileMock.mockResolvedValue({});
  });

  it('reads the library only after the download finishes', async () => {
    const liveLibrary: Book[] = [{ hash: 'existing' } as Book];
    const getLibrary = vi.fn(() => liveLibrary);
    downloadFileMock.mockImplementation(async () => {
      // Simulate another download finishing while this one is still running.
      liveLibrary.push({ hash: 'concurrent' } as Book);
      return {};
    });

    const appService = createAppService();
    await download(appService, getLibrary, 'https://example.com/download?id=1');

    expect(getLibrary).toHaveBeenCalledTimes(1);
    const importCall = vi.mocked(appService.importBook).mock.calls[0]!;
    expect(importCall[1]).not.toBe(liveLibrary);
    expect(importCall[1]).toEqual(expect.arrayContaining([{ hash: 'concurrent' }]));
  });

  it('gives repeated downloads of the same pathname different cache files', async () => {
    const appService = createAppService();
    await download(appService, [], 'https://example.com/download?id=1');
    await download(appService, [], 'https://example.com/download?id=2');

    const names = vi.mocked(appService.resolveFilePath).mock.calls.map(([name]) => name);
    expect(names.length).toBeGreaterThanOrEqual(2);
    expect(names[0]).not.toBe(names[1]);
  });

  it('keeps the MIME extension when Content-Disposition has no suffix', async () => {
    const appService = createAppService();
    probeFilenameMock.mockResolvedValue('Moby Dick');

    await download(appService, [], 'https://example.com/download?id=1', 'pdf');

    const [importedPath] = vi.mocked(appService.importBook).mock.calls[0]!;
    expect(String(importedPath).endsWith('.pdf')).toBe(true);
    expect(String(importedPath)).not.toContain('token_');
  });

  it('does not copy when the probed name matches the initial name', async () => {
    const appService = createAppService();
    probeFilenameMock.mockResolvedValue('_name.epub');

    await download(appService, [], 'https://example.com/name.epub');

    expect(appService.copyFile).not.toHaveBeenCalled();
    expect(appService.deleteFile).toHaveBeenCalledTimes(1);
  });

  it('moves Cookie/Referer to X-Proxy-* for web proxy downloads', async () => {
    vi.mocked(needsProxy).mockReturnValue(true);
    const appService = createAppService();

    await downloadBookFromURL({
      appService,
      url: 'https://z.example/dl',
      headers: {
        Cookie: 'remix_userid=1; remix_userkey=key',
        Referer: 'https://z.example/book/1',
        source: 'android',
      },
      library: [],
    });

    const call = downloadFileMock.mock.calls[0]![0];
    const headers = call.headers as Record<string, string>;
    expect(headers).not.toHaveProperty('Cookie');
    expect(headers).not.toHaveProperty('Referer');
    expect(headers['X-Proxy-Cookie']).toContain('remix_userid=1');
    expect(headers['X-Proxy-Referer']).toBe('https://z.example/book/1');
    expect(headers['X-Proxy-Auth']).toBe('1');
  });

  it('cleans the cache directory when importBook throws', async () => {
    const appService = createAppService();
    vi.mocked(appService.importBook).mockRejectedValueOnce(new Error('bad book'));

    await expect(download(appService, [], 'https://example.com/download?id=1')).rejects.toThrow(
      'bad book',
    );

    expect(appService.deleteFile).toHaveBeenCalled();
    expect(appService.deleteDir).toHaveBeenCalledWith(expect.any(String), 'Cache', true);
  });

  it('sanitizes invalid characters in the cache file name', async () => {
    const appService = createAppService();
    await download(appService, [], 'https://example.com/Book%3A%20A%3F.epub');

    const [name] = vi.mocked(appService.resolveFilePath).mock.calls[0]!;
    expect(name).not.toMatch(/[:?]/);
    expect(name.endsWith('.epub')).toBe(true);
  });
});

describe('downloadSourceBook', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(needsProxy).mockReturnValue(false);
    probeFilenameMock.mockResolvedValue('');
    downloadFileMock.mockResolvedValue({});
  });

  it('does not send catalog credentials to a cross-origin acquisition link', async () => {
    const appService = createAppService();
    await downloadSourceBook({
      appService,
      catalog: {
        id: 'catalog',
        name: 'Catalog',
        url: 'https://catalog.example/opds',
        username: 'user',
        password: 'secret',
      },
      link: { href: 'https://cdn.example/book.epub', type: 'application/epub+zip', properties: {} },
      baseURL: 'https://catalog.example/opds',
      library: [],
    });

    expect(probeAuthMock).not.toHaveBeenCalled();
    const call = downloadFileMock.mock.calls[0]![0];
    expect(call.headers).not.toHaveProperty('Authorization');
  });
});

describe('downloadProviderBook', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(needsProxy).mockReturnValue(false);
    probeFilenameMock.mockResolvedValue('');
    downloadFileMock.mockResolvedValue({});
  });

  it('uses the provider-resolved URL, headers and format', async () => {
    const appService = createAppService();
    const provider = {
      resolveDownload: vi.fn(async () => ({
        url: 'https://provider.example/book.pdf',
        headers: { 'X-API-Key': 'key' },
        format: 'pdf',
      })),
    } as unknown as BookSourceProvider;

    await downloadProviderBook({
      appService,
      provider,
      config: { providerId: 'custom-json', values: {} },
      item: { id: '1', title: 'Book', authors: [] },
      library: [],
    });

    const call = downloadFileMock.mock.calls[0]![0];
    expect(call.url).toBe('https://provider.example/book.pdf');
    expect(call.headers).toMatchObject({ 'X-API-Key': 'key' });
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchWithAuth } from '@/app/opds/utils/opdsReq';
import {
  customJsonProvider,
  JSON_SEARCH_TIMEOUT_MS,
} from '@/services/bookSources/custom-json.provider';
import { BookSourceConfig } from '@/services/bookSources/types';

vi.mock('@/app/opds/utils/opdsReq', () => ({
  fetchWithAuth: vi.fn(),
}));

vi.mock('@/services/environment', () => ({
  isWebAppPlatform: () => false,
}));

const fetchMock = vi.mocked(fetchWithAuth);

const config = (override: Record<string, string> = {}): BookSourceConfig => ({
  providerId: 'custom-json',
  values: {
    baseUrl: 'https://api.example.com',
    'search.path': '/search?q={query}&page={page}',
    'search.method': 'GET',
    'search.itemsPath': 'data.items',
    'search.hasMorePath': 'data.hasMore',
    'mapping.id': 'id',
    'mapping.title': 'title',
    'mapping.author': 'authors',
    'mapping.cover': 'cover',
    'mapping.format': 'format',
    'mapping.size': 'size',
    'mapping.download': 'download',
    'auth.type': 'none',
    ...override,
  },
});

const jsonResponse = (data: unknown): Response =>
  ({
    ok: true,
    status: 200,
    json: async () => data,
  }) as unknown as Response;

const httpError = (status: number): Response =>
  ({ ok: false, status, json: async () => ({}) }) as unknown as Response;

const payload = {
  data: {
    hasMore: true,
    items: [
      {
        id: 'one',
        title: 'Moby Dick',
        authors: [{ name: 'Herman Melville' }],
        cover: '/covers/one.png',
        format: 'EPUB',
        size: '1024',
        download: '/books/one.epub',
      },
      { title: '' },
      {
        id: 2,
        title: 'Second Book',
        authors: 'Author C; Author D',
        format: 'pdf',
        download: 'https://cdn.example.com/two.pdf',
      },
    ],
  },
};

describe('customJsonProvider', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.useRealTimers();
  });

  it('maps items, expands placeholders and reports hasMore', async () => {
    fetchMock.mockResolvedValue(jsonResponse(payload));

    const result = await customJsonProvider.search(config(), 'moby dick', 2);

    const requestedUrl = String(fetchMock.mock.calls[0]?.[0]);
    expect(requestedUrl).toContain('q=moby%20dick');
    expect(requestedUrl).toContain('page=2');

    expect(result.hasMore).toBe(true);
    expect(result.items).toHaveLength(2);
    expect(result.items[0]).toMatchObject({
      id: 'one',
      title: 'Moby Dick',
      authors: ['Herman Melville'],
      coverUrl: 'https://api.example.com/covers/one.png',
      format: 'epub',
      sizeBytes: 1024,
    });
    expect(result.items[1]).toMatchObject({
      id: '2',
      title: 'Second Book',
      authors: ['Author C', 'Author D'],
      format: 'pdf',
    });
  });

  it('skips rows without a mapped title', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ data: { items: [{ id: 'a' }, { id: 'b', title: 'Kept' }] } }),
    );

    const result = await customJsonProvider.search(config(), 'x', 1);

    expect(result.items.map((item) => item.id)).toEqual(['b']);
  });

  it('rejects when itemsPath does not resolve to an array', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ data: { items: { id: 'a' } } }));

    await expect(customJsonProvider.search(config(), 'x', 1)).rejects.toMatchObject({
      code: 'parse',
    });
  });

  it('rejects with http status on a failed response', async () => {
    fetchMock.mockResolvedValue(httpError(500));

    await expect(customJsonProvider.search(config(), 'x', 1)).rejects.toMatchObject({
      code: 'http',
      status: 500,
    });
  });

  it('rejects with timeout when the request never settles', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(() => new Promise(() => {}));

    const search = customJsonProvider.search(config(), 'x', 1);
    const assertion = expect(search).rejects.toMatchObject({ code: 'timeout' });
    await vi.advanceTimersByTimeAsync(JSON_SEARCH_TIMEOUT_MS);
    await assertion;
  });

  it('validate rejects a search path without {query}', async () => {
    const result = await customJsonProvider.validate(
      config({ 'search.path': '/search?page={page}' }),
    );

    expect(result).toEqual({ ok: false, reason: expect.stringContaining('{query}') });
  });

  it('accepts a POST search path without {query} and sends query/page in the JSON body', async () => {
    fetchMock.mockResolvedValue(jsonResponse(payload));
    const postConfig = config({ 'search.path': '/api/search', 'search.method': 'POST' });

    const validation = await customJsonProvider.validate(postConfig);
    expect(validation).toEqual({ ok: true });

    const result = await customJsonProvider.search(postConfig, 'moby dick', 3);

    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('https://api.example.com/api/search');
    const init = fetchMock.mock.calls[0]?.[4] as RequestInit;
    expect(init.method).toBe('POST');
    expect(init.body).toBe(JSON.stringify({ query: 'moby dick', page: 3 }));
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(result.items.map((item) => item.title)).toEqual(['Moby Dick', 'Second Book']);
    expect(result.hasMore).toBe(true);
  });

  it('validate rejects auth without a secret value', async () => {
    const result = await customJsonProvider.validate(
      config({ 'auth.type': 'header', 'auth.name': 'X-API-Key', 'auth.valueFrom': 'apiKey' }),
    );

    expect(result.ok).toBe(false);
  });

  it('keeps page-one rows addressable when the mapping has no id', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ data: { items: [{ title: 'Same title', download: '/one.epub' }] } }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ data: { items: [{ title: 'Same title', download: '/two.epub' }] } }),
      );

    const searchConfig = config({ 'mapping.download': 'download' });
    const firstPage = await customJsonProvider.search(searchConfig, 'x', 1);
    await customJsonProvider.search(searchConfig, 'x', 2);

    const resolved = await customJsonProvider.resolveDownload(
      searchConfig,
      firstPage.items[0]!,
    );

    expect(resolved.url).toBe('https://api.example.com/one.epub');
  });

  it('resolves a download URL with header auth from the search cache', async () => {
    fetchMock.mockResolvedValue(jsonResponse(payload));
    const searchConfig = config({
      'mapping.download': 'download',
      'auth.type': 'header',
      'auth.name': 'X-API-Key',
      'auth.valueFrom': 'apiKey',
      apiKey: 'secret',
    });

    const result = await customJsonProvider.search(searchConfig, 'x', 1);
    const resolved = await customJsonProvider.resolveDownload(searchConfig, result.items[0]!);

    expect(resolved.url).toBe('https://api.example.com/books/one.epub');
    expect(resolved.headers).toEqual({ 'X-API-Key': 'secret' });
    expect(resolved.format).toBe('epub');
  });

  it('rejects resolveDownload for an item missing from the search cache', async () => {
    const searchConfig = config();

    await expect(
      customJsonProvider.resolveDownload(searchConfig, {
        id: 'missing',
        title: 'Missing',
        authors: [],
      }),
    ).rejects.toMatchObject({ code: 'parse' });
  });
});

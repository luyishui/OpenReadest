import { describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/plugin-http', () => ({ fetch: vi.fn() }));
vi.mock('@/services/environment', () => ({
  getAPIBaseUrl: () => 'http://localhost:3000',
  getNodeAPIBaseUrl: () => 'http://localhost:3000',
  isTauriAppPlatform: () => false,
  isWebAppPlatform: () => false,
}));

import { probeFilename } from '@/app/opds/utils/opdsReq';

const headers = (contentDisposition: string) => ({
  'content-disposition': contentDisposition,
});

describe('probeFilename', () => {
  it('sanitizes Windows-invalid characters', async () => {
    const name = await probeFilename(headers('attachment; filename="Book: A?.epub"'));
    expect(name).toBe('Book_ A_.epub');
    expect(name).not.toMatch(/[\\/:*?"<>|]/);
  });

  it('decodes the RFC 5987 filename form', async () => {
    expect(await probeFilename(headers("attachment; filename*=UTF-8''My%20Book.epub"))).toBe(
      'My Book.epub',
    );
  });

  it('strips path segments from the filename', async () => {
    expect(await probeFilename(headers('attachment; filename="../../evil.epub"'))).toBe(
      'evil.epub',
    );
  });

  it('does not throw on a malformed percent escape', async () => {
    await expect(probeFilename(headers('attachment; filename="100%.epub"'))).resolves.toBe(
      '100_.epub',
    );
  });

  it('returns an empty string without a content-disposition header', async () => {
    expect(await probeFilename({})).toBe('');
  });
});

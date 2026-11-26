import { describe, expect, it } from 'vitest';

import {
  buildDownloadFilename,
  createDownloadToken,
  MAX_CACHE_FILENAME_BYTES,
  safeDecodeURIComponent,
  utf8ByteLength,
} from '@/services/opds/downloadFilename';

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('download filename helpers', () => {
  it('strips path separators and Windows-invalid characters', () => {
    const name = buildDownloadFilename('../books/Book: A*?.epub');
    expect(name).not.toMatch(/[\\/:*?"<>|]/);
    expect(name.endsWith('.epub')).toBe(true);
    expect(name).not.toContain('token_');
  });

  it('keeps the extension when the title is very long', () => {
    const name = buildDownloadFilename(`${'长书名'.repeat(100)}.epub`);
    expect(name.endsWith('.epub')).toBe(true);
    expect(utf8ByteLength(name)).toBeLessThanOrEqual(MAX_CACHE_FILENAME_BYTES);
  });

  it('keeps the final name under the byte cap with the extension', () => {
    const name = buildDownloadFilename(`${'a'.repeat(500)}.pdf`);
    expect(utf8ByteLength(name)).toBeLessThanOrEqual(MAX_CACHE_FILENAME_BYTES);
    expect(name.endsWith('.pdf')).toBe(true);
  });

  it('falls back to a stable name for empty and dot-only inputs', () => {
    expect(buildDownloadFilename('')).toBe('download');
    expect(buildDownloadFilename('.')).toBe('download');
    expect(buildDownloadFilename('..')).toBe('download');
  });

  it('uses the MIME/format hint when the filename has no extension', () => {
    expect(buildDownloadFilename('Moby Dick', 'pdf')).toBe('Moby Dick.pdf');
  });

  it('does not treat a dot inside the title as an extension', () => {
    expect(buildDownloadFilename('Vol. 1 - Moby Dick', 'pdf')).toBe('Vol. 1 - Moby Dick.pdf');
  });

  it('does not append a second extension when the name already has one', () => {
    expect(buildDownloadFilename('books_moby.epub', 'epub')).toBe('books_moby.epub');
  });

  it('truncates emoji/CJK titles without leaving a lone surrogate', () => {
    const name = buildDownloadFilename(`${'😀'.repeat(200)}.epub`);
    expect(name.endsWith('.epub')).toBe(true);
    expect(name).not.toMatch(LONE_SURROGATE);
    expect(utf8ByteLength(name)).toBeLessThanOrEqual(MAX_CACHE_FILENAME_BYTES);
  });

  it('does not leave trailing dots or spaces before the extension', () => {
    expect(buildDownloadFilename('Book. ', 'epub')).toBe('Book.epub');
  });

  it('returns different tokens per download', () => {
    const first = createDownloadToken();
    const second = createDownloadToken();
    expect(first).not.toBe(second);
    expect(first.length).toBeGreaterThan(0);
  });

  it('does not throw on malformed percent encoding', () => {
    expect(safeDecodeURIComponent('100%.epub')).toBe('100%.epub');
    expect(safeDecodeURIComponent('Book%20One.epub')).toBe('Book One.epub');
  });
});

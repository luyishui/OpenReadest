import { makeSafeFilename } from '@/utils/misc';

/**
 * Keep every cache filename below common filesystem limits. `makeSafeFilename`
 * caps at 250 bytes on its own, but the extension is added afterwards, so the
 * whole final name is capped here as well.
 */
export const MAX_CACHE_FILENAME_BYTES = 240;

const encoder = new TextEncoder();

/**
 * Extensions we are willing to treat as a real suffix. Anything else (for
 * example `Vol. 1 - Moby Dick`, where the last dot belongs to the title) is
 * kept as part of the stem so we do not invent a fake `.1MobyDick` extension.
 */
const KNOWN_EXTENSIONS = new Set([
  'epub',
  'pdf',
  'mobi',
  'azw',
  'azw3',
  'fb2',
  'fbz',
  'cbz',
  'txt',
  'djvu',
  'html',
  'htm',
  'rtf',
  'doc',
  'docx',
  'lit',
  'chm',
  'cbr',
  'rar',
  'zip',
]);

export const utf8ByteLength = (value: string): number => encoder.encode(value).length;

/** Truncate by Unicode code point, never leaving a lone surrogate behind. */
export const truncateUtf8 = (value: string, maxBytes: number): string => {
  if (maxBytes <= 0) return '';
  if (utf8ByteLength(value) <= maxBytes) return value;
  let result = '';
  let bytes = 0;
  for (const char of value) {
    const charBytes = utf8ByteLength(char);
    if (bytes + charBytes > maxBytes) break;
    result += char;
    bytes += charBytes;
  }
  return result;
};

export const safeDecodeURIComponent = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

/** A per-download token isolates two URLs with the same pathname in the cache. */
export const createDownloadToken = (): string =>
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

const normalizeExtension = (value?: string): string => {
  const cleaned = (value ?? '')
    .trim()
    .toLowerCase()
    .replace(/^\./, '')
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 10);
  return cleaned;
};

const splitKnownExtension = (rawName: string): { stem: string; ext: string } => {
  const dot = rawName.lastIndexOf('.');
  if (dot <= 0) return { stem: rawName, ext: '' };
  const candidate = normalizeExtension(rawName.slice(dot + 1));
  if (!candidate || !KNOWN_EXTENSIONS.has(candidate)) {
    return { stem: rawName, ext: '' };
  }
  return { stem: rawName.slice(0, dot), ext: candidate };
};

const trimTrailingDotsAndSpaces = (value: string): string => value.replace(/[.\s]+$/, '');

/**
 * Build a clean cache filename (never a path). The caller supplies a fallback
 * extension derived from the MIME type/format so a `Content-Disposition` name
 * without a suffix does not make `importBook` lose the file format.
 */
export const buildDownloadFilename = (rawName: string, fallbackExt?: string): string => {
  const parsed = splitKnownExtension(rawName);
  const ext = normalizeExtension(parsed.ext) || normalizeExtension(fallbackExt);

  let stem = makeSafeFilename(parsed.stem) || 'download';
  if (stem === '.' || stem === '..') stem = 'download';

  const suffix = ext ? `.${ext}` : '';
  const budget = MAX_CACHE_FILENAME_BYTES - utf8ByteLength(suffix);
  stem = trimTrailingDotsAndSpaces(truncateUtf8(stem, Math.max(1, budget))) || 'download';

  return `${stem}${suffix}`;
};

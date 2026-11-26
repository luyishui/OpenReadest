import { getFileExtFromMimeType } from '@/libs/document';
import { downloadFile } from '@/libs/storage';
import { READEST_OPDS_USER_AGENT } from '@/services/constants';
import { Book } from '@/types/book';
import { OPDSCatalog, OPDSLink } from '@/types/opds';
import { AppService } from '@/types/system';
import {
  getProxiedURL,
  needsProxy,
  probeAuth,
  probeFilename,
  shouldSkipTlsVerification,
} from '@/app/opds/utils/opdsReq';
import { getFileExtFromPath, MIME, parseMediaType, resolveURL } from '@/app/opds/utils/opdsUtils';
import { markProxyAuth, moveSensitiveHeadersToProxy } from '@/app/opds/utils/proxyHeaders';
import {
  buildDownloadFilename,
  createDownloadToken,
  safeDecodeURIComponent,
} from '@/services/opds/downloadFilename';

import { BookSourceConfig, BookSourceProvider, SourceItem } from '@/services/bookSources/types';

/** 只有在线阅读页的链接不是可下载书籍：放行会得到一个必然失败的下载。 */
export const isDownloadableLink = (link: OPDSLink): boolean => {
  const mediaType = parseMediaType(link.type)?.mediaType;
  if (!mediaType) return true;
  return mediaType !== MIME.HTML && mediaType !== 'application/xhtml+xml';
};

export interface DownloadBookFromURLParams {
  appService: AppService;
  /** Absolute URL. */
  url: string;
  headers?: Record<string, string>;
  /** Extension hint when the URL path has none (e.g. JSON source mapping). */
  format?: string;
  /** Current library or a getter; a getter is read after the download finishes. */
  library: Book[] | (() => Book[]);
  onProgress?: (progress: number) => void;
}

/**
 * 站点无关的下载入口：下载到缓存、按响应头纠正文件名、导入书库。
 * 下载一律单线程（多线程分片会静默缺块），校验交给 importBook。
 * 返回 null 表示导入失败（重复书会返回已有 Book）。
 */
export const downloadBookFromURL = async ({
  appService,
  url,
  headers: extraHeaders,
  format,
  library,
  onProgress,
}: DownloadBookFromURLParams): Promise<Book | null> => {
  const useProxy = needsProxy(url);
  const safeFormat = format
    ?.trim()
    .toLowerCase()
    .replace(/^\./, '')
    .replace(/[^a-z0-9]/g, '');
  const headers: Record<string, string> = {
    'User-Agent': READEST_OPDS_USER_AGENT,
    Accept: '*/*',
    ...extraHeaders,
  };
  if (useProxy) {
    // Z-Library/JSON providers may return Cookie/Referer for the upstream; the
    // browser forbids setting them directly, so pass them via X-Proxy-*.
    moveSensitiveHeadersToProxy(headers);
    markProxyAuth(headers);
  }

  let downloadUrl = useProxy ? getProxiedURL(url, '', true) : url;
  const authHeader = headers['Authorization'];
  if (authHeader && useProxy) {
    downloadUrl = getProxiedURL(url, authHeader, true);
  }

  const pathname = safeDecodeURIComponent(new URL(url).pathname);
  const ext = (safeFormat || getFileExtFromPath(pathname)).replace(/^\./, '');
  const basename = pathname.replaceAll('/', '_');
  const downloadToken = createDownloadToken();
  const filename = buildDownloadFilename(basename, ext);
  const cacheDir = downloadToken;

  // Keep the token in a directory, not in the filename: the cache filename is
  // also the fallback book title used by importBook when the file has no
  // embedded metadata. A `token_` prefix would leak into the shelf title.
  await appService.createDir(cacheDir, 'Cache').catch(() => undefined);
  let dst = await appService.resolveFilePath(`${cacheDir}/${filename}`, 'Cache');

  try {
    const responseHeaders = await downloadFile({
      appService,
      dst,
      cfp: '',
      url: downloadUrl,
      headers,
      singleThreaded: true,
      skipSslVerification: shouldSkipTlsVerification(url),
      onProgress: ({ progress, total }) => {
        onProgress?.(total > 0 ? Math.round((progress / total) * 100) : 0);
      },
    });

    const probed = await probeFilename(responseHeaders);
    if (probed) {
      // `probed` may not have an extension (or may contain a dot that is part
      // of the title). Re-use the MIME/format hint so the file keeps its type.
      const next = await appService.resolveFilePath(
        `${cacheDir}/${buildDownloadFilename(probed, ext)}`,
        'Cache',
      );
      if (next !== dst) {
        await appService.copyFile(dst, next, 'None');
        await appService.deleteFile(dst, 'None');
        dst = next;
      }
    }

    // Read the library only after the download, not when the request started:
    // another import may have finished while this file was downloading.
    const books = typeof library === 'function' ? [...library()] : library;
    return await appService.importBook(dst, books);
  } finally {
    await appService.deleteFile(dst, 'None').catch(() => undefined);
    await appService.deleteDir(cacheDir, 'Cache', true).catch(() => undefined);
  }
};

/** Only send catalog credentials to the catalog itself, never to a CDN it links to. */
const isSameOrigin = (first: string, second: string): boolean => {
  try {
    return new URL(first).origin === new URL(second).origin;
  } catch {
    return false;
  }
};

export interface DownloadSourceBookParams {
  appService: AppService;
  catalog: OPDSCatalog;
  link: OPDSLink;
  /** Base URL the acquisition link is relative to. */
  baseURL: string;
  /** Current library or a getter; a getter is read after the download finishes. */
  library: Book[] | (() => Book[]);
  onProgress?: (progress: number) => void;
}

/**
 * 把一个 OPDS acquisition 链接下载到缓存并导入书库。
 * 鉴权只来自 catalog 的 Basic/Digest 凭据，且只在下载地址与目录同源时发送。
 */
export const downloadSourceBook = async ({
  appService,
  catalog,
  link,
  baseURL,
  library,
  onProgress,
}: DownloadSourceBookParams): Promise<Book | null> => {
  const url = resolveURL(link.href, baseURL);
  const parsed = parseMediaType(link.type);
  const headers: Record<string, string> = {};

  const username = catalog.username ?? '';
  const password = catalog.password ?? '';
  if ((username || password) && isSameOrigin(url, catalog.url)) {
    const authHeader = await probeAuth(url, username, password, needsProxy(url));
    if (authHeader) headers['Authorization'] = authHeader;
  }

  return downloadBookFromURL({
    appService,
    url,
    headers,
    format: getFileExtFromMimeType(parsed?.mediaType),
    library,
    onProgress,
  });
};

export interface DownloadProviderBookParams {
  appService: AppService;
  provider: BookSourceProvider;
  config: BookSourceConfig;
  item: SourceItem;
  /** Current library or a getter; a getter is read after the download finishes. */
  library: Book[] | (() => Book[]);
  onProgress?: (progress: number) => void;
}

/**
 * JSON provider 的下载管道：provider 负责把条目解析成真实地址/鉴权头，
 * 之后与 OPDS 共用同一套单线程下载与入库流程。
 */
export const downloadProviderBook = async ({
  appService,
  provider,
  config,
  item,
  library,
  onProgress,
}: DownloadProviderBookParams): Promise<Book | null> => {
  const resolved = await provider.resolveDownload(config, item);
  return downloadBookFromURL({
    appService,
    url: resolved.url,
    headers: resolved.headers,
    format: resolved.format ?? item.format,
    library,
    onProgress,
  });
};

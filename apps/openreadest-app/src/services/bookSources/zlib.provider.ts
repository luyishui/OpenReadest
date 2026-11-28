import { fetchWithAuth } from '@/app/opds/utils/opdsReq';
import { isWebAppPlatform } from '@/services/environment';

import {
  BookSourceConfig,
  BookSourceError,
  BookSourceProvider,
  ITEM_CACHE_LIMIT,
  SourceItem,
} from './types';

const SEARCH_LIMIT = 20;
const ZLIB_TIMEOUT_MS = 15000;
// 镜像对 OpenReadest/OPDS 的 UA 会返回浏览器校验页；EAPI 仍然接受常规桌面 UA。
const ZLIB_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

interface ZlibSession {
  userId: string;
  userKey: string;
}

interface ZlibBookRef {
  hash: string;
  href?: string;
}

interface LoginAttempt {
  session?: ZlibSession;
  error?: string;
  /** 网络/镜像拦截等：换登录端点也没有意义。 */
  fatal?: boolean;
  /** Preserve timeout classification so callers do not report it as bad auth. */
  code?: 'timeout';
}

const sessions = new Map<string, ZlibSession>();
const bookRefs = new Map<string, ZlibBookRef>();

const baseUrlOf = (values: Record<string, string>): string =>
  (values['baseUrl'] ?? '').trim().replace(/\/+$/, '');

const readSession = (values: Record<string, string>): ZlibSession | undefined => {
  const userId = (values['sessionUserId'] ?? '').trim();
  const userKey = (values['sessionUserKey'] ?? '').trim();
  return userId && userKey ? { userId, userKey } : undefined;
};

const sessionKey = (values: Record<string, string>): string => {
  const session = readSession(values);
  return session
    ? `${baseUrlOf(values)}|session|${session.userId}|${session.userKey}`
    : `${baseUrlOf(values)}|${values['email'] ?? ''}|${values['password'] ?? ''}`;
};

const authHeaders = (session: ZlibSession): Record<string, string> => ({
  'remix-userid': session.userId,
  'remix-userkey': session.userKey,
  Cookie: `remix_userid=${session.userId}; remix_userkey=${session.userKey}`,
});

const asString = (value: unknown): string => {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
};

const asAuthors = (value: unknown): string[] => {
  if (Array.isArray(value)) return value.map(asString).filter(Boolean);
  const text = asString(value);
  if (!text) return [];
  const parts = text
    .split(';')
    .map((name) => name.trim())
    .filter(Boolean);
  return parts.length > 1 ? parts : [text];
};

const absoluteUrl = (raw: string, baseUrl: string): string | undefined => {
  if (!raw) return undefined;
  try {
    return new URL(raw, baseUrl).toString();
  } catch {
    return undefined;
  }
};

const messageOf = (data: unknown): string => {
  if (!data || typeof data !== 'object') return '';
  if ('error' in data && data.error) {
    if (typeof data.error === 'object' && 'message' in data.error) {
      return asString(data.error.message);
    }
    return asString(data.error);
  }
  if ('message' in data) return asString(data.message);
  if ('errors' in data && Array.isArray(data.errors) && data.errors.length > 0) {
    const first = data.errors[0];
    if (first && typeof first === 'object' && 'message' in first) {
      return asString(first.message);
    }
    return asString(first);
  }
  return '';
};

const readJson = async (res: Response): Promise<unknown> => {
  const text = await res.text();
  try {
    return JSON.parse(text || '{}');
  } catch {
    throw new BookSourceError('parse', 'Z-Library server did not return JSON');
  }
};

const withTimeout = async <T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<T> => {
  const controller = new AbortController();
  // iOS 15 / macOS 12 WebView 不支持静态 withResolvers，改为捕获 reject。
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new BookSourceError('timeout', 'Z-Library request timed out'));
    }, timeoutMs);
  });
  try {
    return await Promise.race([run(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * A response header can arrive and the body can then hang forever. Keep the
 * JSON read inside the same 15s budget as the request itself.
 */
const readJsonWithTimeout = (res: Response): Promise<unknown> =>
  withTimeout(() => readJson(res), ZLIB_TIMEOUT_MS);

const requireSource = (
  values: Record<string, string>,
): { baseUrl: string; email: string; password: string; session?: ZlibSession } => {
  const baseUrl = baseUrlOf(values);
  if (!baseUrl) throw new BookSourceError('invalid-config', 'Z-Library URL is required');
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new BookSourceError('invalid-config', 'Z-Library URL must be absolute');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BookSourceError(
      'invalid-config',
      'Z-Library URL must start with http:// or https://',
    );
  }

  const session = readSession(values);
  if (session) return { baseUrl, email: '', password: '', session };

  const email = (values['email'] ?? '').trim();
  const password = values['password'] ?? '';
  if (!email || !password) {
    throw new BookSourceError('invalid-config', 'Email and password are required');
  }
  return { baseUrl, email, password };
};

const loginRpc = async (
  baseUrl: string,
  email: string,
  password: string,
): Promise<LoginAttempt> => {
  const body = new URLSearchParams({
    isModal: 'true',
    email,
    password,
    site_mode: 'books',
    action: 'login',
    gg_json_mode: '1',
    redirectUrl: `${baseUrl}/`,
  });
  try {
    const res = await withTimeout(
      (signal) =>
        fetchWithAuth(`${baseUrl}/rpc.php`, '', '', isWebAppPlatform(), {
          method: 'POST',
          body: body.toString(),
          signal,
          redirect: 'manual',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            Accept: 'application/json, text/javascript, */*; q=0.01',
            'User-Agent': ZLIB_USER_AGENT,
            'X-Requested-With': 'XMLHttpRequest',
            Origin: baseUrl,
            Referer: `${baseUrl}/`,
            source: 'android',
          },
        }),
      ZLIB_TIMEOUT_MS,
    );

    if (res.status === 429) {
      return { error: 'Z-Library is rate-limiting sign-ins; try again later', fatal: true };
    }
    if (res.status === 403) {
      return { error: 'Z-Library mirror is blocked; try another mirror', fatal: true };
    }
    const data = await readJsonWithTimeout(res);
    if (!data || typeof data !== 'object' || !('response' in data)) {
      return { error: 'Z-Library login endpoint returned an unexpected response' };
    }
    const response = data.response;
    if (!response || typeof response !== 'object') {
      return { error: 'Z-Library login endpoint returned an unexpected response' };
    }
    if ('user_id' in response && 'user_key' in response) {
      const userId = asString(response.user_id);
      const userKey = asString(response.user_key);
      if (userId && userKey) return { session: { userId, userKey } };
    }
    return { error: messageOf(response) || 'Login failed' };
  } catch (error) {
    if (error instanceof BookSourceError && error.code === 'timeout') {
      return { error: error.message, fatal: true, code: 'timeout' };
    }
    if (error instanceof BookSourceError) {
      return { error: error.message };
    }
    return { error: 'Z-Library login failed' };
  }
};

const loginEapi = async (
  baseUrl: string,
  email: string,
  password: string,
): Promise<LoginAttempt> => {
  const body = new URLSearchParams({ email, password });
  try {
    const res = await withTimeout(
      (signal) =>
        fetchWithAuth(`${baseUrl}/eapi/user/login`, '', '', isWebAppPlatform(), {
          method: 'POST',
          body: body.toString(),
          signal,
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
            'User-Agent': ZLIB_USER_AGENT,
            source: 'android',
          },
        }),
      ZLIB_TIMEOUT_MS,
    );
    const data = await readJsonWithTimeout(res);
    if (data && typeof data === 'object' && 'user' in data) {
      const user = data.user;
      if (user && typeof user === 'object' && 'id' in user && 'remix_userkey' in user) {
        const userId = asString(user.id);
        const userKey = asString(user.remix_userkey);
        if (userId && userKey) return { session: { userId, userKey } };
      }
    }
    if (res.status === 429) {
      return { error: 'Z-Library is rate-limiting sign-ins; try again later', fatal: true };
    }
    return { error: messageOf(data) || `Login failed (HTTP ${res.status})` };
  } catch (error) {
    if (error instanceof BookSourceError && error.code === 'timeout') {
      return { error: error.message, fatal: true, code: 'timeout' };
    }
    if (error instanceof BookSourceError) {
      return { error: error.message };
    }
    return { error: 'Z-Library login failed', fatal: true };
  }
};

const ensureSession = async (config: BookSourceConfig): Promise<ZlibSession> => {
  const key = sessionKey(config.values);
  const cached = sessions.get(key);
  if (cached) return cached;

  const { baseUrl, email, password, session: provided } = requireSource(config.values);
  if (provided) {
    sessions.set(key, provided);
    return provided;
  }

  const rpc = await loginRpc(baseUrl, email, password);
  if (rpc.session) {
    sessions.set(key, rpc.session);
    return rpc.session;
  }
  if (rpc.fatal) {
    throw new BookSourceError(
      rpc.code === 'timeout' ? 'timeout' : 'auth',
      rpc.error ?? 'Login failed',
    );
  }

  const eapi = await loginEapi(baseUrl, email, password);
  if (eapi.session) {
    sessions.set(key, eapi.session);
    return eapi.session;
  }
  throw new BookSourceError(
    eapi.code === 'timeout' ? 'timeout' : 'auth',
    eapi.error || rpc.error || 'Login failed',
  );
};

const authedFetch = async (
  config: BookSourceConfig,
  url: string,
  init: RequestInit,
  retry = true,
): Promise<{ res: Response; session: ZlibSession }> => {
  const session = await ensureSession(config);
  const res = await withTimeout(
    (signal) =>
      fetchWithAuth(url, '', '', isWebAppPlatform(), {
        ...init,
        signal,
        headers: {
          'User-Agent': ZLIB_USER_AGENT,
          Accept: 'application/json',
          source: 'android',
          ...authHeaders(session),
          ...(init.headers as Record<string, string> | undefined),
        },
      }),
    ZLIB_TIMEOUT_MS,
  );

  // The Web proxy rewrites upstream 401 to 403 so the browser does not show a
  // native Basic-auth dialog; X-Upstream-Status preserves the original code.
  const upstreamStatus = res.headers.get('x-upstream-status');
  const sessionExpired =
    res.status === 401 || (res.status === 403 && upstreamStatus === '401');
  // A static session (sessionUserId/sessionUserKey) has no password to re-login
  // with; clearing it and retrying would only fail again.
  if (retry && sessionExpired && !readSession(config.values)) {
    sessions.delete(sessionKey(config.values));
    return authedFetch(config, url, init, false);
  }
  return { res, session };
};

const searchBooks = async (
  config: BookSourceConfig,
  query: string,
  page: number,
): Promise<{ items: SourceItem[]; hasMore: boolean }> => {
  const { baseUrl } = requireSource(config.values);
  const body = new URLSearchParams({
    message: query,
    page: String(page),
    limit: String(SEARCH_LIMIT),
  });

  const { res } = await authedFetch(config, `${baseUrl}/eapi/book/search`, {
    method: 'POST',
    body: body.toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
  });

  const data = await readJsonWithTimeout(res);
  const apiError =
    data && typeof data === 'object'
      ? Boolean(('error' in data && data.error) ||
          ('success' in data && Number((data as { success?: unknown }).success) === 0))
      : false;
  if (!res.ok || apiError) {
    const message = messageOf(data) || `HTTP ${res.status}`;
    throw new BookSourceError(
      res.status === 401 || res.status === 403 ? 'auth' : 'http',
      message,
      res.status,
    );
  }

  let rawBooks: unknown[] = [];
  if (data && typeof data === 'object') {
    if ('books' in data && Array.isArray(data.books)) {
      rawBooks = data.books;
    } else if ('exactMatch' in data) {
      const exact = data.exactMatch;
      if (exact && typeof exact === 'object' && 'books' in exact && Array.isArray(exact.books)) {
        rawBooks = exact.books;
      }
    }
  }

  const items: SourceItem[] = [];
  for (const raw of rawBooks) {
    if (!raw || typeof raw !== 'object') continue;
    const id = asString('id' in raw ? raw.id : '');
    const title = asString('title' in raw ? raw.title : '');
    if (!id || !title) continue;

    const hash = asString('hash' in raw ? raw.hash : '');
    const hrefRaw = asString('href' in raw ? raw.href : '');
    const detailUrl = hrefRaw ? absoluteUrl(hrefRaw, baseUrl) : undefined;
    const key = `${baseUrl}|${id}`;
    if (bookRefs.size >= ITEM_CACHE_LIMIT && !bookRefs.has(key)) {
      const oldest = bookRefs.keys().next().value;
      if (oldest !== undefined) bookRefs.delete(oldest);
    }
    bookRefs.set(key, { hash, href: detailUrl });

    const coverRaw = asString('cover' in raw ? raw.cover : '');
    const coverUrl =
      coverRaw && !coverRaw.includes('cover-not-exists')
        ? absoluteUrl(coverRaw, baseUrl)
        : undefined;
    const format = asString('extension' in raw ? raw.extension : '').toLowerCase();
    const size = Number('filesize' in raw ? raw.filesize : NaN);
    const description = asString('description' in raw ? raw.description : '');
    const publisher = asString('publisher' in raw ? raw.publisher : '');
    const published = asString('year' in raw ? raw.year : '');
    const language = asString('language' in raw ? raw.language : '');
    const pages = Number('pages' in raw ? raw.pages : NaN);

    items.push({
      id,
      title,
      authors: asAuthors('author' in raw ? raw.author : ''),
      ...(coverUrl ? { coverUrl } : {}),
      ...(format ? { format } : {}),
      ...(Number.isFinite(size) && size > 0 ? { sizeBytes: size } : {}),
      ...(detailUrl ? { detailUrl } : {}),
      ...(description ? { description } : {}),
      ...(publisher ? { publisher } : {}),
      ...(published ? { published } : {}),
      ...(language ? { language } : {}),
      ...(Number.isFinite(pages) && pages > 0 ? { pages } : {}),
    });
  }

  let total = NaN;
  if (data && typeof data === 'object' && 'pagination' in data) {
    const pagination = data.pagination;
    if (pagination && typeof pagination === 'object' && 'total_items' in pagination) {
      total = Number(pagination.total_items);
    }
  }
  const hasMore = Number.isFinite(total)
    ? page * SEARCH_LIMIT < total
    : rawBooks.length >= SEARCH_LIMIT;
  return { items, hasMore };
};

export const zlibProvider: BookSourceProvider = {
  id: 'zlib',
  kind: 'json',
  displayName: 'Z-Library',
  fields: [
    { key: 'baseUrl', label: 'URL', type: 'url', required: true },
    { key: 'email', label: 'Email', type: 'text', required: true },
    { key: 'password', label: 'Password', type: 'password', required: true },
  ],

  validate: async (config) => {
    try {
      const source = requireSource(config.values);
      const session = source.session;
      if (session) {
        const res = await withTimeout(
          (signal) =>
            fetchWithAuth(`${source.baseUrl}/eapi/user/profile`, '', '', isWebAppPlatform(), {
              signal,
              headers: {
                'User-Agent': ZLIB_USER_AGENT,
                Accept: 'application/json',
                source: 'android',
                ...authHeaders(session),
              },
            }),
          ZLIB_TIMEOUT_MS,
        );
        const data = await readJsonWithTimeout(res);
        const success =
          data && typeof data === 'object' && 'success' in data && Number(data.success) === 1;
        if (res.ok && success) {
          sessions.set(sessionKey(config.values), session);
          // The session is already part of the saved source values; only a
          // freshly minted session needs to be handed back to the manager.
          return { ok: true };
        }

        const rejected =
          res.status === 401 ||
          res.status === 403 ||
          (data &&
            typeof data === 'object' &&
            'success' in data &&
            Number((data as { success?: unknown }).success) === 0);
        if (!rejected) {
          return { ok: false, reason: messageOf(data) || `HTTP ${res.status}` };
        }
      }

      // A stale saved session must not prevent a password login. Known
      // Z-Library clients persist the session and only re-authenticate when
      // the mirror explicitly rejects it.
      const email = (config.values['email'] ?? '').trim();
      const password = config.values['password'] ?? '';
      if (!email || !password) {
        return { ok: false, reason: 'Z-Library session expired; enter email and password again' };
      }
      const freshValues = { ...config.values, sessionUserId: '', sessionUserKey: '' };
      const fresh = await ensureSession({ ...config, values: freshValues });
      return { ok: true, session: fresh };
    } catch (error) {
      const reason = error instanceof BookSourceError ? error.message : 'Z-Library login failed';
      return { ok: false, reason };
    }
  },

  search: async (config, query, page) => {
    try {
      return await searchBooks(config, query, page);
    } catch (error) {
      if (error instanceof BookSourceError) throw error;
      throw new BookSourceError('network', 'Z-Library request failed');
    }
  },

  resolveDownload: async (config, item) => {
    const { baseUrl } = requireSource(config.values);
    const ref = bookRefs.get(`${baseUrl}|${item.id}`);
    if (!ref?.hash) {
      throw new BookSourceError('parse', 'Book is no longer available; search again');
    }

    const { res } = await authedFetch(
      config,
      `${baseUrl}/eapi/book/${encodeURIComponent(item.id)}/${encodeURIComponent(ref.hash)}/file`,
      { method: 'GET' },
    );
    const data = await readJsonWithTimeout(res);
    const apiError =
      data && typeof data === 'object'
        ? Boolean(('error' in data && data.error) ||
            ('success' in data && Number((data as { success?: unknown }).success) === 0))
        : false;
    if (!res.ok || apiError) {
      const message = messageOf(data) || `HTTP ${res.status}`;
      throw new BookSourceError(
        res.status === 401 || res.status === 403 ? 'auth' : 'http',
        message,
        res.status,
      );
    }

    const file =
      data &&
      typeof data === 'object' &&
      'file' in data &&
      data.file &&
      typeof data.file === 'object'
        ? data.file
        : null;
    if (!file) throw new BookSourceError('parse', 'Z-Library did not return a download record');

    const downloadLink = asString('downloadLink' in file ? file.downloadLink : '');
    if (!downloadLink) {
      const allow = 'allowDownload' in file ? file.allowDownload : undefined;
      throw new BookSourceError(
        'auth',
        allow === false
          ? 'Download limit reached. Try again later or check your account.'
          : 'Z-Library did not provide a download link',
      );
    }

    const extension = asString('extension' in file ? file.extension : '');
    const referer = ref.href ?? `${baseUrl}/book/${item.id}/${ref.hash}`;
    const session = await ensureSession(config);
    const resolvedUrl = absoluteUrl(downloadLink, baseUrl) ?? downloadLink;
    // Z-Library often hands out a CDN URL on another origin. The remix session
    // keys are only valid for the mirror itself; never send them to the CDN.
    let sameOrigin = false;
    try {
      sameOrigin = new URL(resolvedUrl).origin === new URL(baseUrl).origin;
    } catch {
      sameOrigin = false;
    }
    return {
      url: resolvedUrl,
      headers: sameOrigin
        ? { ...authHeaders(session), Referer: referer, source: 'android' }
        : { Referer: referer },
      format: extension || item.format,
    };
  },
};

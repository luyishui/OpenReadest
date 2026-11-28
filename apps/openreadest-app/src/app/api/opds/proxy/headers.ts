/** Headers the proxy must never copy from the browser request to the upstream. */
export const NON_FORWARDED_REQUEST_HEADERS: Record<string, true> = {
  host: true,
  'content-length': true,
  connection: true,
  'accept-encoding': true,
  'transfer-encoding': true,
  upgrade: true,
  te: true,
  trailer: true,
  // These belong to the OpenReadest origin, not to the book source. Forwarding
  // them would leak the app session (and its CSRF origin) to any added source.
  cookie: true,
  origin: true,
  referer: true,
  forwarded: true,
  'x-real-ip': true,
  'accept-language': true,
  // The proxy has no shared cache for upstream covers. Forwarding these makes
  // the CDN answer 304 with no body, which the proxy cannot relay as an image;
  // strip them so the upstream always returns a fresh 200 response.
  'if-none-match': true,
  'if-modified-since': true,
};

const NON_FORWARDED_REQUEST_HEADER_PREFIXES = [
  'sec-',
  'proxy-',
  'x-forwarded-',
  'cf-',
  'access-control-',
  'x-proxy-',
];

/** `x-proxy-*` is the explicit, app-controlled opt-in for sensitive headers. */
export const PROXY_HEADER_PREFIX = 'x-proxy-';

export const shouldForwardRequestHeader = (name: string): boolean => {
  const lower = name.toLowerCase();
  if (NON_FORWARDED_REQUEST_HEADERS[lower]) return false;
  return !NON_FORWARDED_REQUEST_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix));
};

/**
 * Convert `X-Proxy-Cookie` / `X-Proxy-Origin` / `X-Proxy-Referer` into the real
 * upstream headers. A caller cannot smuggle the browser's ambient cookie
 * through these because the browser only sends the values the app explicitly
 * sets on the request.
 */
export const applyExplicitProxyHeaders = (
  source: Headers,
  target: Record<string, string>,
): void => {
  const cookie = source.get('x-proxy-cookie');
  if (cookie) target['cookie'] = cookie.slice(0, 8192);
  const origin = source.get('x-proxy-origin');
  if (origin) target['origin'] = origin.slice(0, 2048);
  const referer = source.get('x-proxy-referer');
  if (referer) target['referer'] = referer.slice(0, 2048);
};

/**
 * Upstream response headers that must not be relayed: compression/length are
 * managed by the proxy, and cookies/HSTS/CSP would attach the upstream
 * origin's policy to the OpenReadest origin.
 */
export const NON_RELAYED_RESPONSE_HEADERS: Record<string, true> = {
  'content-encoding': true,
  'content-length': true,
  'transfer-encoding': true,
  'set-cookie': true,
  'set-cookie2': true,
  'strict-transport-security': true,
  'alt-svc': true,
  'content-security-policy': true,
  'content-security-policy-report-only': true,
  // Proxy-owned status hint; never let an upstream spoof it.
  'x-upstream-status': true,
};

/** Build a single case-insensitive header map, then apply proxy overrides. */
export const buildRelayedResponseHeaders = (
  upstream: Headers,
  overrides: Record<string, string> = {},
  cacheControl = 'private, max-age=300',
): Headers => {
  const headers = new Headers();
  upstream.forEach((value, name) => {
    if (!NON_RELAYED_RESPONSE_HEADERS[name.toLowerCase()]) headers.set(name, value);
  });
  headers.set('cache-control', cacheControl);
  for (const [name, value] of Object.entries(overrides)) headers.set(name, value);
  return headers;
};

export const proxyCacheControl = (
  method: 'GET' | 'HEAD' | 'POST',
  auth: string | null,
  status: number,
  hasAuthHeaders = false,
): string =>
  method === 'POST' || auth || hasAuthHeaders || status === 401 || status === 403
    ? 'no-store'
    : 'private, max-age=300';

const SENSITIVE_QUERY_KEY = /key|token|auth|pass|secret|session/i;

/** Logs and error payloads must not echo an API key carried in the target URL. */
export const redactURL = (value: string): string => {
  try {
    const parsed = new URL(value);
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_QUERY_KEY.test(key)) parsed.searchParams.set(key, '***');
    }
    return parsed.toString();
  } catch {
    return value;
  }
};

export const MAX_PROXY_BODY_BYTES = 1024 * 1024;

/**
 * Read a request body without buffering an unbounded attacker-controlled
 * payload. Returns `null` when the body exceeds `max`.
 */
export const readBodyWithLimit = async (
  body: ReadableStream<Uint8Array> | null,
  max: number,
): Promise<ArrayBuffer | null> => {
  if (!body) return new ArrayBuffer(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result.buffer;
};

/** Headers that browsers forbid on fetch but upstream sources may require. */
const PROXY_SENSITIVE_HEADERS = ['cookie', 'origin', 'referer'] as const;

/**
 * Browsers cannot set Cookie/Origin/Referer on fetch, and the proxy must not
 * blindly forward the app's own cookie to a third-party book source. Callers
 * that genuinely need those headers (Z-Library) opt in through an explicit
 * `X-Proxy-*` header that the proxy converts back into the upstream request.
 */
export const moveSensitiveHeadersToProxy = (headers: Record<string, string>): void => {
  for (const name of PROXY_SENSITIVE_HEADERS) {
    const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name);
    if (!key) continue;
    const value = headers[key];
    delete headers[key];
    if (!value) continue;
    const proxyKey = `X-Proxy-${name[0]!.toUpperCase()}${name.slice(1)}`;
    headers[proxyKey] = value;
  }
};

const SAFE_PROXY_HEADERS = new Set([
  'accept',
  'content-type',
  'user-agent',
  'x-requested-with',
  'source',
  'referer',
  'origin',
  'cookie',
  'authorization',
  'x-api-key',
  'x-proxy-auth',
]);

/**
 * Tell the proxy that this request carries credentials, so it must not emit a
 * cacheable response. Unknown custom headers (e.g. a user-configured JSON auth
 * header) are treated as credentials; `no-store` is the safe default.
 */
export const markProxyAuth = (headers: Record<string, string>): void => {
  const hasCredentials = Object.keys(headers).some((name) => {
    const lower = name.toLowerCase();
    if (SAFE_PROXY_HEADERS.has(lower)) {
      return lower === 'authorization' || lower === 'x-api-key' || lower === 'cookie';
    }
    return true;
  });
  if (hasCredentials) headers['X-Proxy-Auth'] = '1';
};

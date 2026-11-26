import { READEST_OPDS_USER_AGENT } from '@/services/constants';
import { isBlockedHost } from '@/utils/network';
import { NextRequest, NextResponse } from 'next/server';
import {
  applyExplicitProxyHeaders,
  buildRelayedResponseHeaders,
  MAX_PROXY_BODY_BYTES,
  proxyCacheControl,
  readBodyWithLimit,
  redactURL,
  shouldForwardRequestHeader,
} from './headers';

// Cap redirect hops so the SSRF host check below can re-run on every one.
const MAX_REDIRECTS = 5;

type ProxyMethod = 'GET' | 'HEAD' | 'POST';

// 跨源重定向时允许继续携带的头：只有协议无关的协商头，绝不含凭据。
const CROSS_ORIGIN_SAFE_HEADERS = ['accept', 'user-agent', 'content-type'] as const;

const DEFAULT_ACCEPT = 'application/atom+xml, application/xml, text/xml, application/json, */*';

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
  // 应用是同源调用方，允许任意调用方头（自定义 header 鉴权依赖这一点）。
  'Access-Control-Allow-Headers': '*',
};

const jsonError = (body: unknown, status: number) =>
  NextResponse.json(body, {
    status,
    headers: { ...CORS_HEADERS, 'Cache-Control': 'no-store' },
  });

const buildUpstreamHeaders = (
  request: NextRequest,
  auth: string | null,
): Record<string, string> => {
  // Headers.forEach 给出的键统一是小写，直接沿用即可避免大小写重复。
  const headers: Record<string, string> = {};
  request.headers.forEach((value, name) => {
    if (shouldForwardRequestHeader(name)) headers[name] = value;
  });

  // Cookie/Origin/Referer are stripped above; only the app's explicit
  // X-Proxy-* opt-in is allowed to restore them for the upstream.
  applyExplicitProxyHeaders(request.headers, headers);

  // 调用方没给时才补默认值（Accept 决定 XML/Atom 还是 JSON 响应）。
  headers['accept'] ??= DEFAULT_ACCEPT;
  headers['user-agent'] ??= READEST_OPDS_USER_AGENT;

  // ?auth= 是代理自己的鉴权参数，比调用方转发的 Authorization 更具体。
  if (auth) headers['authorization'] = auth;

  return headers;
};

// 开发模式下允许局域网地址（本地 OPDS 服务器是 dev 常见用例）；
// 与 CatelogManager 的 web+production 拦截语义对齐。
const allowPrivateHosts = () => process.env.NODE_ENV === 'development';

class SsrfBlockedError extends Error {}

class CrossOriginRedirectError extends Error {}

/** 跨源跳转时只保留协议协商头，凭据/来源/自定义鉴权头全部丢弃。 */
const stripCrossOriginHeaders = (headers: Record<string, string>): Record<string, string> => {
  const kept: Record<string, string> = {};
  for (const name of CROSS_ORIGIN_SAFE_HEADERS) {
    const value = headers[name];
    if (value) kept[name] = value;
  }
  return kept;
};

/**
 * Fetch the target while running the SSRF host check on every redirect hop.
 * `fetch`'s default `redirect: 'follow'` would let a public URL 302 to an
 * internal address (e.g. the cloud metadata endpoint) after our initial host
 * check passed, so we follow redirects manually and re-validate each hop.
 * Throws `SsrfBlockedError` when a hop targets a blocked host or scheme.
 *
 * 重定向也可能指向另一个源：跨源时不能把 Authorization/Cookie/remix-* 等
 * 调用方凭据（以及 POST body）交给对方，因此 GET/HEAD 只保留协商头后继续，
 * 其余方法直接拒绝跟随。
 */
async function fetchFollowingRedirects(
  startUrl: string,
  init: {
    method: ProxyMethod;
    headers: Record<string, string>;
    body?: BodyInit;
    signal: AbortSignal;
  },
): Promise<Response> {
  let currentUrl = startUrl;
  let method = init.method;
  let headers = init.headers;
  let body = init.body;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const parsed = new URL(currentUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new SsrfBlockedError('Only http(s) URLs are supported');
    }
    if (!allowPrivateHosts() && isBlockedHost(parsed.hostname)) {
      throw new SsrfBlockedError('This URL is not allowed');
    }
    const response = await fetch(currentUrl, {
      method,
      headers,
      body,
      signal: init.signal,
      redirect: 'manual',
    });
    if (response.status >= 300 && response.status < 400 && response.headers.has('location')) {
      const location = response.headers.get('location')!;
      const nextUrl = new URL(location, currentUrl);

      if (nextUrl.origin !== parsed.origin) {
        // 非 GET/HEAD 跨源跳转一律不跟：body 与凭据都不该流向新的源。
        if (method !== 'GET' && method !== 'HEAD') {
          throw new CrossOriginRedirectError(
            'Refusing to follow a cross-origin redirect for a non-GET/HEAD request',
          );
        }
        headers = stripCrossOriginHeaders(headers);
      } else if (
        // RFC 9110：301/302/303 把非 GET/HEAD 请求降级为 GET 并丢弃 body；
        // 307/308 保留原方法与 body（body 已读成字符串，可重复发送）。
        method === 'POST' &&
        (response.status === 301 || response.status === 302 || response.status === 303)
      ) {
        method = 'GET';
        body = undefined;
      }

      currentUrl = nextUrl.toString();
      continue;
    }
    return response;
  }
  throw new SsrfBlockedError('Too many redirects');
}

async function handleRequest(request: NextRequest, method: ProxyMethod) {
  // Cloudflare Workers incorrectly decodes %26 to & in the url parameter value,
  // causing query parameters within the proxied URL (like &start_index=26) to be
  // treated as separate top-level parameters instead of part of the url value.
  // We work around this by manually extracting the url parameter - capturing everything
  // from 'url=' until we hit our known parameters (&stream= or &auth=), then decoding it.
  const fullUrl = request.url;
  const urlParamIndex = fullUrl.indexOf('url=');
  if (urlParamIndex < 0) {
    return jsonError(
      { error: 'Missing URL parameter. Usage: /api/opds/proxy?url=YOUR_OPDS_URL' },
      400,
    );
  }
  const urlParamStart = urlParamIndex + 4;
  const streamParam = fullUrl.lastIndexOf('&stream=');
  const authParam = fullUrl.lastIndexOf('&auth=');
  const urlParamEnd = Math.min(...[streamParam, authParam].filter((i) => i > 0), fullUrl.length);
  const encodedUrl = fullUrl.substring(urlParamStart, urlParamEnd);
  let url: string;
  try {
    url = decodeURIComponent(encodedUrl);
  } catch {
    return jsonError({ error: 'Invalid URL encoding' }, 400);
  }
  const auth = request.nextUrl.searchParams.get('auth');
  const stream = request.nextUrl.searchParams.get('stream');
  const hasAuthHeaders = Boolean(
    request.headers.get('x-proxy-auth') ||
      request.headers.get('authorization') ||
      request.headers.get('x-api-key') ||
      request.headers.get('x-proxy-cookie') ||
      request.headers.get('remix-userid') ||
      request.headers.get('remix-userkey'),
  );

  if (!url) {
    return jsonError(
      { error: 'Missing URL parameter. Usage: /api/opds/proxy?url=YOUR_OPDS_URL' },
      400,
    );
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return jsonError({ error: 'Invalid URL format' }, 400);
  }

  // SSRF guard: this proxy fetches an arbitrary client-supplied URL server-side,
  // so reject non-http(s) schemes and internal/loopback/link-local targets
  // before making any request (the redirect loop re-checks every hop).
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return jsonError({ error: 'Only http(s) URLs are supported' }, 400);
  }
  if (!allowPrivateHosts() && isBlockedHost(parsedUrl.hostname)) {
    return jsonError({ error: 'This URL is not allowed' }, 400);
  }

  // POST 的查询在 body 里；先读成字节再转发，307/308 重定向时还能重发同一份（不依赖流）。
  // 读 body 时强制上限，不能先 arrayBuffer() 再检查：恶意请求会直接把进程内存打爆。
  const declaredLength = Number(request.headers.get('content-length') ?? '');
  if (Number.isFinite(declaredLength) && declaredLength > MAX_PROXY_BODY_BYTES) {
    return jsonError({ error: 'Request body too large' }, 413);
  }
  const bodyOrNull =
    method === 'POST' ? await readBodyWithLimit(request.body, MAX_PROXY_BODY_BYTES) : undefined;
  if (method === 'POST' && bodyOrNull === null) {
    return jsonError({ error: 'Request body too large' }, 413);
  }
  const body = bodyOrNull ?? undefined;

  const relay = (upstream: Response, overrides: Record<string, string> = {}, status = upstream.status) =>
    buildRelayedResponseHeaders(
      upstream.headers,
      { ...overrides, ...CORS_HEADERS },
      proxyCacheControl(method, auth, status, hasAuthHeaders),
    );

  try {
    console.log(`[OPDS Proxy] ${method}: ${redactURL(url)}`);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);
    const headers = buildUpstreamHeaders(request, auth);

    let response: Response;
    try {
      response = await fetchFollowingRedirects(url, {
        method,
        headers,
        body,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }

    if (!response.ok) {
      console.error(`[OPDS Proxy] HTTP ${response.status} for ${redactURL(url)}`);
      if (method === 'HEAD') {
        if (response.status === 401) {
          return new NextResponse(null, {
            status: 403,
            headers: relay(response, { 'X-Upstream-Status': '401' }, 401),
          });
        }
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      const data = await response.text();
      if (response.status === 401) {
        return new NextResponse(data, {
          status: 403,
          headers: relay(response, { 'X-Upstream-Status': '401' }, 401),
        });
      }
      return new NextResponse(data, { status: response.status, headers: relay(response) });
    }

    const contentType = response.headers.get('Content-Type') || 'text/xml';
    const contentLength = response.headers.get('Content-Length');

    if (method === 'HEAD') {
      console.log(`[OPDS Proxy] HEAD Success: ${redactURL(url)}`);
      return new NextResponse(null, {
        status: 200,
        headers: relay(response, {
          'Content-Type': contentType,
          'X-Content-Length': contentLength || '',
          'Access-Control-Expose-Headers': 'X-Content-Length',
        }),
      });
    }

    // 流式透传条件：显式 stream=true、上游未返回 Content-Length（chunked，
    // 长度未知）、或长度超过 1MB。长度未知时不做 arrayBuffer() 一次性缓冲，
    // 否则恶意/异常的上游响应会把代理进程内存打爆（OOM）。
    if (stream === 'true' || !contentLength || parseInt(contentLength) > 1024 * 1024) {
      console.log(`[OPDS Proxy] Streaming: ${redactURL(url)}`);

      return new NextResponse(response.body, {
        status: 200,
        headers: relay(response, {
          'Content-Type': contentType,
          'X-Content-Length': contentLength || '',
          'Access-Control-Expose-Headers': 'X-Content-Length',
        }),
      });
    } else {
      const buf = await response.arrayBuffer();
      const length = buf.byteLength;
      console.log(`[OPDS Proxy] Success: ${redactURL(url)} (${length} bytes)`);

      return new NextResponse(buf, {
        status: 200,
        headers: relay(response, {
          'Content-Type': contentType,
          'Content-Length': length.toString(),
        }),
      });
    }
  } catch (error) {
    console.error('[OPDS Proxy] Error:', error);

    if (error instanceof SsrfBlockedError || error instanceof CrossOriginRedirectError) {
      return jsonError({ error: error.message }, 400);
    }

    if (error instanceof Error) {
      if (error.name === 'AbortError') {
        return jsonError(
          { error: 'Request timeout - the OPDS server took too long to respond' },
          504,
        );
      }

      return jsonError(
        {
          error: error.message,
          url: redactURL(url),
          hint: 'Check if the OPDS URL is accessible and returns valid OPDS/Atom/JSON content',
        },
        500,
      );
    }

    return jsonError({ error: 'Failed to fetch OPDS feed', url: redactURL(url) }, 500);
  }
}

export async function GET(request: NextRequest) {
  return handleRequest(request, 'GET');
}

export async function HEAD(request: NextRequest) {
  return handleRequest(request, 'HEAD');
}

export async function POST(request: NextRequest) {
  return handleRequest(request, 'POST');
}

export async function OPTIONS(_: NextRequest) {
  return new NextResponse(null, {
    status: 200,
    headers: CORS_HEADERS,
  });
}

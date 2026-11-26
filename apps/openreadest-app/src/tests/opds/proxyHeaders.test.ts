import { describe, expect, it } from 'vitest';

import {
  applyExplicitProxyHeaders,
  buildRelayedResponseHeaders,
  MAX_PROXY_BODY_BYTES,
  proxyCacheControl,
  readBodyWithLimit,
  redactURL,
  shouldForwardRequestHeader,
} from '@/app/api/opds/proxy/headers';
import { markProxyAuth, moveSensitiveHeadersToProxy } from '@/app/opds/utils/proxyHeaders';

describe('OPDS proxy request headers', () => {
  it('never forwards the app origin, session cookie or forwarded-for headers', () => {
    for (const name of [
      'cookie',
      'origin',
      'referer',
      'x-forwarded-for',
      'x-forwarded-host',
      'sec-fetch-mode',
      'x-proxy-cookie',
      'access-control-allow-origin',
    ]) {
      expect(shouldForwardRequestHeader(name)).toBe(false);
    }
  });

  it('still forwards custom authentication headers', () => {
    expect(shouldForwardRequestHeader('x-api-key')).toBe(true);
    expect(shouldForwardRequestHeader('authorization')).toBe(true);
    expect(shouldForwardRequestHeader('content-type')).toBe(true);
  });

  it('restores only explicitly opted-in sensitive headers', () => {
    const source = new Headers({
      'x-proxy-cookie': 'remix_userid=1',
      'x-proxy-origin': 'https://z-lib.example',
      'x-proxy-referer': 'https://z-lib.example/book/1',
    });
    const target: Record<string, string> = {};
    applyExplicitProxyHeaders(source, target);
    expect(target).toEqual({
      cookie: 'remix_userid=1',
      origin: 'https://z-lib.example',
      referer: 'https://z-lib.example/book/1',
    });
  });
});

describe('OPDS proxy response headers', () => {
  it('drops cookies/HSTS and replaces rather than duplicates content-type', () => {
    const upstream = new Headers({
      'content-type': 'application/json',
      'set-cookie': 'upstream=owned; Path=/',
      'strict-transport-security': 'max-age=31536000',
      'cache-control': 'public, max-age=999',
    });
    const headers = buildRelayedResponseHeaders(
      upstream,
      { 'Content-Type': 'text/xml' },
      'no-store',
    );

    expect(headers.get('content-type')).toBe('text/xml');
    expect(headers.get('set-cookie')).toBeNull();
    expect(headers.get('strict-transport-security')).toBeNull();
    expect(headers.get('cache-control')).toBe('no-store');
  });

  it('never caches POST or authenticated responses', () => {
    expect(proxyCacheControl('POST', null, 200)).toBe('no-store');
    expect(proxyCacheControl('GET', 'Basic abc', 200)).toBe('no-store');
    expect(proxyCacheControl('GET', null, 401)).toBe('no-store');
    expect(proxyCacheControl('GET', null, 200, true)).toBe('no-store');
    expect(proxyCacheControl('GET', null, 200)).toBe('private, max-age=300');
  });
});

describe('proxy client header helpers', () => {
  it('moves browser-forbidden headers to the explicit X-Proxy-* form', () => {
    const headers: Record<string, string> = {
      Cookie: 'remix_userid=1',
      Referer: 'https://z-lib.example/book/1',
      Accept: '*/*',
    };
    moveSensitiveHeadersToProxy(headers);

    expect(headers).not.toHaveProperty('Cookie');
    expect(headers).not.toHaveProperty('Referer');
    expect(headers['X-Proxy-Cookie']).toBe('remix_userid=1');
    expect(headers['X-Proxy-Referer']).toBe('https://z-lib.example/book/1');
    expect(headers['Accept']).toBe('*/*');
  });

  it('marks credential-bearing downloads so the proxy can reply no-store', () => {
    const headers: Record<string, string> = {
      'X-Proxy-Cookie': 'remix_userid=1',
      'X-Proxy-Referer': 'https://z-lib.example/book/1',
    };
    markProxyAuth(headers);
    expect(headers['X-Proxy-Auth']).toBe('1');

    const safe: Record<string, string> = { Accept: '*/*', 'User-Agent': 'test' };
    markProxyAuth(safe);
    expect(safe).not.toHaveProperty('X-Proxy-Auth');
  });
});

describe('OPDS proxy helpers', () => {
  it('redacts API keys from logged URLs', () => {
    const redacted = redactURL('https://example.com/search?q=book&api_key=secret&page=1');
    expect(redacted).not.toContain('secret');
    expect(redacted).toContain('q=book');
    expect(redacted).toContain('page=1');
  });

  it('reads a body within the limit', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('hello'));
        controller.close();
      },
    });
    const body = await readBodyWithLimit(stream, 10);
    expect(new TextDecoder().decode(body!)).toBe('hello');
  });

  it('rejects a body over the limit instead of buffering it', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_PROXY_BODY_BYTES + 1));
        controller.close();
      },
    });
    await expect(readBodyWithLimit(stream, MAX_PROXY_BODY_BYTES)).resolves.toBeNull();
  });
});

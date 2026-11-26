import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchWithAuth } from '@/app/opds/utils/opdsReq';
import { zlibProvider } from '@/services/bookSources/zlib.provider';
import { BookSourceConfig } from '@/services/bookSources/types';

vi.mock('@/app/opds/utils/opdsReq', () => ({
  fetchWithAuth: vi.fn(),
}));

vi.mock('@/services/environment', () => ({
  isWebAppPlatform: () => false,
}));

const fetchMock = vi.mocked(fetchWithAuth);

const config = (baseUrl: string, override: Record<string, string> = {}): BookSourceConfig => ({
  providerId: 'zlib',
  values: { baseUrl, email: 'reader@example.com', password: 'secret', ...override },
});

const jsonResponse = (data: unknown, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    text: async () => JSON.stringify(data),
  }) as unknown as Response;

const book = (id: number, hash: string, title: string) => ({
  id,
  hash,
  title,
  author: 'Author A; Author B',
  cover: '/img/covers/one.jpg',
  extension: 'EPUB',
  filesize: 1024,
  href: `/book/${id}/${hash}/title`,
});

describe('zlibProvider', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.useRealTimers();
  });

  it('logs in through rpc.php, maps search results and pagination', async () => {
    const base = 'https://z1.example';
    fetchMock.mockImplementation(async (url) => {
      if (String(url).includes('/rpc.php')) {
        return jsonResponse({ response: { user_id: 7, user_key: 'key-7' } });
      }
      if (String(url).includes('/eapi/book/search')) {
        return jsonResponse({
          success: 1,
          books: [book(1, 'hash-1', 'Moby Dick')],
          pagination: { total_items: 40 },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const result = await zlibProvider.search(config(base), 'moby', 1);

    expect(result.hasMore).toBe(true);
    expect(result.items[0]).toMatchObject({
      id: '1',
      title: 'Moby Dick',
      authors: ['Author A', 'Author B'],
      coverUrl: `${base}/img/covers/one.jpg`,
      format: 'epub',
      sizeBytes: 1024,
      detailUrl: `${base}/book/1/hash-1/title`,
    });

    const searchCall = fetchMock.mock.calls.find((call) =>
      String(call[0]).includes('/eapi/book/search'),
    );
    expect(String(searchCall?.[4]?.body)).toContain('message=moby');
    expect(String(searchCall?.[4]?.body)).toContain('page=1');
    expect((searchCall?.[4]?.headers as Record<string, string>)['source']).toBe('android');
    expect((searchCall?.[4]?.headers as Record<string, string>)['Cookie']).toContain(
      'remix_userid=7',
    );
  });

  it('falls back to /eapi/user/login when rpc.php refuses', async () => {
    const base = 'https://z2.example';
    fetchMock.mockImplementation(async (url) => {
      if (String(url).includes('/rpc.php')) {
        return jsonResponse({
          response: { validationError: true, message: 'Incorrect email or password' },
        });
      }
      if (String(url).includes('/eapi/user/login')) {
        return jsonResponse({ success: 1, user: { id: 3, remix_userkey: 'key-3' } });
      }
      if (String(url).includes('/eapi/book/search')) {
        return jsonResponse({ success: 1, books: [book(2, 'hash-2', 'Fallback Book')] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const result = await zlibProvider.search(config(base), 'fallback', 1);

    expect(result.items[0]?.title).toBe('Fallback Book');
    expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
      `${base}/rpc.php`,
      `${base}/eapi/user/login`,
      `${base}/eapi/book/search`,
    ]);
  });

  it('surfaces the server message when search is refused', async () => {
    const base = 'https://z3.example';
    fetchMock.mockImplementation(async (url) => {
      if (String(url).includes('/rpc.php')) {
        return jsonResponse({ response: { user_id: 1, user_key: 'key-1' } });
      }
      if (String(url).includes('/eapi/book/search')) {
        return jsonResponse({ success: 0, error: 'Access denied' }, 400);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await expect(zlibProvider.search(config(base), 'x', 1)).rejects.toMatchObject({
      code: 'http',
      message: 'Access denied',
      status: 400,
    });
  });

  it('resolves the download link with session headers', async () => {
    const base = 'https://z4.example';
    fetchMock.mockImplementation(async (url) => {
      if (String(url).includes('/rpc.php')) {
        return jsonResponse({ response: { user_id: 9, user_key: 'key-9' } });
      }
      if (String(url).includes('/eapi/book/search')) {
        return jsonResponse({ success: 1, books: [book(5, 'hash-5', 'Downloadable')] });
      }
      if (String(url).includes('/eapi/book/5/hash-5/file')) {
        return jsonResponse({
          success: 1,
          file: { downloadLink: 'https://cdn.example/dl', extension: 'epub', allowDownload: true },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const search = await zlibProvider.search(config(base), 'x', 1);
    const resolved = await zlibProvider.resolveDownload(config(base), search.items[0]!);

    expect(resolved.url).toBe('https://cdn.example/dl');
    expect(resolved.format).toBe('epub');
    // The CDN is a different origin: only the Referer may follow, never the
    // remix session keys or Cookie.
    expect(resolved.headers).toEqual({
      Referer: `${base}/book/5/hash-5/title`,
    });
  });

  it('keeps session headers for a same-origin download link', async () => {
    const base = 'https://z4b.example';
    fetchMock.mockImplementation(async (url) => {
      if (String(url).includes('/rpc.php')) {
        return jsonResponse({ response: { user_id: 9, user_key: 'key-9' } });
      }
      if (String(url).includes('/eapi/book/search')) {
        return jsonResponse({ success: 1, books: [book(5, 'hash-5', 'Downloadable')] });
      }
      if (String(url).includes('/eapi/book/5/hash-5/file')) {
        return jsonResponse({
          success: 1,
          file: { downloadLink: `${base}/dl`, extension: 'epub', allowDownload: true },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const search = await zlibProvider.search(config(base), 'x', 1);
    const resolved = await zlibProvider.resolveDownload(config(base), search.items[0]!);

    expect(resolved.headers).toMatchObject({
      'remix-userid': '9',
      'remix-userkey': 'key-9',
      Referer: `${base}/book/5/hash-5/title`,
    });
  });

  it('reports a download quota block when no link is returned', async () => {
    const base = 'https://z5.example';
    fetchMock.mockImplementation(async (url) => {
      if (String(url).includes('/rpc.php')) {
        return jsonResponse({ response: { user_id: 2, user_key: 'key-2' } });
      }
      if (String(url).includes('/eapi/book/search')) {
        return jsonResponse({ success: 1, books: [book(6, 'hash-6', 'Quota')] });
      }
      if (String(url).includes('/eapi/book/6/hash-6/file')) {
        return jsonResponse({ success: 1, file: { allowDownload: false } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const search = await zlibProvider.search(config(base), 'x', 1);
    await expect(
      zlibProvider.resolveDownload(config(base), search.items[0]!),
    ).rejects.toMatchObject({
      code: 'auth',
      message: 'Download limit reached. Try again later or check your account.',
    });
  });

  it('rejects a download for an item missing from the search cache', async () => {
    await expect(
      zlibProvider.resolveDownload(config('https://z6.example'), {
        id: 'missing',
        title: 'Missing',
        authors: [],
      }),
    ).rejects.toMatchObject({ code: 'parse' });
  });

  it('rejects locally when credentials are incomplete', async () => {
    const result = await zlibProvider.validate(config('https://z7.example', { password: '' }));
    expect(result.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses provided session keys without logging in', async () => {
    const base = 'https://z9.example';
    fetchMock.mockImplementation(async (url) => {
      if (String(url).includes('/eapi/user/profile')) {
        return jsonResponse({ success: 1, user: { id: 35476502 } });
      }
      if (String(url).includes('/eapi/book/search')) {
        return jsonResponse({ success: 1, books: [book(9, 'hash-9', 'Session Book')] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const sessionConfig: BookSourceConfig = {
      providerId: 'zlib',
      values: {
        baseUrl: base,
        sessionUserId: '35476502',
        sessionUserKey: 'session-key',
      },
    };

    expect(await zlibProvider.validate(sessionConfig)).toEqual({ ok: true });
    const result = await zlibProvider.search(sessionConfig, 'x', 1);

    expect(result.items[0]?.title).toBe('Session Book');
    expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
      `${base}/eapi/user/profile`,
      `${base}/eapi/book/search`,
    ]);
    const headers = fetchMock.mock.calls[1]?.[4]?.headers as Record<string, string>;
    expect(headers['remix-userid']).toBe('35476502');
  });

  it('times out the login request', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(() => new Promise(() => {}));

    const search = zlibProvider.search(config('https://z8.example'), 'x', 1);
    const assertion = expect(search).rejects.toMatchObject({ code: 'timeout' });
    await vi.advanceTimersByTimeAsync(15000);
    await assertion;
  });

  it('accepts a success response that also carries a message', async () => {
    const base = 'https://z10.example';
    fetchMock.mockImplementation(async (url) => {
      if (String(url).includes('/eapi/book/search')) {
        return jsonResponse({
          success: 1,
          message: 'OK',
          books: [book(10, 'hash-10', 'Message Book')],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const sessionConfig: BookSourceConfig = {
      providerId: 'zlib',
      values: {
        baseUrl: base,
        sessionUserId: '35476502',
        sessionUserKey: 'session-key',
      },
    };

    const result = await zlibProvider.search(sessionConfig, 'x', 1);
    expect(result.items[0]?.title).toBe('Message Book');
  });

  it('rejects a success:0 payload even without an error message', async () => {
    const base = 'https://z11.example';
    fetchMock.mockImplementation(async (url) => {
      if (String(url).includes('/eapi/book/search')) {
        return jsonResponse({ success: 0 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const sessionConfig: BookSourceConfig = {
      providerId: 'zlib',
      values: {
        baseUrl: base,
        sessionUserId: '35476502',
        sessionUserKey: 'session-key',
      },
    };

    await expect(zlibProvider.search(sessionConfig, 'x', 1)).rejects.toMatchObject({
      code: 'http',
    });
  });

  it('re-logs in when the web proxy reports an upstream 401 as 403', async () => {
    const base = 'https://z12.example';
    let rpcCalls = 0;
    let searchCalls = 0;
    fetchMock.mockImplementation(async (url) => {
      if (String(url).includes('/rpc.php')) {
        rpcCalls += 1;
        return jsonResponse({ response: { user_id: 12, user_key: 'key-12' } });
      }
      if (String(url).includes('/eapi/book/search')) {
        searchCalls += 1;
        if (searchCalls === 1) {
          return {
            ok: false,
            status: 403,
            headers: new Headers({ 'x-upstream-status': '401' }),
            text: async () => '{}',
          } as unknown as Response;
        }
        return jsonResponse({ success: 1, books: [book(12, 'hash-12', 'Retry Book')] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const result = await zlibProvider.search(config(base), 'x', 1);

    expect(result.items[0]?.title).toBe('Retry Book');
    expect(rpcCalls).toBe(2);
    expect(searchCalls).toBe(2);
  });

  it('does not re-login a static session on 403', async () => {
    const base = 'https://z13.example';
    let rpcCalls = 0;
    let searchCalls = 0;
    fetchMock.mockImplementation(async (url) => {
      if (String(url).includes('/rpc.php')) {
        rpcCalls += 1;
        return jsonResponse({ response: { user_id: 13, user_key: 'key-13' } });
      }
      if (String(url).includes('/eapi/book/search')) {
        searchCalls += 1;
        return {
          ok: false,
          status: 403,
          headers: new Headers({ 'x-upstream-status': '401' }),
          text: async () => '{}',
        } as unknown as Response;
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const sessionConfig: BookSourceConfig = {
      providerId: 'zlib',
      values: {
        baseUrl: base,
        sessionUserId: '13',
        sessionUserKey: 'static-key',
      },
    };

    await expect(zlibProvider.search(sessionConfig, 'x', 1)).rejects.toMatchObject({
      code: 'auth',
    });
    expect(rpcCalls).toBe(0);
    expect(searchCalls).toBe(1);
  });
});

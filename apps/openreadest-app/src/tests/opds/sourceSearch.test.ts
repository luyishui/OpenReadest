import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchWithAuth } from '@/app/opds/utils/opdsReq';
import { searchCatalog, searchCatalogs } from '@/services/opds/sourceSearch';
import { SYMBOL, type OPDSCatalog } from '@/types/opds';

vi.mock('@/app/opds/utils/opdsReq', () => ({
  fetchWithAuth: vi.fn(),
}));

vi.mock('@/services/environment', () => ({
  isWebAppPlatform: () => false,
}));

const catalog = (id: string, url: string): OPDSCatalog => ({
  id,
  name: id,
  url,
});

const entryFeed = (searchType: string | null) => `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Test Catalog</title>
  ${
    searchType
      ? `<link rel="search" type="${searchType}" href="/search?q={searchTerms}"/>`
      : ''
  }
</feed>`;

const resultFeed = (title: string) => `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Results</title>
  <entry>
    <title>${title}</title>
    <author><name>Author A</name></author>
    <link rel="http://opds-spec.org/acquisition" type="application/epub+zip" href="/books/one.epub"/>
    <link rel="http://opds-spec.org/image" type="image/png" href="/covers/one.png"/>
  </entry>
</feed>`;

const pagedResultFeed = (
  titles: string[],
  options: { next?: string; total?: number } = {},
) => `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">
  <title>Results</title>
  ${options.total === undefined ? '' : `<opensearch:totalResults>${options.total}</opensearch:totalResults>`}
  ${options.next ? `<link rel="next" href="${options.next.replace(/&/g, '&amp;')}"/>` : ''}
  ${titles
    .map(
      (title) => `<entry>
    <title>${title}</title>
    <author><name>Author A</name></author>
    <link rel="http://opds-spec.org/acquisition" type="application/epub+zip" href="/books/one.epub"/>
  </entry>`,
    )
    .join('\n  ')}
</feed>`;

const okResponse = (url: string, body: string): Response =>
  ({
    ok: true,
    status: 200,
    url,
    text: async () => body,
  }) as unknown as Response;

const errorResponse = (url: string, status: number): Response =>
  ({
    ok: false,
    status,
    url,
    text: async () => '',
  }) as unknown as Response;

const fetchMock = vi.mocked(fetchWithAuth);

describe('sourceSearch', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it('aggregates results from every enabled catalog', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/opds')) return okResponse(url, entryFeed('application/atom+xml'));
      return okResponse(url, resultFeed('Book One'));
    });

    const hits = await searchCatalogs(
      [catalog('a', 'https://a.test/opds'), catalog('b', 'https://b.test/opds')],
      'dune',
    );

    expect(hits).toHaveLength(2);
    const [first, second] = hits;
    expect(first!.error).toBeUndefined();
    expect(second!.error).toBeUndefined();
    expect(first!.publications).toHaveLength(1);
    expect(second!.publications).toHaveLength(1);
    expect(first!.publications[0]!.metadata.title).toBe('Book One');
  });

  it('expands an OpenSearch description with the query and page size', async () => {
    const openSearchEntry = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Test Catalog</title>
  <link rel="search" type="application/opensearchdescription+xml" href="/search.xml"/>
</feed>`;
    const openSearch = `<?xml version="1.0" encoding="UTF-8"?>
<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/">
  <ShortName>Test</ShortName>
  <Url type="application/atom+xml" template="/search?q={searchTerms}&amp;count={count}"/>
</OpenSearchDescription>`;

    let requested = '';
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/opds')) return okResponse(url, openSearchEntry);
      if (url.endsWith('/search.xml')) return okResponse(url, openSearch);
      requested = url;
      return okResponse(url, resultFeed('Book Three'));
    });

    const hit = await searchCatalog(catalog('os', 'https://os.test/opds'), 'dune');

    expect(hit.error).toBeUndefined();
    expect(hit.publications).toHaveLength(1);
    // 默认命名空间参数必须真的带值：用 null 当 Map 键会让 q 回落成空串。
    expect(requested).toContain('q=dune');
    expect(requested).toContain('count=20');
  });

  it('re-exposes the foliate content symbol on the app symbol', async () => {
    const contentFeed = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <title>Book Content</title>
    <content type="html">&lt;p&gt;Hello&lt;/p&gt;</content>
    <link rel="http://opds-spec.org/acquisition" type="application/epub+zip" href="/books/c.epub"/>
  </entry>
</feed>`;

    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/opds')) return okResponse(url, entryFeed('application/atom+xml'));
      return okResponse(url, contentFeed);
    });

    const hit = await searchCatalog(catalog('content', 'https://c.test/opds'), 'dune');
    const content = hit.publications[0]?.metadata?.[SYMBOL.CONTENT];

    expect(content?.value).toContain('<p>Hello</p>');
  });

  it('picks the Atom url when the OpenSearch description lists HTML first', async () => {
    const openSearchEntry = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <link rel="search" type="application/opensearchdescription+xml" href="/search.xml"/>
</feed>`;
    const openSearch = `<?xml version="1.0" encoding="UTF-8"?>
<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/">
  <Url type="text/html" template="/ebooks.php?titre={searchTerms}"/>
  <Url type="application/atom+xml" template="/feed.php?mode=search&amp;query={searchTerms}"/>
</OpenSearchDescription>`;

    let requested = '';
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/opds')) return okResponse(url, openSearchEntry);
      if (url.endsWith('/search.xml')) return okResponse(url, openSearch);
      requested = url;
      return okResponse(url, resultFeed('Book Four'));
    });

    const hit = await searchCatalog(catalog('html-first', 'https://h.test/opds'), 'dune');

    expect(hit.error).toBeUndefined();
    expect(hit.publications).toHaveLength(1);
    expect(requested).toContain('/feed.php');
    expect(requested).not.toContain('ebooks.php');
  });

  it('prefers the OPDS-profile Atom Url when several Atom candidates exist', async () => {
    const openSearchEntry = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <link rel="search" type="application/opensearchdescription+xml" href="/search.xml"/>
</feed>`;
    const openSearch = `<?xml version="1.0" encoding="UTF-8"?>
<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/">
  <Url type="text/html" template="/html?q={searchTerms}"/>
  <Url type="application/atom+xml" template="/suggest?q={searchTerms}"/>
  <Url type="application/atom+xml;profile=opds-catalog;kind=acquisition" template="/opds-feed?q={searchTerms}"/>
</OpenSearchDescription>`;

    let requested = '';
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/opds')) return okResponse(url, openSearchEntry);
      if (url.endsWith('/search.xml')) return okResponse(url, openSearch);
      requested = url;
      return okResponse(url, resultFeed('Book Five'));
    });

    const hit = await searchCatalog(catalog('multi-atom', 'https://m.test/opds'), 'dune');

    expect(hit.error).toBeUndefined();
    expect(requested).toContain('/opds-feed');
    expect(requested).not.toContain('/suggest');
    expect(requested).not.toContain('/html');
  });

  it('accepts search links whose MIME type carries parameters', async () => {
    let requested = '';
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/opds')) {
        return okResponse(url, entryFeed('application/atom+xml;profile=opds-catalog'));
      }
      requested = url;
      return okResponse(url, resultFeed('Book Six'));
    });

    const hit = await searchCatalog(catalog('params', 'https://p.test/opds'), 'dune');

    expect(hit.error).toBeUndefined();
    expect(hit.publications[0]?.metadata.title).toBe('Book Six');
    expect(requested).toContain('q=dune');
  });

  it('expands an encoded Atom searchTerms placeholder', async () => {
    const encodedEntry = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <link rel="search" type="application/atom+xml" href="/search?q=%7BsearchTerms%7D"/>
</feed>`;
    let requested = '';
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/opds')) return okResponse(url, encodedEntry);
      requested = url;
      return okResponse(url, resultFeed('Book Seven'));
    });

    const hit = await searchCatalog(catalog('encoded', 'https://e.test/opds'), 'dune');

    expect(hit.error).toBeUndefined();
    expect(requested).toContain('q=dune');
    expect(requested).not.toContain('%7B');
  });

  it('expands the encoded optional {searchTerms?} placeholder', async () => {
    const encodedEntry = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <link rel="search" type="application/atom+xml" href="/search?q=%7BsearchTerms%3F%7D"/>
</feed>`;
    let requested = '';
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/opds')) return okResponse(url, encodedEntry);
      requested = url;
      return okResponse(url, resultFeed('Book Seven B'));
    });

    const hit = await searchCatalog(catalog('encoded-optional', 'https://e2.test/opds'), 'dune');

    expect(hit.error).toBeUndefined();
    expect(requested).toContain('q=dune');
    expect(requested).not.toContain('%7B');
  });

  it('collects publications returned inside OPDS groups', async () => {
    const groupedFeed = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Grouped</title>
  <entry>
    <title>Grouped Book</title>
    <link rel="http://opds-spec.org/group" href="/groups/fiction" title="Fiction"/>
    <link rel="http://opds-spec.org/acquisition" type="application/epub+zip" href="/books/g.epub"/>
  </entry>
</feed>`;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/opds')) return okResponse(url, entryFeed('application/atom+xml'));
      return okResponse(url, groupedFeed);
    });

    const hit = await searchCatalog(catalog('grouped', 'https://g.test/opds'), 'dune');

    expect(hit.error).toBeUndefined();
    expect(hit.publications.map((book) => book.metadata.title)).toContain('Grouped Book');
  });

  it('reports not-opds when the result is an HTML page', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/opds')) return okResponse(url, entryFeed('application/atom+xml'));
      return okResponse(url, '<html><body>Login required</body></html>');
    });

    const hit = await searchCatalog(catalog('html', 'https://h.test/opds'), 'dune');

    expect(hit.error).toBe('not-opds');
    expect(hit.publications).toHaveLength(0);
  });

  it('isolates a failing source without dropping the healthy ones', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('https://bad.test')) return errorResponse(url, 500);
      if (url.endsWith('/opds')) return okResponse(url, entryFeed('application/atom+xml'));
      return okResponse(url, resultFeed('Book Two'));
    });

    const hits = await searchCatalogs(
      [catalog('good', 'https://good.test/opds'), catalog('bad', 'https://bad.test/opds')],
      'dune',
    );

    const [good, bad] = hits;
    expect(good!.error).toBeUndefined();
    expect(good!.publications).toHaveLength(1);
    expect(bad!.error).toBe('http');
    expect(bad!.status).toBe(500);
    expect(bad!.publications).toHaveLength(0);
  });

  it('reports a catalog that does not advertise search', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      okResponse(url, entryFeed(null)),
    );

    const hit = await searchCatalog(catalog('no-search', 'https://c.test/opds'), 'dune');

    expect(hit.error).toBe('no-search');
    expect(hit.publications).toHaveLength(0);
  });

  it('times out a stalled source instead of hanging the whole search', async () => {
    fetchMock.mockImplementation(() => new Promise<Response>(() => undefined));

    const started = Date.now();
    const hit = await searchCatalog(
      catalog('stalled', 'https://slow.test/opds'),
      'dune',
      1,
      50,
    );

    expect(hit.error).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('maps a network failure to the network error class', async () => {
    fetchMock.mockImplementation(async () => {
      throw new TypeError('Failed to fetch');
    });

    const hit = await searchCatalog(catalog('offline', 'https://off.test/opds'), 'dune');

    expect(hit.error).toBe('network');
  });

  it('follows rel=next to reach the requested page and reports hasMore/total', async () => {
    const requested: string[] = [];
    fetchMock.mockImplementation(async (url: string) => {
      requested.push(url);
      if (url.endsWith('/opds')) return okResponse(url, entryFeed('application/atom+xml'));
      if (url.includes('page=2')) {
        return okResponse(url, pagedResultFeed(['Book Page Two'], { total: 42 }));
      }
      return okResponse(
        url,
        pagedResultFeed(['Book Page One'], { next: '/search?q=dune&page=2', total: 42 }),
      );
    });

    const hits = await searchCatalogs(
      [catalog('paged', 'https://pg.test/opds')],
      'dune',
      2,
    );

    expect(hits).toHaveLength(1);
    const [hit] = hits;
    expect(hit!.error).toBeUndefined();
    expect(hit!.publications).toHaveLength(1);
    expect(hit!.publications[0]!.metadata.title).toBe('Book Page Two');
    expect(hit!.hasMore).toBe(false);
    expect(hit!.total).toBe(42);
    // 页 2 必须从前一页的 rel=next 解析得到，而不是自己拼 URL。
    expect(requested).toContain('https://pg.test/search?q=dune&page=2');
  });

  it('reports hasMore on the first page when the feed has a next link', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/opds')) return okResponse(url, entryFeed('application/atom+xml'));
      return okResponse(
        url,
        pagedResultFeed(['Book Page One'], { next: '/search?q=dune&page=2', total: 42 }),
      );
    });

    const hit = await searchCatalog(catalog('paged', 'https://pg.test/opds'), 'dune');

    expect(hit.error).toBeUndefined();
    expect(hit.publications).toHaveLength(1);
    expect(hit.hasMore).toBe(true);
    expect(hit.total).toBe(42);
  });

  it('returns an explicit empty page when the requested page is past the end', async () => {
    const requested: string[] = [];
    fetchMock.mockImplementation(async (url: string) => {
      requested.push(url);
      if (url.endsWith('/opds')) return okResponse(url, entryFeed('application/atom+xml'));
      return okResponse(url, pagedResultFeed(['Only Page'], { total: 1 }));
    });

    const hit = await searchCatalog(catalog('paged', 'https://pg.test/opds'), 'dune', 3);

    expect(hit.error).toBeUndefined();
    expect(hit.publications).toHaveLength(0);
    expect(hit.hasMore).toBe(false);
    expect(hit.total).toBe(1);
    // 没有 next 链接时不再发无意义的翻页请求：入口 + 第一页结果共 2 次。
    expect(requested).toHaveLength(2);
  });

  it('classifies a failing later page as a source error instead of throwing', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/opds')) return okResponse(url, entryFeed('application/atom+xml'));
      if (url.includes('page=2')) return errorResponse(url, 503);
      return okResponse(
        url,
        pagedResultFeed(['Book Page One'], { next: '/search?q=dune&page=2' }),
      );
    });

    const hit = await searchCatalog(catalog('paged', 'https://pg.test/opds'), 'dune', 2);

    expect(hit.error).toBe('http');
    expect(hit.status).toBe(503);
    expect(hit.publications).toHaveLength(0);
  });
});

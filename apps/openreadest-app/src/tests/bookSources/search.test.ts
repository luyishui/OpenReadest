import { beforeEach, describe, expect, it, vi } from 'vitest';

import { searchBookSources } from '@/services/bookSources/search';
import { getProvider } from '@/services/bookSources/registry';
import { BookSourceError, BookSourceProvider, BookSourceRecord } from '@/services/bookSources/types';
import { searchCatalogs } from '@/services/opds/sourceSearch';

vi.mock('@/services/bookSources/registry', () => ({
  getProvider: vi.fn(),
}));

vi.mock('@/services/opds/sourceSearch', () => ({
  searchCatalogs: vi.fn(),
}));

const getProviderMock = vi.mocked(getProvider);
const searchCatalogsMock = vi.mocked(searchCatalogs);

const provider = {
  search: vi.fn(),
};

const record = (overrides: Partial<BookSourceRecord> = {}): BookSourceRecord => ({
  id: 'json-1',
  providerId: 'custom-json',
  displayName: 'JSON Source',
  enabled: true,
  values: { baseUrl: 'https://api.example.com' },
  ...overrides,
});

const opdsCatalog = { id: 'opds-1', name: 'OPDS', url: 'https://opds.test/catalog' };

describe('searchBookSources pagination', () => {
  beforeEach(() => {
    getProviderMock.mockReset();
    searchCatalogsMock.mockReset();
    provider.search.mockReset();
    getProviderMock.mockReturnValue(provider as unknown as BookSourceProvider);
  });

  it('passes the page to OPDS catalogs and JSON providers and propagates hasMore', async () => {
    searchCatalogsMock.mockResolvedValue([
      {
        catalog: opdsCatalog,
        publications: [],
        baseURL: 'https://opds.test/catalog',
        hasMore: true,
        total: 7,
      },
    ]);
    provider.search.mockResolvedValue({
      items: [{ id: '1', title: 'Moby Dick', authors: [], format: 'epub' }],
      hasMore: true,
    });

    const hits = await searchBookSources(
      { catalogs: [opdsCatalog], bookSources: [record()] },
      'moby',
      2,
    );

    expect(searchCatalogsMock).toHaveBeenCalledWith(expect.anything(), 'moby', 2);
    expect(provider.search).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'custom-json' }),
      'moby',
      2,
    );

    const opdsHit = hits.find((hit) => hit.providerId === 'opds');
    expect(opdsHit?.hasMore).toBe(true);
    expect(opdsHit?.total).toBe(7);

    const jsonHit = hits.find((hit) => hit.providerId === 'custom-json');
    expect(jsonHit?.hasMore).toBe(true);
    expect(jsonHit?.total).toBeUndefined();
    expect(jsonHit?.items).toHaveLength(1);
  });

  it('defaults to page 1 and keeps a JSON source failure per-source', async () => {
    searchCatalogsMock.mockResolvedValue([]);
    provider.search.mockRejectedValue(new BookSourceError('timeout', 'Timed out'));

    const hits = await searchBookSources({ bookSources: [record()] }, 'moby');

    expect(searchCatalogsMock).toHaveBeenCalledWith(expect.anything(), 'moby', 1);
    expect(provider.search).toHaveBeenCalledWith(expect.anything(), 'moby', 1);

    const [jsonHit] = hits;
    expect(jsonHit?.error).toBe('timeout');
    expect(jsonHit?.hasMore).toBe(false);
    expect(jsonHit?.publications).toHaveLength(0);
  });
});

import { describe, expect, it } from 'vitest';

import { getProvider, listProviders, registerProvider } from '@/services/bookSources/registry';
import type { BookSourceProvider } from '@/services/bookSources/types';

const stubProvider = (id: string): BookSourceProvider => ({
  id,
  kind: 'json',
  displayName: id,
  fields: [],
  validate: async () => ({ ok: true }),
  search: async () => ({ items: [], hasMore: false }),
  resolveDownload: async () => ({ url: `https://example.test/${id}` }),
});

describe('bookSource registry', () => {
  it('seeds the builtin providers in a stable order', () => {
    expect(listProviders().map((provider) => provider.id)).toEqual(['opds', 'zlib', 'custom-json']);
  });

  it('returns providers by id', () => {
    expect(getProvider('opds').id).toBe('opds');
    expect(getProvider('zlib').displayName).toBe('Z-Library');
    expect(getProvider('custom-json').kind).toBe('json');
  });

  it('throws for an unknown provider and lists the registered ids', () => {
    let message = '';
    try {
      getProvider('nope');
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('Unknown book source provider: nope');
    expect(message).toContain('Registered: opds, zlib, custom-json');
  });

  it('rejects duplicate provider ids', () => {
    expect(() => registerProvider(getProvider('opds'))).toThrow(
      'Book source provider already registered: opds',
    );
  });

  it('registers a fresh provider and resolves it by id', () => {
    const provider = stubProvider('test-provider');
    registerProvider(provider);

    expect(getProvider('test-provider')).toBe(provider);
    expect(listProviders().map((entry) => entry.id)).toEqual([
      'opds',
      'zlib',
      'custom-json',
      'test-provider',
    ]);
  });
});

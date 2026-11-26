import { describe, expect, it } from 'vitest';

import { getByPath } from '@/services/bookSources/jsonPath';

describe('getByPath', () => {
  const value = {
    data: {
      items: [{ title: 'A', author: { name: 'X' } }, { title: 'B' }],
      hasMore: true,
    },
    'weird.key': 42,
  };

  it('returns the whole value for empty and root paths', () => {
    expect(getByPath(value, '')).toBe(value);
    expect(getByPath(value, '$')).toBe(value);
  });

  it('reads dotted and bracketed paths', () => {
    expect(getByPath(value, 'data.items[0].title')).toBe('A');
    expect(getByPath(value, '$.data.items[1].title')).toBe('B');
    expect(getByPath(value, "data['items'][0]['author'].name")).toBe('X');
    expect(getByPath(value, '["weird.key"]')).toBe(42);
  });

  it('returns undefined for missing or malformed paths', () => {
    expect(getByPath(value, 'data.missing')).toBeUndefined();
    expect(getByPath(value, 'data.items[5].title')).toBeUndefined();
    expect(getByPath(value, 'data.items[0].title.nope')).toBeUndefined();
    expect(getByPath(value, 'data.items[')).toBeUndefined();
    expect(getByPath(value, 'data.items[foo]')).toBeUndefined();
    expect(getByPath(null, 'data.items')).toBeUndefined();
  });
});

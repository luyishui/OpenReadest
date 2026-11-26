import { describe, expect, it } from 'vitest';

import { buildSourceItemKey, buildTransferKey } from '@/services/opds/sourceItemKey';
import { OPDSPublication } from '@/types/opds';

const publication = (metadata: OPDSPublication['metadata']): OPDSPublication => ({
  metadata,
  links: [],
  images: [],
});

describe('buildSourceItemKey', () => {
  it('prefers the Atom id over a shared identifier', () => {
    const result = buildSourceItemKey({
      catalogId: 'catalog',
      publication: publication({
        title: 'Book',
        id: 'atom-id',
        identifier: 'isbn',
      }),
      index: 0,
      pageKey: 1,
    });
    expect(result.key).toBe('catalog:atom-id');
    expect(result.stableId).toBe('atom-id');
  });

  it('appends the acquisition href and media type to a shared identifier', () => {
    const epub = buildSourceItemKey({
      catalogId: 'catalog',
      publication: publication({ title: 'Book', identifier: 'isbn' }),
      index: 0,
      pageKey: 1,
      href: '/book.epub',
      mediaType: 'application/epub+zip',
    });
    const pdf = buildSourceItemKey({
      catalogId: 'catalog',
      publication: publication({ title: 'Book', identifier: 'isbn' }),
      index: 1,
      pageKey: 1,
      href: '/book.pdf',
      mediaType: 'application/pdf',
    });
    expect(epub.key).not.toBe(pdf.key);
    expect(epub.stableId).not.toBe(pdf.stableId);
  });

  it('keeps same-title entries distinct when there is no real identifier', () => {
    const first = buildSourceItemKey({
      catalogId: 'catalog',
      publication: publication({ title: 'Same title' }),
      index: 0,
      pageKey: 1,
    });
    const second = buildSourceItemKey({
      catalogId: 'catalog',
      publication: publication({ title: 'Same title' }),
      index: 1,
      pageKey: 1,
    });
    expect(first.key).not.toBe(second.key);
    expect(first.stableId).toBe('');
    expect(second.stableId).toBe('');
  });

  it('uses the page key for desktop replacements and the append key on mobile', () => {
    const pageOne = buildSourceItemKey({
      catalogId: 'catalog',
      publication: publication({ title: 'Same title' }),
      index: 0,
      pageKey: 1,
    });
    const pageTwo = buildSourceItemKey({
      catalogId: 'catalog',
      publication: publication({ title: 'Same title' }),
      index: 0,
      pageKey: 2,
    });
    expect(pageOne.key).not.toBe(pageTwo.key);

    const mobileFirst = buildSourceItemKey({
      catalogId: 'catalog',
      publication: publication({ title: 'Same title' }),
      index: 0,
      pageKey: 'm',
    });
    const mobileSecond = buildSourceItemKey({
      catalogId: 'catalog',
      publication: publication({ title: 'Same title' }),
      index: 1,
      pageKey: 'm',
    });
    expect(mobileFirst.key).not.toBe(mobileSecond.key);
  });
});

describe('buildTransferKey', () => {
  it('keeps different formats of one result in separate transfer slots', () => {
    const epub = buildTransferKey('catalog:book', {
      href: '/book.epub',
      type: 'application/epub+zip',
    });
    const pdf = buildTransferKey('catalog:book', {
      href: '/book.pdf',
      type: 'application/pdf',
    });
    expect(epub).not.toBe(pdf);
  });

  it('is stable for the same format link', () => {
    const link = { href: '/book.epub', type: 'application/epub+zip' };
    expect(buildTransferKey('catalog:book', link)).toBe(buildTransferKey('catalog:book', link));
  });
});

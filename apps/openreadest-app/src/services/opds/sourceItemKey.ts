import { OPDSPublication } from '@/types/opds';

export interface SourceItemKeyInput {
  catalogId: string;
  publication: OPDSPublication;
  index: number;
  /** Desktop pages are replaced, so the page number is part of the fallback key. */
  pageKey: string | number;
  href?: string;
  mediaType?: string;
}

export interface SourceItemKeyResult {
  key: string;
  /** Non-empty only when the entry has a real identifier; only these keys dedupe across pages. */
  stableId: string;
}

const clean = (value?: string): string => value?.trim() ?? '';

/**
 * Build a result-card key without letting a bare title swallow a second book.
 *
 * Atom `<id>` is unique per entry. `<dc:identifier>` can be shared by several
 * formats of the same work, so the acquisition href/type are appended. With no
 * real identifier at all we include the page and row index: duplicates are
 * preferable to silently hiding a different book or inheriting its transfer
 * state through `transfers[item.key]`.
 */
export const buildSourceItemKey = ({
  catalogId,
  publication,
  index,
  pageKey,
  href,
  mediaType,
}: SourceItemKeyInput): SourceItemKeyResult => {
  const atomId = clean(publication.metadata?.id);
  if (atomId) {
    return { key: `${catalogId}:${atomId}`, stableId: atomId };
  }

  const identifier = clean(publication.metadata?.identifier);
  if (identifier) {
    const stableId = [identifier, clean(href), clean(mediaType)].filter(Boolean).join('|');
    return { key: `${catalogId}:${stableId}`, stableId };
  }

  const title = clean(publication.metadata?.title);
  return {
    key: `${catalogId}:p${pageKey}:${title}:${index}`,
    stableId: '',
  };
};

/**
 * Transfer/download state is per format, not per result. An OPDS entry can
 * offer EPUB and PDF side by side; they must be able to be downloading,
 * failed, or already imported independently.
 */
export const buildTransferKey = (
  itemKey: string,
  link?: { href?: string; type?: string },
): string => `${itemKey}::${clean(link?.href)}::${clean(link?.type)}`;

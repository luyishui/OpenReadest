import { describe, expect, it } from 'vitest';
import type { BookNote } from '@/types/book';
import { replaceBooknoteInViews, upsertNotebookAnnotation } from '@/helpers/annotations';

const note = (overrides: Partial<BookNote>): BookNote =>
  ({
    id: 'note',
    type: 'annotation',
    cfi: 'cfi-a',
    text: 'read',
    note: '',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }) as BookNote;

const recorder = () => {
  const calls: Array<{ note: BookNote; remove?: boolean }> = [];
  const views = [
    {
      addAnnotation: (item: BookNote, remove?: boolean) => calls.push({ note: item, remove }),
    },
  ];
  return { calls, views };
};

describe('notebook word-note highlights', () => {
  it('reuses an existing pure highlight instead of adding a second styled layer', () => {
    const highlight = note({ id: 'highlight', style: 'highlight', color: 'yellow' });
    const result = upsertNotebookAnnotation([highlight], {
      id: 'new',
      cfi: 'cfi-a',
      text: 'read',
      note: '/riːd/',
      style: 'highlight',
      color: 'yellow',
      wordNoteId: 'shared',
      now: 10,
    });
    expect(result.annotations).toHaveLength(1);
    expect(result.annotation).toMatchObject({
      id: 'highlight',
      note: '/riːd/',
      style: 'highlight',
      color: 'yellow',
      wordNoteId: 'shared',
      updatedAt: 10,
    });
  });

  it('adds a second note without style when the selection is already highlighted', () => {
    const first = note({ id: 'first', style: 'highlight', color: 'yellow', note: 'first note' });
    const result = upsertNotebookAnnotation([first], {
      id: 'second',
      cfi: 'cfi-a',
      text: 'read',
      note: 'second note',
      style: 'highlight',
      color: 'yellow',
      now: 10,
    });
    expect(result.annotations).toHaveLength(2);
    expect(result.annotation.style).toBeUndefined();
    expect(result.annotation.color).toBeUndefined();
    expect(result.annotations.filter((entry) => entry.style)).toHaveLength(1);
  });

  it('adds a styled annotation when the selection has no existing highlight', () => {
    const result = upsertNotebookAnnotation([], {
      id: 'new',
      cfi: 'cfi-a',
      text: 'read',
      note: 'note',
      style: 'highlight',
      color: 'yellow',
      now: 10,
    });
    expect(result.annotations).toHaveLength(1);
    expect(result.annotation).toMatchObject({ id: 'new', style: 'highlight', color: 'yellow' });
  });

  it('does not remove a sibling highlight at the same CFI', () => {
    const { calls, views } = recorder();
    const previous = note({ id: 'previous', style: 'highlight' });
    const sibling = note({ id: 'sibling', style: 'highlight', note: 'first note' });
    replaceBooknoteInViews(views, previous, undefined, [sibling]);
    expect(calls).toEqual([]);
  });

  it('removes and redraws both layers when no sibling remains', () => {
    const { calls, views } = recorder();
    const previous = note({ id: 'previous', style: 'highlight', note: 'old' });
    replaceBooknoteInViews(
      views,
      previous,
      note({ id: 'next', style: 'highlight', note: 'new' }),
      [],
    );
    expect(calls.filter((call) => call.remove)).toHaveLength(2);
    expect(calls.filter((call) => !call.remove)).toHaveLength(2);
    expect(calls.filter((call) => !call.remove)[1]!.note).toMatchObject({
      id: 'next',
      value: 'foliate-note:cfi-a',
    });
  });
});

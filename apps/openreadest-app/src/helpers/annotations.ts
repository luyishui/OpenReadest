import type { BookNote } from '@/types/book';
import type { EnvConfigType } from '@/services/environment';
import { useBookDataStore } from '@/store/bookDataStore';
import { useReaderStore } from '@/store/readerStore';
import { useSettingsStore } from '@/store/settingsStore';

const NOTE_PREFIX = 'foliate-note:';

export interface NotebookAnnotationInput {
  cfi: string;
  text?: string;
  note: string;
  style?: BookNote['style'];
  color?: BookNote['color'];
  wordNoteId?: string;
  id: string;
  now?: number;
}

/**
 * Add a notebook note without stacking a second highlight on the same CFI.
 * A pure highlight already at this CFI is reused; if another styled record
 * (e.g. highlight + note 1) exists, note 2 is stored without style/color.
 */
export const upsertNotebookAnnotation = (
  annotations: BookNote[],
  input: NotebookAnnotationInput,
): { annotations: BookNote[]; annotation: BookNote } => {
  const now = input.now ?? Date.now();
  const highlight = annotations.find(
    (entry) =>
      !entry.deletedAt && entry.cfi === input.cfi && entry.style && !entry.note.trim(),
  );
  if (highlight) {
    const annotation: BookNote = {
      ...highlight,
      note: input.note,
      text: input.text ?? highlight.text,
      wordNoteId: input.wordNoteId,
      updatedAt: now,
    };
    return {
      annotations: annotations.map((entry) => (entry.id === highlight.id ? annotation : entry)),
      annotation,
    };
  }
  const hasStyleAtCfi = annotations.some(
    (entry) => !entry.deletedAt && entry.cfi === input.cfi && entry.style,
  );
  const annotation: BookNote = {
    id: input.id,
    type: 'annotation',
    cfi: input.cfi,
    ...(input.text !== undefined ? { text: input.text } : {}),
    note: input.note,
    createdAt: now,
    updatedAt: now,
    ...(input.wordNoteId ? { wordNoteId: input.wordNoteId } : {}),
    ...(hasStyleAtCfi || !input.style ? {} : { style: input.style }),
    ...(hasStyleAtCfi || !input.color ? {} : { color: input.color }),
  };
  return { annotations: [...annotations, annotation], annotation };
};

/**
 * Replace one BookNote in every mounted view for a book. `remainingAtCfi`
 * must exclude `previous`, so a sibling record at the same CFI keeps its
 * highlight/bubble alive.
 */
export const replaceBooknoteInViews = (
  views: Array<
    { addAnnotation: (note: BookNote & { value?: string }, remove?: boolean) => void } | null | undefined
  >,
  previous: BookNote,
  next: BookNote | undefined,
  remainingAtCfi: BookNote[],
) => {
  const hasOtherStyle = remainingAtCfi.some((entry) => !entry.deletedAt && entry.style);
  const hasOtherNote = remainingAtCfi.some((entry) => !entry.deletedAt && entry.note.trim());
  for (const view of views) {
    if (!view) continue;
    if (previous.style && !hasOtherStyle) view.addAnnotation(previous, true);
    if (previous.note.trim() && !hasOtherNote) {
      view.addAnnotation({ ...previous, value: NOTE_PREFIX + previous.cfi }, true);
    }
    if (!next) continue;
    if (next.style && !hasOtherStyle) view.addAnnotation(next);
    if (next.note.trim()) {
      view.addAnnotation({ ...next, value: NOTE_PREFIX + next.cfi });
    }
  }
};

export const deleteBooknote = async (envConfig: EnvConfigType, bookKey: string, note: BookNote) => {
  const { getConfig, updateBooknotes, saveConfig } = useBookDataStore.getState();
  const config = getConfig(bookKey);
  if (!config) return;
  const notes = config.booknotes ?? [];
  const target = notes.find((entry) => entry.id === note.id);
  if (!target) return;
  const remainingNote = notes.some(
    (entry) =>
      entry.id !== target.id &&
      entry.cfi === target.cfi &&
      entry.type === 'annotation' &&
      entry.note.trim() &&
      !entry.deletedAt,
  );
  const now = Date.now();
  const removedIds = new Set<string>();
  const updated = notes.map((entry) => {
    if (entry.id === target.id) {
      // Deleting a notebook note only removes this book's record. The global
      // cross-book word note (and its tombstone) is managed exclusively by
      // WordNotePopup's Delete / Stop applying to all books actions.
      removedIds.add(entry.id);
      return { ...entry, deletedAt: now, updatedAt: now, wordNoteId: undefined };
    }
    if (
      target.type === 'annotation' &&
      !remainingNote &&
      entry.type === 'annotation' &&
      entry.cfi === target.cfi &&
      entry.style &&
      !entry.note.trim()
    ) {
      removedIds.add(entry.id);
      return { ...entry, deletedAt: now, updatedAt: now };
    }
    return entry;
  });
  const updatedConfig = updateBooknotes(bookKey, updated);
  if (updatedConfig)
    await saveConfig(envConfig, bookKey, updatedConfig, useSettingsStore.getState().settings);

  const remainingAtCfi = updated.filter(
    (entry) => entry.cfi === target.cfi && !entry.deletedAt,
  );
  const views = useReaderStore.getState().getViewsById(bookKey.split('-')[0]!);
  // Remove each soft-deleted record's own layers. Passing the surviving
  // records at this CFI keeps a sibling highlight/bubble alive.
  for (const record of updated.filter((entry) => removedIds.has(entry.id))) {
    replaceBooknoteInViews(views, record, undefined, remainingAtCfi);
  }
};

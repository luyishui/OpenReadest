import { useEffect, useRef } from 'react';
import { Overlayer } from 'foliate-js/overlayer.js';
import type { WordNote } from '@/types/book';
import type { FoliateView } from '@/types/view';
import { findWordNoteRanges } from '@/utils/wordNotes';

interface NoteOverlayer {
  add: (value: string, range: Range, draw: typeof Overlayer.underline, options: object) => void;
  remove: (value: string) => void;
}

const PREFIX = 'openreadest-word-note:';
const SCAN_DEBOUNCE_MS = 150;

/**
 * Convert rgb()/rgba() to a translucent version and leave every other color
 * space untouched. Building `rgba(${color}, 0.55)` directly produces an
 * invalid SVG fill for oklch()/color-mix() values, which makes the whole
 * underline disappear.
 */
const withAlpha = (color?: string): string => {
  if (!color) return 'currentColor';
  const match = color.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/);
  return match ? `rgba(${match[1]}, ${match[2]}, ${match[3]}, 0.55)` : color;
};

export const useWordNotes = (
  view: FoliateView | null,
  notes: WordNote[] | undefined,
  onShow: (note: WordNote, range: Range, index: number) => void,
) => {
  const onShowRef = useRef(onShow);
  useEffect(() => {
    onShowRef.current = onShow;
  }, [onShow]);

  useEffect(() => {
    if (!view || !notes?.length) return;
    const layers = new Map<
      Document,
      { overlayer: NoteOverlayer; keys: string[]; observer: MutationObserver; dirty: boolean }
    >();
    const matches = new Map<string, WordNote>();
    let disposed = false;
    let scanTimer: ReturnType<typeof setTimeout> | null = null;

    const scan = () => {
      if (disposed) return;
      const contents = view.renderer.getContents();
      // getComputedStyle is relatively expensive; many matches usually share
      // the same paragraph element, so cache per scan.
      const styleCache = new Map<Element, CSSStyleDeclaration | null>();
      for (const [doc, layer] of layers) {
        if (
          !contents.some((content) => content.doc === doc && content.overlayer === layer.overlayer)
        ) {
          layer.keys.forEach((key) => {
            layer.overlayer.remove(key);
            matches.delete(key);
          });
          layers.delete(doc);
          layer.observer.disconnect();
        }
      }
      for (const { doc, index = 0, overlayer } of contents) {
        if (!doc || !overlayer) continue;
        let layer = layers.get(doc);
        if (!layer) {
          const observer = new MutationObserver(() => {
            const current = layers.get(doc);
            if (current) current.dirty = true;
            scheduleScan();
          });
          layer = { overlayer: overlayer as NoteOverlayer, keys: [], observer, dirty: true };
          layers.set(doc, layer);
          observer.observe(doc.body ?? doc.documentElement, {
            childList: true,
            characterData: true,
            subtree: true,
          });
        }
        if (!layer.dirty) continue;
        layer.dirty = false;
        layer.keys.forEach((key) => {
          layer.overlayer.remove(key);
          matches.delete(key);
        });
        layer.keys = [];
        for (const { note, range } of findWordNoteRanges(doc, notes)) {
          const key = `${PREFIX}${note.id}:${index}:${layer.keys.length}`;
          const element = range.startContainer.parentElement;
          let style: CSSStyleDeclaration | null | undefined;
          if (element) {
            if (styleCache.has(element)) style = styleCache.get(element);
            else {
              style = doc.defaultView?.getComputedStyle(element) ?? null;
              styleCache.set(element, style);
            }
          }
          layer.overlayer.add(key, range, Overlayer.underline, {
            color: withAlpha(style?.color),
            width: 1.5,
            writingMode: style?.writingMode,
          });
          layer.keys.push(key);
          matches.set(key, note);
        }
      }
    };
    // MutationObserver can fire once per text node; debounce the whole rescan.
    const scheduleScan = () => {
      if (disposed || scanTimer) return;
      scanTimer = setTimeout(() => {
        scanTimer = null;
        scan();
      }, SCAN_DEBOUNCE_MS);
    };
    const show = (event: Event) => {
      const { value, range, index } = (event as CustomEvent).detail;
      // Only the word-note overlay owns this prefix. A normal highlight passes
      // its CFI here; falling back to a text match would hijack its menu and
      // make color/delete actions impossible.
      if (typeof value !== 'string' || !value.startsWith(PREFIX)) return;
      const note = matches.get(value);
      if (note) onShowRef.current(note, range, index);
    };
    view.addEventListener('create-overlay', scheduleScan);
    view.addEventListener('load', scheduleScan);
    view.addEventListener('relocate', scheduleScan);
    view.addEventListener('show-annotation', show);
    scan();
    return () => {
      disposed = true;
      if (scanTimer) clearTimeout(scanTimer);
      view.removeEventListener('create-overlay', scheduleScan);
      view.removeEventListener('load', scheduleScan);
      view.removeEventListener('relocate', scheduleScan);
      view.removeEventListener('show-annotation', show);
      for (const layer of layers.values()) {
        layer.observer.disconnect();
        layer.keys.forEach((key) => layer.overlayer.remove(key));
      }
    };
  }, [view, notes]);
};

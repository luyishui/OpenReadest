import { create } from 'zustand';

export const DEFAULT_SPLIT_RATIO = 0.5;
export const MIN_SPLIT_RATIO = 0.2;
export const MAX_SPLIT_RATIO = 0.8;

/**
 * Keep a two-page parallel split usable: neither pane may become narrower than
 * 20% of the viewport. Values outside the range (or non-finite values from a
 * pointer gesture) fall back to the safe bounds/default.
 */
export const clampSplitRatio = (ratio: number): number => {
  if (!Number.isFinite(ratio)) return DEFAULT_SPLIT_RATIO;
  const clamped = Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, ratio));
  return Math.round(clamped * 1000) / 1000;
};

/**
 * Stable key for a parallel group. A group can be identified by its member
 * book keys in any order; the key is independent of viewport, so callers that
 * want per-viewport ratios can append their own viewport suffix.
 */
export const getParallelGroupKey = (bookKeys: readonly string[]): string =>
  Array.from(new Set(bookKeys.filter((key) => key.trim() !== '')))
    .sort()
    .join('|');

interface ParallelViewState {
  parallelViews: Set<string>[];
  /** Split ratios keyed by book key, group key or caller-defined viewport key. */
  splitRatios: Record<string, number>;
  setParallel: (bookKeys: string[]) => void;
  unsetParallel: (bookKeys: string[]) => void;
  areParallels: (bookKey1: string, bookKey2: string) => boolean;
  getParallels: (bookKey: string) => Set<string> | null;
  getSplitRatio: (key: string) => number;
  setSplitRatio: (key: string, ratio: number) => number;
  resetSplitRatio: (key: string) => void;
  getGroupSplitRatio: (bookKeys: string[]) => number;
  setGroupSplitRatio: (bookKeys: string[], ratio: number) => number;
  resetGroupSplitRatio: (bookKeys: string[]) => void;
}

export const useParallelViewStore = create<ParallelViewState>((set, get) => ({
  parallelViews: [],
  splitRatios: {},

  setParallel: (bookKeys: string[]) => {
    set((state) => {
      const uniqueKeys = [...new Set(bookKeys.filter((key) => key.trim() !== ''))];
      if (uniqueKeys.length < 2) {
        return state;
      }

      const newGroups = [...state.parallelViews];
      const existingGroups = newGroups.filter((group) => uniqueKeys.some((key) => group.has(key)));

      let targetGroup: Set<string>;
      if (existingGroups.length === 0) {
        targetGroup = new Set(uniqueKeys);
        newGroups.push(targetGroup);
      } else if (existingGroups.length === 1) {
        targetGroup = existingGroups[0]!;
        uniqueKeys.forEach((key) => targetGroup.add(key));
      } else {
        targetGroup = existingGroups[0]!;
        existingGroups.slice(1).forEach((group) => {
          group.forEach((key) => targetGroup.add(key));
          const index = newGroups.indexOf(group);
          if (index > -1) {
            newGroups.splice(index, 1);
          }
        });
        uniqueKeys.forEach((key) => targetGroup.add(key));
      }

      console.log('Set parallel groups:', newGroups);
      return { parallelViews: newGroups };
    });
  },
  unsetParallel: (bookKeys: string[]) => {
    set((state) => {
      const uniqueKeys = [...new Set(bookKeys.filter((key) => key.trim() !== ''))];
      if (uniqueKeys.length === 0) {
        return state;
      }

      const newGroups = [...state.parallelViews];
      const affectedGroups = newGroups.filter((group) => uniqueKeys.some((key) => group.has(key)));
      affectedGroups.forEach((group) => {
        uniqueKeys.forEach((key) => group.delete(key));
        if (group.size <= 1) {
          const index = newGroups.indexOf(group);
          if (index > -1) {
            newGroups.splice(index, 1);
          }
        }
      });

      console.log('Unset parallel groups:', newGroups);
      return { parallelViews: newGroups };
    });
  },

  areParallels(bookKey1, bookKey2) {
    const { parallelViews } = get();
    return parallelViews.some((group) => group.has(bookKey1) && group.has(bookKey2));
  },

  getParallels(bookKey) {
    const { parallelViews } = get();
    return parallelViews.find((group) => group.has(bookKey)) || null;
  },

  getSplitRatio(key) {
    return get().splitRatios[key] ?? DEFAULT_SPLIT_RATIO;
  },

  setSplitRatio(key, ratio) {
    const next = clampSplitRatio(ratio);
    set((state) => ({
      splitRatios: { ...state.splitRatios, [key]: next },
    }));
    return next;
  },

  resetSplitRatio(key) {
    set((state) => {
      if (!(key in state.splitRatios)) return state;
      const next = { ...state.splitRatios };
      delete next[key];
      return { splitRatios: next };
    });
  },

  getGroupSplitRatio(bookKeys) {
    return get().getSplitRatio(getParallelGroupKey(bookKeys));
  },

  setGroupSplitRatio(bookKeys, ratio) {
    return get().setSplitRatio(getParallelGroupKey(bookKeys), ratio);
  },

  resetGroupSplitRatio(bookKeys) {
    get().resetSplitRatio(getParallelGroupKey(bookKeys));
  },
}));

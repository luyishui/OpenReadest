import { useCallback, useEffect, useRef } from 'react';
import { useEnv } from '@/context/EnvContext';
import { useBookDataStore } from '@/store/bookDataStore';
import { useReaderStore } from '@/store/readerStore';
import { useSettingsStore } from '@/store/settingsStore';
import { useWebDavStore } from '@/store/webdavStore';
import { stableStringify } from '@/services/webdav/sync/contentMerge';
import { throttle } from '@/utils/throttle';

const RETRY_DELAY_MS = 2000;
const MAX_RETRIES = 5;

export const useProgressAutoSave = (bookKey: string) => {
  const { envConfig } = useEnv();
  const { getConfig, saveConfig } = useBookDataStore();
  const { getProgress } = useReaderStore();
  const progress = getProgress(bookKey);

  const lastSavedRef = useRef<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryRef = useRef(0);
  const pendingRef = useRef(false);

  // Prewarm the signature so merely opening a book does not rewrite an
  // unchanged config five seconds later. Reset it when the book changes.
  useEffect(() => {
    const config = getConfig(bookKey);
    lastSavedRef.current = config ? stableStringify(config) : null;
    // getConfig is a stable store action; re-running on every render would
    // keep overwriting the "last saved" signature.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookKey]);

  const persist = useCallback(
    async function persistProgress() {
      const config = getConfig(bookKey);
      if (!config) return;
      if (useWebDavStore.getState().isSyncing) {
        // Do not drop the reading action: retry shortly, and also wake up
        // immediately when the sync store flips isSyncing back to false.
        pendingRef.current = true;
        if (retryRef.current < MAX_RETRIES) {
          retryRef.current += 1;
          if (timerRef.current) clearTimeout(timerRef.current);
          timerRef.current = setTimeout(() => {
            timerRef.current = null;
            void persistProgress();
          }, RETRY_DELAY_MS);
        }
        return;
      }
      const signature = stableStringify(config);
      if (signature === lastSavedRef.current) {
        pendingRef.current = false;
        return;
      }
      const settings = useSettingsStore.getState().settings;
      try {
        await saveConfig(envConfig, bookKey, config, settings);
      } catch (error) {
        console.error('Failed to save reading progress', error);
        return;
      }
      // `config` is the exact object saveConfig persisted (it mutates
      // updatedAt in place). Do not re-read the store here: if the user turned
      // a page during the write, the store now holds a newer object and we
      // must not mark those fresh pages as saved.
      lastSavedRef.current = stableStringify(config);
      pendingRef.current = false;
      retryRef.current = 0;
    },
    [bookKey, envConfig, getConfig, saveConfig],
  );

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const saveBookConfig = useCallback(
    throttle(() => {
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        void persist();
      }, 5000);
    }, 10000),
    [persist],
  );

  useEffect(() => {
    saveBookConfig();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [progress, bookKey]);

  useEffect(() => {
    const unsubscribe = useWebDavStore.subscribe((state, previous) => {
      if (previous.isSyncing && !state.isSyncing && pendingRef.current) {
        pendingRef.current = false;
        retryRef.current = 0;
        void persist();
      }
    });
    return unsubscribe;
  }, [persist]);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = null;
    };
  }, []);
};

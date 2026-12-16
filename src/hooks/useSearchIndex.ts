import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BookmarkSnapshot } from '../domain/types';
import {
  buildBaseSearchIndex,
  enrichSearchIndexWithPhonetics,
  snapshotNeedsPhonetics,
  type SearchIndex,
} from '../search/engine';
import {
  getLoadedPinyinFn,
  loadPinyinModule,
  type PhoneticsStatus,
  type PinyinArrayFn,
} from '../search/phonetics';

export interface SearchIndexController {
  readonly searchIndex: SearchIndex | null;
  readonly phoneticsStatus: PhoneticsStatus;
  /** Low-cost intent signal (`/` keydown, search trigger hover/focus). Never retries after a failure. */
  readonly prefetchPhonetics: () => void;
  /** Search opened: load now if needed; retries once more when a previous load failed. */
  readonly requirePhonetics: () => void;
}

/**
 * Base index depends only on the snapshot; phonetic enrichment layers on top once pinyin-pro is loaded,
 * so pinyin becoming ready never rebuilds the base index. pinyin-pro is loaded only on search intent,
 * and skipped entirely when no user bookmark/folder title contains Han characters.
 */
export function useSearchIndex(snapshot: BookmarkSnapshot | null): SearchIndexController {
  const [pinyinFn, setPinyinFn] = useState<PinyinArrayFn | null>(() => getLoadedPinyinFn());
  const [loadState, setLoadStateRaw] = useState<'idle' | 'loading' | 'failed'>('idle');
  const loadStateRef = useRef<'idle' | 'loading' | 'failed'>('idle');
  const setLoadState = useCallback((next: 'idle' | 'loading' | 'failed') => {
    loadStateRef.current = next;
    setLoadStateRaw(next);
  }, []);
  /** 0 = no intent yet; bumped on each request that is allowed to start a load attempt */
  const [attempt, setAttempt] = useState(0);

  const needsPhonetics = useMemo(() => (snapshot ? snapshotNeedsPhonetics(snapshot) : null), [snapshot]);

  const prefetchPhonetics = useCallback(() => {
    setAttempt((prev) => (prev === 0 ? 1 : prev));
  }, []);

  const requirePhonetics = useCallback(() => {
    // Controlled retry: only an explicit search open may start a new attempt after a failure
    if (loadStateRef.current === 'failed') setAttempt((prev) => prev + 1);
    else setAttempt((prev) => (prev === 0 ? 1 : prev));
  }, []);

  useEffect(() => {
    if (pinyinFn || attempt === 0 || needsPhonetics !== true) return;
    let cancelled = false;
    setLoadState('loading');
    void loadPinyinModule().then((fn) => {
      if (cancelled) return;
      if (fn) {
        setPinyinFn(() => fn);
        setLoadState('idle');
      } else {
        setLoadState('failed');
      }
    });
    return () => {
      cancelled = true;
    };
  }, [pinyinFn, attempt, needsPhonetics, setLoadState]);

  const baseIndex = useMemo(() => (snapshot ? buildBaseSearchIndex(snapshot) : null), [snapshot]);
  const searchIndex = useMemo(
    () =>
      baseIndex && snapshot && pinyinFn
        ? enrichSearchIndexWithPhonetics(baseIndex, snapshot, pinyinFn)
        : baseIndex,
    [baseIndex, snapshot, pinyinFn],
  );

  const phoneticsStatus: PhoneticsStatus = pinyinFn
    ? 'ready'
    : needsPhonetics === false
      ? 'not-needed'
      : loadState === 'loading'
        ? 'loading'
        : loadState === 'failed'
          ? 'failed'
          : 'idle';

  return { searchIndex, phoneticsStatus, prefetchPhonetics, requirePhonetics };
}

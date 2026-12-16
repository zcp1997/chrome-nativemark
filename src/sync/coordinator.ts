import { buildBookmarkSnapshot, getDescendantLinkIds } from '../domain/snapshot';
import { perfMeasureSync } from '../perf/marks';
import type { BookmarkSnapshot, NativeBookmarkNode } from '../domain/types';
import {
  readBookmarkTree,
  subscribeBookmarkChanges,
  type BookmarkChangeEvent,
  type BookmarkChangeEventType,
  type BookmarkChangeHandlers,
} from '../platform/chrome/bookmarks.readonly';

export interface SyncStatus {
  readonly phase: 'loading' | 'ready' | 'error';
  readonly snapshot: BookmarkSnapshot | null;
  readonly errorMessage: string | null;
  readonly isRefreshing: boolean;
  readonly refreshError: string | null;
  readonly isImporting: boolean;
  readonly showSlowImportBanner: boolean;
  readonly lastImportEventAt: number | null;
  readonly subscriptionFailed: boolean;
  readonly mutationSeq: number;
  readonly invalidateSeq: number;
  /** Bookmark/folder IDs known to be deleted or URL-changed since last committed authoritative snapshot */
  readonly invalidatedIds: ReadonlySet<string>;
}

export interface SyncCoordinatorDeps {
  readonly readTree?: () => Promise<readonly NativeBookmarkNode[]>;
  readonly subscribe?: (handlers: BookmarkChangeHandlers) => () => void;
  readonly now?: () => number;
  readonly isHidden?: () => boolean;
  readonly addVisibilityListener?: (onReveal: () => void, onHide?: () => void) => () => void;
  readonly debounceMs?: number;
  readonly maxWaitMs?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly importIdleTimeoutMs?: number;
  readonly slowImportBannerMs?: number;
}

export interface SyncCoordinator {
  start: (onStatus: (status: SyncStatus) => void) => () => void;
  retry: () => void;
  /**
   * Live check (not via the emitted status, which some invalidations do not trigger): `snap` is the
   * committed snapshot, no invalidating event (move / remove / change / reorder / create outside an import /
   * importEnded / reveal / retry) arrived since its read started, no read is in flight, no import is
   * running and the last read did not fail. Used to gate lossy cleanups such as persisted UI-state pruning.
   */
  isSnapshotSettled: (snap: BookmarkSnapshot) => boolean;
}

const EMPTY_ID_SET: ReadonlySet<string> = Object.freeze(new Set<string>());

function defaultAddVisibilityListener(onReveal: () => void, onHide?: () => void): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return () => {};
  }

  let initialLoadPageshowConsumed = document.readyState === 'complete';

  const onVisibility = () => {
    if (document.visibilityState === 'hidden') {
      onHide?.();
    } else if (document.visibilityState === 'visible') {
      onReveal();
    }
  };
  const onPageShow = (ev: Event) => {
    if (document.visibilityState !== 'visible') return;
    const isTransition = typeof PageTransitionEvent !== 'undefined' && ev instanceof PageTransitionEvent;
    if (isTransition && !ev.persisted && !initialLoadPageshowConsumed) {
      // Skip the browser's own cold-load pageshow so initial mount does not trigger a duplicate read
      initialLoadPageshowConsumed = true;
      return;
    }
    initialLoadPageshowConsumed = true;
    onReveal();
  };

  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pageshow', onPageShow);
  return () => {
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pageshow', onPageShow);
  };
}

/**
 * Dual-sequence bookmark sync coordinator:
 * - Subscribes to all 7 events BEFORE initial readTree().
 * - Tracks `invalidatedIds` with mutationSeq stamps so deleted or URL-changed bookmarks are
 *   immediately suspended on refresh failure and only cleared once a newer authoritative read commits.
 * - Splits `mutationSeq` (all events) vs `invalidateSeq` (immediate refresh invalidations) so
 *   suppressed onCreated storms during onImportBegan NEVER discard concurrent onRemoved/onMoved reads.
 * - Trailing debounce (90ms) + maxWait (300ms) + bounded exponential backoff on consecutive failures,
 *   with max 1 in-flight readTree().
 * - Visibility-aware: defers reads while hidden; performs authoritative reconcile on reveal/pageshow
 *   (coalescing burst notifications) even if events were missed while hidden or subscription failed.
 * - Explicit `retry()` queued while another read is in flight is always honored once after that read
 *   settles (even if the in-flight read fails), while preserving zero failure self-loop.
 * - Activity-based import watchdog: 5s silence after last onCreated releases suppression; 20s total
 *   duration displays slow-import banner without prematurely declaring import finished.
 */
export function createSyncCoordinator(deps: SyncCoordinatorDeps = {}): SyncCoordinator {
  const readTree = deps.readTree ?? readBookmarkTree;
  const subscribe = deps.subscribe ?? subscribeBookmarkChanges;
  const now = deps.now ?? (() => Date.now());
  const isHidden =
    deps.isHidden ?? (() => typeof document !== 'undefined' && document.visibilityState === 'hidden');
  const addVisibilityListener = deps.addVisibilityListener ?? defaultAddVisibilityListener;

  const debounceMs = deps.debounceMs ?? 90;
  const maxWaitMs = deps.maxWaitMs ?? 300;
  const baseBackoffMs = deps.baseBackoffMs ?? 500;
  const maxBackoffMs = deps.maxBackoffMs ?? 10_000;
  const importIdleTimeoutMs = deps.importIdleTimeoutMs ?? 5_000;
  const slowImportBannerMs = deps.slowImportBannerMs ?? 20_000;

  let disposed = true;
  let lifecycleToken = 0;
  let mutationSeq = 0;
  let invalidateSeq = 0;
  let committedRevision = 0;
  /** invalidateSeq captured when the committed snapshot's read started. */
  let committedInvalidateSeq = -1;

  let inFlight = false;
  let inFlightMutationSeq = 0;
  let visibilityEpoch = 0;
  let inFlightVisibilityEpoch = 0;
  let dirty = false;
  let pendingExplicitRetry = false;
  let importing = false;
  let pendingImportCount = 0;
  let importStartedAt: number | null = null;
  let lastImportEventAt: number | null = null;
  let showSlowImportBanner = false;
  let subscriptionFailed = false;
  let consecutiveFailures = 0;

  let phase: 'loading' | 'ready' | 'error' = 'loading';
  let snapshot: BookmarkSnapshot | null = null;
  let errorMessage: string | null = null;
  let refreshError: string | null = null;

  const invalidatedBySeq = new Map<string, number>();
  let lastInvalidatedView: ReadonlySet<string> = EMPTY_ID_SET;

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
  let importIdleTimer: ReturnType<typeof setTimeout> | null = null;
  let slowImportTimer: ReturnType<typeof setTimeout> | null = null;

  let listener: ((status: SyncStatus) => void) | null = null;

  function clearDebounceTimers() {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (maxWaitTimer !== null) {
      clearTimeout(maxWaitTimer);
      maxWaitTimer = null;
    }
  }

  function clearImportTimers() {
    if (importIdleTimer !== null) {
      clearTimeout(importIdleTimer);
      importIdleTimer = null;
    }
    if (slowImportTimer !== null) {
      clearTimeout(slowImportTimer);
      slowImportTimer = null;
    }
  }

  function getEventBackoffMs(): number {
    if (consecutiveFailures <= 0) return 0;
    return Math.min(maxBackoffMs, baseBackoffMs * 2 ** (consecutiveFailures - 1));
  }

  function emit() {
    if (disposed || !listener) return;
    listener({
      phase,
      snapshot,
      errorMessage,
      isRefreshing: inFlight && snapshot !== null,
      refreshError,
      isImporting: importing,
      showSlowImportBanner,
      lastImportEventAt,
      subscriptionFailed,
      mutationSeq,
      invalidateSeq,
      invalidatedIds: getInvalidatedIdsView(),
    });
  }

  /** Reuses the previous Set reference while membership is unchanged (keeps memoized UI stable). */
  function getInvalidatedIdsView(): ReadonlySet<string> {
    if (invalidatedBySeq.size === 0) {
      lastInvalidatedView = EMPTY_ID_SET;
      return EMPTY_ID_SET;
    }
    if (lastInvalidatedView.size === invalidatedBySeq.size) {
      let same = true;
      for (const id of invalidatedBySeq.keys()) {
        if (!lastInvalidatedView.has(id)) {
          same = false;
          break;
        }
      }
      if (same) return lastInvalidatedView;
    }
    lastInvalidatedView = new Set(invalidatedBySeq.keys());
    return lastInvalidatedView;
  }

  function markRemovedInvalidated(
    id: string,
    removedLinkIds?: readonly string[],
    removedFolderIds?: readonly string[],
  ) {
    if (!id) return;
    invalidatedBySeq.set(id, mutationSeq);

    if (removedLinkIds !== undefined) {
      // Prefer Chrome's authoritative native removeInfo.node subtree (accurate even after moves before refresh)
      for (const linkId of removedLinkIds) {
        invalidatedBySeq.set(linkId, mutationSeq);
      }
      for (const folderId of removedFolderIds ?? []) {
        invalidatedBySeq.set(folderId, mutationSeq);
      }
      return;
    }

    // Fallback to old committed snapshot ONLY when native subtree info is unavailable:
    // descendant links via the Euler range, descendant folders via an explicit-stack walk.
    if (snapshot) {
      const existing = snapshot.byId.get(id);
      if (existing?.kind === 'folder') {
        for (const descLinkId of getDescendantLinkIds(snapshot, id)) {
          invalidatedBySeq.set(descLinkId, mutationSeq);
        }
        const stack = [...existing.childIds];
        while (stack.length > 0) {
          const childId = stack.pop()!;
          const child = snapshot.byId.get(childId);
          if (child?.kind === 'folder') {
            invalidatedBySeq.set(childId, mutationSeq);
            stack.push(...child.childIds);
          }
        }
      }
    }
  }

  function scheduleRefresh(immediate = false) {
    if (disposed) return;
    if (isHidden()) {
      clearDebounceTimers();
      dirty = true;
      return;
    }
    if (immediate) {
      clearDebounceTimers();
      void executeRead();
      return;
    }

    const backoff = getEventBackoffMs();
    const effectiveDebounce = Math.max(debounceMs, backoff);
    const effectiveMaxWait = Math.max(maxWaitMs, backoff);

    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      clearDebounceTimers();
      void executeRead();
    }, effectiveDebounce);

    if (maxWaitTimer === null) {
      maxWaitTimer = setTimeout(() => {
        clearDebounceTimers();
        void executeRead();
      }, effectiveMaxWait);
    }
  }

  async function executeRead() {
    if (disposed || inFlight) return;
    if (isHidden()) {
      dirty = true;
      return;
    }

    const token = lifecycleToken;
    const requestInvalidateSeq = invalidateSeq;
    const requestMutationSeq = mutationSeq;
    const requestPendingImportCount = pendingImportCount;

    inFlight = true;
    inFlightMutationSeq = requestMutationSeq;
    inFlightVisibilityEpoch = visibilityEpoch;
    // Starting an authoritative read consumes any previously queued retry/reveal request
    pendingExplicitRetry = false;
    dirty = false;
    emit();

    let succeeded = false;
    try {
      const rawTree = await readTree();
      if (disposed || token !== lifecycleToken) return;

      // Discard stale response if a newer immediate invalidation arrived while in flight
      if (requestInvalidateSeq < invalidateSeq) {
        dirty = true;
        succeeded = true;
        return;
      }

      committedRevision += 1;
      committedInvalidateSeq = requestInvalidateSeq;
      const nextRevision = committedRevision;
      snapshot = perfMeasureSync('bn:snapshot-build', () =>
        buildBookmarkSnapshot(rawTree, nextRevision),
      );
      phase = 'ready';
      errorMessage = null;
      refreshError = null;
      consecutiveFailures = 0;
      succeeded = true;

      // Only clear invalidations stamped at or before this read started; preserve newer events
      for (const [id, seq] of invalidatedBySeq) {
        if (seq <= requestMutationSeq) {
          invalidatedBySeq.delete(id);
        }
      }

      // If more suppressed import creations arrived during this read and import has ended, flush
      if (pendingImportCount > requestPendingImportCount && !importing) {
        dirty = true;
      }
    } catch {
      if (disposed || token !== lifecycleToken) return;
      consecutiveFailures += 1;
      dirty = true;
      succeeded = false;

      if (snapshot === null) {
        phase = 'error';
        errorMessage = '读取 Chrome 原生书签失败，请检查扩展权限或点击重试。';
      } else {
        refreshError =
          consecutiveFailures >= 2
            ? `书签同步失败（已连续失败 ${consecutiveFailures} 次），当前显示上次已加载书签。`
            : '书签同步失败，当前显示上次已加载书签。';
      }
    } finally {
      if (!disposed && token === lifecycleToken) {
        inFlight = false;
        emit();

        if (pendingExplicitRetry && !isHidden()) {
          // Always honor one queued explicit retry / reveal reconcile even if the in-flight read failed
          pendingExplicitRetry = false;
          clearDebounceTimers();
          void executeRead();
        } else if (succeeded && dirty && !isHidden()) {
          // Coalesce follow-up read only after a SUCCEEDED read; never busy-loop on idle failures
          scheduleRefresh(false);
        }
      }
    }
  }

  function armImportIdleWatchdog() {
    if (importIdleTimer !== null) {
      clearTimeout(importIdleTimer);
    }
    importIdleTimer = setTimeout(() => {
      importIdleTimer = null;
      if (disposed || !importing) return;
      // 5 seconds of silence after last onCreated (or after began with 0 creations):
      // release indefinite suppression and perform a coalesced authoritative read (or defer if hidden).
      importing = false;
      showSlowImportBanner = false;
      clearImportTimers();
      invalidateSeq += 1;
      dirty = true;
      emit();
      if (!isHidden()) {
        scheduleRefresh(false);
      }
    }, importIdleTimeoutMs);
  }

  function handleBookmarkEvent(event: BookmarkChangeEvent) {
    if (disposed) return;
    mutationSeq += 1;

    if (event.type === 'importBegan') {
      const ts = now();
      importing = true;
      importStartedAt = ts;
      lastImportEventAt = ts;
      pendingImportCount = 0;
      showSlowImportBanner = false;
      clearImportTimers();
      armImportIdleWatchdog();
      slowImportTimer = setTimeout(() => {
        slowImportTimer = null;
        if (disposed || !importing || importStartedAt === null) return;
        if (now() - importStartedAt >= slowImportBannerMs) {
          showSlowImportBanner = true;
          emit();
        }
      }, slowImportBannerMs);
      emit();
      return;
    }

    if (event.type === 'importEnded') {
      // Idempotent even if began was missed or ended arrives late/twice
      importing = false;
      showSlowImportBanner = false;
      pendingImportCount = 0;
      importStartedAt = null;
      lastImportEventAt = null;
      clearImportTimers();
      invalidateSeq += 1;
      dirty = true;
      emit();
      scheduleRefresh(false);
      return;
    }

    if (event.type === 'created' && importing) {
      // Suppress expensive per-item refreshes during bulk import without invalidating concurrent deletes/moves
      pendingImportCount += 1;
      lastImportEventAt = now();
      armImportIdleWatchdog();
      return;
    }

    let invalidatedSomething = false;
    if (event.type === 'removed') {
      markRemovedInvalidated(event.id, event.removedLinkIds, event.removedFolderIds);
      invalidatedSomething = true;
    } else if (event.type === 'changed' && typeof event.url === 'string') {
      // Real Chrome includes `url` on title-only updates too; compare against committed rawUrl!
      const previous = snapshot?.byId.get(event.id);
      if (previous?.kind === 'link' && event.url !== previous.rawUrl) {
        invalidatedBySeq.set(event.id, mutationSeq);
        invalidatedSomething = true;
      }
    }

    // All other mutations (removed/changed/moved/childrenReordered, or created outside import) invalidate immediately
    invalidateSeq += 1;
    dirty = true;
    if (invalidatedSomething) {
      emit();
    }
    scheduleRefresh(false);
  }

  function handleHide() {
    if (disposed) return;
    visibilityEpoch += 1;
    clearDebounceTimers();
  }

  function handleReveal() {
    if (disposed || isHidden()) return;

    if (inFlight) {
      // Coalesce redundant burst reveal notifications ONLY within the SAME visibility epoch;
      // if the page went hidden and returned while an older read was in flight, queue a fresh reconcile!
      if (visibilityEpoch === inFlightVisibilityEpoch && !dirty && mutationSeq === inFlightMutationSeq) {
        return;
      }
      dirty = true;
      pendingExplicitRetry = true;
      return;
    }

    // Always perform an authoritative reconcile on reveal even if dirty === false (recovers missed hidden events / failed subscriptions)
    invalidateSeq += 1;
    dirty = true;
    scheduleRefresh(true);
  }

  return {
    start(onStatus) {
      disposed = false;
      lifecycleToken += 1;
      listener = onStatus;

      mutationSeq = 0;
      invalidateSeq = 0;
      committedRevision = 0;
      committedInvalidateSeq = -1;
      inFlight = false;
      inFlightMutationSeq = 0;
      visibilityEpoch = 0;
      inFlightVisibilityEpoch = 0;
      dirty = false;
      pendingExplicitRetry = false;
      importing = false;
      pendingImportCount = 0;
      importStartedAt = null;
      lastImportEventAt = null;
      showSlowImportBanner = false;
      subscriptionFailed = false;
      consecutiveFailures = 0;
      phase = 'loading';
      snapshot = null;
      errorMessage = null;
      refreshError = null;
      invalidatedBySeq.clear();

      let unsubscribeBookmarks: (() => void) | null = null;
      try {
        unsubscribeBookmarks = subscribe({ onEvent: handleBookmarkEvent });
      } catch {
        subscriptionFailed = true;
      }

      const unsubscribeVisibility = addVisibilityListener(handleReveal, handleHide);

      emit();
      // Defer initial read when opened in a background/hidden tab; read immediately when visible
      if (isHidden()) {
        dirty = true;
      } else {
        void executeRead();
      }

      return () => {
        disposed = true;
        lifecycleToken += 1;
        listener = null;
        pendingExplicitRetry = false;
        invalidatedBySeq.clear();
        clearDebounceTimers();
        clearImportTimers();
        unsubscribeBookmarks?.();
        unsubscribeVisibility();
      };
    },

    isSnapshotSettled(snap) {
      return (
        !disposed &&
        snap === snapshot &&
        committedInvalidateSeq === invalidateSeq &&
        !inFlight &&
        !importing &&
        refreshError === null
      );
    },

    retry() {
      if (disposed) return;
      if (snapshot === null) {
        phase = 'loading';
        errorMessage = null;
      }
      refreshError = null;
      invalidateSeq += 1;
      dirty = true;

      if (inFlight) {
        pendingExplicitRetry = true;
        emit();
        return;
      }

      emit();
      scheduleRefresh(true);
    },
  };
}

export type { BookmarkChangeEvent, BookmarkChangeEventType };

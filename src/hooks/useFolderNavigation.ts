import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type RefObject } from 'react';
import {
  decideStartupStep,
  readLastFolderId,
  resolveStartupFolder,
  writeLastFolderId,
  type StartupPhase,
} from '../domain/homeFolder';
import { getFolderChain, resolveActiveFolderId } from '../domain/snapshot';
import type { BookmarkSnapshot, FolderEntry, UserSettings } from '../domain/types';
import {
  decidePrune,
  initialTreeExpansion,
  persistSectionIntent,
  persistTreeIntent,
  pruneUiState,
  readInitialUiState,
  treeExpansionOnActive,
  treeExpansionOnToggle,
  visibleTreeExpansion,
  type InitialUiState,
  type TreeExpansionState,
} from '../domain/uiState';
import type { ThemeHydrationStatus } from '../platform/chrome/settings';
import type { SyncStatus } from '../sync/coordinator';
import { showToast } from '../ui/Toast';
import { hideTooltip } from '../ui/TooltipLayer';

/** Max extra wait for preferences after the first snapshot before resolving the start folder provisionally. */
export const PREFS_STARTUP_WAIT_MS = 150;
export const FOLDER_GONE_MESSAGE = '该目录已被删除或移动，正在刷新';
/** Persisted-state pruning waits this long on a settled snapshot, off the startup path and after sibling-tab bursts. */
export const UI_STATE_PRUNE_DELAY_MS = 1500;

export interface FolderNavigationController {
  readonly activeFolderId: string | null;
  readonly activeFolder: FolderEntry | null;
  readonly expandedTreeIds: ReadonlySet<string>;
  readonly collapsedSections: ReadonlySet<string>;
  readonly headingRef: RefObject<HTMLHeadingElement | null>;
  readonly scrollAreaRef: RefObject<HTMLDivElement | null>;
  /**
   * Explicit user navigation (sidebar, breadcrumb, section title, chip, folder search result).
   * Re-checks liveness first; on success remembers the folder for new tabs and focuses the H1.
   */
  readonly navigateFolder: (folderId: string) => boolean;
  readonly toggleExpand: (folderId: string) => void;
  readonly toggleSection: (sectionKey: string) => void;
  /** Alt+click: sets every given section of the current folder to one state, saved in one write. */
  readonly setSectionsCollapsed: (sectionKeys: readonly string[], collapsed: boolean) => void;
}

/** Sync fields that decide whether a snapshot is authoritative enough to prune persisted state against. */
export interface PruneGate {
  readonly refreshError: string | null;
  readonly isImporting: boolean;
  readonly isRefreshing: boolean;
}

interface Options {
  readonly snapshot: BookmarkSnapshot | null;
  readonly invalidatedIds: ReadonlySet<string>;
  readonly settings: UserSettings;
  readonly prefsHydration: ThemeHydrationStatus;
  readonly liveSyncRef: MutableRefObject<SyncStatus>;
  readonly isFolderLive: (folderId: string) => boolean;
  readonly pruneGate: PruneGate;
  /** Live coordinator check re-run right before a deferred prune executes. */
  readonly isSnapshotSettled: (snap: BookmarkSnapshot) => boolean;
}

const chainIdsOf = (snap: BookmarkSnapshot, folderId: string): string[] =>
  getFolderChain(snap, folderId).map((f) => f.id);

export function useFolderNavigation({
  snapshot,
  invalidatedIds,
  settings,
  prefsHydration,
  liveSyncRef,
  isFolderLive,
  pruneGate,
  isSnapshotSettled,
}: Options): FolderNavigationController {
  const [activeFolderId, setActiveFolderId] = useState<string | null>(null);
  const activeFolderIdRef = useRef<string | null>(null);
  // Persisted UI state is read synchronously before the first render (no default-then-restore flash).
  // The tree state holds this tab's view of explicit intent (other tabs' later changes are not followed).
  const initialUiRef = useRef<InitialUiState | null>(null);
  initialUiRef.current ??= readInitialUiState();
  const [treeState, setTreeState] = useState<TreeExpansionState>(() => initialTreeExpansion(initialUiRef.current!));
  const expandedTreeIds = useMemo(() => visibleTreeExpansion(treeState), [treeState]);
  const [collapsedSections, setCollapsedSections] = useState<ReadonlySet<string>>(
    () => initialUiRef.current!.sectionsCollapsed,
  );
  const [prefsWaitExpired, setPrefsWaitExpired] = useState(false);

  const prevSnapshotRef = useRef<BookmarkSnapshot | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const scrollAreaRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusHeadingRef = useRef(false);
  const startupRef = useRef<{ phase: StartupPhase; userNavigated: boolean; lastFolderId: string | null } | null>(
    null,
  );
  // t0: read the last visited folder synchronously, in parallel with the tree and settings reads
  if (startupRef.current === null) {
    startupRef.current = { phase: 'waiting', userNavigated: false, lastFolderId: readLastFolderId() };
  }

  // `expand` = the active folder changed (startup / fallback): recompute auto-expansion for its chain.
  // Otherwise recompute only if its ancestor path changed (moved), keeping manual collapses of this session.
  const commitActive = useCallback((nextActive: string | null, snap: BookmarkSnapshot, expand: boolean) => {
    activeFolderIdRef.current = nextActive;
    setActiveFolderId(nextActive);
    if (nextActive) {
      const chainIds = chainIdsOf(snap, nextActive);
      setTreeState((prev) => treeExpansionOnActive(prev, chainIds, expand));
    }
  }, []);

  const hasSnapshot = snapshot !== null;
  useEffect(() => {
    if (!hasSnapshot || prefsHydration !== 'pending' || prefsWaitExpired) return;
    if (startupRef.current!.phase !== 'waiting') return;
    const timer = setTimeout(() => setPrefsWaitExpired(true), PREFS_STARTUP_WAIT_MS);
    return () => clearTimeout(timer);
  }, [hasSnapshot, prefsHydration, prefsWaitExpired]);

  const homeMode = settings.homeFolderMode;
  const homeId = settings.homeFolderId;

  useEffect(() => {
    const snap = snapshot;
    if (!snap) return;
    const st = startupRef.current!;
    const homePrefs = { homeFolderMode: homeMode, homeFolderId: homeId };
    const step = decideStartupStep({
      phase: st.phase,
      userNavigated: st.userNavigated,
      prefsStatus: prefsHydration,
      waitExpired: prefsWaitExpired,
    });

    if (step.kind === 'wait') {
      // Keep showing the loading state (no bookmarks-bar flash) until prefs arrive or the bounded wait ends
      return;
    }
    if (step.kind === 'resolve') {
      const res = resolveStartupFolder(snap, step.usePrefs ? homePrefs : null, st.lastFolderId, invalidatedIds);
      st.phase = step.nextPhase;
      prevSnapshotRef.current = snap;
      commitActive(res.folderId, snap, true);
      return;
    }
    if (step.kind === 'reresolve') {
      // Late authoritative preferences (also after the store's fallback timeout): re-resolve once
      st.phase = 'final';
      const res = resolveStartupFolder(snap, homePrefs, st.lastFolderId, invalidatedIds);
      if (res.folderId !== activeFolderIdRef.current) {
        prevSnapshotRef.current = snap;
        commitActive(res.folderId, snap, true);
        return;
      }
    } else {
      st.phase = step.nextPhase;
    }

    const prevSnap = prevSnapshotRef.current;
    if (prevSnap === snap) return;
    prevSnapshotRef.current = snap;

    const prevActive = activeFolderIdRef.current;
    const nextActive = resolveActiveFolderId(snap, prevSnap, prevActive);
    const fellBackAfterDeletion = Boolean(
      prevSnap && prevActive && nextActive && nextActive !== prevActive && !snap.byId.has(prevActive),
    );
    if (fellBackAfterDeletion) {
      // Deletion fallback is not an explicit navigation: never written to bn_last_folder
      pendingFocusHeadingRef.current = true;
      if (scrollAreaRef.current) scrollAreaRef.current.scrollTop = 0;
    }
    commitActive(nextActive, snap, prevSnap === null || nextActive !== prevActive);
  }, [snapshot, invalidatedIds, prefsHydration, prefsWaitExpired, homeMode, homeId, commitActive]);

  const activeFolder = useMemo(() => {
    if (!snapshot || !activeFolderId) return null;
    const entry = snapshot.byId.get(activeFolderId);
    return entry?.kind === 'folder' ? entry : null;
  }, [snapshot, activeFolderId]);

  useEffect(() => {
    document.title = activeFolder ? `${activeFolder.disambiguatedLabel} · Bookmark Native` : 'Bookmark Native';
  }, [activeFolder]);

  // Restore heading focus after explicit navigation or deleted-folder ancestor fallback
  useEffect(() => {
    if (pendingFocusHeadingRef.current && headingRef.current) {
      pendingFocusHeadingRef.current = false;
      headingRef.current.focus({ preventScroll: true });
    }
  }, [activeFolderId, snapshot]);

  const navigateFolder = useCallback(
    (folderId: string) => {
      const snap = liveSyncRef.current.snapshot;
      if (!snap || !isFolderLive(folderId)) {
        showToast(FOLDER_GONE_MESSAGE);
        return false;
      }

      hideTooltip();
      // An explicit choice (even during the bounded startup wait) always wins over startup resolution
      startupRef.current!.userNavigated = true;
      startupRef.current!.phase = 'final';
      writeLastFolderId(folderId);
      if (folderId === activeFolderIdRef.current) {
        headingRef.current?.focus({ preventScroll: true });
      } else {
        pendingFocusHeadingRef.current = true;
        activeFolderIdRef.current = folderId;
        setActiveFolderId(folderId);
      }
      const chainIds = chainIdsOf(snap, folderId);
      setTreeState((prev) => treeExpansionOnActive(prev, chainIds, true));
      if (scrollAreaRef.current) scrollAreaRef.current.scrollTop = 0;
      return true;
    },
    [isFolderLive, liveSyncRef],
  );

  // Explicit toggles decide the result from the rendered state (via a ref, so the persisted write happens
  // once per click, outside the state updater) and save only that result.
  const expandedTreeIdsRef = useRef(expandedTreeIds);
  expandedTreeIdsRef.current = expandedTreeIds;
  const collapsedSectionsRef = useRef(collapsedSections);
  collapsedSectionsRef.current = collapsedSections;

  const toggleExpand = useCallback((folderId: string) => {
    const expand = !expandedTreeIdsRef.current.has(folderId);
    setTreeState((prev) => treeExpansionOnToggle(prev, folderId, expand));
    persistTreeIntent(folderId, expand);
  }, []);

  const setSectionsCollapsed = useCallback((sectionKeys: readonly string[], collapsed: boolean) => {
    setCollapsedSections((prev) => {
      const next = new Set(prev);
      for (const key of sectionKeys) {
        if (collapsed) next.add(key);
        else next.delete(key);
      }
      return next;
    });
    persistSectionIntent(sectionKeys, collapsed);
  }, []);

  const toggleSection = useCallback(
    (sectionKey: string) => setSectionsCollapsed([sectionKey], !collapsedSectionsRef.current.has(sectionKey)),
    [setSectionsCollapsed],
  );

  // Prune persisted entries only against a committed snapshot that is authoritative: no refresh error, no
  // read in flight, not importing, and not the snapshot that was current during an import (the post-import
  // re-read must land first). Deferred so it stays off the startup path and lets sibling-tab bursts settle.
  const { refreshError, isImporting, isRefreshing } = pruneGate;
  const importBlockedSnapRef = useRef<BookmarkSnapshot | null>(null);
  const prunedSnapRef = useRef<BookmarkSnapshot | null>(null);
  useEffect(() => {
    if (!snapshot) return;
    // A committed snapshot never comes back once replaced: drop the import-era one instead of retaining it.
    if (importBlockedSnapRef.current !== null && importBlockedSnapRef.current !== snapshot) importBlockedSnapRef.current = null;
    const decision = decidePrune({
      isImporting,
      refreshError,
      isRefreshing,
      isImportBlockedSnapshot: snapshot === importBlockedSnapRef.current,
      alreadyPruned: snapshot === prunedSnapRef.current,
    });
    if (decision === 'block-import') importBlockedSnapRef.current = snapshot;
    if (decision !== 'schedule') return;
    const timer = setTimeout(() => {
      // Re-check live: the coordinator may already know this snapshot is stale (a move, or an importEnded
      // without importBegan, does not always emit). A later committed snapshot re-schedules.
      if (!isSnapshotSettled(snapshot)) return;
      prunedSnapRef.current = snapshot;
      pruneUiState(snapshot, invalidatedIds);
    }, UI_STATE_PRUNE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [snapshot, invalidatedIds, refreshError, isImporting, isRefreshing, isSnapshotSettled]);

  return {
    activeFolderId,
    activeFolder,
    expandedTreeIds,
    collapsedSections,
    headingRef,
    scrollAreaRef,
    navigateFolder,
    toggleExpand,
    toggleSection,
    setSectionsCollapsed,
  };
}

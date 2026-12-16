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
import type { ThemeHydrationStatus } from '../platform/chrome/settings';
import type { SyncStatus } from '../sync/coordinator';
import { showToast } from '../ui/Toast';
import { hideTooltip } from '../ui/TooltipLayer';

/** Max extra wait for preferences after the first snapshot before resolving the start folder provisionally. */
export const PREFS_STARTUP_WAIT_MS = 150;
export const FOLDER_GONE_MESSAGE = '该目录已被删除或移动，正在刷新';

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
}

interface Options {
  readonly snapshot: BookmarkSnapshot | null;
  readonly invalidatedIds: ReadonlySet<string>;
  readonly settings: UserSettings;
  readonly prefsHydration: ThemeHydrationStatus;
  readonly liveSyncRef: MutableRefObject<SyncStatus>;
  readonly isFolderLive: (folderId: string) => boolean;
}

function addChain(prevSet: ReadonlySet<string>, chain: readonly FolderEntry[]): ReadonlySet<string> {
  let next: Set<string> | null = null;
  for (const anc of chain) {
    if (!prevSet.has(anc.id)) {
      next ??= new Set(prevSet);
      next.add(anc.id);
    }
  }
  return next ?? prevSet;
}

export function useFolderNavigation({
  snapshot,
  invalidatedIds,
  settings,
  prefsHydration,
  liveSyncRef,
  isFolderLive,
}: Options): FolderNavigationController {
  const [activeFolderId, setActiveFolderId] = useState<string | null>(null);
  const activeFolderIdRef = useRef<string | null>(null);
  const [expandedTreeIds, setExpandedTreeIds] = useState<ReadonlySet<string>>(() => new Set());
  const [collapsedSections, setCollapsedSections] = useState<ReadonlySet<string>>(() => new Set());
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

  const commitActive = useCallback((nextActive: string | null, snap: BookmarkSnapshot, expand: boolean) => {
    activeFolderIdRef.current = nextActive;
    setActiveFolderId(nextActive);
    if (expand && nextActive) {
      const chain = getFolderChain(snap, nextActive);
      setExpandedTreeIds((prev) => addChain(prev, chain));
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
      const chain = getFolderChain(snap, folderId);
      setExpandedTreeIds((prev) => addChain(prev, chain));
      if (scrollAreaRef.current) scrollAreaRef.current.scrollTop = 0;
      return true;
    },
    [isFolderLive, liveSyncRef],
  );

  const toggleExpand = useCallback((folderId: string) => {
    setExpandedTreeIds((prev) => {
      const next = new Set(prev);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });
  }, []);

  const toggleSection = useCallback((sectionKey: string) => {
    setCollapsedSections((prev) => {
      const next = new Set(prev);
      if (next.has(sectionKey)) next.delete(sectionKey);
      else next.add(sectionKey);
      return next;
    });
  }, []);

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
  };
}

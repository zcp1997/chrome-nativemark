import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { isFolderLiveIn } from '../domain/homeFolder';
import type { BookmarkSnapshot } from '../domain/types';
import { createSyncCoordinator, type SyncCoordinator, type SyncStatus } from '../sync/coordinator';

const INITIAL_SYNC_STATUS: SyncStatus = {
  phase: 'loading',
  snapshot: null,
  errorMessage: null,
  isRefreshing: false,
  refreshError: null,
  isImporting: false,
  showSlowImportBanner: false,
  lastImportEventAt: null,
  subscriptionFailed: false,
  mutationSeq: 0,
  invalidateSeq: 0,
  invalidatedIds: new Set<string>(),
};

export interface BookmarkSyncController {
  readonly syncStatus: SyncStatus;
  /** Mirrored synchronously BEFORE React state so async navigation checks always see the latest status. */
  readonly liveSyncRef: MutableRefObject<SyncStatus>;
  readonly retry: () => void;
  /** Exists as a folder in the live snapshot and is not invalidated by a pending removal. */
  readonly isFolderLive: (folderId: string) => boolean;
  /** Live coordinator check that `snap` is still authoritative (see SyncCoordinator.isSnapshotSettled). */
  readonly isSnapshotSettled: (snap: BookmarkSnapshot) => boolean;
}

export function useBookmarkSync(): BookmarkSyncController {
  const coordRef = useRef<SyncCoordinator | null>(null);
  if (!coordRef.current) coordRef.current = createSyncCoordinator();

  const [syncStatus, setSyncStatus] = useState<SyncStatus>(INITIAL_SYNC_STATUS);
  const liveSyncRef = useRef<SyncStatus>(INITIAL_SYNC_STATUS);

  useEffect(() => {
    return coordRef.current!.start((status) => {
      liveSyncRef.current = status;
      setSyncStatus(status);
    });
  }, []);

  const retry = useCallback(() => coordRef.current?.retry(), []);

  const isFolderLive = useCallback((folderId: string) => {
    const live = liveSyncRef.current;
    return isFolderLiveIn(live.snapshot, live.invalidatedIds, folderId);
  }, []);

  const isSnapshotSettled = useCallback(
    (snap: BookmarkSnapshot) => coordRef.current?.isSnapshotSettled(snap) ?? false,
    [],
  );

  return { syncStatus, liveSyncRef, retry, isFolderLive, isSnapshotSettled };
}

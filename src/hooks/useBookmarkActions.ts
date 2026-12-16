import { useCallback, type MutableRefObject } from 'react';
import type { LinkEntry } from '../domain/types';
import {
  buildBookmarkManagerUrl,
  navigateBookmark,
  openBookmarkManager,
  type NavigationResult,
} from '../platform/chrome/navigation';
import type { SyncStatus } from '../sync/coordinator';
import type { SearchNavigatePayload } from '../ui/SearchDialog';
import { showToast } from '../ui/Toast';
import { FOLDER_GONE_MESSAGE } from './useFolderNavigation';

export interface BookmarkActions {
  readonly verifyBookmarkLive: (bookmarkId: string, expectedRawUrl: string) => NavigationResult;
  readonly openInternal: (item: LinkEntry, inBackgroundTab: boolean) => Promise<NavigationResult>;
  readonly openFromSearch: (payload: SearchNavigatePayload) => Promise<NavigationResult>;
  readonly copyUrl: (item: LinkEntry) => Promise<void>;
  readonly openFolderInManager: (folderId: string, inBackgroundTab: boolean) => Promise<void>;
}

export function useBookmarkActions(
  liveSyncRef: MutableRefObject<SyncStatus>,
  isFolderLive: (folderId: string) => boolean,
): BookmarkActions {
  const verifyBookmarkLive = useCallback(
    (bookmarkId: string, expectedRawUrl: string): NavigationResult => {
      const live = liveSyncRef.current;
      if (!live.snapshot || live.invalidatedIds.has(bookmarkId)) {
        return { ok: false, reason: '该书签已删除或链接已变更，已取消打开' };
      }
      const entry = live.snapshot.byId.get(bookmarkId);
      if (!entry || entry.kind !== 'link' || !entry.urlInfo.canOpen || entry.rawUrl !== expectedRawUrl) {
        return { ok: false, reason: '该书签已变更或不可打开，已取消导航' };
      }
      return { ok: true };
    },
    [liveSyncRef],
  );

  const openInternal = useCallback(
    async (item: LinkEntry, inBackgroundTab: boolean) => {
      const res = await navigateBookmark(item.urlInfo, inBackgroundTab, {
        verifyBeforeCreate: () => verifyBookmarkLive(item.id, item.rawUrl),
      });
      if (!res.ok) showToast(res.reason);
      return res;
    },
    [verifyBookmarkLive],
  );

  // SearchDialog owns its session-scoped error display (#cmdStatus), so failures are returned, not toasted
  const openFromSearch = useCallback(
    ({ bookmarkId, expectedRawUrl, urlInfo, inBackgroundTab, verifyContext }: SearchNavigatePayload) =>
      navigateBookmark(urlInfo, inBackgroundTab, {
        verifyBeforeCreate: () => {
          const ctx = verifyContext();
          return ctx.ok ? verifyBookmarkLive(bookmarkId, expectedRawUrl) : ctx;
        },
      }),
    [verifyBookmarkLive],
  );

  const copyUrl = useCallback(async (item: LinkEntry) => {
    const info = item.urlInfo;
    if (!info.canCopy) return;
    const textToCopy = info.safeHref ?? item.rawUrl;
    if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
      showToast('当前环境不支持自动复制，请手动复制链接');
      return;
    }
    try {
      await navigator.clipboard.writeText(textToCopy);
      showToast(info.tier === 'file' ? '已复制本地路径，请粘贴至地址栏打开' : `已复制 ${info.hostLabel}`);
    } catch {
      showToast('剪贴板权限被拒绝，复制未成功');
    }
  }, []);

  const openFolderInManager = useCallback(
    async (folderId: string, inBackgroundTab: boolean) => {
      const snap = liveSyncRef.current.snapshot;
      if (!snap || !isFolderLive(folderId)) {
        showToast(FOLDER_GONE_MESSAGE);
        return;
      }
      // Root containers / non-numeric IDs cannot be deep-linked: open the manager root instead
      const url = buildBookmarkManagerUrl(snap, folderId);
      const res = await openBookmarkManager(url, inBackgroundTab, {
        verifyBeforeCreate: () =>
          isFolderLive(folderId) ? { ok: true } : { ok: false, reason: FOLDER_GONE_MESSAGE },
      });
      if (!res.ok) showToast(res.reason);
    },
    [isFolderLive, liveSyncRef],
  );

  return { verifyBookmarkLive, openInternal, openFromSearch, copyUrl, openFolderInManager };
}

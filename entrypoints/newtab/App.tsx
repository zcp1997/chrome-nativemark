import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isFolderLiveIn } from '../../src/domain/homeFolder';
import type { FolderEntry, HomeFolderMode } from '../../src/domain/types';
import { useBookmarkActions } from '../../src/hooks/useBookmarkActions';
import { useBookmarkSync } from '../../src/hooks/useBookmarkSync';
import { FOLDER_GONE_MESSAGE, useFolderNavigation } from '../../src/hooks/useFolderNavigation';
import { useGlobalShortcuts } from '../../src/hooks/useGlobalShortcuts';
import { useSearchIndex } from '../../src/hooks/useSearchIndex';
import { useSettings } from '../../src/hooks/useSettings';
import { FolderView, type FolderActions } from '../../src/ui/FolderView';
import { HelpDialog } from '../../src/ui/HelpDialog';
import { PreferencesMenu } from '../../src/ui/PreferencesMenu';
import { SearchDialog } from '../../src/ui/SearchDialog';
import { Sidebar } from '../../src/ui/Sidebar';
import { showToast, ToastLayer } from '../../src/ui/Toast';
import { Toolbar } from '../../src/ui/Toolbar';
import { hideTooltip, tooltipHandlers, TooltipLayer } from '../../src/ui/TooltipLayer';

const SAVE_FAILED_MESSAGE = '保存失败，请重试';
const HOME_PREFS_UNKNOWN_MESSAGE = '首页设置尚未读取完成，请稍后再试';

function detectIsMac(): boolean {
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  const navWithUa = nav as (Navigator & { userAgentData?: { platform?: string } }) | undefined;
  const plat = navWithUa?.userAgentData?.platform || nav?.platform || '';
  return /Mac|iPhone|iPad/i.test(plat);
}

export function App() {
  const isMac = useMemo(detectIsMac, []);

  const prefs = useSettings();
  const { settings } = prefs;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const prefsHydrationRef = useRef(prefs.prefsHydration);
  prefsHydrationRef.current = prefs.prefsHydration;

  const { syncStatus, liveSyncRef, retry, isFolderLive, isSnapshotSettled } = useBookmarkSync();
  const snapshot = syncStatus.snapshot;

  const nav = useFolderNavigation({
    snapshot,
    invalidatedIds: syncStatus.invalidatedIds,
    settings,
    prefsHydration: prefs.prefsHydration,
    liveSyncRef,
    isFolderLive,
    pruneGate: syncStatus,
    isSnapshotSettled,
  });
  const { activeFolderId, activeFolder } = nav;
  const activeFolderIdRef = useRef(activeFolderId);
  activeFolderIdRef.current = activeFolderId;

  const { searchIndex, phoneticsStatus, prefetchPhonetics, requirePhonetics } = useSearchIndex(snapshot);
  const actions = useBookmarkActions(liveSyncRef, isFolderLive);

  const [menuOpen, setMenuOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchOpenNonce, setSearchOpenNonce] = useState(0);
  const [helpOpen, setHelpOpen] = useState(false);
  const toggleSideBtnRef = useRef<HTMLButtonElement | null>(null);
  const themeBtnRef = useRef<HTMLButtonElement | null>(null);

  // Mark app ready only after React commits the resolved folder view (or a valid 0-root empty state)
  const uiCommitted =
    syncStatus.phase === 'ready' && snapshot !== null && (snapshot.rootIds.length === 0 || activeFolder !== null);
  useEffect(() => {
    if (uiCommitted) {
      document.documentElement.dataset.m1Ready = '1';
      document.documentElement.dataset.appReady = '1';
    } else if (syncStatus.phase === 'error') {
      document.documentElement.dataset.m1Ready = 'error';
      document.documentElement.dataset.appReady = 'error';
    }
  }, [uiCommitted, syncStatus.phase]);

  const { setSidebarCollapsed, setHomeFolder } = prefs;

  const recoverFocusFromSidebar = useCallback(() => {
    toggleSideBtnRef.current?.focus({ preventScroll: true });
  }, []);

  const handleToggleSidebar = useCallback(() => {
    const sidebarEl = document.getElementById('sidebar');
    const focusInsideSidebar = Boolean(sidebarEl && sidebarEl.contains(document.activeElement));
    const nextCollapsed = !settingsRef.current.sidebarCollapsed;
    setSidebarCollapsed(nextCollapsed);
    if (nextCollapsed && focusInsideSidebar) {
      toggleSideBtnRef.current?.focus({ preventScroll: true });
    }
  }, [setSidebarCollapsed]);

  const handleOpenSearch = useCallback(() => {
    hideTooltip();
    setMenuOpen(false);
    requirePhonetics();
    setSearchOpen(true);
    setSearchOpenNonce((n) => n + 1);
  }, [requirePhonetics]);

  const handleOpenHelp = useCallback(() => {
    hideTooltip();
    setMenuOpen(false);
    setHelpOpen(true);
  }, []);

  useGlobalShortcuts({
    onToggleSidebar: handleToggleSidebar,
    onOpenHelp: handleOpenHelp,
    onOpenSearch: handleOpenSearch,
    onEscape: () => {
      if (menuOpen) {
        setMenuOpen(false);
        themeBtnRef.current?.focus({ preventScroll: true });
      } else {
        hideTooltip();
      }
    },
  });

  const reportHomeWrite = useCallback((res: { ok: boolean; stale: boolean }, successMsg: string) => {
    if (res.stale) return;
    showToast(res.ok ? successMsg : SAVE_FAILED_MESSAGE);
  }, []);

  const handleToggleHome = useCallback(
    async (folder: FolderEntry) => {
      const cur = settingsRef.current;
      if (cur.homeFolderMode === 'fixed' && cur.homeFolderId === folder.id) {
        // Keep the pinned ID so switching back to "fixed" reuses it
        const res = await setHomeFolder('last', cur.homeFolderId);
        reportHomeWrite(res, '已取消固定首页，新标签页将打开上次浏览的目录');
        return;
      }
      if (!isFolderLive(folder.id)) {
        showToast(FOLDER_GONE_MESSAGE);
        return;
      }
      const res = await setHomeFolder('fixed', folder.id);
      reportHomeWrite(res, `已将「${folder.disambiguatedLabel}」设为新标签页首页`);
    },
    [setHomeFolder, isFolderLive, reportHomeWrite],
  );

  const handlePinCurrentFolder = useCallback(async () => {
    const id = activeFolderIdRef.current;
    const entry = id ? liveSyncRef.current.snapshot?.byId.get(id) : undefined;
    if (!id || !entry || entry.kind !== 'folder' || !isFolderLive(id)) {
      showToast(FOLDER_GONE_MESSAGE);
      return;
    }
    const res = await setHomeFolder('fixed', id);
    reportHomeWrite(res, `已将「${entry.disambiguatedLabel}」设为新标签页首页`);
  }, [setHomeFolder, isFolderLive, liveSyncRef, reportHomeWrite]);

  const handleSelectHomeMode = useCallback(
    async (mode: HomeFolderMode) => {
      // Defense in depth (the menu also disables the group): never switch modes with an unknown stored ID
      if (prefsHydrationRef.current !== 'ready') {
        showToast(HOME_PREFS_UNKNOWN_MESSAGE);
        return;
      }
      const cur = settingsRef.current;
      if (mode === 'fixed') {
        // Choosing "fixed" without a usable pinned folder pins the current folder
        if (!cur.homeFolderId || !isFolderLive(cur.homeFolderId)) {
          await handlePinCurrentFolder();
          return;
        }
        const res = await setHomeFolder('fixed', cur.homeFolderId);
        if (!res.ok && !res.stale) showToast(SAVE_FAILED_MESSAGE);
        return;
      }
      const res = await setHomeFolder(mode, cur.homeFolderId);
      if (!res.ok && !res.stale) showToast(SAVE_FAILED_MESSAGE);
    },
    [setHomeFolder, isFolderLive, handlePinCurrentFolder],
  );

  const folderActions: FolderActions = useMemo(
    () => ({
      isMac,
      onNavigateFolder: nav.navigateFolder,
      onToggleSection: nav.toggleSection,
      onSetSectionsCollapsed: nav.setSectionsCollapsed,
      onOpenInternal: actions.openInternal,
      onCopyUrl: actions.copyUrl,
      onOpenManager: actions.openFolderInManager,
      onToggleHome: handleToggleHome,
    }),
    [
      isMac,
      nav.navigateFolder,
      nav.toggleSection,
      nav.setSectionsCollapsed,
      actions.openInternal,
      actions.copyUrl,
      actions.openFolderInManager,
      handleToggleHome,
    ],
  );

  const getLiveRevision = useCallback(() => liveSyncRef.current.snapshot?.revision ?? null, [liveSyncRef]);
  const handleCloseSearch = useCallback(() => setSearchOpen(false), []);
  const handleCloseHelp = useCallback(() => setHelpOpen(false), []);

  const prefsKnown = prefs.prefsHydration !== 'pending';
  const fixedEntry =
    settings.homeFolderId && snapshot ? snapshot.byId.get(settings.homeFolderId) : undefined;
  const fixedLive = isFolderLiveIn(snapshot, syncStatus.invalidatedIds, settings.homeFolderId);
  const fixedFolderLabel = fixedLive && fixedEntry?.kind === 'folder' ? fixedEntry.disambiguatedLabel : '';
  const fixedFolderBroken =
    prefsKnown && snapshot !== null && settings.homeFolderMode === 'fixed' && !fixedLive;
  const pinnedHomeId = prefsKnown && settings.homeFolderMode === 'fixed' ? settings.homeFolderId : null;

  const resolvingStartFolder =
    syncStatus.phase === 'ready' && snapshot !== null && snapshot.rootIds.length > 0 && activeFolderId === null;

  return (
    <div className={`shell${settings.sidebarCollapsed ? ' collapsed' : ''}`}>
      {/* Main workspace first in DOM so #trigger is the first page Tab stop */}
      <div className="workspace" id="workspace">
        <Toolbar
          sidebarCollapsed={settings.sidebarCollapsed}
          viewMode={settings.viewMode}
          toggleSideBtnRef={toggleSideBtnRef}
          onOpenSearch={handleOpenSearch}
          onSearchIntent={prefetchPhonetics}
          onToggleSidebar={handleToggleSidebar}
          onSelectView={prefs.selectView}
          preferences={
            <PreferencesMenu
              open={menuOpen}
              onOpenChange={setMenuOpen}
              buttonRef={themeBtnRef}
              settings={settings}
              hydration={prefs.hydration}
              lightBgHydration={prefs.lightBgHydration}
              prefsHydration={prefs.prefsHydration}
              effectiveTone={prefs.effectiveTone}
              fixedFolderLabel={fixedFolderLabel}
              fixedFolderBroken={fixedFolderBroken}
              canPinCurrent={activeFolderId !== null}
              onSelectTheme={prefs.selectTheme}
              onSelectLightBg={prefs.selectLightBg}
              onSelectHomeMode={(mode) => void handleSelectHomeMode(mode)}
              onPinCurrentFolder={() => void handlePinCurrentFolder()}
            />
          }
        />

        <div ref={nav.scrollAreaRef} className="scroll-area" id="scrollArea" onScroll={hideTooltip}>
          <main
            id="main"
            className={settings.viewMode === 'list' ? 'list-mode' : undefined}
            tabIndex={-1}
            {...tooltipHandlers}
          >
            {syncStatus.showSlowImportBanner && (
              <div className="banner" role="status">
                <span>Chrome 正在批量导入书签，导入完成后将自动同步最新目录。</span>
              </div>
            )}

            {syncStatus.subscriptionFailed && (
              <div className="banner is-warn" role="status">
                <span>书签实时变更监听注册失败，书签变动暂不会自动刷新。</span>
                <button type="button" className="banner-btn" onClick={retry}>
                  手动刷新
                </button>
              </div>
            )}

            {syncStatus.refreshError && (
              <div className="banner is-warn" role="alert">
                <span>{syncStatus.refreshError}</span>
                <button type="button" className="banner-btn" onClick={retry}>
                  重试同步
                </button>
              </div>
            )}

            {(syncStatus.phase === 'loading' || resolvingStartFolder) && (
              <div className="empty-box" role="status" aria-live="polite">
                <div className="empty-desc">正在读取 Chrome 原生书签…</div>
              </div>
            )}

            {syncStatus.phase === 'error' && (
              <div className="empty-box" role="alert">
                <div className="empty-title">读取书签失败</div>
                <div className="empty-desc">{syncStatus.errorMessage}</div>
                <button type="button" className="retry-btn" onClick={retry}>
                  重试读取
                </button>
              </div>
            )}

            {syncStatus.phase === 'ready' && snapshot && snapshot.rootIds.length === 0 && (
              <div className="empty-box">
                <div className="empty-title">暂无可访问的 Chrome 书签</div>
                <div className="empty-desc">在 Chrome 中添加书签后，此页面将自动实时同步。</div>
              </div>
            )}

            {syncStatus.phase === 'ready' && snapshot && activeFolderId && (
              <FolderView
                snapshot={snapshot}
                activeFolderId={activeFolderId}
                collapsedSections={nav.collapsedSections}
                invalidatedIds={syncStatus.invalidatedIds}
                showStaleBadge={syncStatus.refreshError !== null}
                pinnedHomeId={pinnedHomeId}
                headingRef={nav.headingRef}
                actions={folderActions}
              />
            )}
          </main>
        </div>
      </div>

      {/* Collapsible sidebar (2nd in DOM, visually left) */}
      <Sidebar
        snapshot={snapshot}
        activeFolderId={activeFolderId}
        expandedIds={nav.expandedTreeIds}
        collapsed={settings.sidebarCollapsed}
        onSelectFolder={nav.navigateFolder}
        onToggleExpand={nav.toggleExpand}
        onRecoverFocusBeforeInert={recoverFocusFromSidebar}
        onOpenHelp={handleOpenHelp}
      />

      <SearchDialog
        open={searchOpen}
        openNonce={searchOpenNonce}
        isMac={isMac}
        snapshot={snapshot}
        searchIndex={searchIndex}
        phoneticsStatus={phoneticsStatus}
        activeFolder={activeFolder}
        invalidatedIds={syncStatus.invalidatedIds}
        bookmarksLoadFailed={syncStatus.phase === 'error'}
        showStaleBadge={syncStatus.refreshError !== null}
        getLiveRevision={getLiveRevision}
        isFolderLive={isFolderLive}
        onClose={handleCloseSearch}
        onNavigate={actions.openFromSearch}
        onNavigateFolder={nav.navigateFolder}
      />

      <HelpDialog open={helpOpen} isMac={isMac} onClose={handleCloseHelp} />
      <TooltipLayer />
      <ToastLayer />
    </div>
  );
}

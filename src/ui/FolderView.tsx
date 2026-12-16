import {
  Fragment,
  memo,
  useMemo,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { getFolderChain, getGroupedFolderView, getLinkPathStr, type FolderSectionProjection } from '../domain/snapshot';
import type { BookmarkSnapshot, FolderEntry, LinkEntry } from '../domain/types';
import { BookmarkCard } from './BookmarkCard';
import { ChevronRightIcon, FolderIcon, FolderTypeIcon, HomeIcon, OpenExternalIcon } from './icons';

export interface FolderActions {
  readonly isMac: boolean;
  readonly onNavigateFolder: (folderId: string) => void;
  readonly onToggleSection: (sectionKey: string) => void;
  /** Alt+click on a section toggle: every section of the current folder takes the clicked target state. */
  readonly onSetSectionsCollapsed: (sectionKeys: readonly string[], collapsed: boolean) => void;
  readonly onOpenInternal: (item: LinkEntry, inBackgroundTab: boolean) => void;
  readonly onCopyUrl: (item: LinkEntry) => void;
  readonly onOpenManager: (folderId: string, inBackgroundTab: boolean) => void;
  readonly onToggleHome: (folder: FolderEntry) => void;
}

export interface FolderViewProps {
  readonly snapshot: BookmarkSnapshot;
  readonly activeFolderId: string;
  readonly collapsedSections: ReadonlySet<string>;
  readonly invalidatedIds: ReadonlySet<string>;
  readonly showStaleBadge: boolean;
  /** Pinned home folder ID when homeFolderMode === 'fixed', otherwise null. */
  readonly pinnedHomeId: string | null;
  readonly headingRef: RefObject<HTMLHeadingElement | null>;
  readonly actions: FolderActions;
}

function managerLabel(folder: FolderEntry): string {
  return folder.unmodifiable === 'managed' ? '在书签管理器中查看' : '在书签管理器中打开';
}

function ManagerButton({
  folder,
  className,
  isMac,
  onOpenManager,
}: {
  readonly folder: FolderEntry;
  readonly className: string;
  readonly isMac: boolean;
  readonly onOpenManager: (folderId: string, inBackgroundTab: boolean) => void;
}) {
  const label = managerLabel(folder);
  return (
    <button
      type="button"
      className={className}
      data-manager-folder-id={folder.id}
      aria-label={`${label}：${folder.disambiguatedLabel}`}
      title={label}
      onClick={(ev: MouseEvent<HTMLButtonElement>) => onOpenManager(folder.id, isMac ? ev.metaKey : ev.ctrlKey)}
      onMouseDown={(ev) => {
        if (ev.button === 1) ev.preventDefault();
      }}
      onAuxClick={(ev) => {
        if (ev.button !== 1) return;
        ev.preventDefault();
        onOpenManager(folder.id, true);
      }}
    >
      <OpenExternalIcon />
    </button>
  );
}

/** The current folder's H1 shared by all three render branches, with its folder-level actions. */
function FolderHeading({
  folder,
  headingRef,
  isHome,
  actions,
  headOnly = false,
  trailing,
}: {
  readonly folder: FolderEntry;
  readonly headingRef: RefObject<HTMLHeadingElement | null>;
  readonly isHome: boolean;
  readonly actions: FolderActions;
  readonly headOnly?: boolean;
  readonly trailing?: ReactNode;
}) {
  return (
    <div className={headOnly ? 'sec-head sec-head-only' : 'sec-head'}>
      <h1 ref={headingRef} className="sec-title" tabIndex={-1}>
        <FolderTypeIcon folderType={folder.folderType} />
        <span className="clip">{folder.disambiguatedLabel}</span>
      </h1>
      <div className="head-actions">
        <button
          type="button"
          id="setHomeBtn"
          className="head-action-btn"
          aria-pressed={isHome}
          aria-label={isHome ? `已设为新标签页首页（点击取消）：${folder.disambiguatedLabel}` : `设为新标签页首页：${folder.disambiguatedLabel}`}
          title={isHome ? '已设为首页（点击取消）' : '设为首页'}
          onClick={() => actions.onToggleHome(folder)}
        >
          <HomeIcon />
        </button>
        <ManagerButton
          folder={folder}
          className="head-action-btn"
          isMac={actions.isMac}
          onOpenManager={actions.onOpenManager}
        />
      </div>
      <span className="hair" />
      {trailing}
    </div>
  );
}

/** Plain click toggles one section; Alt+click applies the clicked target state to every section of the folder. */
function toggleSectionClick(
  ev: MouseEvent<HTMLButtonElement>,
  key: string,
  collapsed: boolean,
  allSectionKeys: readonly string[],
  actions: FolderActions,
) {
  if (ev.altKey) actions.onSetSectionsCollapsed(allSectionKeys, !collapsed);
  else actions.onToggleSection(key);
}

function LinkGrid({
  snapshot,
  links,
  invalidatedIds,
  showStaleBadge,
  eagerCount,
  actions,
}: {
  readonly snapshot: BookmarkSnapshot;
  readonly links: readonly LinkEntry[];
  readonly invalidatedIds: ReadonlySet<string>;
  readonly showStaleBadge: boolean;
  readonly eagerCount: number;
  readonly actions: FolderActions;
}) {
  return (
    <div className="grid">
      {links.map((item, idx) => (
        <BookmarkCard
          key={item.id}
          item={item}
          fallbackPath={item.isUntitled ? getLinkPathStr(snapshot, item) : ''}
          stale={invalidatedIds.has(item.id)}
          showStaleBadge={showStaleBadge}
          eagerIcon={idx < eagerCount}
          isMac={actions.isMac}
          onInternalNavigate={actions.onOpenInternal}
          onCopyUrl={actions.onCopyUrl}
        />
      ))}
    </div>
  );
}

const ChildSection = memo(function ChildSection({
  snapshot,
  parentId,
  section,
  collapsed,
  allSectionKeys,
  invalidatedIds,
  showStaleBadge,
  actions,
}: {
  readonly snapshot: BookmarkSnapshot;
  readonly parentId: string;
  readonly section: FolderSectionProjection;
  readonly collapsed: boolean;
  readonly allSectionKeys: readonly string[];
  readonly invalidatedIds: ReadonlySet<string>;
  readonly showStaleBadge: boolean;
  readonly actions: FolderActions;
}) {
  const { folder, directLinks, subFolders } = section;
  const secKey = `folder:${parentId}:${folder.id}`;
  return (
    <section>
      <div className="sec-head">
        <h2 className="sec-title">
          <FolderTypeIcon folderType={folder.folderType} />
          <button
            type="button"
            className="sec-link"
            aria-label={`进入目录 ${folder.disambiguatedLabel}`}
            onClick={() => actions.onNavigateFolder(folder.id)}
          >
            <span className="clip">{folder.displayTitle}</span>
            <ChevronRightIcon />
          </button>
          {directLinks.length > 0 && (
            <span className="count-badge" title={`直属书签 ${directLinks.length} 个`} aria-hidden="true">
              {directLinks.length}
            </span>
          )}
        </h2>
        <ManagerButton
          folder={folder}
          className="sec-manager"
          isMac={actions.isMac}
          onOpenManager={actions.onOpenManager}
        />
        <span className="hair" />
        <button
          type="button"
          className="sec-toggle"
          aria-expanded={!collapsed}
          aria-label={`${collapsed ? '展开' : '折叠'} ${folder.disambiguatedLabel}`}
          onClick={(ev) => toggleSectionClick(ev, secKey, collapsed, allSectionKeys, actions)}
        >
          <ChevronRightIcon />
        </button>
      </div>

      {!collapsed && (
        <>
          {subFolders.length > 0 && (
            <div className="sub-strip">
              {subFolders.map((sf) => {
                const total = sf.linkEnd - sf.linkStart;
                return (
                  <button
                    key={sf.id}
                    type="button"
                    className="sub-chip"
                    data-folder-id={sf.id}
                    aria-label={`${sf.disambiguatedLabel}，共含书签 ${total} 个`}
                    onClick={() => actions.onNavigateFolder(sf.id)}
                  >
                    <FolderIcon />
                    <span className="clip">{sf.displayTitle}</span>
                    <span className="count-badge" title={`共含书签 ${total} 个`} aria-hidden="true">
                      {total}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {directLinks.length > 0 ? (
            <LinkGrid
              snapshot={snapshot}
              links={directLinks}
              invalidatedIds={invalidatedIds}
              showStaleBadge={showStaleBadge}
              eagerCount={0}
              actions={actions}
            />
          ) : (
            subFolders.length === 0 && (
              <div className="empty-box">
                <div className="empty-desc">该目录暂无书签</div>
              </div>
            )
          )}
        </>
      )}
    </section>
  );
});

export function FolderView({
  snapshot,
  activeFolderId,
  collapsedSections,
  invalidatedIds,
  showStaleBadge,
  pinnedHomeId,
  headingRef,
  actions,
}: FolderViewProps) {
  const breadcrumbChain = useMemo(() => getFolderChain(snapshot, activeFolderId), [snapshot, activeFolderId]);
  const groupedView = useMemo(() => getGroupedFolderView(snapshot, activeFolderId), [snapshot, activeFolderId]);
  // Every collapsible section of the current folder, for Alt+click (stable per view so sections stay memoized)
  const allSectionKeys = useMemo(() => {
    if (!groupedView) return [];
    const id = groupedView.folder.id;
    const keys = groupedView.directLinks.length > 0 ? [`direct:${id}`] : [];
    for (const section of groupedView.childSections) keys.push(`folder:${id}:${section.folder.id}`);
    return keys;
  }, [groupedView]);

  if (!groupedView) {
    return (
      <div className="empty-box">
        <div className="empty-title">暂无可访问的 Chrome 书签</div>
        <div className="empty-desc">在 Chrome 中添加书签后，此页面将自动实时同步。</div>
      </div>
    );
  }

  const current = groupedView.folder;
  const isHome = pinnedHomeId === current.id;
  const directKey = `direct:${current.id}`;
  const directCollapsed = collapsedSections.has(directKey);

  return (
    <>
      {breadcrumbChain.length > 1 && (
        <nav className="breadcrumb" aria-label="面包屑导航">
          {breadcrumbChain.map((node, idx) => (
            <Fragment key={node.id}>
              {idx > 0 && <ChevronRightIcon />}
              {idx === breadcrumbChain.length - 1 ? (
                <span className="current clip">{node.disambiguatedLabel}</span>
              ) : (
                <button type="button" className="clip" onClick={() => actions.onNavigateFolder(node.id)}>
                  {node.disambiguatedLabel}
                </button>
              )}
            </Fragment>
          ))}
        </nav>
      )}

      {groupedView.directLinks.length === 0 && groupedView.childSections.length === 0 ? (
        <section>
          <FolderHeading folder={current} headingRef={headingRef} isHome={isHome} actions={actions} />
          <div className="empty-box">
            <div className="empty-title">该目录暂无书签</div>
            <div className="empty-desc">在 Chrome 中向该目录添加书签后，这里将自动实时同步。</div>
          </div>
        </section>
      ) : (
        <>
          {/* The current folder always keeps its own H1 (even when it only contains folders) */}
          {groupedView.directLinks.length > 0 ? (
            <section>
              <FolderHeading
                folder={current}
                headingRef={headingRef}
                isHome={isHome}
                actions={actions}
                trailing={
                  <button
                    type="button"
                    className="sec-toggle"
                    aria-expanded={!directCollapsed}
                    aria-label={`${directCollapsed ? '展开' : '折叠'} ${current.disambiguatedLabel}`}
                    onClick={(ev) => toggleSectionClick(ev, directKey, directCollapsed, allSectionKeys, actions)}
                  >
                    <ChevronRightIcon />
                  </button>
                }
              />
              {!directCollapsed && (
                <LinkGrid
                  snapshot={snapshot}
                  links={groupedView.directLinks}
                  invalidatedIds={invalidatedIds}
                  showStaleBadge={showStaleBadge}
                  eagerCount={12}
                  actions={actions}
                />
              )}
            </section>
          ) : (
            <FolderHeading folder={current} headingRef={headingRef} isHome={isHome} actions={actions} headOnly />
          )}

          {groupedView.childSections.map((section) => (
            <ChildSection
              key={section.folder.id}
              snapshot={snapshot}
              parentId={current.id}
              section={section}
              collapsed={collapsedSections.has(`folder:${current.id}:${section.folder.id}`)}
              allSectionKeys={allSectionKeys}
              invalidatedIds={invalidatedIds}
              showStaleBadge={showStaleBadge}
              actions={actions}
            />
          ))}
        </>
      )}
    </>
  );
}

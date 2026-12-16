import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import type { BookmarkSnapshot, FolderEntry } from '../domain/types';
import {
  BrandBookmarkIcon,
  ChevronRightIcon,
  FolderTypeIcon,
  KeyboardIcon,
} from './icons';

export interface SidebarProps {
  readonly snapshot: BookmarkSnapshot | null;
  readonly activeFolderId: string | null;
  readonly expandedIds: ReadonlySet<string>;
  readonly collapsed: boolean;
  readonly onSelectFolder: (folderId: string) => void;
  readonly onToggleExpand: (folderId: string) => void;
  readonly onOpenHelp: () => void;
  readonly onRecoverFocusBeforeInert?: () => void;
}

interface FlatTreeRow {
  readonly folder: FolderEntry;
  readonly depth: number;
  readonly hasSubs: boolean;
  readonly isOpen: boolean;
}

function getSubFolderIds(snapshot: BookmarkSnapshot, folder: FolderEntry): string[] {
  const out: string[] = [];
  for (const childId of folder.childIds) {
    const child = snapshot.byId.get(childId);
    if (child?.kind === 'folder') out.push(child.id);
  }
  return out;
}

/**
 * Flattens visible expanded folders under a root using an explicit stack (zero recursion),
 * guaranteeing arbitrary depth trees never overflow the call stack.
 */
function flattenRootBranch(
  snapshot: BookmarkSnapshot,
  rootId: string,
  expandedIds: ReadonlySet<string>,
): FlatTreeRow[] {
  const rows: FlatTreeRow[] = [];
  const stack: Array<{ id: string; depth: number }> = [{ id: rootId, depth: 0 }];
  const visited = new Set<string>();

  while (stack.length > 0) {
    const { id, depth } = stack.pop()!;
    if (visited.has(id)) continue;
    visited.add(id);

    const entry = snapshot.byId.get(id);
    if (!entry || entry.kind !== 'folder') continue;

    const subIds = getSubFolderIds(snapshot, entry);
    const hasSubs = subIds.length > 0;
    const isOpen = hasSubs && expandedIds.has(entry.id);

    rows.push({ folder: entry, depth, hasSubs, isOpen });

    if (isOpen) {
      for (let i = subIds.length - 1; i >= 0; i--) {
        const subId = subIds[i];
        if (subId) {
          stack.push({ id: subId, depth: depth + 1 });
        }
      }
    }
  }

  return rows;
}

interface RootTreeListProps {
  readonly snapshot: BookmarkSnapshot;
  readonly rootId: string;
  readonly activeFolderId: string | null;
  readonly expandedIds: ReadonlySet<string>;
  readonly onSelectFolder: (folderId: string) => void;
  readonly onToggleExpand: (folderId: string) => void;
}

const RootTreeList = memo(function RootTreeList({
  snapshot,
  rootId,
  activeFolderId,
  expandedIds,
  onSelectFolder,
  onToggleExpand,
}: RootTreeListProps) {
  const rows = useMemo(() => flattenRootBranch(snapshot, rootId, expandedIds), [snapshot, rootId, expandedIds]);

  return (
    <ul className="tree-list">
      {rows.map(({ folder, depth, hasSubs, isOpen }) => {
        const isActive = activeFolderId === folder.id;
        // Cap visual indentation at 6 levels so deep folder names remain readable inside 232px sidebar
        const indentPx = Math.min(depth, 6) * 14;

        return (
          <li
            key={folder.id}
            data-depth={depth}
            className={depth > 0 ? 'tree-child-item' : undefined}
            style={depth > 0 ? { paddingLeft: `${indentPx}px` } : undefined}
          >
            <div className={`tree-row${isActive ? ' active' : ''}${depth > 0 ? ' is-nested' : ''}`}>
              <button
                type="button"
                className="folder-btn"
                aria-label={folder.disambiguatedLabel}
                aria-current={isActive ? 'page' : undefined}
                onClick={() => onSelectFolder(folder.id)}
              >
                <FolderTypeIcon folderType={folder.folderType} />
                <span className="clip">{folder.displayTitle}</span>
                {folder.originTag && <span className="origin-tag">{folder.originTag}</span>}
              </button>

              {hasSubs && (
                <button
                  type="button"
                  id={`disc-${folder.id}`}
                  className="disclose-btn"
                  aria-expanded={isOpen}
                  aria-label={`${isOpen ? '折叠' : '展开'} ${folder.disambiguatedLabel}`}
                  onClick={() => onToggleExpand(folder.id)}
                >
                  <ChevronRightIcon />
                </button>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
});

export const Sidebar = memo(function Sidebar({
  snapshot,
  activeFolderId,
  expandedIds,
  collapsed,
  onSelectFolder,
  onToggleExpand,
  onOpenHelp,
  onRecoverFocusBeforeInert,
}: SidebarProps) {
  const asideRef = useRef<HTMLElement | null>(null);

  // Sync DOM inert property reliably; recover focus BEFORE inert drops activeElement to body
  // (covers both local `[` / button toggle AND cross-tab chrome.storage.onChanged collapse)
  useLayoutEffect(() => {
    const el = asideRef.current;
    if (!el) return;
    if (collapsed && el.contains(document.activeElement)) {
      onRecoverFocusBeforeInert?.();
    }
    el.inert = collapsed;
  }, [collapsed, onRecoverFocusBeforeInert]);

  // Bring the active row into view when the active folder changes or the sidebar is re-expanded
  // (plain snapshot refreshes keep the user's scroll position)
  useEffect(() => {
    if (collapsed || !activeFolderId) return;
    const row = asideRef.current?.querySelector<HTMLElement>('.tree-row.active');
    const box = row?.closest<HTMLElement>('.nav-scroll');
    if (!row || !box) return;
    // Scroll the tree container by hand ("nearest"): Element.scrollIntoView also moves Chrome's sequential
    // focus navigation starting point into the sidebar, so the first Tab into the page would skip #trigger.
    const r = row.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    if (r.top < b.top) box.scrollTop -= b.top - r.top;
    else if (r.bottom > b.bottom) box.scrollTop += Math.min(r.bottom - b.bottom, r.top - b.top);
  }, [activeFolderId, collapsed]);

  return (
    <aside ref={asideRef} id="sidebar" className="sidebar" aria-label="书签目录侧栏">
      <div className="brand">
        <BrandBookmarkIcon />
        <span>Bookmark Native</span>
      </div>

      <nav className="nav-scroll" aria-label="书签目录">
        {snapshot && snapshot.rootIds.length > 0 ? (
          snapshot.rootIds.map((rootId, idx) => (
            <Fragment key={rootId}>
              {idx > 0 && <hr className="root-divider" />}
              <RootTreeList
                snapshot={snapshot}
                rootId={rootId}
                activeFolderId={activeFolderId}
                expandedIds={expandedIds}
                onSelectFolder={onSelectFolder}
                onToggleExpand={onToggleExpand}
              />
            </Fragment>
          ))
        ) : (
          <div className="nav-empty">暂无书签目录</div>
        )}
      </nav>

      <div className="sidebar-foot">
        <button type="button" className="foot-btn" onClick={onOpenHelp}>
          <KeyboardIcon />
          <span>快捷键与说明</span>
          <kbd>?</kbd>
        </button>
      </div>
    </aside>
  );
});

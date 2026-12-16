import type { ReactNode, RefObject } from 'react';
import type { ViewMode } from '../domain/types';
import { GridIcon, ListIcon, SearchIcon, SidebarIcon } from './icons';

export interface ToolbarProps {
  readonly sidebarCollapsed: boolean;
  readonly viewMode: ViewMode;
  readonly toggleSideBtnRef: RefObject<HTMLButtonElement | null>;
  readonly onOpenSearch: () => void;
  /** Pointer / focus intent on the search trigger: prefetch pinyin before the dialog opens. */
  readonly onSearchIntent: () => void;
  readonly onToggleSidebar: () => void;
  readonly onSelectView: (mode: ViewMode) => void;
  readonly preferences: ReactNode;
}

export function Toolbar({
  sidebarCollapsed,
  viewMode,
  toggleSideBtnRef,
  onOpenSearch,
  onSearchIntent,
  onToggleSidebar,
  onSelectView,
  preferences,
}: ToolbarProps) {
  return (
    <header className="topbar">
      <div className="toolbar">
        <button
          id="trigger"
          type="button"
          aria-label="搜索书签（按 / 打开）"
          onClick={onOpenSearch}
          onPointerEnter={onSearchIntent}
          onFocus={onSearchIntent}
        >
          <SearchIcon />
          <span className="clip">搜索书签、目录、拼音、缩写、域名…</span>
          <kbd>/</kbd>
        </button>

        <button
          ref={toggleSideBtnRef}
          id="toggleSide"
          className="icon-btn"
          type="button"
          aria-controls="sidebar"
          aria-expanded={!sidebarCollapsed}
          aria-label={sidebarCollapsed ? '展开侧栏' : '收起侧栏'}
          title={sidebarCollapsed ? '展开侧栏 ([)' : '收起侧栏 ([)'}
          onClick={onToggleSidebar}
        >
          <SidebarIcon />
        </button>
        <span className="toolbar-sep" aria-hidden="true" />

        <div className="toolbar-right">
          <div className="view-switch" role="group" aria-label="视图切换">
            <button
              id="viewGrid"
              className="icon-btn"
              type="button"
              aria-label="宽松网格视图"
              title="宽松网格视图"
              aria-pressed={viewMode === 'grid'}
              onClick={() => onSelectView('grid')}
            >
              <GridIcon />
            </button>
            <button
              id="viewList"
              className="icon-btn"
              type="button"
              aria-label="紧凑列表视图"
              title="紧凑列表视图"
              aria-pressed={viewMode === 'list'}
              onClick={() => onSelectView('list')}
            >
              <ListIcon />
            </button>
          </div>
          {preferences}
        </div>
      </div>
    </header>
  );
}

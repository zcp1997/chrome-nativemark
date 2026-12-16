import { Fragment, type MouseEvent } from 'react';
import { folderKey, linkKey, optionDomId, type SearchOptionKey } from '../search/compose';
import type { FolderResult, SearchResultItem } from '../search/engine';
import type { GraphemeRange } from '../search/normalize';
import { Favicon } from './Favicon';
import { FolderTypeIcon } from './icons';

/**
 * Presentational search results (v0.3.0 M2 split from SearchDialog, pure move): folder / bookmark groups,
 * options, highlight, empty state and load-more. Selection, activation and session logic stay in SearchDialog.
 */
export interface OptionHandlers {
  readonly onMouseDown: (ev: MouseEvent<HTMLDivElement>) => void;
  readonly onClick: (ev: MouseEvent<HTMLDivElement>, key: SearchOptionKey) => void;
  readonly onAuxClick: (ev: MouseEvent<HTMLDivElement>, key: SearchOptionKey) => void;
  /** Click / middle-click on a disabled option only cancels a pending Enter. */
  readonly onDisabledActivate: () => void;
}

export function HighlightedText({
  text,
  ranges,
}: {
  readonly text: string;
  readonly ranges: readonly GraphemeRange[];
}) {
  if (!text || ranges.length === 0) return <>{text}</>;

  const nodes: Array<{ key: string; content: string; mark: boolean }> = [];
  let cursor = 0;

  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i]!;
    const start = Math.max(cursor, Math.min(text.length, r.start));
    const end = Math.max(start, Math.min(text.length, r.end));
    if (start > cursor) {
      nodes.push({ key: `t-${i}-${cursor}`, content: text.slice(cursor, start), mark: false });
    }
    if (end > start) {
      nodes.push({ key: `m-${i}-${start}`, content: text.slice(start, end), mark: true });
    }
    cursor = Math.max(cursor, end);
  }
  if (cursor < text.length) {
    nodes.push({ key: `t-end-${cursor}`, content: text.slice(cursor), mark: false });
  }

  return (
    <>
      {nodes.map((n) =>
        n.mark ? <mark key={n.key}>{n.content}</mark> : <Fragment key={n.key}>{n.content}</Fragment>,
      )}
    </>
  );
}

function LinkOption({
  item,
  selectedKey,
  invalidatedIds,
  showStaleBadge,
  handlers,
}: {
  readonly item: SearchResultItem;
  readonly selectedKey: SearchOptionKey | null;
  readonly invalidatedIds: ReadonlySet<string>;
  readonly showStaleBadge: boolean;
  readonly handlers: OptionHandlers;
}) {
  const info = item.link.urlInfo;
  const key = linkKey(item.link.id);
  const stale = invalidatedIds.has(item.link.id);
  const showStaleVisual = stale && showStaleBadge;
  const functionallyDisabled = !info.canOpen || stale;
  const visuallyDisabled = !info.canOpen || showStaleVisual;
  const selected = !functionallyDisabled && selectedKey === key;

  // Untitled bookmarks show hostLabel on line 1 and safePath on line 2 (host / port never duplicated)
  const primaryRanges = item.link.isUntitled ? item.hostRanges : item.titleRanges;
  const secondaryHostText = item.link.isUntitled ? info.safePath : info.hostLabel;
  const secondaryHostRanges = item.link.isUntitled ? [] : item.hostRanges;

  return (
    <div
      id={optionDomId(key)}
      role="option"
      className={`opt${visuallyDisabled ? ' is-visually-disabled' : ''}`}
      aria-selected={selected}
      aria-disabled={functionallyDisabled ? 'true' : undefined}
      data-search-id={item.link.id}
      data-stale={stale ? '1' : undefined}
      onMouseDown={handlers.onMouseDown}
      onClick={(ev) => {
        if (functionallyDisabled) handlers.onDisabledActivate();
        else handlers.onClick(ev, key);
      }}
      onAuxClick={(ev) => {
        if (ev.button === 1) ev.preventDefault();
        if (functionallyDisabled) handlers.onDisabledActivate();
        else handlers.onAuxClick(ev, key);
      }}
    >
      <Favicon title={item.link.title} urlInfo={info} eager />
      <div className="opt-copy">
        <div className="opt-title clip">
          <HighlightedText text={item.link.displayTitle} ranges={primaryRanges} />
        </div>
        <div className="opt-sub">
          {secondaryHostText && (
            <span className="clip">
              <HighlightedText text={secondaryHostText} ranges={secondaryHostRanges} />
            </span>
          )}
          {item.pathStr && (
            <span className="opt-path clip">
              <HighlightedText text={item.pathStr} ranges={item.pathRanges} />
            </span>
          )}
          {item.link.isUntitled && <span className="badge">无标题</span>}
          {showStaleVisual ? (
            <span className="badge warn">已变更</span>
          ) : (
            <>
              {info.tier === 'internal-allow' && <span className="badge">内部页</span>}
              {info.tier === 'file' && <span className="badge">本地</span>}
              {info.tier === 'blocked' && <span className="badge warn">已禁用</span>}
            </>
          )}
          {item.matchedByAlias && <span className="opt-reason">别名</span>}
          {item.matchedByFuzzy && <span className="opt-reason">近似</span>}
        </div>
      </div>
    </div>
  );
}

export interface SearchResultsProps {
  readonly folderResults: readonly FolderResult[];
  readonly visibleResults: readonly SearchResultItem[];
  readonly selectedKey: SearchOptionKey | null;
  readonly invalidatedIds: ReadonlySet<string>;
  readonly showStaleBadge: boolean;
  readonly handlers: OptionHandlers;
  readonly hasAnyResult: boolean;
  /** No index yet: still reading bookmarks, or the first read failed (search cannot run at all). */
  readonly bookmarksState: 'ready' | 'loading' | 'failed';
  readonly query: string;
  readonly remainingCount: number;
  readonly onLoadMore: () => void;
}

export function SearchResults({
  folderResults,
  visibleResults,
  selectedKey,
  invalidatedIds,
  showStaleBadge,
  handlers,
  hasAnyResult,
  bookmarksState,
  query,
  remainingCount,
  onLoadMore,
}: SearchResultsProps) {
  return (
    <>
      <div id="results" role="listbox" aria-label="搜索结果" hidden={!hasAnyResult}>
        {folderResults.length > 0 && (
          <div role="group" aria-label="目录" className="opt-group" id="folderResults">
            <div className="opt-group-label" aria-hidden="true">
              目录
            </div>
            {folderResults.map((fr) => {
              const key = folderKey(fr.folder.id);
              return (
                <div
                  key={fr.folder.id}
                  id={optionDomId(key)}
                  role="option"
                  className="opt opt-folder"
                  aria-selected={selectedKey === key}
                  data-search-folder-id={fr.folder.id}
                  onMouseDown={handlers.onMouseDown}
                  onClick={(ev) => handlers.onClick(ev, key)}
                  onAuxClick={(ev) => handlers.onAuxClick(ev, key)}
                >
                  <span className="fav is-folder" aria-hidden="true">
                    <FolderTypeIcon folderType={fr.folder.folderType} />
                  </span>
                  <div className="opt-copy">
                    <div className="opt-title clip">
                      <HighlightedText text={fr.folder.disambiguatedLabel} ranges={fr.labelRanges} />
                    </div>
                    <div className="opt-sub">
                      {fr.pathStr && <span className="opt-path clip">{fr.pathStr}</span>}
                      <span className="opt-reason">目录</span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {visibleResults.length > 0 && (
          <div role="group" aria-label="书签" className="opt-group">
            {folderResults.length > 0 && (
              <div className="opt-group-label" aria-hidden="true">
                书签
              </div>
            )}
            {visibleResults.map((item) => (
              <LinkOption
                key={item.link.id}
                item={item}
                selectedKey={selectedKey}
                invalidatedIds={invalidatedIds}
                showStaleBadge={showStaleBadge}
                handlers={handlers}
              />
            ))}
          </div>
        )}
      </div>

      {!hasAnyResult && (
        <div className="cmd-empty">
          {bookmarksState === 'failed'
            ? '读取书签失败，无法搜索。请关闭搜索后点击页面上的「重试读取」。'
            : bookmarksState === 'loading'
              ? '正在读取书签…'
              : query.trim()
                ? '没有找到匹配的书签，试试换个关键词、拼音首字母或切换为「全部书签」。'
                : '当前范围内暂无书签。'}
        </div>
      )}

      {remainingCount > 0 && (
        <div className="load-more-wrap">
          <button id="loadMoreBtn" type="button" className="load-more-btn" onClick={onLoadMore}>
            加载更多结果（剩余 {remainingCount} 条）
          </button>
        </div>
      )}
    </>
  );
}

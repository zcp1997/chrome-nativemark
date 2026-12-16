import { memo, type MouseEvent } from 'react';
import type { LinkEntry } from '../domain/types';
import { Favicon } from './Favicon';
import { CopyIcon } from './icons';

export interface BookmarkCardProps {
  readonly item: LinkEntry;
  readonly fallbackPath?: string;
  /** True as soon as onRemoved/URL-changed fires (immediately suspends href/nav/copy for safety) */
  readonly stale?: boolean;
  /** True only when sync refresh actually failed so normal 90ms delete debounce never flashes a red badge */
  readonly showStaleBadge?: boolean;
  readonly eagerIcon?: boolean;
  readonly isMac: boolean;
  readonly onInternalNavigate: (
    item: LinkEntry,
    inBackgroundTab: boolean,
  ) => void;
  readonly onCopyUrl: (item: LinkEntry) => void;
}

const STALE_REASON = '该书签已删除或链接已变更，同步恢复后更新';

// Shallow-compared memo: callers pass stable callbacks, so hover / toast / unrelated state never re-render cards
export const BookmarkCard = memo(function BookmarkCard({
  item,
  fallbackPath = '',
  stale = false,
  showStaleBadge = false,
  eagerIcon = false,
  isMac,
  onInternalNavigate,
  onCopyUrl,
}: BookmarkCardProps) {
  const info = item.urlInfo;
  const secondaryText = item.isUntitled ? info.safePath || fallbackPath : info.hostLabel;
  const showStaleVisual = stale && showStaleBadge;
  const effectiveReason = showStaleVisual ? STALE_REASON : info.reason;
  const tooltipText = effectiveReason ? `${item.displayTitle} · ${effectiveReason}` : item.displayTitle;

  const handleInternalClick = (ev: MouseEvent<HTMLButtonElement>) => {
    const inBackground = isMac ? ev.metaKey : ev.ctrlKey;
    onInternalNavigate(item, inBackground);
  };

  const handleInternalMouseDown = (ev: MouseEvent<HTMLButtonElement>) => {
    if (ev.button === 1) {
      // Prevent Windows/Linux Chrome middle-click autoscroll icon before auxclick fires
      ev.preventDefault();
    }
  };

  const handleInternalAuxClick = (ev: MouseEvent<HTMLButtonElement>) => {
    if (ev.button === 1) {
      ev.preventDefault();
      onInternalNavigate(item, true);
    }
  };

  const cardInner = (
    <>
      <Favicon title={item.title} urlInfo={info} eager={eagerIcon} />
      <span className="card-copy">
        <span className="card-title clip">{item.displayTitle}</span>
        <span className="card-meta-row">
          <span className="card-meta clip">{secondaryText}</span>
          {item.isUntitled && <span className="badge">无标题</span>}
          {showStaleVisual ? (
            <span className="badge warn">已变更</span>
          ) : (
            <>
              {info.tier === 'internal-allow' && <span className="badge">内部页</span>}
              {info.tier === 'file' && <span className="badge">本地</span>}
              {info.tier === 'blocked' && <span className="badge warn">已禁用</span>}
            </>
          )}
        </span>
      </span>
    </>
  );

  return (
    <div className="card-wrap">
      {!stale && info.tier === 'http' ? (
        <a
          className="tile"
          href={info.safeHref}
          target="_blank"
          rel="noopener noreferrer"
          data-bookmark-id={item.id}
          data-tip={tooltipText}
          data-tip-meta={secondaryText || undefined}
        >
          {cardInner}
        </a>
      ) : !stale && info.tier === 'internal-allow' ? (
        <button
          type="button"
          className="tile is-internal"
          data-bookmark-id={item.id}
          data-tip={tooltipText}
          data-tip-meta={secondaryText || undefined}
          onClick={handleInternalClick}
          onMouseDown={handleInternalMouseDown}
          onAuxClick={handleInternalAuxClick}
        >
          {cardInner}
        </button>
      ) : (
        <div
          className={`tile${showStaleVisual || !info.canOpen ? ' is-disabled' : ''}${stale ? ' is-stale' : ''}`}
          role="group"
          tabIndex={0}
          aria-disabled="true"
          aria-label={effectiveReason ? `${item.displayTitle}（${effectiveReason}）` : item.displayTitle}
          data-bookmark-id={item.id}
          data-stale={stale ? '1' : undefined}
          data-tip={tooltipText}
          data-tip-meta={secondaryText || undefined}
        >
          {cardInner}
        </div>
      )}

      {!stale && info.canCopy && (
        <button
          type="button"
          className="copy-btn"
          title="复制链接"
          aria-label={`复制「${item.displayTitle}」的链接`}
          onClick={(ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            onCopyUrl(item);
          }}
        >
          <CopyIcon />
        </button>
      )}
    </div>
  );
});

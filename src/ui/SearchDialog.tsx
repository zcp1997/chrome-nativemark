import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import type { BookmarkSnapshot, FolderEntry, UrlClassification } from '../domain/types';
import type { NavigationResult } from '../platform/chrome/navigation';
import {
  captureActivationContext,
  folderKey,
  linkKey,
  optionDomId,
  parseOptionKey,
  pickDefaultSelection,
  shouldDeferEnterForPhonetics,
  type EnterSelection,
  type SearchOptionKey,
} from '../search/compose';
import {
  runBookmarkSearch,
  runFolderSearch,
  type FolderResult,
  type SearchIndex,
  type SearchResultItem,
} from '../search/engine';
import type { GraphemeRange } from '../search/normalize';
import type { PhoneticsStatus } from '../search/phonetics';
import { Favicon } from './Favicon';
import { FolderTypeIcon, SearchIcon } from './icons';

const PAGE_SIZE = 50;
const NO_FOLDERS: readonly FolderResult[] = [];

const FOLDER_GONE_MESSAGE = '该目录已被删除或移动，正在刷新';
const PINYIN_PENDING_MESSAGE = '拼音索引加载中…';
const PINYIN_READY_MESSAGE = '拼音已就绪，按 Enter 打开';
const PINYIN_FAILED_MESSAGE = '拼音不可用，仅支持基础搜索';

export interface SearchNavigatePayload {
  readonly bookmarkId: string;
  readonly expectedRawUrl: string;
  readonly urlInfo: UrlClassification;
  readonly inBackgroundTab: boolean;
  /**
   * Activation-consistency check (session, query generation, index revision) re-run right before
   * chrome.tabs.create(), after the async tabs.getCurrent() resolves.
   */
  readonly verifyContext: () => NavigationResult;
}

export interface SearchDialogProps {
  readonly open: boolean;
  readonly openNonce: number;
  readonly isMac: boolean;
  readonly snapshot: BookmarkSnapshot | null;
  readonly searchIndex: SearchIndex | null;
  readonly phoneticsStatus: PhoneticsStatus;
  readonly activeFolder: FolderEntry | null;
  readonly invalidatedIds: ReadonlySet<string>;
  /** Matches BookmarkCard's silent-delete contract: show red stale visual ONLY on actual refreshError */
  readonly showStaleBadge: boolean;
  /** Revision of the live (synchronously mirrored) snapshot. */
  readonly getLiveRevision: () => number | null;
  readonly isFolderLive: (folderId: string) => boolean;
  readonly onClose: () => void;
  readonly onNavigate: (payload: SearchNavigatePayload) => Promise<NavigationResult>;
  /** Explicit folder navigation; returns false when the folder is no longer live. */
  readonly onNavigateFolder: (folderId: string) => boolean;
}

interface UserSelection {
  readonly key: SearchOptionKey;
  readonly queryId: number;
}

function HighlightedText({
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

export function SearchDialog({
  open,
  openNonce,
  isMac,
  snapshot,
  searchIndex,
  phoneticsStatus,
  activeFolder,
  invalidatedIds,
  showStaleBadge,
  getLiveRevision,
  isFolderLive,
  onClose,
  onNavigate,
  onNavigateFolder,
}: SearchDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const resultsWrapRef = useRef<HTMLDivElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  /** Set when a folder result moves focus to the new H1, so dialog close must not restore focus. */
  const suppressReturnFocusRef = useRef(false);

  const composingRef = useRef(false);
  const compositionEndAtRef = useRef(0);
  /** Monotonic token per dialog open session so late async callbacks never bleed into a newer session */
  const sessionIdRef = useRef(0);
  /** Bumped synchronously on every query / scope change (a -> ab -> a is NOT the same generation) */
  const queryGenRef = useRef(0);
  const lastQueryIdRef = useRef(-1);
  const pendingEnterRef = useRef(false);
  /** The status line currently shows a pinyin-pending / ready / failed note that user actions should clear */
  const pinyinNoteRef = useRef(false);

  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<'all' | 'current'>('all');
  const [queryId, setQueryId] = useState(0);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  /** Explicit user choice (arrows / click / load more), valid only for the query generation it was made in */
  const [userSel, setUserSel] = useState<UserSelection | null>(null);
  const [statusNote, setStatusNote] = useState('');

  const modKeyLabel = isMac ? '⌘' : 'Ctrl';
  const effectiveScope: 'all' | 'current' = scope === 'current' && activeFolder ? 'current' : 'all';
  const phoneticsPending =
    !searchIndex?.phoneticsReady && (phoneticsStatus === 'idle' || phoneticsStatus === 'loading');

  const isItemDisabled = useCallback(
    (item: SearchResultItem) => !item.link.urlInfo.canOpen || invalidatedIds.has(item.link.id),
    [invalidatedIds],
  );

  const showPinyinNote = useCallback((note: string) => {
    pinyinNoteRef.current = true;
    setStatusNote(note);
  }, []);

  /** Cancels a pending Enter and clears any pinyin status note (pending / ready / failed). */
  const clearPending = useCallback(() => {
    pendingEnterRef.current = false;
    if (pinyinNoteRef.current) {
      pinyinNoteRef.current = false;
      setStatusNote('');
    }
  }, []);

  const bumpQueryGen = useCallback(() => {
    queryGenRef.current += 1;
    pendingEnterRef.current = false;
    pinyinNoteRef.current = false;
    setUserSel(null);
    setStatusNote('');
    setVisibleCount(PAGE_SIZE);
    setQueryId((prev) => prev + 1);
  }, []);

  // Sync the native <dialog> before paint so `Escape -> / -> immediate typing` resets #q first
  useLayoutEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;

    if (open && !dlg.open) {
      sessionIdRef.current += 1;
      queryGenRef.current += 1;
      pendingEnterRef.current = false;
      pinyinNoteRef.current = false;
      suppressReturnFocusRef.current = false;
      returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setQuery('');
      setScope('all');
      setVisibleCount(PAGE_SIZE);
      setUserSel(null);
      setStatusNote('');
      setQueryId((prev) => prev + 1);

      if (typeof dlg.showModal === 'function') {
        dlg.showModal();
      } else {
        dlg.setAttribute('open', '');
      }
      inputRef.current?.focus({ preventScroll: true });
    } else if (!open && dlg.open) {
      sessionIdRef.current += 1;
      pendingEnterRef.current = false;
      if (typeof dlg.close === 'function') {
        dlg.close();
      } else {
        dlg.removeAttribute('open');
      }
    }
  }, [open, openNonce]);

  const searchOptions = useMemo(
    () => ({ scope: effectiveScope, activeFolderId: activeFolder?.id ?? null }),
    [effectiveScope, activeFolder?.id],
  );

  const results = useMemo(() => {
    if (!open || !snapshot || !searchIndex) return [];
    return runBookmarkSearch(searchIndex, snapshot, query, searchOptions);
  }, [open, snapshot, searchIndex, query, searchOptions]);

  const folderResults = useMemo(() => {
    if (!open || !snapshot || !searchIndex) return NO_FOLDERS;
    const found = runFolderSearch(searchIndex, snapshot, query, searchOptions);
    return found.length > 0 ? found : NO_FOLDERS;
  }, [open, snapshot, searchIndex, query, searchOptions]);

  const visibleResults = useMemo(() => results.slice(0, visibleCount), [results, visibleCount]);

  /** Whether a key is an activatable option of the CURRENT result sets (rendered in this same commit). */
  const isKeyActivatable = useCallback(
    (key: SearchOptionKey) => {
      const { kind, id } = parseOptionKey(key);
      if (kind === 'folder') return folderResults.some((f) => f.folder.id === id);
      const item = results.find((r) => r.link.id === id);
      return Boolean(item && !isItemDisabled(item));
    },
    [folderResults, results, isItemDisabled],
  );

  // The selection is derived during render from the same results it refers to, so Enter / click /
  // aria-activedescendant can never act on a key left over from a previous query or ranking:
  // - a user choice is kept only within its own query generation and while still activatable;
  // - otherwise the default rule picks from the currently visible results (follows Tier 1 re-ranking).
  const userKeyValid = userSel !== null && userSel.queryId === queryId && isKeyActivatable(userSel.key);
  const autoKey = useMemo(
    () => pickDefaultSelection(visibleResults, folderResults, isItemDisabled),
    [visibleResults, folderResults, isItemDisabled],
  );
  const selectedKey: SearchOptionKey | null = open ? (userKeyValid ? userSel.key : autoKey) : null;
  const selectionSource: 'auto' | 'user' = userKeyValid ? 'user' : 'auto';

  // New query / scope: reset the scroll position
  useEffect(() => {
    if (!open || lastQueryIdRef.current === queryId) return;
    lastQueryIdRef.current = queryId;
    if (resultsWrapRef.current) resultsWrapRef.current.scrollTop = 0;
  }, [open, queryId]);

  // Keep a user-chosen bookmark reachable when re-ranking pushes it past the visible page
  useEffect(() => {
    if (!userKeyValid || !userSel) return;
    const { kind, id } = parseOptionKey(userSel.key);
    if (kind !== 'link') return;
    const fullIdx = results.findIndex((r) => r.link.id === id);
    if (fullIdx >= visibleCount) {
      setVisibleCount(Math.min(results.length, Math.ceil((fullIdx + 1) / PAGE_SIZE) * PAGE_SIZE));
    }
  }, [userKeyValid, userSel, results, visibleCount]);

  // Pending Enter resolves when pinyin becomes ready (never auto-opens) or fails
  useEffect(() => {
    if (!pendingEnterRef.current) return;
    if (searchIndex?.phoneticsReady) {
      pendingEnterRef.current = false;
      showPinyinNote(PINYIN_READY_MESSAGE);
    } else if (phoneticsStatus === 'failed') {
      pendingEnterRef.current = false;
      showPinyinNote(PINYIN_FAILED_MESSAGE);
    }
  }, [searchIndex?.phoneticsReady, phoneticsStatus, showPinyinNote]);

  // A snapshot refresh invalidates a pending Enter (the target set may have changed)
  const snapshotRevision = snapshot?.revision ?? null;
  useEffect(() => {
    clearPending();
  }, [snapshotRevision, clearPending]);

  // Leaving the page cancels a pending Enter
  useEffect(() => {
    if (!open) return;
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') clearPending();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [open, clearPending]);

  /** Keyboard order: folder group first, then visible enabled bookmarks */
  const navigableKeys = useMemo(() => {
    const keys: SearchOptionKey[] = folderResults.map((f) => folderKey(f.folder.id));
    for (const r of visibleResults) {
      if (!isItemDisabled(r)) keys.push(linkKey(r.link.id));
    }
    return keys;
  }, [folderResults, visibleResults, isItemDisabled]);

  const selectedRendered = useMemo(() => {
    if (!selectedKey) return false;
    const { kind, id } = parseOptionKey(selectedKey);
    return kind === 'folder'
      ? folderResults.some((f) => f.folder.id === id)
      : visibleResults.some((r) => r.link.id === id);
  }, [selectedKey, folderResults, visibleResults]);

  useEffect(() => {
    if (!open || !selectedKey || !selectedRendered) return;
    document.getElementById(optionDomId(selectedKey))?.scrollIntoView({ block: 'nearest' });
  }, [open, selectedKey, selectedRendered]);

  const isImeProtected = useCallback((ev?: { isComposing?: boolean; keyCode?: number }) => {
    if (ev?.isComposing || ev?.keyCode === 229 || composingRef.current) return true;
    return performance.now() - compositionEndAtRef.current < 35;
  }, []);

  const handleDialogClose = useCallback(() => {
    // Ignore a delayed native `close` from a superseded session if the dialog already reopened
    if (dialogRef.current?.open) return;

    sessionIdRef.current += 1;
    pendingEnterRef.current = false;
    pinyinNoteRef.current = false;
    setQuery('');
    setScope('all');
    setVisibleCount(PAGE_SIZE);
    setUserSel(null);
    setStatusNote('');
    onClose();
    if (suppressReturnFocusRef.current) {
      suppressReturnFocusRef.current = false;
      return;
    }
    const target = returnFocusRef.current;
    if (target && target !== document.body && target.isConnected) {
      target.focus({ preventScroll: true });
    }
  }, [onClose]);

  /** Contract C: the activation context captured now must still hold at both check points. */
  const captureContext = useCallback(
    () =>
      captureActivationContext(
        {
          getSession: () => sessionIdRef.current,
          getQueryGen: () => queryGenRef.current,
          getLiveRevision,
          // The native `close` event (which bumps the session) is queued asynchronously after `open`
          // drops, so check the dialog itself too: a closed-but-not-yet-notified dialog is stale.
          isDialogOpen: () => dialogRef.current?.open === true,
        },
        searchIndex?.revision ?? null,
      ),
    [searchIndex?.revision, getLiveRevision],
  );

  const activateBookmarkById = useCallback(
    async (linkId: string, inBackgroundTab: boolean) => {
      if (!snapshot || invalidatedIds.has(linkId)) return;
      const liveEntry = snapshot.byId.get(linkId);
      if (!liveEntry || liveEntry.kind !== 'link' || !liveEntry.urlInfo.canOpen) return;

      const verifyContext = captureContext();
      const pre = verifyContext();
      if (!pre.ok) {
        setStatusNote(pre.reason);
        return;
      }

      const activeSession = sessionIdRef.current;
      const res = await onNavigate({
        bookmarkId: liveEntry.id,
        expectedRawUrl: liveEntry.rawUrl,
        urlInfo: liveEntry.urlInfo,
        inBackgroundTab,
        verifyContext,
      });

      // Session isolation: ignore late results from a closed / superseded search session
      if (sessionIdRef.current !== activeSession) return;

      if (!res.ok) {
        setStatusNote(res.reason);
        return;
      }

      if (inBackgroundTab) {
        setStatusNote(`已在后台新标签打开「${liveEntry.displayTitle}」`);
        // Keep keyboard focus in #q after a mouse / modifier background open
        inputRef.current?.focus({ preventScroll: true });
      } else {
        dialogRef.current?.close();
      }
    },
    [snapshot, invalidatedIds, onNavigate, captureContext],
  );

  const activateFolderById = useCallback(
    (folderId: string, inBackgroundTab: boolean) => {
      if (inBackgroundTab) {
        setStatusNote('目录不支持后台打开');
        return;
      }
      const ctx = captureContext()();
      if (!ctx.ok) {
        setStatusNote(ctx.reason);
        return;
      }
      if (!isFolderLive(folderId)) {
        setStatusNote(FOLDER_GONE_MESSAGE);
        return;
      }
      // Close the modal first (content outside a modal dialog is inert and cannot take focus),
      // then navigate; the folder view focuses its H1, so the dialog must not restore focus.
      suppressReturnFocusRef.current = true;
      dialogRef.current?.close();
      if (!onNavigateFolder(folderId)) suppressReturnFocusRef.current = false;
    },
    [captureContext, isFolderLive, onNavigateFolder],
  );

  const activateKey = useCallback(
    (key: SearchOptionKey, inBackgroundTab: boolean) => {
      const { kind, id } = parseOptionKey(key);
      if (kind === 'folder') activateFolderById(id, inBackgroundTab);
      else void activateBookmarkById(id, inBackgroundTab);
    },
    [activateBookmarkById, activateFolderById],
  );

  const selectByUser = useCallback(
    (key: SearchOptionKey) => {
      clearPending();
      setUserSel({ key, queryId });
    },
    [clearPending, queryId],
  );

  const handleToggleScope = useCallback(() => {
    if (!activeFolder) return;
    setScope((prev) => (prev === 'all' ? 'current' : 'all'));
    bumpQueryGen();
  }, [activeFolder, bumpQueryGen]);

  const handleLoadMore = useCallback(() => {
    const nextCount = Math.min(results.length, visibleCount + PAGE_SIZE);
    setVisibleCount(nextCount);
    // Advance selection into the newly revealed slice so Enter never activates an item from page 1
    const newlyEnabled = results.slice(visibleCount, nextCount).find((r) => !isItemDisabled(r));
    if (newlyEnabled) selectByUser(linkKey(newlyEnabled.link.id));
    // Restore focus to #q so unmounting #loadMoreBtn never drops focus to document.body
    inputRef.current?.focus({ preventScroll: true });
  }, [results, visibleCount, isItemDisabled, selectByUser]);

  const describeSelection = useCallback(
    (key: SearchOptionKey | null): EnterSelection => {
      if (!key) return null;
      const { kind, id } = parseOptionKey(key);
      if (kind === 'folder') {
        const f = folderResults.find((r) => r.folder.id === id);
        return f ? { kind: 'folder', wholeFolderExact: f.wholeFolderExact } : null;
      }
      const item = results.find((r) => r.link.id === id);
      return item ? { kind: 'link', score: item.score } : null;
    },
    [folderResults, results],
  );

  // Bound strictly to #q so Enter on #scopeBtn / #closeSearch / #loadMoreBtn never opens a result
  const handleInputKeyDown = useCallback(
    (ev: KeyboardEvent<HTMLInputElement>) => {
      const nativeEv = ev.nativeEvent;
      if (isImeProtected({ isComposing: nativeEv.isComposing, keyCode: ev.keyCode })) {
        if (ev.key === 'Escape') ev.stopPropagation();
        return;
      }

      if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        // Any arrow press is a user intent that cancels a pending Enter, even when the selection cannot move
        clearPending();
        const currentIndex = selectedKey ? navigableKeys.indexOf(selectedKey) : -1;
        const next = navigableKeys[currentIndex + 1];
        if (next) {
          selectByUser(next);
          return;
        }
        if (visibleCount < results.length) {
          for (let i = visibleCount; i < results.length; i++) {
            const cand = results[i]!;
            if (!isItemDisabled(cand)) {
              setVisibleCount(Math.min(results.length, Math.ceil((i + 1) / PAGE_SIZE) * PAGE_SIZE));
              selectByUser(linkKey(cand.link.id));
              return;
            }
          }
        }
        return;
      }

      if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        clearPending();
        if (navigableKeys.length === 0) return;
        const currentIndex = selectedKey ? navigableKeys.indexOf(selectedKey) : navigableKeys.length;
        const prev = navigableKeys[(currentIndex === -1 ? navigableKeys.length : currentIndex) - 1];
        if (prev) selectByUser(prev);
        return;
      }

      if (ev.key === 'Enter') {
        ev.preventDefault();
        if (ev.repeat) return;
        const inBackground = isMac ? ev.metaKey : ev.ctrlKey;

        if (pendingEnterRef.current) {
          // Second Enter while pinyin is still loading: open the current Tier0 selection (if any)
          clearPending();
          if (selectedKey) activateKey(selectedKey, inBackground);
          return;
        }

        if (
          phoneticsPending &&
          selectionSource === 'auto' &&
          shouldDeferEnterForPhonetics(query, describeSelection(selectedKey))
        ) {
          pendingEnterRef.current = true;
          showPinyinNote(PINYIN_PENDING_MESSAGE);
          return;
        }

        if (selectedKey) activateKey(selectedKey, inBackground);
      }
    },
    [
      isImeProtected,
      selectedKey,
      navigableKeys,
      selectByUser,
      visibleCount,
      results,
      isItemDisabled,
      isMac,
      activateKey,
      phoneticsPending,
      selectionSource,
      query,
      describeSelection,
      clearPending,
      showPinyinNote,
    ],
  );

  const handleOptionMouseDown = (ev: MouseEvent<HTMLDivElement>) => {
    const isModifierBg = ev.button === 0 && (isMac ? ev.metaKey : ev.ctrlKey);
    if (ev.button === 1 || isModifierBg) {
      // Prevent middle-click autoscroll and keep #q focused on Cmd/Ctrl+Click
      ev.preventDefault();
    }
  };

  const handleOptionClick = (ev: MouseEvent<HTMLDivElement>, key: SearchOptionKey) => {
    const inBackground = isMac ? ev.metaKey : ev.ctrlKey;
    clearPending();
    if (!inBackground) setUserSel({ key, queryId });
    activateKey(key, inBackground);
  };

  const handleOptionAuxClick = (ev: MouseEvent<HTMLDivElement>, key: SearchOptionKey) => {
    if (ev.button !== 1) return;
    ev.preventDefault();
    clearPending();
    // Background middle-click never changes the current keyboard selection
    activateKey(key, true);
  };

  const activeDescendantId = open && selectedKey && selectedRendered ? optionDomId(selectedKey) : undefined;
  const remainingCount = Math.max(0, results.length - visibleCount);
  const fuzzyCount = useMemo(() => results.filter((r) => r.matchedByFuzzy).length, [results]);
  const hasAnyResult = visibleResults.length > 0 || folderResults.length > 0;

  const defaultStatusText = useMemo(() => {
    if (!query.trim()) {
      const scopeDesc =
        effectiveScope === 'current' && activeFolder
          ? `「${activeFolder.disambiguatedLabel}」内共 ${results.length} 条书签`
          : `全部共 ${results.length} 条书签`;
      if (phoneticsStatus === 'ready' || phoneticsStatus === 'not-needed' || searchIndex?.phoneticsReady) {
        return scopeDesc;
      }
      if (phoneticsStatus === 'failed') return '拼音索引不可用（可刷新页面重试），仍可搜索标题和域名';
      return `${scopeDesc} · 拼音索引准备中…`;
    }
    const folderSuffix = folderResults.length > 0 ? ` · ${folderResults.length} 个目录` : '';
    if (results.length === 0) {
      if (folderResults.length > 0) return `找到 ${folderResults.length} 个目录`;
      if (phoneticsStatus === 'failed') return '未找到匹配书签（拼音索引不可用，仅支持标题和域名）';
      return effectiveScope === 'current' ? '当前目录无匹配结果，可切换至全部书签' : '未找到匹配书签';
    }
    const base =
      fuzzyCount === results.length
        ? `未精确命中，近似拼写找到 ${results.length} 条结果`
        : fuzzyCount > 0
          ? `找到 ${results.length} 条结果（含 ${fuzzyCount} 条近似拼写）`
          : `找到 ${results.length} 条结果`;
    const paged = remainingCount > 0 ? `${base}（当前显示前 ${visibleResults.length} 条）` : base;
    return `${paged}${folderSuffix}`;
  }, [
    query,
    effectiveScope,
    activeFolder,
    results.length,
    folderResults.length,
    phoneticsStatus,
    searchIndex?.phoneticsReady,
    fuzzyCount,
    remainingCount,
    visibleResults.length,
  ]);

  const scopeButtonText =
    effectiveScope === 'current' && activeFolder ? `仅 ${activeFolder.disambiguatedLabel}` : '全部书签';

  const renderLinkOption = (item: SearchResultItem) => {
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
        key={item.link.id}
        id={optionDomId(key)}
        role="option"
        className={`opt${visuallyDisabled ? ' is-visually-disabled' : ''}`}
        aria-selected={selected}
        aria-disabled={functionallyDisabled ? 'true' : undefined}
        data-search-id={item.link.id}
        data-stale={stale ? '1' : undefined}
        onMouseDown={handleOptionMouseDown}
        onClick={(ev) => {
          if (functionallyDisabled) clearPending();
          else handleOptionClick(ev, key);
        }}
        onAuxClick={(ev) => {
          if (ev.button === 1) ev.preventDefault();
          if (functionallyDisabled) clearPending();
          else handleOptionAuxClick(ev, key);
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
  };

  return (
    <dialog
      ref={dialogRef}
      id="searchDlg"
      className="search-dialog"
      aria-label="搜索书签"
      onClose={handleDialogClose}
      onCancel={(ev) => {
        if (isImeProtected()) ev.preventDefault();
      }}
      onClick={(ev) => {
        const dlg = dialogRef.current;
        if (!dlg || ev.target !== dlg) return;
        const rect = dlg.getBoundingClientRect();
        if (ev.clientX < rect.left || ev.clientX > rect.right || ev.clientY < rect.top || ev.clientY > rect.bottom) {
          dlg.close();
        }
      }}
    >
      <div className="cmd-bar">
        <SearchIcon />
        <input
          ref={inputRef}
          id="q"
          type="text"
          maxLength={256}
          autoComplete="off"
          spellCheck={false}
          placeholder="输入关键词、拼音、首字母、端口、别名或目录名…"
          aria-label="搜索书签"
          role="combobox"
          aria-expanded={open}
          aria-controls="results"
          aria-autocomplete="list"
          aria-activedescendant={activeDescendantId}
          value={query}
          onChange={(ev) => {
            setQuery(ev.target.value);
            bumpQueryGen();
          }}
          onCompositionStart={() => {
            composingRef.current = true;
            clearPending();
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
            compositionEndAtRef.current = performance.now();
          }}
          onKeyDown={handleInputKeyDown}
        />

        {activeFolder && (
          <button
            id="scopeBtn"
            type="button"
            aria-pressed={effectiveScope === 'current'}
            title={
              effectiveScope === 'current'
                ? `当前仅搜索「${activeFolder.disambiguatedLabel}」，点击切换至全部书签`
                : `点击切换为仅搜索「${activeFolder.disambiguatedLabel}」`
            }
            onClick={handleToggleScope}
          >
            {scopeButtonText}
          </button>
        )}

        <button id="closeSearch" type="button" aria-label="关闭搜索" onClick={() => dialogRef.current?.close()}>
          <kbd>Esc</kbd>
        </button>
      </div>

      <div ref={resultsWrapRef} className="results-wrap">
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
                    onMouseDown={handleOptionMouseDown}
                    onClick={(ev) => handleOptionClick(ev, key)}
                    onAuxClick={(ev) => handleOptionAuxClick(ev, key)}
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
              {visibleResults.map(renderLinkOption)}
            </div>
          )}
        </div>

        {!hasAnyResult && (
          <div className="cmd-empty">
            {query.trim()
              ? '没有找到匹配的书签，试试换个关键词、拼音首字母或切换为「全部书签」。'
              : '当前范围内暂无书签。'}
          </div>
        )}

        {remainingCount > 0 && (
          <div className="load-more-wrap">
            <button id="loadMoreBtn" type="button" className="load-more-btn" onClick={handleLoadMore}>
              加载更多结果（剩余 {remainingCount} 条）
            </button>
          </div>
        )}
      </div>

      <div className="cmd-foot">
        <span id="cmdStatus" className="clip" role="status" aria-live="polite">
          {statusNote || defaultStatusText}
        </span>
        <div className="cmd-hints">
          <span>↑↓ 选择</span>
          {selectedKey?.startsWith('f:') ? (
            <span>↵ 进入目录</span>
          ) : (
            <>
              <span>↵ 新标签</span>
              <span>{modKeyLabel}↵ 后台</span>
            </>
          )}
        </div>
      </div>
    </dialog>
  );
}

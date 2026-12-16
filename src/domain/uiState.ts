import type { BookmarkSnapshot } from './types';

/**
 * Persisted sidebar-tree and section collapse state (lossy UI state, see docs/ARCHITECTURE.md).
 *
 * - `bn_expanded`       folders the user explicitly expanded in the sidebar tree
 * - `bn_tree_collapsed` folders the user explicitly collapsed in the sidebar tree
 *                       (kept apart from "never set" so an explicit collapse of the active folder survives)
 * - `bn_collapsed`      collapsed section keys: `direct:<folderId>` / `folder:<currentId>:<sectionId>`
 *
 * Every write re-reads the latest stored value and applies only this operation's result, so two tabs
 * expanding different folders both survive. Lists keep insertion order (most recent last) and are capped.
 */
export const EXPANDED_KEY = 'bn_expanded';
export const TREE_COLLAPSED_KEY = 'bn_tree_collapsed';
export const SECTIONS_COLLAPSED_KEY = 'bn_collapsed';
export type UiStateKey = typeof EXPANDED_KEY | typeof TREE_COLLAPSED_KEY | typeof SECTIONS_COLLAPSED_KEY;

export const UI_STATE_MAX_ENTRIES = 500;
const MAX_ENTRY_LENGTH = 140;
const MAX_RAW_LENGTH = 128 * 1024;

function getStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function isValidEntry(value: unknown): value is string {
  // eslint-disable-next-line no-control-regex
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ENTRY_LENGTH && !/[\u0000-\u001f\u007f]/.test(value);
}

/** Reads a list; unreadable, malformed or oversized data degrades silently to an empty list. */
export function readUiList(key: UiStateKey): string[] {
  try {
    const raw = getStorage()?.getItem(key) ?? null;
    if (!raw || raw.length > MAX_RAW_LENGTH) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    for (const v of parsed) {
      if (isValidEntry(v)) {
        seen.delete(v);
        seen.add(v);
      }
    }
    const list = [...seen];
    return list.length > UI_STATE_MAX_ENTRIES ? list.slice(list.length - UI_STATE_MAX_ENTRIES) : list;
  } catch {
    return [];
  }
}

function writeUiList(key: UiStateKey, list: readonly string[]): void {
  try {
    getStorage()?.setItem(key, JSON.stringify(list));
  } catch {
    // Lossy UI state: a failed write only means the next tab shows the default expansion.
  }
}

/** Pure list update: removes, then (re-)appends adds as most recent, then evicts the oldest over the cap. */
export function applyListOps(
  list: readonly string[],
  add: readonly string[],
  remove: readonly string[],
  cap = UI_STATE_MAX_ENTRIES,
): string[] {
  const drop = new Set<string>([...remove, ...add]);
  const next = list.filter((v) => !drop.has(v));
  const appended = new Set<string>();
  for (const v of add) {
    if (isValidEntry(v) && !appended.has(v)) {
      appended.add(v);
      next.push(v);
    }
  }
  return next.length > cap ? next.slice(next.length - cap) : next;
}

/** Incremental save: read the latest stored list, apply only this operation, write back when changed. */
export function updateUiList(key: UiStateKey, add: readonly string[], remove: readonly string[]): void {
  if (add.length === 0 && remove.length === 0) return;
  const latest = readUiList(key);
  const next = applyListOps(latest, add, remove);
  if (next.length === latest.length && next.every((v, i) => v === latest[i])) return;
  writeUiList(key, next);
}

/** Records an explicit sidebar expand / collapse of one folder. */
export function persistTreeIntent(folderId: string, expanded: boolean): void {
  if (!isValidEntry(folderId)) return;
  updateUiList(expanded ? EXPANDED_KEY : TREE_COLLAPSED_KEY, [folderId], []);
  updateUiList(expanded ? TREE_COLLAPSED_KEY : EXPANDED_KEY, [], [folderId]);
}

/** Records explicit collapse / expand of one or more section keys (expanded is the default, so it is a removal). */
export function persistSectionIntent(sectionKeys: readonly string[], collapsed: boolean): void {
  const keys = sectionKeys.filter(isValidEntry);
  if (collapsed) updateUiList(SECTIONS_COLLAPSED_KEY, keys, []);
  else updateUiList(SECTIONS_COLLAPSED_KEY, [], keys);
}

export interface InitialUiState {
  readonly expanded: ReadonlySet<string>;
  readonly treeCollapsed: ReadonlySet<string>;
  readonly sectionsCollapsed: ReadonlySet<string>;
}

/** Synchronous first-render read, so restored state never flashes from the defaults. */
export function readInitialUiState(): InitialUiState {
  return {
    expanded: new Set(readUiList(EXPANDED_KEY)),
    treeCollapsed: new Set(readUiList(TREE_COLLAPSED_KEY)),
    sectionsCollapsed: new Set(readUiList(SECTIONS_COLLAPSED_KEY)),
  };
}

function isFolder(snapshot: BookmarkSnapshot, id: string): boolean {
  return snapshot.byId.get(id)?.kind === 'folder';
}

/** A tree entry stays while it is a folder, or while it is only invalidated (it may be mid-move). */
export function isTreeEntryValid(snapshot: BookmarkSnapshot, invalidatedIds: ReadonlySet<string>, id: string): boolean {
  return invalidatedIds.has(id) || isFolder(snapshot, id);
}

/**
 * `direct:A` is valid while A is a folder; `folder:A:B` while A and B are folders and B is still a direct
 * child of A (moving B elsewhere retires the old key). Keys touching an invalidated ID are kept.
 */
export function isSectionKeyValid(
  snapshot: BookmarkSnapshot,
  invalidatedIds: ReadonlySet<string>,
  key: string,
): boolean {
  if (key.startsWith('direct:')) {
    const a = key.slice('direct:'.length);
    return a.length > 0 && isTreeEntryValid(snapshot, invalidatedIds, a);
  }
  if (key.startsWith('folder:')) {
    const rest = key.slice('folder:'.length);
    const sep = rest.indexOf(':');
    if (sep <= 0 || sep === rest.length - 1) return false;
    const a = rest.slice(0, sep);
    const b = rest.slice(sep + 1);
    if (invalidatedIds.has(a) || invalidatedIds.has(b)) return true;
    const entry = snapshot.byId.get(b);
    return isFolder(snapshot, a) && entry?.kind === 'folder' && entry.parentId === a;
  }
  return false;
}

/** Incrementally removes entries that the given (committed, authoritative) snapshot proves stale. */
export function pruneUiState(snapshot: BookmarkSnapshot, invalidatedIds: ReadonlySet<string>): void {
  for (const key of [EXPANDED_KEY, TREE_COLLAPSED_KEY] as const) {
    const stale = readUiList(key).filter((id) => !isTreeEntryValid(snapshot, invalidatedIds, id));
    updateUiList(key, [], stale);
  }
  const staleSections = readUiList(SECTIONS_COLLAPSED_KEY).filter(
    (k) => !isSectionKeyValid(snapshot, invalidatedIds, k),
  );
  updateUiList(SECTIONS_COLLAPSED_KEY, [], staleSections);
}

export interface PruneGateInput {
  readonly isImporting: boolean;
  readonly refreshError: string | null;
  readonly isRefreshing: boolean;
  /** The snapshot was current while an import was running (the post-import re-read has not landed yet). */
  readonly isImportBlockedSnapshot: boolean;
  readonly alreadyPruned: boolean;
}

/**
 * Whether a committed snapshot may be used for pruning:
 * - importing: remember this snapshot as import-blocked, never prune against it
 * - refresh failed / read in flight / import-blocked / already pruned: wait for a later snapshot or state
 * - otherwise schedule a (deferred) prune
 */
export function decidePrune(input: PruneGateInput): 'block-import' | 'wait' | 'schedule' {
  if (input.isImporting) return 'block-import';
  if (input.refreshError !== null || input.isRefreshing) return 'wait';
  if (input.isImportBlockedSnapshot || input.alreadyPruned) return 'wait';
  return 'schedule';
}

/**
 * Sidebar tree expansion for one tab (§3.2). Explicit intent (this tab's view, seeded from storage) is kept
 * apart from the runtime auto-expansion that keeps the active folder visible, so an earlier auto-expansion
 * can never masquerade as intent:
 * - `auto` = ancestors of the active folder + the active folder itself unless explicitly collapsed;
 *   recomputed on every explicit navigation (old branches fold back), and on refreshes only when the
 *   active folder's ancestor path changed (e.g. it was moved under a collapsed folder).
 * - collapsing a folder removes it from `auto` too, so a manually collapsed current branch stays collapsed
 *   until the next explicit navigation.
 * Visible expansion = explicitExpanded ∪ auto.
 */
export interface TreeExpansionState {
  readonly explicitExpanded: ReadonlySet<string>;
  readonly explicitCollapsed: ReadonlySet<string>;
  readonly auto: ReadonlySet<string>;
  /** Ancestor path (ids joined) that `auto` was computed for. */
  readonly autoChainKey: string;
}

/** An id present in both stored tree lists (interleaved writes from two tabs) resolves to collapsed. */
export function initialTreeExpansion(initial: InitialUiState): TreeExpansionState {
  const explicitExpanded = new Set([...initial.expanded].filter((id) => !initial.treeCollapsed.has(id)));
  return {
    explicitExpanded,
    explicitCollapsed: initial.treeCollapsed,
    auto: new Set(),
    autoChainKey: '',
  };
}

/** `chainIds` runs from the root to the active folder (inclusive). `force` = explicit navigation. */
export function treeExpansionOnActive(
  state: TreeExpansionState,
  chainIds: readonly string[],
  force: boolean,
): TreeExpansionState {
  const key = chainIds.join('/');
  if (!force && key === state.autoChainKey) return state;
  const auto = new Set<string>();
  for (let i = 0; i < chainIds.length; i++) {
    const id = chainIds[i]!;
    if (i === chainIds.length - 1 && state.explicitCollapsed.has(id)) continue;
    auto.add(id);
  }
  return { ...state, auto, autoChainKey: key };
}

export function treeExpansionOnToggle(state: TreeExpansionState, folderId: string, expand: boolean): TreeExpansionState {
  const explicitExpanded = new Set(state.explicitExpanded);
  const explicitCollapsed = new Set(state.explicitCollapsed);
  let auto = state.auto;
  if (expand) {
    explicitExpanded.add(folderId);
    explicitCollapsed.delete(folderId);
  } else {
    explicitExpanded.delete(folderId);
    explicitCollapsed.add(folderId);
    if (auto.has(folderId)) {
      const next = new Set(auto);
      next.delete(folderId);
      auto = next;
    }
  }
  return { ...state, explicitExpanded, explicitCollapsed, auto };
}

export function visibleTreeExpansion(state: TreeExpansionState): ReadonlySet<string> {
  if (state.auto.size === 0) return state.explicitExpanded;
  const out = new Set(state.explicitExpanded);
  for (const id of state.auto) out.add(id);
  return out;
}

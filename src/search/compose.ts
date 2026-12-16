import type { FolderResult, SearchResultItem } from './engine';

/**
 * UI-side composition of the two independent result sets (DEV_PLAN v1.3 M5.4-2):
 * folder results (max 5, shown first under their own group) + bookmark results (paginated).
 * Bookmark search itself is untouched; this layer only decides keys and the default selection.
 */
export type SearchOptionKey = `f:${string}` | `l:${string}`;

export const folderKey = (id: string): SearchOptionKey => `f:${id}`;
export const linkKey = (id: string): SearchOptionKey => `l:${id}`;

export function parseOptionKey(
  key: SearchOptionKey,
): { readonly kind: 'folder' | 'link'; readonly id: string } {
  return key.startsWith('f:')
    ? { kind: 'folder', id: key.slice(2) }
    : { kind: 'link', id: key.slice(2) };
}

/** Bookmark score below which a whole-name folder hit wins the default selection. */
export const FOLDER_DEFAULT_LINK_SCORE_THRESHOLD = 82;

/**
 * Default selection order (first match wins; user-chosen selection is handled by the dialog):
 * 1. an enabled bookmark exists AND a folder whose whole name equals the query exists AND the best
 *    bookmark scores below 82 (not even a title-contains hit) -> that folder;
 * 2. an enabled bookmark exists -> the first enabled bookmark;
 * 3. no enabled bookmark but folders exist -> the first folder;
 * 4. nothing -> null.
 */
export function pickDefaultSelection(
  links: readonly SearchResultItem[],
  folders: readonly FolderResult[],
  isLinkDisabled: (item: SearchResultItem) => boolean,
): SearchOptionKey | null {
  const bestLink = links.find((item) => !isLinkDisabled(item)) ?? null;
  const exactFolder = folders.find((f) => f.wholeFolderExact) ?? null;
  if (bestLink && exactFolder && bestLink.score < FOLDER_DEFAULT_LINK_SCORE_THRESHOLD) {
    return folderKey(exactFolder.folder.id);
  }
  if (bestLink) return linkKey(bestLink.link.id);
  if (folders.length > 0) return folderKey(folders[0]!.folder.id);
  return null;
}

/** DOM id of a result option; folder and link IDs live in separate namespaces to avoid collisions. */
export function optionDomId(key: SearchOptionKey): string {
  const { kind, id } = parseOptionKey(key);
  return kind === 'folder' ? `search-opt-f-${id}` : `search-opt-l-${id}`;
}

/** Tier0 score at or above which a single-word query's auto selection is trusted before pinyin is ready. */
export const CONFIDENT_TIER0_SCORE = 86;

const ASCII_WORD_RE = /^[a-z]{2,}$/;

export type EnterSelection =
  | { readonly kind: 'link'; readonly score: number }
  | { readonly kind: 'folder'; readonly wholeFolderExact: boolean }
  | null;

/**
 * Pending-Enter rule while pinyin is still loading (DEV_PLAN v1.3 M5.2-3). Call only when phonetics are
 * pending AND the current selection was chosen automatically (a user-chosen item always opens).
 * Defers when every query word is pure ASCII letters (length >= 2) — it may be a pinyin query whose
 * real target only appears once phonetics are indexed — unless the auto selection is already confident:
 * - a single-word query whose selected bookmark scores >= 86 (alias, initials, exact / prefix hits), or
 * - a selected folder whose whole name equals the query.
 * Deferred Enter never opens anything by itself; the user confirms again once pinyin is ready.
 */
export function shouldDeferEnterForPhonetics(query: string, selection: EnterSelection): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0 || !words.every((w) => ASCII_WORD_RE.test(w))) return false;
  if (selection?.kind === 'folder' && selection.wholeFolderExact) return false;
  if (selection?.kind === 'link' && words.length === 1 && selection.score >= CONFIDENT_TIER0_SCORE) {
    return false;
  }
  return true;
}

export const STALE_RESULT_MESSAGE = '结果已更新，请重新确认';

export interface ActivationSources {
  readonly getSession: () => number;
  readonly getQueryGen: () => number;
  readonly getLiveRevision: () => number | null;
  /** Whether the search surface is still open (native dialog `open`), checked at both points. */
  readonly isDialogOpen?: () => boolean;
}

/**
 * Search activation consistency (contract C): captures session, query generation and the revision of
 * the index the results came from; the returned check fails once any of them moved on. It runs at
 * activation time and again right before chrome.tabs.create() (after async tabs.getCurrent()).
 */
export function captureActivationContext(
  sources: ActivationSources,
  indexRevision: number | null,
): () => { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const session = sources.getSession();
  const gen = sources.getQueryGen();
  return () => {
    if (sources.isDialogOpen && !sources.isDialogOpen()) {
      return { ok: false, reason: STALE_RESULT_MESSAGE };
    }
    if (sources.getSession() !== session || sources.getQueryGen() !== gen) {
      return { ok: false, reason: STALE_RESULT_MESSAGE };
    }
    if (indexRevision === null || sources.getLiveRevision() !== indexRevision) {
      return { ok: false, reason: STALE_RESULT_MESSAGE };
    }
    return { ok: true };
  };
}

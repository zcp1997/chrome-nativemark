import { getDefaultRootId } from './snapshot';
import type { BookmarkSnapshot, HomeFolderMode, UserSettings } from './types';

/** localStorage key holding the folder the user last navigated to explicitly (lossy UI state). */
export const LAST_FOLDER_KEY = 'bn_last_folder';
const MAX_FOLDER_ID_LENGTH = 64;

/** A folder is live when it exists as a folder in the snapshot and is not invalidated by a pending removal. */
export function isFolderLiveIn(
  snapshot: BookmarkSnapshot | null,
  invalidatedIds: ReadonlySet<string>,
  folderId: string,
): boolean {
  if (!snapshot || !folderId || invalidatedIds.has(folderId)) return false;
  return snapshot.byId.get(folderId)?.kind === 'folder';
}

export interface StartupFolderResolution {
  readonly folderId: string | null;
  /** Mode actually used (settings missing -> 'last'). */
  readonly mode: HomeFolderMode;
  /** True when the requested target was unusable and the default root was used instead. */
  readonly fellBack: boolean;
}

/**
 * Resolves which folder a new tab shows first.
 * - 'last'          -> last explicitly visited folder (localStorage)
 * - 'bookmarks-bar' -> default root
 * - 'fixed'         -> pinned homeFolderId
 * Unusable targets (missing, not a folder, invalidated) fall back to the default root.
 * `settings === null` means preferences have not arrived yet: treated as 'last'.
 */
export function resolveStartupFolder(
  snapshot: BookmarkSnapshot,
  settings: Pick<UserSettings, 'homeFolderMode' | 'homeFolderId'> | null,
  lastFolderId: string | null,
  invalidatedIds: ReadonlySet<string>,
): StartupFolderResolution {
  const mode: HomeFolderMode = settings?.homeFolderMode ?? 'last';
  const target =
    mode === 'last' ? lastFolderId : mode === 'fixed' ? (settings?.homeFolderId ?? '') : null;

  if (target && isFolderLiveIn(snapshot, invalidatedIds, target)) {
    return { folderId: target, mode, fellBack: false };
  }
  return { folderId: pickLiveRootId(snapshot, invalidatedIds), mode, fellBack: Boolean(target) || mode === 'fixed' };
}

/** Default root (bookmarks bar first) when live, otherwise the first live root, otherwise the default root. */
function pickLiveRootId(snapshot: BookmarkSnapshot, invalidatedIds: ReadonlySet<string>): string | null {
  const preferred = getDefaultRootId(snapshot);
  if (preferred && isFolderLiveIn(snapshot, invalidatedIds, preferred)) return preferred;
  return snapshot.rootIds.find((id) => isFolderLiveIn(snapshot, invalidatedIds, id)) ?? preferred;
}

export type StartupPhase = 'waiting' | 'provisional' | 'final';
/** Mirrors the settings store: 'ready' = authoritative read succeeded; 'fallback' = timed out or failed. */
export type PrefsStatus = 'pending' | 'ready' | 'fallback';

export interface StartupStepInput {
  readonly phase: StartupPhase;
  readonly userNavigated: boolean;
  readonly prefsStatus: PrefsStatus;
  readonly waitExpired: boolean;
}

export type StartupStep =
  /** Keep the loading state. */
  | { readonly kind: 'wait' }
  /** Resolve the start folder now (with or without preferences) and move to `nextPhase`. */
  | { readonly kind: 'resolve'; readonly usePrefs: boolean; readonly nextPhase: StartupPhase }
  /** Late authoritative preferences: re-resolve once; commit only if the folder differs. */
  | { readonly kind: 'reresolve' }
  /** Startup is settled for this step: only reconcile against snapshot changes. */
  | { readonly kind: 'reconcile'; readonly nextPhase: StartupPhase };

/**
 * Startup state machine. Only an authoritative read ('ready') finalizes startup; a 'fallback'
 * (store timeout or failure) resolves provisionally so that a late authoritative read can still
 * re-resolve once, unless the user navigated explicitly in between.
 */
export function decideStartupStep(input: StartupStepInput): StartupStep {
  const { phase, userNavigated, prefsStatus, waitExpired } = input;
  if (phase === 'waiting') {
    if (prefsStatus === 'pending' && !waitExpired) return { kind: 'wait' };
    const authoritative = prefsStatus === 'ready';
    return { kind: 'resolve', usePrefs: authoritative, nextPhase: authoritative ? 'final' : 'provisional' };
  }
  if (phase === 'provisional' && prefsStatus === 'ready') {
    return userNavigated ? { kind: 'reconcile', nextPhase: 'final' } : { kind: 'reresolve' };
  }
  return { kind: 'reconcile', nextPhase: phase };
}

function getStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function readLastFolderId(): string | null {
  try {
    const raw = getStorage()?.getItem(LAST_FOLDER_KEY) ?? null;
    if (!raw || raw.length > MAX_FOLDER_ID_LENGTH) return null;
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(raw)) return null;
    return raw;
  } catch {
    return null;
  }
}

/** Written only on explicit user navigation (never on deletion fallback or startup resolution). */
export function writeLastFolderId(folderId: string): void {
  if (!folderId || folderId.length > MAX_FOLDER_ID_LENGTH) return;
  try {
    getStorage()?.setItem(LAST_FOLDER_KEY, folderId);
  } catch {
    // Lossy UI state: a failed write only means the next tab falls back to the bookmarks bar.
  }
}

import type { BookmarkSnapshot, UrlClassification } from '../../domain/types';

export type NavigationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export interface NavigateBookmarkOptions {
  /**
   * Synchronous re-verification hook invoked AFTER `await chrome.tabs.getCurrent()` resolves
   * and IMMEDIATELY BEFORE `chrome.tabs.create()`, preventing stale/deleted/URL-changed bookmarks
   * from opening an outdated target during async tab resolution.
   */
  readonly verifyBeforeCreate?: () => NavigationResult;
}

let navigationInFlight = false;

function isValidChromeId(id: unknown): id is number {
  return typeof id === 'number' && Number.isInteger(id) && id >= 0;
}

/**
 * Shared tab creation used by every navigation entry:
 * - validates the originating tabId & windowId via chrome.tabs.getCurrent();
 * - re-runs `verifyBeforeCreate` right before chrome.tabs.create() (async race guard);
 * - never calls targetless chrome.tabs.update();
 * - guards against concurrent duplicate activations creating unintended duplicate tabs.
 */
async function createTabFromCurrentWindow(
  url: string,
  inBackgroundTab: boolean,
  options?: NavigateBookmarkOptions,
): Promise<NavigationResult> {
  if (options?.verifyBeforeCreate) {
    const preCheck = options.verifyBeforeCreate();
    if (!preCheck.ok) return preCheck;
  }

  if (navigationInFlight) {
    return { ok: false, reason: '导航进行中，已忽略重复触发' };
  }

  navigationInFlight = true;
  try {
    const tabsApi = globalThis.chrome?.tabs;
    if (!tabsApi) {
      return { ok: false, reason: 'Chrome Tabs API 不可用' };
    }

    const currentTab = await tabsApi.getCurrent();
    if (!currentTab || !isValidChromeId(currentTab.id)) {
      return { ok: false, reason: '来源标签页已失效，已取消导航' };
    }
    if (!isValidChromeId(currentTab.windowId)) {
      return { ok: false, reason: '来源窗口已失效，已取消打开' };
    }

    // Async race guard: re-verify live state right before creating the tab
    if (options?.verifyBeforeCreate) {
      const postCheck = options.verifyBeforeCreate();
      if (!postCheck.ok) return postCheck;
    }

    await tabsApi.create({
      url,
      windowId: currentTab.windowId,
      active: !inBackgroundTab,
    });
    return { ok: true };
  } catch {
    return { ok: false, reason: '打开目标页失败，请检查标签页状态或重试' };
  } finally {
    navigationInFlight = false;
  }
}

/**
 * Navigates safely according to the new-tab contract:
 * - Normal open (`inBackgroundTab === false`) opens a NEW foreground tab (`active: true`),
 *   keeping the current Bookmark Native tab open.
 * - Background open (`inBackgroundTab === true`) opens a NEW background tab (`active: false`).
 * - Only the classified constant/parsed `safeHref` is ever used as the target.
 */
export async function navigateBookmark(
  urlInfo: UrlClassification,
  inBackgroundTab: boolean,
  options?: NavigateBookmarkOptions,
): Promise<NavigationResult> {
  if (!urlInfo.canOpen || !urlInfo.safeHref) {
    return { ok: false, reason: urlInfo.reason || '该链接不允许直接打开' };
  }
  return createTabFromCurrentWindow(urlInfo.safeHref, inBackgroundTab, options);
}

/** A bookmark-manager deep link built only from a validated folder ID of the current snapshot. */
export type BookmarkManagerUrl = `chrome://bookmarks/?id=${string}` & {
  readonly __brand: 'BookmarkManagerUrl';
};

const BOOKMARK_MANAGER_ROOT = 'chrome://bookmarks/';
const NUMERIC_ID_RE = /^[0-9]{1,20}$/;

/**
 * Builds `chrome://bookmarks/?id=<folderId>` only for a purely numeric ID (kept as a string, never
 * converted to Number) that is a non-root-container folder in the given snapshot.
 * The bookmark manager can only select folders (URL nodes are rejected by Chrome), so links are refused.
 */
export function buildBookmarkManagerUrl(
  snapshot: BookmarkSnapshot,
  folderId: string,
): BookmarkManagerUrl | null {
  if (!NUMERIC_ID_RE.test(folderId)) return null;
  const entry = snapshot.byId.get(folderId);
  if (!entry || entry.kind !== 'folder') return null;
  return `chrome://bookmarks/?id=${folderId}` as BookmarkManagerUrl;
}

/** Opens the bookmark manager (deep-linked when `url` is provided, otherwise its constant root). */
export function openBookmarkManager(
  url: BookmarkManagerUrl | null,
  inBackgroundTab: boolean,
  options?: NavigateBookmarkOptions,
): Promise<NavigationResult> {
  return createTabFromCurrentWindow(url ?? BOOKMARK_MANAGER_ROOT, inBackgroundTab, options);
}

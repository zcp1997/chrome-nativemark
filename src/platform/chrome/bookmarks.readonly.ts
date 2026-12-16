import type { NativeBookmarkNode } from '../../domain/types';
import { perfEnd, perfStart } from '../../perf/marks';

export type BookmarkChangeEvent =
  | {
      readonly type: 'removed';
      readonly id: string;
      /**
       * Exact link IDs contained in Chrome's native `removeInfo.node` subtree when available
       * (empty array `[]` means an explicitly empty folder; `undefined` means subtree payload was omitted).
       */
      readonly removedLinkIds?: readonly string[];
      /**
       * Descendant folder IDs (excluding the removed root itself) from the same native subtree,
       * so deleted sub-folders are suspended immediately too. `undefined` when subtree info was omitted.
       */
      readonly removedFolderIds?: readonly string[];
    }
  | { readonly type: 'changed'; readonly id: string; readonly url?: string }
  | { readonly type: 'created' }
  | { readonly type: 'moved' }
  | { readonly type: 'childrenReordered' }
  | { readonly type: 'importBegan' }
  | { readonly type: 'importEnded' };

export type BookmarkChangeEventType = BookmarkChangeEvent['type'];

export interface BookmarkChangeHandlers {
  readonly onEvent: (event: BookmarkChangeEvent) => void;
}

export class BookmarksUnavailableError extends Error {
  constructor(message = 'Chrome Bookmarks API is unavailable in this context.') {
    super(message);
    this.name = 'BookmarksUnavailableError';
  }
}

type ReadOnlyBookmarksApi = Pick<
  typeof chrome.bookmarks,
  | 'getTree'
  | 'onCreated'
  | 'onRemoved'
  | 'onChanged'
  | 'onMoved'
  | 'onChildrenReordered'
  | 'onImportBegan'
  | 'onImportEnded'
>;

type RawChromeBookmarkNode = chrome.bookmarks.BookmarkTreeNode & {
  folderType?: string;
  syncing?: boolean;
};

interface MutableBookmarkNode {
  id: string;
  parentId?: string;
  title: string;
  url?: string;
  index?: number;
  folderType?: string;
  syncing?: boolean;
  unmodifiable?: 'managed';
  children?: MutableBookmarkNode[];
}

function getReadOnlyBookmarksApi(): ReadOnlyBookmarksApi {
  const api = globalThis.chrome?.bookmarks;
  if (!api || typeof api.getTree !== 'function') {
    throw new BookmarksUnavailableError();
  }
  return api;
}

/**
 * Iterative explicit-stack tree clone (zero recursion) so arbitrarily deep bookmark trees
 * never overflow the JS call stack in the adapter layer.
 */
function cloneTreeIterative(roots: readonly chrome.bookmarks.BookmarkTreeNode[]): NativeBookmarkNode[] {
  const clonedRoots: MutableBookmarkNode[] = [];
  const stack: Array<{ raw: RawChromeBookmarkNode; targetList: MutableBookmarkNode[] }> = [];

  for (let i = roots.length - 1; i >= 0; i--) {
    const raw = roots[i] as RawChromeBookmarkNode | undefined;
    if (raw) stack.push({ raw, targetList: clonedRoots });
  }

  while (stack.length > 0) {
    const frame = stack.pop()!;
    const { raw, targetList } = frame;
    const clonedChildren: MutableBookmarkNode[] | undefined = raw.children ? [] : undefined;
    const copy: MutableBookmarkNode = {
      id: raw.id,
      parentId: raw.parentId,
      title: raw.title ?? '',
      url: raw.url,
      index: raw.index,
      folderType: raw.folderType,
      syncing: raw.syncing,
      unmodifiable: raw.unmodifiable,
      children: clonedChildren,
    };
    targetList.push(copy);

    if (raw.children && clonedChildren) {
      for (let i = raw.children.length - 1; i >= 0; i--) {
        const child = raw.children[i] as RawChromeBookmarkNode | undefined;
        if (child) stack.push({ raw: child, targetList: clonedChildren });
      }
    }
  }

  return clonedRoots;
}

/**
 * Strictly read-only entry to Chrome native bookmarks.
 * No write APIs (create/update/move/remove/removeTree) are ever referenced or exposed.
 */
export async function readBookmarkTree(): Promise<readonly NativeBookmarkNode[]> {
  const api = getReadOnlyBookmarksApi();
  const apiStart = perfStart();
  const tree = await api.getTree();
  perfEnd('bn:tree-api', apiStart);
  const postStart = perfStart();
  const cloned = cloneTreeIterative(tree);
  perfEnd('bn:tree-post', postStart);
  return cloned;
}

/**
 * Iteratively extracts all deleted link IDs AND descendant folder IDs from Chrome's native `onRemoved`
 * `removeInfo.node` subtree (zero recursion). Returns `undefined` if Chrome omitted node/children info
 * so callers can distinguish an explicit empty folder from missing subtree metadata.
 */
export function extractRemovedIds(
  root: chrome.bookmarks.BookmarkTreeNode | undefined,
): { readonly linkIds: readonly string[]; readonly folderIds: readonly string[] } | undefined {
  if (!root) return undefined;
  if (typeof root.url === 'string') return { linkIds: [root.id], folderIds: [] };
  if (!Array.isArray(root.children)) return undefined;

  const linkIds: string[] = [];
  const folderIds: string[] = [];
  const stack: chrome.bookmarks.BookmarkTreeNode[] = [];
  for (let i = root.children.length - 1; i >= 0; i--) {
    const child = root.children[i];
    if (child) stack.push(child);
  }

  while (stack.length > 0) {
    const node = stack.pop()!;
    if (typeof node.url === 'string') {
      linkIds.push(node.id);
    } else {
      folderIds.push(node.id);
      if (Array.isArray(node.children)) {
        for (let i = node.children.length - 1; i >= 0; i--) {
          const child = node.children[i];
          if (child) stack.push(child);
        }
      }
    }
  }

  return { linkIds, folderIds };
}

/**
 * Subscribes to all 7 read-only Chrome bookmark change events.
 * If any mid-registration addListener throws, already-registered listeners are rolled back in reverse order.
 */
export function subscribeBookmarkChanges(handlers: BookmarkChangeHandlers): () => void {
  const api = getReadOnlyBookmarksApi();

  const onCreated = () => handlers.onEvent({ type: 'created' });
  const onRemoved = (id: string, removeInfo?: { node?: chrome.bookmarks.BookmarkTreeNode }) => {
    const removed = extractRemovedIds(removeInfo?.node);
    handlers.onEvent({
      type: 'removed',
      id,
      removedLinkIds: removed?.linkIds,
      removedFolderIds: removed?.folderIds,
    });
  };
  const onChanged = (id: string, changeInfo?: { title?: string; url?: string }) =>
    handlers.onEvent({
      type: 'changed',
      id,
      url: typeof changeInfo?.url === 'string' ? changeInfo.url : undefined,
    });
  const onMoved = () => handlers.onEvent({ type: 'moved' });
  const onChildrenReordered = () => handlers.onEvent({ type: 'childrenReordered' });
  const onImportBegan = () => handlers.onEvent({ type: 'importBegan' });
  const onImportEnded = () => handlers.onEvent({ type: 'importEnded' });

  const cleanups: Array<() => void> = [];

  try {
    api.onCreated.addListener(onCreated);
    cleanups.push(() => api.onCreated.removeListener(onCreated));

    api.onRemoved.addListener(onRemoved);
    cleanups.push(() => api.onRemoved.removeListener(onRemoved));

    api.onChanged.addListener(onChanged);
    cleanups.push(() => api.onChanged.removeListener(onChanged));

    api.onMoved.addListener(onMoved);
    cleanups.push(() => api.onMoved.removeListener(onMoved));

    api.onChildrenReordered.addListener(onChildrenReordered);
    cleanups.push(() => api.onChildrenReordered.removeListener(onChildrenReordered));

    api.onImportBegan.addListener(onImportBegan);
    cleanups.push(() => api.onImportBegan.removeListener(onImportBegan));

    api.onImportEnded.addListener(onImportEnded);
    cleanups.push(() => api.onImportEnded.removeListener(onImportEnded));
  } catch (err) {
    while (cleanups.length > 0) {
      try {
        cleanups.pop()?.();
      } catch {
        // Ignore secondary cleanup errors during rollback
      }
    }
    throw err;
  }

  return () => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  };
}

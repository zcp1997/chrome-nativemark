import type {
  BookmarkEntry,
  BookmarkOrigin,
  BookmarkSnapshot,
  FolderEntry,
  LinkEntry,
  NativeBookmarkNode,
} from './types';
import { classifyUrl } from './urlPolicy';

const ORIGIN_TAG_LABEL: Readonly<Record<BookmarkOrigin, string>> = {
  managed: '受管',
  account: '账号',
  local: '本地',
  unknown: '未知',
};

function resolveOrigin(node: NativeBookmarkNode): BookmarkOrigin {
  if (node.unmodifiable === 'managed' || node.folderType === 'managed') {
    return 'managed';
  }
  if (node.syncing === true) return 'account';
  if (node.syncing === false) return 'local';
  return 'unknown';
}

function isLinkNode(node: NativeBookmarkNode): boolean {
  return typeof node.url === 'string';
}

function getTopLevelRoots(rawTree: readonly NativeBookmarkNode[]): readonly NativeBookmarkNode[] {
  const container = rawTree[0];
  if (!container) return [];
  // Standard Chrome getTree() returns a single invisible root container [ { id: '0', children: [...] } ]
  if (Array.isArray(container.children) && typeof container.url !== 'string') {
    return container.children;
  }
  return rawTree;
}

/**
 * Builds an immutable read-only BookmarkSnapshot using explicit-stack iterative pre-order DFS.
 * - Zero recursion (handles arbitrarily deep trees without call stack overflow).
 * - O(N) time and O(N) memory (Euler tour intervals [linkStart, linkEnd) eliminate O(D^2)
 *   path copies and ancestor walks, with zero fixed depth cutoff).
 * - Preserves Chrome's exact native children array order within every folder.
 * - Handles 0, 1, or multiple same-type roots (e.g. account + local bookmarks-bar, managed).
 */
export function buildBookmarkSnapshot(
  rawTree: readonly NativeBookmarkNode[],
  revision: number,
): BookmarkSnapshot {
  const topRoots = getTopLevelRoots(rawTree);
  const byId = new Map<string, BookmarkEntry>();
  const rootIds: string[] = [];
  const linkIds: string[] = [];

  // Pre-compute root disambiguation labels (only annotate origin when roots collide by title or are managed)
  const rootTitleCounts = new Map<string, number>();
  for (const r of topRoots) {
    if (isLinkNode(r)) continue;
    const baseTitle = r.title.trim() || '未命名文件夹';
    rootTitleCounts.set(baseTitle, (rootTitleCounts.get(baseTitle) ?? 0) + 1);
  }

  const rootTitleOriginCounts = new Map<string, number>();
  const rootMetaById = new Map<
    string,
    { originTag: string; disambiguatedLabel: string; origin: BookmarkOrigin }
  >();

  for (const r of topRoots) {
    if (isLinkNode(r)) continue;
    const baseTitle = r.title.trim() || '未命名文件夹';
    const origin = resolveOrigin(r);
    const hasTitleCollision = (rootTitleCounts.get(baseTitle) ?? 0) > 1;
    const needsOriginTag = hasTitleCollision || origin === 'managed';
    const baseOriginTag = needsOriginTag ? ORIGIN_TAG_LABEL[origin] : '';

    const key = `${baseTitle}::${baseOriginTag}`;
    const seenIndex = (rootTitleOriginCounts.get(key) ?? 0) + 1;
    rootTitleOriginCounts.set(key, seenIndex);

    const originTag =
      baseOriginTag && seenIndex > 1
        ? `${baseOriginTag} ${seenIndex}`
        : !baseOriginTag && seenIndex > 1
          ? `#${seenIndex}`
          : baseOriginTag;

    const disambiguatedLabel = originTag ? `${baseTitle}（${originTag}）` : baseTitle;
    rootMetaById.set(r.id, { originTag, disambiguatedLabel, origin });
  }

  interface MutableFolderEntry {
    readonly kind: 'folder';
    readonly id: string;
    readonly parentId: string | null;
    readonly title: string;
    readonly displayTitle: string;
    readonly order: number;
    readonly folderType?: string;
    readonly syncing?: boolean;
    readonly unmodifiable?: 'managed';
    readonly origin: BookmarkOrigin;
    readonly originTag: string;
    readonly disambiguatedLabel: string;
    readonly childIds: readonly string[];
    readonly linkStart: number;
    linkEnd: number;
  }

  type StackFrame =
    | {
        readonly phase: 'enter';
        readonly node: NativeBookmarkNode;
        readonly parentId: string | null;
        readonly isRoot: boolean;
      }
    | {
        readonly phase: 'exit';
        readonly folder: MutableFolderEntry;
      };

  const stack: StackFrame[] = [];
  for (let i = topRoots.length - 1; i >= 0; i--) {
    const r = topRoots[i];
    if (r) {
      stack.push({ phase: 'enter', node: r, parentId: null, isRoot: true });
    }
  }

  let dfsOrder = 0;

  while (stack.length > 0) {
    const frame = stack.pop()!;

    if (frame.phase === 'exit') {
      frame.folder.linkEnd = linkIds.length;
      continue;
    }

    const { node, parentId, isRoot } = frame;
    if (byId.has(node.id)) {
      // Defensive guard against duplicate IDs in malformed snapshots
      continue;
    }

    if (isLinkNode(node)) {
      if (parentId === null) {
        // Ignore orphan top-level links outside any root folder
        continue;
      }
      const urlInfo = classifyUrl(node.url ?? '');
      const trimmedTitle = node.title.trim();
      const isUntitled = trimmedTitle.length === 0;
      const displayTitle = isUntitled ? urlInfo.hostLabel : node.title;
      const entry: LinkEntry = {
        kind: 'link',
        id: node.id,
        parentId,
        title: node.title,
        displayTitle,
        isUntitled,
        rawUrl: node.url ?? '',
        order: dfsOrder++,
        syncing: node.syncing,
        unmodifiable: node.unmodifiable,
        urlInfo,
      };
      byId.set(entry.id, entry);
      linkIds.push(entry.id);
    } else {
      const displayTitle = node.title.trim() || '未命名文件夹';
      const rootMeta = isRoot ? rootMetaById.get(node.id) : undefined;
      const origin = rootMeta?.origin ?? resolveOrigin(node);
      const originTag =
        rootMeta?.originTag ?? (origin === 'managed' ? ORIGIN_TAG_LABEL.managed : '');
      const disambiguatedLabel =
        rootMeta?.disambiguatedLabel ??
        (originTag ? `${displayTitle}（${originTag}）` : displayTitle);

      const children = node.children ?? [];
      const childIds: string[] = [];
      const seenChild = new Set<string>();
      for (const c of children) {
        if (!seenChild.has(c.id)) {
          seenChild.add(c.id);
          childIds.push(c.id);
        }
      }

      const folder: MutableFolderEntry = {
        kind: 'folder',
        id: node.id,
        parentId,
        title: node.title,
        displayTitle,
        order: dfsOrder++,
        folderType: node.folderType,
        syncing: node.syncing,
        unmodifiable: node.unmodifiable,
        origin,
        originTag,
        disambiguatedLabel,
        childIds,
        linkStart: linkIds.length,
        linkEnd: linkIds.length,
      };

      byId.set(folder.id, folder);
      if (isRoot) rootIds.push(folder.id);

      // Push exit frame first so it runs strictly after all descendants are visited
      stack.push({ phase: 'exit', folder });

      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (child) {
          stack.push({
            phase: 'enter',
            node: child,
            parentId: folder.id,
            isRoot: false,
          });
        }
      }
    }
  }

  return {
    revision,
    rootIds,
    byId,
    linkIds,
  };
}

/**
 * Returns all descendant link IDs inside a folder in O(k) via Euler tour range [linkStart, linkEnd).
 */
export function getDescendantLinkIds(snapshot: BookmarkSnapshot, folderId: string): readonly string[] {
  const entry = snapshot.byId.get(folderId);
  if (!entry || entry.kind !== 'folder') return [];
  return snapshot.linkIds.slice(entry.linkStart, entry.linkEnd);
}

/**
 * Computes human-readable breadcrumb path string for any bookmark entry on demand (cycle-safe, zero depth cap).
 */
export function getLinkPathStr(snapshot: BookmarkSnapshot, item: LinkEntry): string {
  const chain = getFolderChain(snapshot, item.parentId);
  return chain.map((f) => f.disambiguatedLabel).join(' / ');
}

export function getDefaultRootId(snapshot: BookmarkSnapshot): string | null {
  for (const id of snapshot.rootIds) {
    const entry = snapshot.byId.get(id);
    if (entry?.kind === 'folder' && entry.folderType === 'bookmarks-bar') {
      return id;
    }
  }
  return snapshot.rootIds[0] ?? null;
}

/**
 * Resolves the active folder ID after a snapshot update:
 * 1. Keep currentFolderId if it still exists as a folder.
 * 2. Otherwise walk the previous snapshot's ancestor chain (cycle-safe, zero fixed depth cutoff)
 *    to find the nearest surviving ancestor.
 * 3. Otherwise fall back to the default root (first bookmarks-bar, then first visible root).
 */
export function resolveActiveFolderId(
  snapshot: BookmarkSnapshot,
  prevSnapshot: BookmarkSnapshot | null,
  currentFolderId: string | null,
): string | null {
  if (currentFolderId) {
    const currentEntry = snapshot.byId.get(currentFolderId);
    if (currentEntry?.kind === 'folder') {
      return currentFolderId;
    }

    if (prevSnapshot) {
      const visited = new Set<string>();
      let cursor = prevSnapshot.byId.get(currentFolderId);
      while (cursor && cursor.kind === 'folder' && cursor.parentId !== null) {
        if (visited.has(cursor.id)) break;
        visited.add(cursor.id);

        const candidate = snapshot.byId.get(cursor.parentId);
        if (candidate?.kind === 'folder') {
          return candidate.id;
        }
        cursor = prevSnapshot.byId.get(cursor.parentId);
      }
    }
  }

  return getDefaultRootId(snapshot);
}

/**
 * Returns the breadcrumb chain from root down to `folderId`.
 */
export function getFolderChain(snapshot: BookmarkSnapshot, folderId: string): readonly FolderEntry[] {
  const chain: FolderEntry[] = [];
  const visited = new Set<string>();
  let cursorId: string | null = folderId;

  while (cursorId !== null && !visited.has(cursorId)) {
    visited.add(cursorId);
    const entry = snapshot.byId.get(cursorId);
    if (!entry || entry.kind !== 'folder') break;
    chain.push(entry);
    cursorId = entry.parentId;
  }

  chain.reverse();
  return chain;
}

export interface FolderSectionProjection {
  readonly folder: FolderEntry;
  readonly directLinks: readonly LinkEntry[];
  readonly subFolders: readonly FolderEntry[];
}

export interface GroupedFolderView {
  readonly folder: FolderEntry;
  readonly directLinks: readonly LinkEntry[];
  readonly childSections: readonly FolderSectionProjection[];
}

/**
 * Projects a folder into the user-locked Grouped View:
 * - Top-level direct bookmarks pinned first (preserving exact native order within the group).
 * - Immediate child folders rendered as sections below (each showing its own direct links +
 *   compact chips for deeper nested subfolders, never recursively flattening grandchildren).
 */
export function getGroupedFolderView(
  snapshot: BookmarkSnapshot,
  folderId: string,
): GroupedFolderView | null {
  const entry = snapshot.byId.get(folderId);
  if (!entry || entry.kind !== 'folder') return null;

  const directLinks: LinkEntry[] = [];
  const childSections: FolderSectionProjection[] = [];

  for (const childId of entry.childIds) {
    const child = snapshot.byId.get(childId);
    if (!child) continue;
    if (child.kind === 'link') {
      directLinks.push(child);
    } else {
      const cfLinks: LinkEntry[] = [];
      const cfSubFolders: FolderEntry[] = [];
      for (const grandId of child.childIds) {
        const grand = snapshot.byId.get(grandId);
        if (!grand) continue;
        if (grand.kind === 'link') cfLinks.push(grand);
        else cfSubFolders.push(grand);
      }
      childSections.push({
        folder: child,
        directLinks: cfLinks,
        subFolders: cfSubFolders,
      });
    }
  }

  return {
    folder: entry,
    directLinks,
    childSections,
  };
}

import { describe, expect, it } from 'vitest';
import {
  buildBookmarkSnapshot,
  getDescendantLinkIds,
  getFolderChain,
  getGroupedFolderView,
  getLinkPathStr,
  resolveActiveFolderId,
} from '../../src/domain/snapshot';
import type { LinkEntry, NativeBookmarkNode } from '../../src/domain/types';

describe('snapshot iterative DFS, multi-root disambiguation, and grouped view', () => {
  it('handles a 10,001-level deep bookmark tree in linear memory without stack overflow or 10k depth truncation (S1)', () => {
    const DEPTH = 10_001;
    let current: NativeBookmarkNode = {
      id: 'leaf-link',
      parentId: `d-${DEPTH}`,
      title: 'Deep Leaf',
      url: 'https://deep.example/',
    };
    for (let depth = DEPTH; depth >= 1; depth--) {
      current = {
        id: `d-${depth}`,
        parentId: depth === 1 ? '0' : `d-${depth - 1}`,
        title: `Depth ${depth}`,
        folderType: depth === 1 ? 'bookmarks-bar' : undefined,
        children: [current],
      };
    }
    const rawTree: NativeBookmarkNode[] = [{ id: '0', title: '', children: [current] }];

    const snap = buildBookmarkSnapshot(rawTree, 1);
    expect(snap.rootIds).toEqual(['d-1']);
    expect(snap.linkIds).toEqual(['leaf-link']);
    // S1: Euler interval guarantees root includes leaf even beyond 10,000 levels!
    expect(getDescendantLinkIds(snap, 'd-1')).toEqual(['leaf-link']);
    expect(getFolderChain(snap, `d-${DEPTH}`)).toHaveLength(DEPTH);
    const leafEntry = snap.byId.get('leaf-link') as LinkEntry;
    expect(getLinkPathStr(snap, leafEntry)).toContain(`Depth ${DEPTH}`);

    // Delete deepest folder and verify resolveActiveFolderId walks ancestor chain cleanly past 10,000 levels
    const snapWithoutDeepest = buildBookmarkSnapshot(
      [
        {
          id: '0',
          title: '',
          children: [{ id: 'd-1', parentId: '0', title: 'Depth 1', folderType: 'bookmarks-bar', children: [] }],
        },
      ],
      2,
    );
    expect(resolveActiveFolderId(snapWithoutDeepest, snap, `d-${DEPTH}`)).toBe('d-1');
  });

  it('disambiguates multiple same-title roots by origin (managed > account/local/unknown) and keeps unique root labels clean', () => {
    const rawTree: NativeBookmarkNode[] = [
      {
        id: '0',
        title: '',
        children: [
          { id: 'r-acc', title: '书签栏', folderType: 'bookmarks-bar', syncing: true, children: [] },
          { id: 'r-loc-1', title: '书签栏', folderType: 'bookmarks-bar', syncing: false, children: [] },
          { id: 'r-loc-2', title: '书签栏', folderType: 'bookmarks-bar', syncing: false, children: [] },
          { id: 'r-mng', title: '企业书签', folderType: 'managed', unmodifiable: 'managed', children: [] },
          { id: 'r-oth', title: '其他书签', folderType: 'other', syncing: true, children: [] },
        ],
      },
    ];

    const snap = buildBookmarkSnapshot(rawTree, 1);
    expect(snap.rootIds).toEqual(['r-acc', 'r-loc-1', 'r-loc-2', 'r-mng', 'r-oth']);

    expect(snap.byId.get('r-acc')).toMatchObject({ origin: 'account', originTag: '账号', disambiguatedLabel: '书签栏（账号）' });
    expect(snap.byId.get('r-loc-1')).toMatchObject({ origin: 'local', originTag: '本地', disambiguatedLabel: '书签栏（本地）' });
    expect(snap.byId.get('r-loc-2')).toMatchObject({ origin: 'local', originTag: '本地 2', disambiguatedLabel: '书签栏（本地 2）' });
    expect(snap.byId.get('r-mng')).toMatchObject({ origin: 'managed', originTag: '受管', disambiguatedLabel: '企业书签（受管）' });
    // Unique non-managed root stays clean without noisy tag
    expect(snap.byId.get('r-oth')).toMatchObject({ origin: 'account', originTag: '', disambiguatedLabel: '其他书签' });
  });

  it('projects Grouped View (top direct links pinned first + child folder sections + subfolder chips) preserving native order & duplicate URLs', () => {
    const rawTree: NativeBookmarkNode[] = [
      {
        id: '0',
        title: '',
        children: [
          {
            id: 'bar',
            title: '书签栏',
            folderType: 'bookmarks-bar',
            children: [
              { id: 'l1', title: 'NodeSeek', url: 'https://nodeseek.com/' },
              {
                id: 'f-vps',
                title: 'VPS',
                children: [
                  { id: 'v1', title: 'Monitor', url: 'https://monitor.ops.example:8080/' },
                  {
                    id: 'f-sub',
                    title: '二级目录',
                    children: [{ id: 's1', title: 'Deep', url: 'https://deep.example/' }],
                  },
                ],
              },
              { id: 'l2', title: '', url: 'https://nodeseek.com/' }, // duplicate URL + empty title
            ],
          },
        ],
      },
    ];

    const snap = buildBookmarkSnapshot(rawTree, 1);
    const view = getGroupedFolderView(snap, 'bar');
    expect(view).not.toBeNull();
    expect(view!.directLinks.map((l) => l.id)).toEqual(['l1', 'l2']);
    expect(view!.directLinks[1]).toMatchObject({ isUntitled: true, displayTitle: 'nodeseek.com' });
    expect(view!.childSections).toHaveLength(1);
    expect(view!.childSections[0]!.directLinks.map((l) => l.id)).toEqual(['v1']);
    expect(view!.childSections[0]!.subFolders.map((f) => f.id)).toEqual(['f-sub']);
  });

  it('resolveActiveFolderId walks previous ancestor chain when current folder is deleted and falls back to default root if root vanishes', () => {
    const prevTree: NativeBookmarkNode[] = [
      {
        id: '0',
        title: '',
        children: [
          {
            id: 'bar',
            title: '书签栏',
            folderType: 'bookmarks-bar',
            children: [
              {
                id: 'parent',
                title: 'Parent',
                children: [{ id: 'child', title: 'Child', children: [] }],
              },
            ],
          },
          { id: 'other', title: '其他书签', folderType: 'other', children: [] },
        ],
      },
    ];
    const snap1 = buildBookmarkSnapshot(prevTree, 1);

    // Delete `child` -> must fall back to `parent`
    const tree2: NativeBookmarkNode[] = [
      {
        id: '0',
        title: '',
        children: [
          {
            id: 'bar',
            title: '书签栏',
            folderType: 'bookmarks-bar',
            children: [{ id: 'parent', title: 'Parent', children: [] }],
          },
          { id: 'other', title: '其他书签', folderType: 'other', children: [] },
        ],
      },
    ];
    const snap2 = buildBookmarkSnapshot(tree2, 2);
    expect(resolveActiveFolderId(snap2, snap1, 'child')).toBe('parent');

    // Remove entire `bar` root (e.g. sign out of sync) -> must fall back to remaining `other` root
    const tree3: NativeBookmarkNode[] = [
      {
        id: '0',
        title: '',
        children: [{ id: 'other', title: '其他书签', folderType: 'other', children: [] }],
      },
    ];
    const snap3 = buildBookmarkSnapshot(tree3, 3);
    expect(resolveActiveFolderId(snap3, snap2, 'parent')).toBe('other');
  });
});

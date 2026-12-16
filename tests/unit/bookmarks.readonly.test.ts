import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BookmarksUnavailableError,
  readBookmarkTree,
  subscribeBookmarkChanges,
} from '../../src/platform/chrome/bookmarks.readonly';

function makeEventMock<T extends unknown[] = []>() {
  const listeners = new Set<(...args: T) => void>();
  return {
    listeners,
    addListener: vi.fn((fn: (...args: T) => void) => listeners.add(fn)),
    removeListener: vi.fn((fn: (...args: T) => void) => listeners.delete(fn)),
    fire: (...args: T) => listeners.forEach((fn) => fn(...args)),
  };
}

describe('bookmarks.readonly adapter', () => {
  const originalChrome = globalThis.chrome;

  afterEach(() => {
    globalThis.chrome = originalChrome;
  });

  it('reads tree preserving folderType, syncing, unmodifiable, and order without calling any write API', async () => {
    const writeTrap = vi.fn(() => {
      throw new Error('Write API must NEVER be called');
    });
    const sampleTree = [
      {
        id: '0',
        title: '',
        children: [
          {
            id: '1',
            parentId: '0',
            title: '书签栏',
            folderType: 'bookmarks-bar',
            syncing: true,
            children: [
              { id: '10', parentId: '1', title: 'NodeSeek', url: 'https://nodeseek.com/', index: 0 },
            ],
          },
          {
            id: '2',
            parentId: '0',
            title: '企业书签',
            folderType: 'managed',
            unmodifiable: 'managed' as const,
            children: [],
          },
        ],
      },
    ];

    globalThis.chrome = {
      bookmarks: {
        getTree: vi.fn().mockResolvedValue(sampleTree),
        create: writeTrap,
        update: writeTrap,
        move: writeTrap,
        remove: writeTrap,
        removeTree: writeTrap,
      },
    } as unknown as typeof chrome;

    const tree = await readBookmarkTree();
    expect(tree[0]?.children?.[0]).toMatchObject({
      id: '1',
      folderType: 'bookmarks-bar',
      syncing: true,
    });
    expect(tree[0]?.children?.[1]).toMatchObject({
      id: '2',
      folderType: 'managed',
      unmodifiable: 'managed',
    });
    expect(writeTrap).not.toHaveBeenCalled();
  });

  it('subscribes to and receives all 7 events with exact removeInfo subtree & changeInfo url payloads and removes exact listeners on cleanup', () => {
    const events = {
      onCreated: makeEventMock(),
      onRemoved: makeEventMock<[string, { node?: { id: string; url?: string; children?: unknown[] } }?]>(),
      onChanged: makeEventMock<[string, { title?: string; url?: string }]>(),
      onMoved: makeEventMock(),
      onChildrenReordered: makeEventMock(),
      onImportBegan: makeEventMock(),
      onImportEnded: makeEventMock(),
    };

    globalThis.chrome = {
      bookmarks: {
        getTree: vi.fn(),
        ...events,
      },
    } as unknown as typeof chrome;

    const received: unknown[] = [];
    const unsubscribe = subscribeBookmarkChanges({
      onEvent: (ev) => received.push(ev),
    });

    events.onCreated.fire();
    events.onRemoved.fire('n-del', { node: { id: 'n-del', url: 'https://del.example/' } });
    events.onRemoved.fire('f-del', {
      node: {
        id: 'f-del',
        children: [
          { id: 'c1', url: 'https://c1.example/' },
          { id: 'sub', children: [{ id: 'c2', url: 'chrome://extensions/' }] },
        ],
      },
    });
    events.onRemoved.fire('f-empty', { node: { id: 'f-empty', children: [] } });
    events.onRemoved.fire('f-missing');
    events.onChanged.fire('n-title', { title: 'Renamed Only', url: 'https://same.example/' });
    events.onChanged.fire('n-url', { title: 'Moved URL', url: 'https://new.example/' });
    events.onMoved.fire();
    events.onChildrenReordered.fire();
    events.onImportBegan.fire();
    events.onImportEnded.fire();
    expect(received).toEqual([
      { type: 'created' },
      { type: 'removed', id: 'n-del', removedLinkIds: ['n-del'], removedFolderIds: [] },
      { type: 'removed', id: 'f-del', removedLinkIds: ['c1', 'c2'], removedFolderIds: ['sub'] },
      { type: 'removed', id: 'f-empty', removedLinkIds: [], removedFolderIds: [] },
      { type: 'removed', id: 'f-missing', removedLinkIds: undefined, removedFolderIds: undefined },
      { type: 'changed', id: 'n-title', url: 'https://same.example/' },
      { type: 'changed', id: 'n-url', url: 'https://new.example/' },
      { type: 'moved' },
      { type: 'childrenReordered' },
      { type: 'importBegan' },
      { type: 'importEnded' },
    ]);

    unsubscribe();
    for (const ev of Object.values(events)) {
      expect(ev.listeners.size).toBe(0);
    }
  });

  it('S5: rolls back already-registered listeners when a mid-registration addListener throws', () => {
    const events = {
      onCreated: makeEventMock(),
      onRemoved: makeEventMock(),
      onChanged: {
        listeners: new Set<() => void>(),
        addListener: vi.fn(() => {
          throw new Error('Synthetic listener registration failure');
        }),
        removeListener: vi.fn(),
      },
      onMoved: makeEventMock(),
      onChildrenReordered: makeEventMock(),
      onImportBegan: makeEventMock(),
      onImportEnded: makeEventMock(),
    };

    globalThis.chrome = {
      bookmarks: {
        getTree: vi.fn(),
        ...events,
      },
    } as unknown as typeof chrome;

    expect(() =>
      subscribeBookmarkChanges({
        onEvent: () => {},
      }),
    ).toThrow('Synthetic listener registration failure');

    // Crucial S5 assertion: zero leaked listeners on earlier events
    expect(events.onCreated.listeners.size).toBe(0);
    expect(events.onRemoved.listeners.size).toBe(0);
  });

  it('clones a 1,500-level deep tree iteratively without stack overflow', async () => {
    let node: chrome.bookmarks.BookmarkTreeNode = {
      id: 'deep-leaf',
      title: 'Leaf',
      url: 'https://deep.example/',
      syncing: false,
    };
    for (let i = 1500; i >= 1; i--) {
      node = { id: `f-${i}`, title: `F${i}`, syncing: false, children: [node] };
    }
    globalThis.chrome = {
      bookmarks: {
        getTree: vi.fn().mockResolvedValue([{ id: '0', title: '', syncing: false, children: [node] }]),
      },
    } as unknown as typeof chrome;

    const cloned = await readBookmarkTree();
    let cur = cloned[0]?.children?.[0];
    let depth = 0;
    while (cur?.children?.[0]) {
      cur = cur.children[0];
      depth += 1;
    }
    expect(depth).toBe(1500);
    expect(cur?.id).toBe('deep-leaf');
  });

  it('throws BookmarksUnavailableError when chrome.bookmarks is missing', async () => {
    globalThis.chrome = {} as unknown as typeof chrome;
    await expect(readBookmarkTree()).rejects.toBeInstanceOf(BookmarksUnavailableError);
  });
});

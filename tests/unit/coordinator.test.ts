import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NativeBookmarkNode } from '../../src/domain/types';
import type { BookmarkChangeEvent } from '../../src/platform/chrome/bookmarks.readonly';
import { createSyncCoordinator, type SyncStatus } from '../../src/sync/coordinator';

function makeTree(titles: string[]): NativeBookmarkNode[] {
  return [
    {
      id: '0',
      title: '',
      children: [
        {
          id: 'bar',
          title: '书签栏',
          folderType: 'bookmarks-bar',
          children: titles.map((title, idx) => ({
            id: `b-${idx}`,
            parentId: 'bar',
            title,
            url: `https://site-${idx}.example/`,
          })),
        },
      ],
    },
  ];
}

function makeFolderTree(): NativeBookmarkNode[] {
  return [
    {
      id: '0',
      title: '',
      children: [
        {
          id: 'bar',
          title: '书签栏',
          folderType: 'bookmarks-bar',
          children: [
            { id: 'link-a', parentId: 'bar', title: 'Link A', url: 'https://a.example/' },
            { id: 'link-b', parentId: 'bar', title: 'Link B', url: 'https://b.example/' },
            { id: 'link-safe', parentId: 'bar', title: 'Safe', url: 'https://safe.example/' },
            {
              id: 'sub-folder',
              parentId: 'bar',
              title: 'Sub',
              children: [
                { id: 'sub-link-1', parentId: 'sub-folder', title: 'Sub 1', url: 'https://s1.example/' },
                { id: 'sub-link-2', parentId: 'sub-folder', title: 'Sub 2', url: 'https://s2.example/' },
              ],
            },
            {
              id: 'empty-folder',
              parentId: 'bar',
              title: 'Empty',
              children: [],
            },
          ],
        },
      ],
    },
  ];
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('dual-sequence bookmark sync coordinator (controlled clock)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('enforces peakInFlight === 1 with controlled deferred Promises under continuous burst + 300ms maxWait', async () => {
    vi.useFakeTimers();
    let emitEvent!: (ev: BookmarkChangeEvent) => void;
    let currentInFlight = 0;
    let peakInFlight = 0;
    const pending: Array<Deferred<readonly NativeBookmarkNode[]>> = [];

    const readTree = vi.fn(() => {
      currentInFlight += 1;
      peakInFlight = Math.max(peakInFlight, currentInFlight);
      const d = createDeferred<readonly NativeBookmarkNode[]>();
      pending.push(d);
      return d.promise.finally(() => {
        currentInFlight -= 1;
      });
    });

    const coord = createSyncCoordinator({
      readTree,
      subscribe: ({ onEvent }) => {
        emitEvent = onEvent;
        return () => {};
      },
      isHidden: () => false,
      addVisibilityListener: () => () => {},
    });

    const statuses: SyncStatus[] = [];
    const stop = coord.start((s) => statuses.push(s));

    expect(readTree).toHaveBeenCalledTimes(1);
    pending.shift()!.resolve(makeTree(['Init']));
    await vi.advanceTimersByTimeAsync(0);

    for (let t = 0; t < 8; t++) {
      emitEvent({ type: 'changed', id: 'b-0', url: 'https://site-0.example/' });
      await vi.advanceTimersByTimeAsync(50);
    }
    expect(readTree).toHaveBeenCalledTimes(2);
    expect(peakInFlight).toBe(1);

    pending.shift()!.resolve(makeTree(['Mid']));
    await vi.advanceTimersByTimeAsync(100);
    expect(readTree).toHaveBeenCalledTimes(3);
    expect(peakInFlight).toBe(1);

    pending.shift()!.resolve(makeTree(['Final']));
    await vi.advanceTimersByTimeAsync(0);
    expect(statuses.at(-1)?.snapshot?.revision).toBe(2);
    expect(peakInFlight).toBe(1);
    stop();
  });

  it('R2-B1: honors native removedLinkIds (move-in/move-out/empty folder), compares actual changed url vs rawUrl, and preserves invalidations across stale reads', async () => {
    vi.useFakeTimers();
    let emitEvent!: (ev: BookmarkChangeEvent) => void;
    const staleRead = createDeferred<readonly NativeBookmarkNode[]>();

    const readTree = vi
      .fn<() => Promise<readonly NativeBookmarkNode[]>>()
      .mockResolvedValueOnce(makeFolderTree())
      .mockRejectedValueOnce(new Error('Refresh failure #1'))
      .mockImplementationOnce(() => staleRead.promise)
      .mockResolvedValueOnce(makeTree(['Fresh']));

    const coord = createSyncCoordinator({
      readTree,
      subscribe: ({ onEvent }) => {
        emitEvent = onEvent;
        return () => {};
      },
      isHidden: () => false,
      addVisibilityListener: () => () => {},
    });

    const statuses: SyncStatus[] = [];
    const stop = coord.start((s) => statuses.push(s));
    await vi.advanceTimersByTimeAsync(0);
    expect(statuses.at(-1)?.invalidatedIds.size).toBe(0);

    // 1. Real Chrome pure title rename STILL carries the exact same url -> MUST NOT invalidate link-safe!
    emitEvent({ type: 'changed', id: 'link-safe', url: 'https://safe.example/' });
    expect(statuses.at(-1)?.invalidatedIds.has('link-safe')).toBe(false);

    // 2. Real URL change (differs from committed rawUrl) -> MUST invalidate link-b!
    emitEvent({ type: 'changed', id: 'link-b', url: 'https://b-new.example/' });
    expect(statuses.at(-1)?.invalidatedIds.has('link-b')).toBe(true);

    // 3. Move link-a INTO sub-folder and move sub-link-1 OUT of sub-folder, then delete sub-folder:
    // Chrome's native removeInfo.node contains [link-a, sub-link-2] (NOT sub-link-1!).
    emitEvent({ type: 'moved' });
    emitEvent({ type: 'removed', id: 'sub-folder', removedLinkIds: ['link-a', 'sub-link-2'] });
    // Also delete empty-folder explicitly (`removedLinkIds: []`)
    emitEvent({ type: 'removed', id: 'empty-folder', removedLinkIds: [] });

    const invalidAfterMoves = statuses.at(-1)!.invalidatedIds;
    expect(invalidAfterMoves.has('link-a')).toBe(true); // moved in then deleted -> invalidated!
    expect(invalidAfterMoves.has('sub-link-2')).toBe(true); // stayed in deleted folder -> invalidated!
    expect(invalidAfterMoves.has('sub-link-1')).toBe(false); // moved OUT before delete -> NOT falsely invalidated!
    expect(invalidAfterMoves.has('link-safe')).toBe(false);

    // 4. Refresh fails -> invalidations remain active while snapshot is preserved
    await vi.advanceTimersByTimeAsync(100);
    expect(statuses.at(-1)?.refreshError).toContain('同步失败');
    expect(statuses.at(-1)?.invalidatedIds.has('link-a')).toBe(true);
    expect(statuses.at(-1)?.invalidatedIds.has('link-b')).toBe(true);

    // 5. Fallback when native subtree is omitted (`removedLinkIds: undefined`) uses Euler range on old snapshot
    emitEvent({ type: 'removed', id: 'sub-folder', removedLinkIds: undefined });
    expect(statuses.at(-1)?.invalidatedIds.has('sub-link-1')).toBe(true);

    // 6. Explicit retry starts read #3; while #3 is in flight, link-safe is deleted -> stale #3 MUST NOT clear link-safe!
    coord.retry();
    emitEvent({ type: 'removed', id: 'link-safe', removedLinkIds: ['link-safe'] });
    staleRead.resolve(makeFolderTree());
    await vi.advanceTimersByTimeAsync(0);
    expect(statuses.at(-1)?.invalidatedIds.has('link-safe')).toBe(true);

    // 7. Follow-up authoritative read #4 commits -> clears all reflected invalidations
    await vi.advanceTimersByTimeAsync(600);
    expect(readTree).toHaveBeenCalledTimes(4);
    expect(statuses.at(-1)?.refreshError).toBeNull();
    expect(statuses.at(-1)?.invalidatedIds.size).toBe(0);
    stop();
  });

  it('v1.3 S11: deleting a folder subtree suspends descendant FOLDER ids too (native payload and old-snapshot fallback), and reuses the invalidatedIds reference while unchanged', async () => {
    vi.useFakeTimers();
    let emitEvent!: (ev: BookmarkChangeEvent) => void;
    const nested: NativeBookmarkNode[] = [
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
                id: 'outer',
                parentId: 'bar',
                title: 'Outer',
                children: [
                  {
                    id: 'inner',
                    parentId: 'outer',
                    title: 'Inner',
                    children: [
                      { id: 'deep', parentId: 'inner', title: 'Deep', children: [] },
                      { id: 'leaf', parentId: 'inner', title: 'Leaf', url: 'https://leaf.example/' },
                    ],
                  },
                ],
              },
              { id: 'other', parentId: 'bar', title: 'Other', children: [] },
            ],
          },
        ],
      },
    ];
    const readTree = vi
      .fn<() => Promise<readonly NativeBookmarkNode[]>>()
      .mockResolvedValueOnce(nested)
      .mockRejectedValue(new Error('outage'));
    const coord = createSyncCoordinator({
      readTree,
      subscribe: ({ onEvent }) => {
        emitEvent = onEvent;
        return () => {};
      },
      isHidden: () => false,
      addVisibilityListener: () => () => {},
    });
    const statuses: SyncStatus[] = [];
    const stop = coord.start((s) => statuses.push(s));
    await vi.advanceTimersByTimeAsync(0);
    const emptyRef = statuses.at(-1)!.invalidatedIds;
    expect(emptyRef.size).toBe(0);

    // Native payload path
    emitEvent({ type: 'removed', id: 'outer', removedLinkIds: ['leaf'], removedFolderIds: ['inner', 'deep'] });
    const afterNative = statuses.at(-1)!.invalidatedIds;
    for (const id of ['outer', 'inner', 'deep', 'leaf']) expect(afterNative.has(id)).toBe(true);
    expect(afterNative.has('other')).toBe(false);

    // Unrelated emit with unchanged membership reuses the same Set reference
    emitEvent({ type: 'changed', id: 'leaf', url: 'https://leaf.example/' });
    await vi.advanceTimersByTimeAsync(100);
    expect(statuses.at(-1)!.invalidatedIds).toBe(afterNative);
    stop();

    // Fallback path: payload omitted -> walk the old committed snapshot for descendant folders
    const readTree2 = vi
      .fn<() => Promise<readonly NativeBookmarkNode[]>>()
      .mockResolvedValueOnce(nested)
      .mockRejectedValue(new Error('outage'));
    const coord2 = createSyncCoordinator({
      readTree: readTree2,
      subscribe: ({ onEvent }) => {
        emitEvent = onEvent;
        return () => {};
      },
      isHidden: () => false,
      addVisibilityListener: () => () => {},
    });
    const statuses2: SyncStatus[] = [];
    const stop2 = coord2.start((s) => statuses2.push(s));
    await vi.advanceTimersByTimeAsync(0);
    emitEvent({ type: 'removed', id: 'outer', removedLinkIds: undefined });
    const afterFallback = statuses2.at(-1)!.invalidatedIds;
    for (const id of ['outer', 'inner', 'deep', 'leaf']) expect(afterFallback.has(id)).toBe(true);
    expect(afterFallback.has('other')).toBe(false);
    stop2();
  });

  it('R2-B2: tracks visibilityEpoch across in-flight reads, coalesces same-epoch reveal bursts, and consumes queued retry on reveal without double-reading', async () => {
    vi.useFakeTimers();
    let triggerReveal!: () => void;
    let triggerHide!: () => void;
    let hidden = false;

    const read1 = createDeferred<readonly NativeBookmarkNode[]>();
    const read2 = createDeferred<readonly NativeBookmarkNode[]>();
    const read3 = createDeferred<readonly NativeBookmarkNode[]>();
    const read4 = createDeferred<readonly NativeBookmarkNode[]>();
    const reads = [read1, read2, read3, read4];
    let idx = 0;

    const readTree = vi.fn(() => {
      const next = reads[idx++];
      if (!next) return Promise.resolve(makeTree(['Overflow']));
      return next.promise;
    });

    const coord = createSyncCoordinator({
      readTree,
      subscribe: () => () => {},
      isHidden: () => hidden,
      addVisibilityListener: (onReveal, onHide) => {
        triggerReveal = onReveal;
        triggerHide = onHide ?? (() => {});
        return () => {};
      },
    });

    const statuses: SyncStatus[] = [];
    const stop = coord.start((s) => statuses.push(s));

    // Read #1 (initial boot, epoch 0) is in flight capturing A
    expect(readTree).toHaveBeenCalledTimes(1);

    // Page hides (epoch 0 -> 1), data changes to B (missed event), page reveals while read #1 is STILL in flight!
    hidden = true;
    triggerHide();
    hidden = false;
    triggerReveal();

    // Release read #1 (stale A) -> MUST immediately launch read #2 (epoch 1) to fetch B!
    read1.resolve(makeTree(['Snapshot A']));
    await vi.advanceTimersByTimeAsync(0);
    expect(readTree).toHaveBeenCalledTimes(2);

    // Duplicate reveal notification in the SAME epoch 1 while read #2 is in flight -> COALESCED (no read #3)!
    triggerReveal();
    read2.resolve(makeTree(['Snapshot B']));
    await vi.advanceTimersByTimeAsync(0);
    expect(readTree).toHaveBeenCalledTimes(2);
    const linkB = statuses.at(-1)?.snapshot?.byId.get('b-0');
    expect(linkB?.kind === 'link' ? linkB.title : '').toBe('Snapshot B');

    // Now test the retry-before-hide scenario:
    // Start read #3 via reveal, queue explicit retry(), hide BEFORE read #3 finishes, settle read #3 while hidden, then reveal ->
    // MUST execute ONLY 1 authoritative read (#4), NEVER 2 (#4 + #5)!
    triggerReveal();
    expect(readTree).toHaveBeenCalledTimes(3);
    coord.retry();
    hidden = true;
    triggerHide();
    read3.resolve(makeTree(['Mid']));
    await vi.advanceTimersByTimeAsync(0);
    expect(readTree).toHaveBeenCalledTimes(3); // stays deferred while hidden

    hidden = false;
    triggerReveal();
    expect(readTree).toHaveBeenCalledTimes(4);
    read4.resolve(makeTree(['Snapshot C']));
    await vi.advanceTimersByTimeAsync(200);
    expect(readTree).toHaveBeenCalledTimes(4); // exact single reconcile, zero duplicate read #5!
    const linkC = statuses.at(-1)?.snapshot?.byId.get('b-0');
    expect(linkC?.kind === 'link' ? linkC.title : '').toBe('Snapshot C');
    stop();
  });

  it('B2.2: explicit retry() during an in-flight failing read is never swallowed and executes once without busy-looping', async () => {
    vi.useFakeTimers();
    let emitEvent!: (ev: BookmarkChangeEvent) => void;
    const inFlightFailure = createDeferred<readonly NativeBookmarkNode[]>();

    const readTree = vi
      .fn<() => Promise<readonly NativeBookmarkNode[]>>()
      .mockResolvedValueOnce(makeTree(['Initial']))
      .mockRejectedValueOnce(new Error('Failure #1'))
      .mockImplementationOnce(() => inFlightFailure.promise)
      .mockResolvedValueOnce(makeTree(['Recovered After Retry']));

    const coord = createSyncCoordinator({
      readTree,
      subscribe: ({ onEvent }) => {
        emitEvent = onEvent;
        return () => {};
      },
      isHidden: () => false,
      addVisibilityListener: () => () => {},
    });

    const statuses: SyncStatus[] = [];
    const stop = coord.start((s) => statuses.push(s));
    await vi.advanceTimersByTimeAsync(0);
    expect(readTree).toHaveBeenCalledTimes(1);

    emitEvent({ type: 'changed', id: 'b-0', url: 'https://site-0.example/' });
    await vi.advanceTimersByTimeAsync(100);
    expect(readTree).toHaveBeenCalledTimes(2);
    expect(statuses.at(-1)?.refreshError).toContain('同步失败');

    emitEvent({ type: 'changed', id: 'b-0', url: 'https://site-0.example/' });
    await vi.advanceTimersByTimeAsync(550);
    expect(readTree).toHaveBeenCalledTimes(3);

    coord.retry();
    expect(readTree).toHaveBeenCalledTimes(3);

    inFlightFailure.reject(new Error('Failure #2'));
    await vi.advanceTimersByTimeAsync(0);

    expect(readTree).toHaveBeenCalledTimes(4);
    expect(statuses.at(-1)?.refreshError).toBeNull();
    const link0 = statuses.at(-1)?.snapshot?.byId.get('b-0');
    expect(link0?.kind === 'link' ? link0.title : '').toBe('Recovered After Retry');
    stop();
  });

  it('S2: applies bounded exponential backoff on consecutive event-driven failures while allowing immediate explicit retry', async () => {
    vi.useFakeTimers();
    let emitEvent!: (ev: BookmarkChangeEvent) => void;
    let shouldFail = true;

    const readTree = vi
      .fn<() => Promise<readonly NativeBookmarkNode[]>>()
      .mockResolvedValueOnce(makeTree(['Base']))
      .mockImplementation(async () => {
        if (shouldFail) throw new Error('Persistent Chrome API outage');
        return makeTree(['Back Online']);
      });

    const coord = createSyncCoordinator({
      readTree,
      subscribe: ({ onEvent }) => {
        emitEvent = onEvent;
        return () => {};
      },
      isHidden: () => false,
      addVisibilityListener: () => () => {},
    });

    const statuses: SyncStatus[] = [];
    const stop = coord.start((s) => statuses.push(s));
    await vi.advanceTimersByTimeAsync(0);
    expect(readTree).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 20; i++) {
      emitEvent({ type: 'changed', id: 'b-0', url: 'https://site-0.example/' });
      await vi.advanceTimersByTimeAsync(250);
    }
    const callsDuringOutage = readTree.mock.calls.length - 1;
    expect(callsDuringOutage).toBeGreaterThanOrEqual(2);
    expect(callsDuringOutage).toBeLessThanOrEqual(6);

    await vi.advanceTimersByTimeAsync(11_000);
    const callsAfterSettle = readTree.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(readTree.mock.calls.length).toBe(callsAfterSettle);

    shouldFail = false;
    coord.retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(readTree.mock.calls.length).toBe(callsAfterSettle + 1);
    expect(statuses.at(-1)?.refreshError).toBeNull();
    stop();
  });

  it('dual-sequence 46s continuous import (11,500 onCreated + concurrent delete/move/change, 20s banner, 5s idle watchdog, hidden deferral)', async () => {
    vi.useFakeTimers();
    let emitEvent!: (ev: BookmarkChangeEvent) => void;
    let triggerReveal!: () => void;
    let triggerHide!: () => void;
    let hidden = false;
    let currentInFlight = 0;
    let peakInFlight = 0;

    let resolveDeleteRead!: (tree: NativeBookmarkNode[]) => void;
    let callNum = 0;
    const readTree = vi.fn<() => Promise<readonly NativeBookmarkNode[]>>(() => {
      callNum += 1;
      currentInFlight += 1;
      peakInFlight = Math.max(peakInFlight, currentInFlight);
      if (callNum === 1) {
        return Promise.resolve(makeTree(['A', 'B'])).finally(() => {
          currentInFlight -= 1;
        });
      }
      if (callNum === 2) {
        return new Promise<readonly NativeBookmarkNode[]>((r) => {
          resolveDeleteRead = r;
        }).finally(() => {
          currentInFlight -= 1;
        });
      }
      return Promise.resolve(makeTree(['A', `Imported-${callNum}`])).finally(() => {
        currentInFlight -= 1;
      });
    });

    const coord = createSyncCoordinator({
      readTree,
      subscribe: ({ onEvent }) => {
        emitEvent = onEvent;
        return () => {};
      },
      now: () => Date.now(),
      isHidden: () => hidden,
      addVisibilityListener: (onReveal, onHide) => {
        triggerReveal = onReveal;
        triggerHide = onHide ?? (() => {});
        return () => {};
      },
    });

    const statuses: SyncStatus[] = [];
    const stop = coord.start((s) => statuses.push(s));
    await vi.advanceTimersByTimeAsync(0);
    expect(readTree).toHaveBeenCalledTimes(1);

    emitEvent({ type: 'importBegan' });
    expect(statuses.at(-1)?.isImporting).toBe(true);

    emitEvent({ type: 'removed', id: 'b-1', removedLinkIds: ['b-1'] });
    await vi.advanceTimersByTimeAsync(100);
    expect(readTree).toHaveBeenCalledTimes(2);

    for (let i = 0; i < 500; i++) emitEvent({ type: 'created' });
    resolveDeleteRead(makeTree(['A']));
    await vi.advanceTimersByTimeAsync(0);
    expect(statuses.at(-1)?.snapshot?.linkIds).toEqual(['b-0']);

    for (let sec = 1; sec <= 46; sec++) {
      await vi.advanceTimersByTimeAsync(1_000);
      for (let k = 0; k < 250; k++) emitEvent({ type: 'created' });
      if (sec === 15) emitEvent({ type: 'moved' });
      if (sec === 30) emitEvent({ type: 'changed', id: 'b-0', url: 'https://site-0.example/' });
    }
    expect(statuses.at(-1)?.isImporting).toBe(true);
    expect(statuses.at(-1)?.showSlowImportBanner).toBe(true);

    hidden = true;
    triggerHide();
    const callsBeforeSilence = readTree.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_100);
    expect(statuses.at(-1)?.isImporting).toBe(false);
    expect(statuses.at(-1)?.showSlowImportBanner).toBe(false);
    expect(readTree.mock.calls.length).toBe(callsBeforeSilence);

    hidden = false;
    triggerReveal();
    await vi.advanceTimersByTimeAsync(0);
    expect(readTree.mock.calls.length).toBe(callsBeforeSilence + 1);
    expect(peakInFlight).toBe(1);
    stop();
  });

  it('S7: importBegan with zero onCreated recovers at 5s silence, and late/duplicate importEnded is idempotent', async () => {
    vi.useFakeTimers();
    let emitEvent!: (ev: BookmarkChangeEvent) => void;
    const readTree = vi.fn(async () => makeTree(['A']));

    const coord = createSyncCoordinator({
      readTree,
      subscribe: ({ onEvent }) => {
        emitEvent = onEvent;
        return () => {};
      },
      now: () => Date.now(),
      isHidden: () => false,
      addVisibilityListener: () => () => {},
    });

    const statuses: SyncStatus[] = [];
    const stop = coord.start((s) => statuses.push(s));
    await vi.advanceTimersByTimeAsync(0);
    expect(readTree).toHaveBeenCalledTimes(1);

    // importBegan followed by 0 created events -> 5s silence watchdog MUST release suppression & reconcile
    emitEvent({ type: 'importBegan' });
    expect(statuses.at(-1)?.isImporting).toBe(true);
    await vi.advanceTimersByTimeAsync(5_100);
    expect(statuses.at(-1)?.isImporting).toBe(false);
    expect(readTree).toHaveBeenCalledTimes(2);

    // Late and duplicate importEnded events are idempotent and reconcile cleanly
    emitEvent({ type: 'importEnded' });
    emitEvent({ type: 'importEnded' });
    await vi.advanceTimersByTimeAsync(120);
    expect(statuses.at(-1)?.isImporting).toBe(false);
    expect(readTree).toHaveBeenCalledTimes(3);
    stop();
  });

  it('v0.3.0 B4: isSnapshotSettled is live — a move, an import (with or without importBegan) or a failed read unsettles the committed snapshot until a newer read commits', async () => {
    vi.useFakeTimers();
    let emitEvent!: (ev: BookmarkChangeEvent) => void;
    let hidden = false;
    let fail = false;
    const gate = { current: null as Deferred<readonly NativeBookmarkNode[]> | null };
    const readTree = vi.fn(async () => {
      if (gate.current) return gate.current.promise;
      if (fail) throw new Error('outage');
      return makeFolderTree();
    });
    const coord = createSyncCoordinator({
      readTree,
      subscribe: ({ onEvent }) => {
        emitEvent = onEvent;
        return () => {};
      },
      isHidden: () => hidden,
      addVisibilityListener: () => () => {},
    });
    const statuses: SyncStatus[] = [];
    const stop = coord.start((st) => statuses.push(st));
    await vi.advanceTimersByTimeAsync(0);
    const s1 = statuses.at(-1)!.snapshot!;
    expect(coord.isSnapshotSettled(s1)).toBe(true);

    // A move emits no status by itself, but the committed snapshot is stale from that moment on
    const before = statuses.length;
    emitEvent({ type: 'moved' });
    expect(statuses.length).toBe(before);
    expect(coord.isSnapshotSettled(s1)).toBe(false);
    await vi.advanceTimersByTimeAsync(400);
    const s2 = statuses.at(-1)!.snapshot!;
    expect(s2).not.toBe(s1);
    expect(coord.isSnapshotSettled(s1)).toBe(false);
    expect(coord.isSnapshotSettled(s2)).toBe(true);

    // Normal import: unsettled while importing and until the post-import read commits
    emitEvent({ type: 'importBegan' });
    expect(coord.isSnapshotSettled(s2)).toBe(false);
    gate.current = createDeferred();
    emitEvent({ type: 'importEnded' });
    await vi.advanceTimersByTimeAsync(400);
    expect(readTree).toHaveBeenCalledTimes(3);
    expect(coord.isSnapshotSettled(s2)).toBe(false); // read in flight
    gate.current.resolve(makeFolderTree());
    gate.current = null;
    await vi.advanceTimersByTimeAsync(0);
    const s3 = statuses.at(-1)!.snapshot!;
    expect(coord.isSnapshotSettled(s3)).toBe(true);

    // importEnded without importBegan on a hidden page: no read happens, isImporting stays false,
    // yet the snapshot is no longer authoritative
    hidden = true;
    emitEvent({ type: 'importEnded' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(statuses.at(-1)!.isImporting).toBe(false);
    expect(statuses.at(-1)!.snapshot).toBe(s3);
    expect(coord.isSnapshotSettled(s3)).toBe(false);

    // A failed refresh keeps the old snapshot but never settles it
    hidden = false;
    fail = true;
    coord.retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(statuses.at(-1)!.refreshError).not.toBeNull();
    expect(coord.isSnapshotSettled(s3)).toBe(false);
    stop();
  });

  it('ignores late in-flight read responses after coordinator disposal', async () => {
    vi.useFakeTimers();
    const lateRead = createDeferred<readonly NativeBookmarkNode[]>();
    const readTree = vi.fn(() => lateRead.promise);

    const coord = createSyncCoordinator({
      readTree,
      subscribe: () => () => {},
      isHidden: () => false,
      addVisibilityListener: () => () => {},
    });

    const statuses: SyncStatus[] = [];
    const stop = coord.start((s) => statuses.push(s));
    const countBeforeStop = statuses.length;

    stop();
    lateRead.resolve(makeTree(['Late']));
    await vi.advanceTimersByTimeAsync(0);
    expect(statuses.length).toBe(countBeforeStop);
  });
});

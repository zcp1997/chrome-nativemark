import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyUrl } from '../../src/domain/urlPolicy';
import { buildBookmarkSnapshot } from '../../src/domain/snapshot';
import type { NativeBookmarkNode } from '../../src/domain/types';
import {
  buildBookmarkManagerUrl,
  navigateBookmark,
  openBookmarkManager,
} from '../../src/platform/chrome/navigation';

describe('navigateBookmark v1.2 new-tab popup safety', () => {
  const originalChrome = globalThis.chrome;

  afterEach(() => {
    globalThis.chrome = originalChrome;
    vi.restoreAllMocks();
  });

  it('opens a new foreground tab (active: true) on normal click and background tab (active: false) on background trigger', async () => {
    const create = vi.fn().mockResolvedValue({});
    const update = vi.fn().mockResolvedValue({});
    const getCurrent = vi.fn().mockResolvedValue({ id: 42, windowId: 7 });

    globalThis.chrome = {
      tabs: { getCurrent, create, update },
    } as unknown as typeof chrome;

    const internalInfo = classifyUrl('chrome://extensions/');
    expect(await navigateBookmark(internalInfo, false)).toEqual({ ok: true });
    expect(create).toHaveBeenCalledWith({
      url: 'chrome://extensions/',
      windowId: 7,
      active: true,
    });
    expect(update).not.toHaveBeenCalled();

    expect(await navigateBookmark(internalInfo, true)).toEqual({ ok: true });
    expect(create).toHaveBeenCalledWith({
      url: 'chrome://extensions/',
      windowId: 7,
      active: false,
    });

    const httpInfo = classifyUrl('https://nodeseek.com/');
    expect(await navigateBookmark(httpInfo, false)).toEqual({ ok: true });
    expect(create).toHaveBeenLastCalledWith({
      url: 'https://nodeseek.com/',
      windowId: 7,
      active: true,
    });
  });

  it('aborts safely on missing or negative tabId/windowId without calling chrome.tabs.create or update', async () => {
    const create = vi.fn().mockResolvedValue({});
    const update = vi.fn().mockResolvedValue({});
    const getCurrent = vi.fn();

    globalThis.chrome = {
      tabs: { getCurrent, create, update },
    } as unknown as typeof chrome;

    const info = classifyUrl('chrome://flags/');

    getCurrent.mockResolvedValue(undefined);
    expect((await navigateBookmark(info, false)).ok).toBe(false);

    getCurrent.mockResolvedValue({ id: -1, windowId: 7 });
    expect((await navigateBookmark(info, false)).ok).toBe(false);

    getCurrent.mockResolvedValue({ id: 42, windowId: -1 });
    expect((await navigateBookmark(info, true)).ok).toBe(false);

    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('ignores concurrent duplicate activations while a navigation is in flight', async () => {
    let resolveCreate!: () => void;
    const create = vi.fn().mockImplementation(
      () => new Promise<void>((r) => (resolveCreate = r)),
    );
    const getCurrent = vi.fn().mockResolvedValue({ id: 10, windowId: 3 });

    globalThis.chrome = {
      tabs: { getCurrent, create, update: vi.fn() },
    } as unknown as typeof chrome;

    const info = classifyUrl('https://nodeseek.com/');
    const first = navigateBookmark(info, true);
    const second = await navigateBookmark(info, true);
    expect(second.ok).toBe(false);

    resolveCreate();
    expect(await first).toEqual({ ok: true });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('catches rejected tabs API promises and refuses blocked/file URLs cleanly', async () => {
    const getCurrent = vi.fn().mockRejectedValue(new Error('Extension context invalidated'));
    globalThis.chrome = { tabs: { getCurrent } } as unknown as typeof chrome;

    expect((await navigateBookmark(classifyUrl('chrome://flags/'), false)).ok).toBe(false);

    getCurrent.mockClear();
    expect((await navigateBookmark(classifyUrl('javascript:alert(1)'), false)).ok).toBe(false);
    expect((await navigateBookmark(classifyUrl('file:///tmp/a.pdf'), true)).ok).toBe(false);
    expect(getCurrent).not.toHaveBeenCalled();
  });

  it('B1: aborts before chrome.tabs.create() when bookmark is deleted or URL-changed while getCurrent() is pending', async () => {
    let resolveCurrent!: (tab: { id: number; windowId: number }) => void;
    const getCurrent = vi.fn().mockImplementation(
      () => new Promise<{ id: number; windowId: number }>((r) => (resolveCurrent = r)),
    );
    const create = vi.fn().mockResolvedValue({});
    globalThis.chrome = { tabs: { getCurrent, create } } as unknown as typeof chrome;

    let stillValid = true;
    const pending = navigateBookmark(classifyUrl('https://old.example/'), true, {
      verifyBeforeCreate: () =>
        stillValid ? { ok: true } : { ok: false, reason: '该书签已删除或链接已变更，已取消打开' },
    });

    // Mutate live state while getCurrent() is still pending
    stillValid = false;
    resolveCurrent({ id: 9, windowId: 2 });

    const res = await pending;
    expect(res.ok).toBe(false);
    expect(create).not.toHaveBeenCalled();
  });
  it('v1.3 buildBookmarkManagerUrl accepts only numeric folder IDs present in the current snapshot', () => {
    const tree: NativeBookmarkNode[] = [
      {
        id: '0',
        title: '',
        children: [
          {
            id: '1',
            title: '书签栏',
            folderType: 'bookmarks-bar',
            children: [
              { id: '10', parentId: '1', title: 'Work', children: [] },
              { id: '11', parentId: '1', title: 'Link', url: 'https://a.example/' },
              { id: 'abc', parentId: '1', title: 'Weird', children: [] },
            ],
          },
        ],
      },
    ];
    const snap = buildBookmarkSnapshot(tree, 1);
    expect(buildBookmarkManagerUrl(snap, '10')).toBe('chrome://bookmarks/?id=10');
    expect(buildBookmarkManagerUrl(snap, '1')).toBe('chrome://bookmarks/?id=1');
    expect(buildBookmarkManagerUrl(snap, '11')).toBeNull(); // link, not folder
    expect(buildBookmarkManagerUrl(snap, '0')).toBeNull(); // hidden root container is not in snapshot
    expect(buildBookmarkManagerUrl(snap, '999')).toBeNull(); // not in snapshot
    expect(buildBookmarkManagerUrl(snap, 'abc')).toBeNull(); // non-numeric
    expect(buildBookmarkManagerUrl(snap, '10&x=1')).toBeNull();
    expect(buildBookmarkManagerUrl(snap, '')).toBeNull();
  });

  it('v1.3 openBookmarkManager creates a tab with the built URL (or constant root) and honors verifyBeforeCreate', async () => {
    const create = vi.fn().mockResolvedValue({});
    const getCurrent = vi.fn().mockResolvedValue({ id: 42, windowId: 7 });
    globalThis.chrome = { tabs: { getCurrent, create } } as unknown as typeof chrome;
    const tree: NativeBookmarkNode[] = [
      { id: '0', title: '', children: [{ id: '5', title: 'Bar', folderType: 'bookmarks-bar', children: [] }] },
    ];
    const snap = buildBookmarkSnapshot(tree, 1);
    expect(await openBookmarkManager(buildBookmarkManagerUrl(snap, '5'), false)).toEqual({ ok: true });
    expect(create).toHaveBeenLastCalledWith({ url: 'chrome://bookmarks/?id=5', windowId: 7, active: true });
    expect(await openBookmarkManager(null, true)).toEqual({ ok: true });
    expect(create).toHaveBeenLastCalledWith({ url: 'chrome://bookmarks/', windowId: 7, active: false });

    let calls = 0;
    const res = await openBookmarkManager(buildBookmarkManagerUrl(snap, '5'), false, {
      verifyBeforeCreate: () => (++calls === 1 ? { ok: true } : { ok: false, reason: 'gone' }),
    });
    expect(res).toEqual({ ok: false, reason: 'gone' });
    expect(create).toHaveBeenCalledTimes(2);
  });
});

describe('search activation consistency (contract C)', () => {
  const originalChrome = globalThis.chrome;

  afterEach(() => {
    globalThis.chrome = originalChrome;
    vi.restoreAllMocks();
  });

  it('rejects activation when the result index revision lags the live snapshot', async () => {
    const { captureActivationContext, STALE_RESULT_MESSAGE } = await import('../../src/search/compose');
    const check = captureActivationContext(
      { getSession: () => 1, getQueryGen: () => 5, getLiveRevision: () => 8 },
      7,
    );
    expect(check()).toEqual({ ok: false, reason: STALE_RESULT_MESSAGE });
    const fresh = captureActivationContext(
      { getSession: () => 1, getQueryGen: () => 5, getLiveRevision: () => 8 },
      8,
    );
    expect(fresh()).toEqual({ ok: true });
  });

  it('a query change while tabs.getCurrent() is pending prevents chrome.tabs.create (a -> ab -> a included)', async () => {
    const { captureActivationContext } = await import('../../src/search/compose');
    let releaseGetCurrent: (v: unknown) => void = () => {};
    const getCurrent = vi.fn(() => new Promise((resolve) => (releaseGetCurrent = resolve)));
    const create = vi.fn().mockResolvedValue({});
    globalThis.chrome = { tabs: { getCurrent, create } } as unknown as typeof chrome;

    let queryGen = 3;
    const verifyContext = captureActivationContext(
      { getSession: () => 1, getQueryGen: () => queryGen, getLiveRevision: () => 2 },
      2,
    );
    const pending = navigateBookmark(classifyUrl('https://nodeseek.com/'), false, {
      verifyBeforeCreate: verifyContext,
    });
    // user types "b" then deletes it: input text is identical, generation is not
    queryGen += 2;
    releaseGetCurrent({ id: 1, windowId: 1 });
    const res = await pending;
    expect(res.ok).toBe(false);
    expect(create).not.toHaveBeenCalled();
  });

  it('B1: closing the dialog while tabs.getCurrent() is pending prevents chrome.tabs.create (close event not yet fired)', async () => {
    const { captureActivationContext } = await import('../../src/search/compose');
    let releaseGetCurrent: (v: unknown) => void = () => {};
    const getCurrent = vi.fn(() => new Promise((resolve) => (releaseGetCurrent = resolve)));
    const create = vi.fn().mockResolvedValue({});
    globalThis.chrome = { tabs: { getCurrent, create } } as unknown as typeof chrome;

    let dialogOpen = true;
    // session / queryGen untouched: the async close event has not bumped them yet
    const verifyContext = captureActivationContext(
      { getSession: () => 1, getQueryGen: () => 3, getLiveRevision: () => 2, isDialogOpen: () => dialogOpen },
      2,
    );
    expect(verifyContext()).toEqual({ ok: true });
    const pending = navigateBookmark(classifyUrl('https://nodeseek.com/'), false, {
      verifyBeforeCreate: verifyContext,
    });
    dialogOpen = false;
    releaseGetCurrent({ id: 1, windowId: 1 });
    const res = await pending;
    expect(res.ok).toBe(false);
    expect(create).not.toHaveBeenCalled();
  });
});

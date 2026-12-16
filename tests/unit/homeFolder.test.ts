import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  decideStartupStep,
  isFolderLiveIn,
  type PrefsStatus,
  type StartupPhase,
  LAST_FOLDER_KEY,
  readLastFolderId,
  resolveStartupFolder,
  writeLastFolderId,
} from '../../src/domain/homeFolder';
import { buildBookmarkSnapshot } from '../../src/domain/snapshot';
import type { NativeBookmarkNode } from '../../src/domain/types';

function snap(withBar = true) {
  const roots: NativeBookmarkNode[] = [];
  if (withBar) {
    roots.push({
      id: '1',
      title: '书签栏',
      folderType: 'bookmarks-bar',
      children: [
        { id: '10', parentId: '1', title: 'VPS', children: [{ id: '100', parentId: '10', title: 'a', url: 'https://a.example/' }] },
        { id: '11', parentId: '1', title: 'AI', children: [] },
      ],
    });
  }
  roots.push({ id: '2', title: '其他书签', folderType: 'other', children: [{ id: '20', parentId: '2', title: 'Misc', children: [] }] });
  return buildBookmarkSnapshot([{ id: '0', title: '', children: roots }], 1);
}

const NONE: ReadonlySet<string> = new Set();

describe('resolveStartupFolder', () => {
  it('last mode uses the last visited folder when live', () => {
    expect(resolveStartupFolder(snap(), { homeFolderMode: 'last', homeFolderId: '' }, '10', NONE)).toEqual({
      folderId: '10',
      mode: 'last',
      fellBack: false,
    });
  });

  it('bookmarks-bar mode ignores lastFolderId and homeFolderId', () => {
    const r = resolveStartupFolder(snap(), { homeFolderMode: 'bookmarks-bar', homeFolderId: '11' }, '10', NONE);
    expect(r.folderId).toBe('1');
    expect(r.fellBack).toBe(false);
  });

  it('fixed mode uses homeFolderId; deleted / invalidated / link targets fall back to the bookmarks bar', () => {
    const s = snap();
    expect(resolveStartupFolder(s, { homeFolderMode: 'fixed', homeFolderId: '11' }, '10', NONE).folderId).toBe('11');
    const deleted = resolveStartupFolder(s, { homeFolderMode: 'fixed', homeFolderId: '999' }, '10', NONE);
    expect(deleted).toEqual({ folderId: '1', mode: 'fixed', fellBack: true });
    expect(resolveStartupFolder(s, { homeFolderMode: 'fixed', homeFolderId: '11' }, null, new Set(['11'])).folderId).toBe('1');
    expect(resolveStartupFolder(s, { homeFolderMode: 'fixed', homeFolderId: '100' }, null, NONE).folderId).toBe('1');
    expect(resolveStartupFolder(s, { homeFolderMode: 'fixed', homeFolderId: '' }, null, NONE).fellBack).toBe(true);
  });

  it('settings not arrived yet behaves as last mode', () => {
    expect(resolveStartupFolder(snap(), null, '20', NONE)).toEqual({ folderId: '20', mode: 'last', fellBack: false });
    expect(resolveStartupFolder(snap(), null, null, NONE)).toEqual({ folderId: '1', mode: 'last', fellBack: false });
  });

  it('without a bookmarks bar falls back to the first root; without roots returns null', () => {
    expect(resolveStartupFolder(snap(false), null, '10', NONE).folderId).toBe('2');
    const empty = buildBookmarkSnapshot([{ id: '0', title: '', children: [] }], 1);
    expect(resolveStartupFolder(empty, null, '10', NONE).folderId).toBeNull();
  });

  it('isFolderLiveIn rejects null snapshot, links, invalidated and unknown IDs', () => {
    const s = snap();
    expect(isFolderLiveIn(null, NONE, '10')).toBe(false);
    expect(isFolderLiveIn(s, NONE, '100')).toBe(false);
    expect(isFolderLiveIn(s, new Set(['10']), '10')).toBe(false);
    expect(isFolderLiveIn(s, NONE, 'nope')).toBe(false);
    expect(isFolderLiveIn(s, NONE, '10')).toBe(true);
  });
});

describe('bn_last_folder storage', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('round-trips and rejects oversized / control-char values', () => {
    writeLastFolderId('10');
    expect(readLastFolderId()).toBe('10');
    localStorage.setItem(LAST_FOLDER_KEY, 'x'.repeat(65));
    expect(readLastFolderId()).toBeNull();
    localStorage.setItem(LAST_FOLDER_KEY, 'a\nb');
    expect(readLastFolderId()).toBeNull();
  });

  it('swallows localStorage exceptions', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    expect(readLastFolderId()).toBeNull();
    expect(() => writeLastFolderId('10')).not.toThrow();
  });
});

describe('decideStartupStep (B3: late authoritative preferences)', () => {
  interface Ev {
    readonly prefs: PrefsStatus;
    readonly waitExpired: boolean;
    readonly userNavigates?: boolean;
  }
  /** Replays events like the hook does; returns the step kinds and the final phase. */
  function replay(events: readonly Ev[]) {
    let phase: StartupPhase = 'waiting';
    let userNavigated = false;
    const kinds: string[] = [];
    for (const ev of events) {
      if (ev.userNavigates) {
        userNavigated = true;
        phase = 'final';
      }
      const step = decideStartupStep({ phase, userNavigated, prefsStatus: ev.prefs, waitExpired: ev.waitExpired });
      kinds.push(step.kind);
      if (step.kind === 'resolve' || step.kind === 'reconcile') phase = step.nextPhase;
      if (step.kind === 'reresolve') phase = 'final';
    }
    return { kinds, phase };
  }

  it('prefs before the 150ms wait -> resolve with prefs, final', () => {
    expect(decideStartupStep({ phase: 'waiting', userNavigated: false, prefsStatus: 'ready', waitExpired: false })).toEqual({
      kind: 'resolve',
      usePrefs: true,
      nextPhase: 'final',
    });
  });

  it('prefs at 350ms: provisional at 150ms, then one re-resolve', () => {
    const r = replay([
      { prefs: 'pending', waitExpired: false },
      { prefs: 'pending', waitExpired: true },
      { prefs: 'ready', waitExpired: true },
      { prefs: 'ready', waitExpired: true },
    ]);
    expect(r.kinds).toEqual(['wait', 'resolve', 'reresolve', 'reconcile']);
    expect(r.phase).toBe('final');
  });

  it('prefs at 1800ms (after the 1500ms store fallback): fallback stays provisional, late ready re-resolves', () => {
    const r = replay([
      { prefs: 'pending', waitExpired: true },
      { prefs: 'fallback', waitExpired: true },
      { prefs: 'ready', waitExpired: true },
    ]);
    expect(r.kinds).toEqual(['resolve', 'reconcile', 'reresolve']);
    expect(r.phase).toBe('final');
  });

  it('fallback before the wait expires resolves provisionally without preferences', () => {
    expect(decideStartupStep({ phase: 'waiting', userNavigated: false, prefsStatus: 'fallback', waitExpired: false })).toEqual({
      kind: 'resolve',
      usePrefs: false,
      nextPhase: 'provisional',
    });
  });

  it('prefs at 1800ms after the user navigated: never re-resolves', () => {
    const r = replay([
      { prefs: 'pending', waitExpired: true },
      { prefs: 'fallback', waitExpired: true, userNavigates: true },
      { prefs: 'ready', waitExpired: true },
    ]);
    expect(r.kinds).not.toContain('reresolve');
    expect(r.phase).toBe('final');
  });

  it('permanent failure: stays provisional, never re-resolves', () => {
    const r = replay([
      { prefs: 'pending', waitExpired: true },
      { prefs: 'fallback', waitExpired: true },
      { prefs: 'fallback', waitExpired: true },
    ]);
    expect(r.kinds).toEqual(['resolve', 'reconcile', 'reconcile']);
    expect(r.phase).toBe('provisional');
  });
});

describe('resolveStartupFolder live-root fallback (S4)', () => {
  it('skips an invalidated bookmarks bar and falls back to the first live root', () => {
    const res = resolveStartupFolder(snap(), { homeFolderMode: 'fixed', homeFolderId: '999' }, null, new Set(['1']));
    expect(res).toEqual({ folderId: '2', mode: 'fixed', fellBack: true });
  });
});

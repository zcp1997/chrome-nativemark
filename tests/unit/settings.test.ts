import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createSettingsStore,
  LIGHT_BG_CACHE_KEY,
  THEME_CACHE_KEY,
  type SettingsSnapshot,
} from '../../src/platform/chrome/settings';

type ChangeListener = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => void;

describe('settings unidirectional store', () => {
  const originalChrome = globalThis.chrome;

  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    globalThis.chrome = originalChrome;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('rebuilds localStorage cache on initial authoritative read even without storage.onChanged', async () => {
    const listeners = new Set<ChangeListener>();
    globalThis.chrome = {
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({ theme: 'dark', viewMode: 'list', sidebarCollapsed: true }),
          set: vi.fn().mockResolvedValue(undefined),
        },
        onChanged: {
          addListener: vi.fn((fn: ChangeListener) => listeners.add(fn)),
          removeListener: vi.fn((fn: ChangeListener) => listeners.delete(fn)),
        },
      },
    } as unknown as typeof chrome;

    const store = createSettingsStore();
    const updates: SettingsSnapshot[] = [];
    const unsub = store.init((next) => updates.push(next));

    await Promise.resolve();
    await Promise.resolve();

    expect(updates.at(-1)).toEqual({
      hydration: 'ready',
      lightBgHydration: 'ready',
      prefsHydration: 'ready',
      settings: {
        theme: 'dark',
        lightBg: 'paper',
        viewMode: 'list',
        sidebarCollapsed: true,
        homeFolderMode: 'last',
        homeFolderId: '',
      },
    });
    expect(localStorage.getItem(THEME_CACHE_KEY)).toBe('dark');
    expect(localStorage.getItem(LIGHT_BG_CACHE_KEY)).toBe('paper');

    unsub();
    expect(listeners.size).toBe(0);
  });

  it('S2: unrelated sidebarCollapsed change during init neither drops theme hydration nor pollutes existing dark cache', async () => {
    localStorage.setItem(THEME_CACHE_KEY, 'dark');
    const listeners = new Set<ChangeListener>();
    let resolveGet!: (val: Record<string, unknown>) => void;
    const getPromise = new Promise<Record<string, unknown>>((resolve) => {
      resolveGet = resolve;
    });

    globalThis.chrome = {
      storage: {
        local: {
          get: vi.fn().mockReturnValue(getPromise),
          set: vi.fn().mockResolvedValue(undefined),
        },
        onChanged: {
          addListener: vi.fn((fn: ChangeListener) => listeners.add(fn)),
          removeListener: vi.fn((fn: ChangeListener) => listeners.delete(fn)),
        },
      },
    } as unknown as typeof chrome;

    const store = createSettingsStore();
    const updates: SettingsSnapshot[] = [];
    const unsub = store.init((next) => updates.push(next));

    listeners.forEach((fn) => fn({ sidebarCollapsed: { newValue: true } }, 'local'));
    expect(updates.at(-1)?.settings.sidebarCollapsed).toBe(true);
    expect(updates.at(-1)?.hydration).toBe('pending');
    expect(localStorage.getItem(THEME_CACHE_KEY)).toBe('dark');

    resolveGet({ theme: 'dark', viewMode: 'list', sidebarCollapsed: false });
    await Promise.resolve();
    await Promise.resolve();

    expect(updates.at(-1)).toEqual({
      hydration: 'ready',
      lightBgHydration: 'ready',
      prefsHydration: 'ready',
      settings: {
        theme: 'dark',
        lightBg: 'paper',
        viewMode: 'list',
        sidebarCollapsed: true,
        homeFolderMode: 'last',
        homeFolderId: '',
      },
    });
    expect(localStorage.getItem(THEME_CACHE_KEY)).toBe('dark');
    unsub();
  });

  it('R2-B1 (Case 1): pending init + failed user theme write + late init read preserves authoritative dark cache', async () => {
    localStorage.setItem(THEME_CACHE_KEY, 'dark');
    let resolveGet!: (val: Record<string, unknown>) => void;

    globalThis.chrome = {
      storage: {
        local: {
          get: vi.fn().mockReturnValue(new Promise((r) => (resolveGet = r))),
          set: vi.fn().mockRejectedValue(new Error('storage write failed')),
        },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    } as unknown as typeof chrome;

    const store = createSettingsStore();
    const updates: SettingsSnapshot[] = [];
    const unsub = store.init((s) => updates.push(s));

    // User clicks 'light' while init get() is still pending, and storage.local.set rejects
    const writeRes = await store.updateSetting('theme', 'light');
    expect(writeRes).toEqual({ ok: false, stale: false });
    expect(localStorage.getItem(THEME_CACHE_KEY)).toBe('dark');

    // Delayed authoritative init get() returns 'dark'
    resolveGet({ theme: 'dark' });
    await Promise.resolve();
    await Promise.resolve();

    // Current page keeps optimistic 'light' for session UX, while first-paint cache stays confirmed 'dark'!
    expect(updates.at(-1)?.settings.theme).toBe('light');
    expect(localStorage.getItem(THEME_CACHE_KEY)).toBe('dark');
    unsub();
  });

  it('R2-B1 (Case 2): pending init + succeeded user theme write + late init read keeps newer confirmed light cache', async () => {
    localStorage.setItem(THEME_CACHE_KEY, 'dark');
    let resolveGet!: (val: Record<string, unknown>) => void;

    globalThis.chrome = {
      storage: {
        local: {
          get: vi.fn().mockReturnValue(new Promise((r) => (resolveGet = r))),
          set: vi.fn().mockResolvedValue(undefined),
        },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    } as unknown as typeof chrome;

    const store = createSettingsStore();
    const unsub = store.init(() => {});

    const writeRes = await store.updateSetting('theme', 'light');
    expect(writeRes).toEqual({ ok: true, stale: false });
    expect(localStorage.getItem(THEME_CACHE_KEY)).toBe('light');

    // Stale init get() returns older 'dark' -> MUST NOT overwrite newer confirmed 'light'
    resolveGet({ theme: 'dark' });
    await Promise.resolve();
    await Promise.resolve();

    expect(localStorage.getItem(THEME_CACHE_KEY)).toBe('light');
    unsub();
  });

  it('R2-B1 (Case 3): two rapid user writes where older slow write resolves late does not clobber newer confirmed write', async () => {
    let resolveFirstWrite!: () => void;
    let resolveSecondWrite!: () => void;
    const setMock = vi
      .fn()
      .mockReturnValueOnce(new Promise<void>((r) => (resolveFirstWrite = r)))
      .mockReturnValueOnce(new Promise<void>((r) => (resolveSecondWrite = r)));

    globalThis.chrome = {
      storage: {
        local: {
          get: vi.fn().mockReturnValue(new Promise(() => {})),
          set: setMock,
        },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    } as unknown as typeof chrome;

    const store = createSettingsStore();
    const unsub = store.init(() => {});

    const w1 = store.updateSetting('theme', 'light');
    const w2 = store.updateSetting('theme', 'dark');

    resolveSecondWrite();
    expect(await w2).toEqual({ ok: true, stale: false });
    expect(localStorage.getItem(THEME_CACHE_KEY)).toBe('dark');

    resolveFirstWrite();
    expect(await w1).toEqual({ ok: true, stale: true });
    expect(localStorage.getItem(THEME_CACHE_KEY)).toBe('dark');
    unsub();
  });

  it('R2-B1 (Case 4): missing cache + failed user write + late init read rebuilds cache with confirmed authoritative value', async () => {
    expect(localStorage.getItem(THEME_CACHE_KEY)).toBeNull();
    let resolveGet!: (val: Record<string, unknown>) => void;

    globalThis.chrome = {
      storage: {
        local: {
          get: vi.fn().mockReturnValue(new Promise((r) => (resolveGet = r))),
          set: vi.fn().mockRejectedValue(new Error('quota')),
        },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    } as unknown as typeof chrome;

    const store = createSettingsStore();
    const unsub = store.init(() => {});

    await store.updateSetting('theme', 'light');
    expect(localStorage.getItem(THEME_CACHE_KEY)).toBeNull();

    resolveGet({ theme: 'dark' });
    await Promise.resolve();
    await Promise.resolve();

    expect(localStorage.getItem(THEME_CACHE_KEY)).toBe('dark');
    unsub();
  });

  it('transitions to fallback with warning when authoritative storage.local.get hangs past timeout', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const neverResolving = new Promise<Record<string, unknown>>(() => {});

    globalThis.chrome = {
      storage: {
        local: { get: vi.fn().mockReturnValue(neverResolving), set: vi.fn() },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    } as unknown as typeof chrome;

    const store = createSettingsStore({ initTimeoutMs: 500 });
    const updates: SettingsSnapshot[] = [];
    const unsub = store.init((next) => updates.push(next));

    expect(updates).toHaveLength(0);
    vi.advanceTimersByTime(500);
    expect(updates.at(-1)?.hydration).toBe('fallback');
    expect(warnSpy).toHaveBeenCalled();
    unsub();
  });

  it('StrictMode double-init ignores late promise from disposed first mount', async () => {
    let resolveFirst!: (v: Record<string, unknown>) => void;
    let resolveSecond!: (v: Record<string, unknown>) => void;
    const getMock = vi
      .fn()
      .mockReturnValueOnce(new Promise((r) => (resolveFirst = r)))
      .mockReturnValueOnce(new Promise((r) => (resolveSecond = r)));

    globalThis.chrome = {
      storage: {
        local: { get: getMock, set: vi.fn() },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    } as unknown as typeof chrome;

    const store = createSettingsStore();
    const updates1: SettingsSnapshot[] = [];
    const updates2: SettingsSnapshot[] = [];

    const unsub1 = store.init((s) => updates1.push(s));
    unsub1();

    const unsub2 = store.init((s) => updates2.push(s));
    resolveSecond({ theme: 'dark' });
    await Promise.resolve();
    await Promise.resolve();

    resolveFirst({ theme: 'light' });
    await Promise.resolve();
    await Promise.resolve();

    expect(updates1).toHaveLength(0);
    expect(updates2.at(-1)?.settings.theme).toBe('dark');
    expect(localStorage.getItem(THEME_CACHE_KEY)).toBe('dark');
    unsub2();
  });

  it('lightBg keeps independent hydration and protects first-paint cache against failed optimistic writes during pending init', async () => {
    localStorage.setItem(LIGHT_BG_CACHE_KEY, 'slate');
    let resolveGet!: (val: Record<string, unknown>) => void;

    globalThis.chrome = {
      storage: {
        local: {
          get: vi.fn().mockReturnValue(new Promise((r) => (resolveGet = r))),
          set: vi.fn().mockRejectedValue(new Error('disk full')),
        },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    } as unknown as typeof chrome;

    const store = createSettingsStore();
    const updates: SettingsSnapshot[] = [];
    const unsub = store.init((s) => updates.push(s));

    // Optimistic theme write during pending init must NOT flip lightBgHydration or overwrite slate cache
    await store.updateSetting('theme', 'light');
    expect(localStorage.getItem(LIGHT_BG_CACHE_KEY)).toBe('slate');

    // Failed optimistic lightBg write must NOT pollute bn_light_bg_cache
    const writeRes = await store.updateSetting('lightBg', 'zinc');
    expect(writeRes).toEqual({ ok: false, stale: false });
    expect(localStorage.getItem(LIGHT_BG_CACHE_KEY)).toBe('slate');

    // Delayed authoritative read returns 'slate' -> display keeps 'zinc', cache stays confirmed 'slate'
    resolveGet({ theme: 'light', lightBg: 'slate' });
    await Promise.resolve();
    await Promise.resolve();

    expect(updates.at(-1)?.lightBgHydration).toBe('ready');
    expect(updates.at(-1)?.settings.lightBg).toBe('zinc');
    expect(localStorage.getItem(LIGHT_BG_CACHE_KEY)).toBe('slate');
    unsub();
  });

  it('S2: own-write onChanged echo from an earlier succeeded write does not suppress failure feedback of a newer in-flight write', async () => {
    const listeners = new Set<ChangeListener>();
    let resolveFirst!: () => void;
    let rejectSecond!: (err: Error) => void;
    const setMock = vi
      .fn()
      .mockReturnValueOnce(new Promise<void>((r) => (resolveFirst = r)))
      .mockReturnValueOnce(new Promise<void>((_r, rej) => (rejectSecond = rej)));

    globalThis.chrome = {
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({ theme: 'light', lightBg: 'zinc' }),
          set: setMock,
        },
        onChanged: {
          addListener: vi.fn((fn: ChangeListener) => listeners.add(fn)),
          removeListener: vi.fn((fn: ChangeListener) => listeners.delete(fn)),
        },
      },
    } as unknown as typeof chrome;

    const store = createSettingsStore();
    const updates: SettingsSnapshot[] = [];
    const unsub = store.init((s) => updates.push(s));
    await Promise.resolve();
    await Promise.resolve();
    expect(localStorage.getItem(LIGHT_BG_CACHE_KEY)).toBe('zinc');

    // Rapid consecutive writes: slate (will succeed) -> stone (will fail later)
    const w1 = store.updateSetting('lightBg', 'slate');
    const w2 = store.updateSetting('lightBg', 'stone');

    // First write commits and Chrome fires storage.onChanged for 'slate' while w2 is still in flight
    listeners.forEach((fn) => fn({ lightBg: { newValue: 'slate', oldValue: 'zinc' } }, 'local'));
    resolveFirst();
    expect(await w1).toEqual({ ok: true, stale: true });
    // Confirmed first-paint cache reflects 'slate', while current page stays on optimistic 'stone'
    expect(localStorage.getItem(LIGHT_BG_CACHE_KEY)).toBe('slate');

    // Second write rejects -> MUST return { ok: false, stale: false } so UI shows failure toast!
    rejectSecond(new Error('storage quota'));
    expect(await w2).toEqual({ ok: false, stale: false });
    expect(localStorage.getItem(LIGHT_BG_CACHE_KEY)).toBe('slate');
    unsub();
  });

  it('R2-B2: late local write success does NOT clobber newer cross-tab authoritative cache and reconciles display cleanly', async () => {
    const listeners = new Set<ChangeListener>();
    let resolveLocalSet!: () => void;
    const getMock = vi
      .fn()
      .mockResolvedValueOnce({ theme: 'dark', lightBg: 'paper' })
      .mockResolvedValueOnce({ lightBg: 'neutral' })
      .mockResolvedValueOnce({ theme: 'light' });
    const setMock = vi.fn().mockImplementation(
      () =>
        new Promise<void>((r) => {
          resolveLocalSet = r;
        }),
    );

    globalThis.chrome = {
      storage: {
        local: { get: getMock, set: setMock },
        onChanged: {
          addListener: vi.fn((fn: ChangeListener) => listeners.add(fn)),
          removeListener: vi.fn((fn: ChangeListener) => listeners.delete(fn)),
        },
      },
    } as unknown as typeof chrome;

    const store = createSettingsStore();
    const updates: SettingsSnapshot[] = [];
    const unsub = store.init((s) => updates.push(s));
    await Promise.resolve();
    await Promise.resolve();

    // Scenario 1: Tab A writes 'zinc' (delayed Promise return); meanwhile Tab B writes 'neutral'
    const writeZinc = store.updateSetting('lightBg', 'zinc');
    listeners.forEach((fn) => fn({ lightBg: { newValue: 'zinc' } }, 'local'));
    listeners.forEach((fn) => fn({ lightBg: { newValue: 'neutral' } }, 'local'));
    expect(localStorage.getItem(LIGHT_BG_CACHE_KEY)).toBe('neutral');

    resolveLocalSet();
    expect(await writeZinc).toEqual({ ok: true, stale: true });
    // Cache MUST stay 'neutral' (NOT rolled back to 'zinc'), and Tab A's display reconciles to 'neutral'!
    expect(localStorage.getItem(LIGHT_BG_CACHE_KEY)).toBe('neutral');
    expect(updates.at(-1)?.settings.lightBg).toBe('neutral');

    // Scenario 2: Tab A writes 'dark' (delayed Promise return); meanwhile Tab B writes 'light'
    const writeDark = store.updateSetting('theme', 'dark');
    listeners.forEach((fn) => fn({ theme: { newValue: 'dark' } }, 'local'));
    listeners.forEach((fn) => fn({ theme: { newValue: 'light' } }, 'local'));
    expect(localStorage.getItem(THEME_CACHE_KEY)).toBe('light');

    resolveLocalSet();
    expect(await writeDark).toEqual({ ok: true, stale: true });
    expect(localStorage.getItem(THEME_CACHE_KEY)).toBe('light');
    expect(updates.at(-1)?.settings.theme).toBe('light');

    // Scenario 3: Disposed subscriber is never invoked by post-write reconciliation
    const countBeforeDispose = updates.length;
    unsub();
    const writeStone = store.updateSetting('lightBg', 'stone');
    resolveLocalSet();
    await writeStone;
    expect(updates.length).toBe(countBeforeDispose);
  });
  it('v1.3 home keys: sanitizes invalid homeFolderMode/homeFolderId and reports prefsHydration', async () => {
    globalThis.chrome = {
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({ homeFolderMode: 'bogus', homeFolderId: 42 }),
          set: vi.fn().mockResolvedValue(undefined),
        },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    } as unknown as typeof chrome;
    const store = createSettingsStore();
    const updates: SettingsSnapshot[] = [];
    const unsub = store.init((s) => updates.push(s));
    await Promise.resolve();
    await Promise.resolve();
    expect(updates.at(-1)?.prefsHydration).toBe('ready');
    expect(updates.at(-1)?.settings.homeFolderMode).toBe('last');
    expect(updates.at(-1)?.settings.homeFolderId).toBe('');
    unsub();
  });

  it('v1.3 updateSettingsGroup writes homeFolderMode + homeFolderId in ONE set() and confirms as a group', async () => {
    const setMock = vi.fn().mockResolvedValue(undefined);
    globalThis.chrome = {
      storage: {
        local: { get: vi.fn().mockResolvedValue({}), set: setMock },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    } as unknown as typeof chrome;
    const store = createSettingsStore();
    const unsub = store.init(() => {});
    await Promise.resolve();
    await Promise.resolve();
    const res = await store.updateSettingsGroup({ homeFolderMode: 'fixed', homeFolderId: '123' });
    expect(res).toEqual({ ok: true, stale: false });
    expect(setMock).toHaveBeenCalledTimes(1);
    expect(setMock).toHaveBeenCalledWith({ homeFolderMode: 'fixed', homeFolderId: '123' });
    unsub();
  });

  it('v1.3 updateSettingsGroup rolls back display and notifies subscribers when the write fails', async () => {
    globalThis.chrome = {
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({ homeFolderMode: 'last', homeFolderId: '' }),
          set: vi.fn().mockRejectedValue(new Error('quota')),
        },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    } as unknown as typeof chrome;
    const store = createSettingsStore();
    const updates: SettingsSnapshot[] = [];
    const unsub = store.init((s) => updates.push(s));
    await Promise.resolve();
    await Promise.resolve();
    const res = await store.updateSettingsGroup({ homeFolderMode: 'fixed', homeFolderId: '9' });
    expect(res).toEqual({ ok: false, stale: false });
    expect(updates.at(-1)?.settings.homeFolderMode).toBe('last');
    expect(updates.at(-1)?.settings.homeFolderId).toBe('');
    unsub();
  });

  it('v1.3 grouped write is not confirmed when another tab changes only one of the keys during the write', async () => {
    const listeners = new Set<ChangeListener>();
    let resolveSet!: () => void;
    const getMock = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ homeFolderMode: 'bookmarks-bar', homeFolderId: '123' });
    globalThis.chrome = {
      storage: {
        local: {
          get: getMock,
          set: vi.fn().mockImplementation(() => new Promise<void>((r) => (resolveSet = r))),
        },
        onChanged: {
          addListener: vi.fn((fn: ChangeListener) => listeners.add(fn)),
          removeListener: vi.fn((fn: ChangeListener) => listeners.delete(fn)),
        },
      },
    } as unknown as typeof chrome;
    const store = createSettingsStore();
    const updates: SettingsSnapshot[] = [];
    const unsub = store.init((s) => updates.push(s));
    await Promise.resolve();
    await Promise.resolve();
    const w = store.updateSettingsGroup({ homeFolderMode: 'fixed', homeFolderId: '123' });
    listeners.forEach((fn) => fn({ homeFolderMode: { newValue: 'bookmarks-bar' } }, 'local'));
    resolveSet();
    expect(await w).toEqual({ ok: true, stale: true });
    expect(updates.at(-1)?.settings.homeFolderMode).toBe('bookmarks-bar');
    unsub();
  });
  describe('v0.2.0 B3/B4 home-folder robustness', () => {
    function installStorage(opts: {
      get: () => Promise<Record<string, unknown>>;
      set: (v: Record<string, unknown>) => Promise<void>;
      listeners?: Set<ChangeListener>;
    }) {
      const listeners = opts.listeners ?? new Set<ChangeListener>();
      globalThis.chrome = {
        storage: {
          local: { get: vi.fn(opts.get), set: vi.fn(opts.set) },
          onChanged: {
            addListener: vi.fn((fn: ChangeListener) => listeners.add(fn)),
            removeListener: vi.fn((fn: ChangeListener) => listeners.delete(fn)),
          },
        },
      } as unknown as typeof chrome;
      return listeners;
    }
    const flush = async () => {
      for (let i = 0; i < 6; i++) await Promise.resolve();
    };

    it('B3: an authoritative read arriving after the init timeout still emits prefsHydration=ready', async () => {
      vi.useFakeTimers();
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      let resolveGet!: (v: Record<string, unknown>) => void;
      installStorage({ get: () => new Promise((r) => (resolveGet = r)), set: () => Promise.resolve() });
      const store = createSettingsStore({ initTimeoutMs: 1500 });
      const updates: SettingsSnapshot[] = [];
      const unsub = store.init((u) => updates.push(u));
      vi.advanceTimersByTime(1500);
      expect(updates.at(-1)?.prefsHydration).toBe('fallback');
      vi.advanceTimersByTime(300);
      resolveGet({ homeFolderMode: 'fixed', homeFolderId: '10' });
      await flush();
      expect(updates.at(-1)?.prefsHydration).toBe('ready');
      expect(updates.at(-1)?.settings.homeFolderMode).toBe('fixed');
      expect(updates.at(-1)?.settings.homeFolderId).toBe('10');
      unsub();
    });

    it('B3: a permanently failing read stays fallback (no later ready)', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      installStorage({ get: () => Promise.reject(new Error('io')), set: () => Promise.resolve() });
      const store = createSettingsStore();
      const updates: SettingsSnapshot[] = [];
      const unsub = store.init((u) => updates.push(u));
      await flush();
      expect(updates.map((u) => u.prefsHydration)).toEqual(['fallback']);
      unsub();
    });

    it('B4: group write rolls back display when the storage API is unavailable', async () => {
      globalThis.chrome = {} as unknown as typeof chrome;
      const store = createSettingsStore();
      const updates: SettingsSnapshot[] = [];
      const unsub = store.init((u) => updates.push(u));
      const res = await store.updateSettingsGroup({ homeFolderMode: 'fixed', homeFolderId: '10' });
      expect(res).toEqual({ ok: false, stale: false });
      expect(updates.at(-1)?.settings.homeFolderMode).toBe('last');
      expect(updates.at(-1)?.settings.homeFolderId).toBe('');
      unsub();
    });

    it('B4: overlapping writes - first succeeds (superseded), second fails -> rollback lands on the first', async () => {
      const pending: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
      installStorage({
        get: () => Promise.resolve({}),
        set: () => new Promise<void>((resolve, reject) => pending.push({ resolve, reject })),
      });
      const store = createSettingsStore();
      const updates: SettingsSnapshot[] = [];
      const unsub = store.init((u) => updates.push(u));
      await flush();
      const w1 = store.updateSettingsGroup({ homeFolderMode: 'fixed', homeFolderId: '10' });
      const w2 = store.updateSettingsGroup({ homeFolderMode: 'bookmarks-bar', homeFolderId: '10' });
      pending[0]!.resolve();
      expect(await w1).toEqual({ ok: true, stale: true });
      pending[1]!.reject(new Error('quota'));
      expect(await w2).toEqual({ ok: false, stale: false });
      expect(updates.at(-1)?.settings.homeFolderMode).toBe('fixed');
      expect(updates.at(-1)?.settings.homeFolderId).toBe('10');
      unsub();
    });

    it('B4: overlapping writes - first fails (superseded, no rollback), second succeeds', async () => {
      const pending: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
      installStorage({
        get: () => Promise.resolve({}),
        set: () => new Promise<void>((resolve, reject) => pending.push({ resolve, reject })),
      });
      const store = createSettingsStore();
      const updates: SettingsSnapshot[] = [];
      const unsub = store.init((u) => updates.push(u));
      await flush();
      const before = updates.length;
      const w1 = store.updateSettingsGroup({ homeFolderMode: 'fixed', homeFolderId: '10' });
      const w2 = store.updateSettingsGroup({ homeFolderMode: 'fixed', homeFolderId: '11' });
      pending[0]!.reject(new Error('quota'));
      expect(await w1).toEqual({ ok: false, stale: true });
      expect(updates.length).toBe(before); // no rollback notification for a superseded failure
      pending[1]!.resolve();
      expect(await w2).toEqual({ ok: true, stale: false });
      unsub();
    });

    it('B4: sequential writes - first fails and rolls back, second succeeds', async () => {
      const set = vi.fn().mockRejectedValueOnce(new Error('quota')).mockResolvedValueOnce(undefined);
      installStorage({ get: () => Promise.resolve({ homeFolderMode: 'last', homeFolderId: '' }), set });
      const store = createSettingsStore();
      const updates: SettingsSnapshot[] = [];
      const unsub = store.init((u) => updates.push(u));
      await flush();
      expect(await store.updateSettingsGroup({ homeFolderMode: 'fixed', homeFolderId: '10' })).toEqual({
        ok: false,
        stale: false,
      });
      expect(updates.at(-1)?.settings.homeFolderMode).toBe('last');
      expect(await store.updateSettingsGroup({ homeFolderMode: 'fixed', homeFolderId: '11' })).toEqual({
        ok: true,
        stale: false,
      });
      expect(set).toHaveBeenLastCalledWith({ homeFolderMode: 'fixed', homeFolderId: '11' });
      unsub();
    });

    it('B4: a cross-tab change of a single key updates only that key', async () => {
      const listeners = installStorage({
        get: () => Promise.resolve({ homeFolderMode: 'fixed', homeFolderId: '10' }),
        set: () => Promise.resolve(),
      });
      const store = createSettingsStore();
      const updates: SettingsSnapshot[] = [];
      const unsub = store.init((u) => updates.push(u));
      await flush();
      listeners.forEach((fn) => fn({ homeFolderId: { newValue: '11' } }, 'local'));
      expect(updates.at(-1)?.settings.homeFolderMode).toBe('fixed');
      expect(updates.at(-1)?.settings.homeFolderId).toBe('11');
      unsub();
    });

    it('B4: a group write failing while init is pending rolls back, then the late init value is shown', async () => {
      let resolveGet!: (v: Record<string, unknown>) => void;
      installStorage({
        get: () => new Promise((r) => (resolveGet = r)),
        set: () => Promise.reject(new Error('quota')),
      });
      const store = createSettingsStore();
      const updates: SettingsSnapshot[] = [];
      const unsub = store.init((u) => updates.push(u));
      expect(await store.updateSettingsGroup({ homeFolderMode: 'bookmarks-bar', homeFolderId: '' })).toEqual({
        ok: false,
        stale: false,
      });
      resolveGet({ homeFolderMode: 'fixed', homeFolderId: '10' });
      await flush();
      expect(updates.at(-1)?.prefsHydration).toBe('ready');
      expect(updates.at(-1)?.settings.homeFolderMode).toBe('fixed');
      expect(updates.at(-1)?.settings.homeFolderId).toBe('10');
      unsub();
    });
  });
});

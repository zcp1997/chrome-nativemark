import type {
  HomeFolderMode,
  LightBgPreset,
  ResolvedTone,
  SettingKey,
  ThemePreference,
  UserSettings,
  ViewMode,
} from '../../domain/types';

export const THEME_CACHE_KEY = 'bn_theme_cache';
export const LIGHT_BG_CACHE_KEY = 'bn_light_bg_cache';

export const DEFAULT_SETTINGS: UserSettings = {
  theme: 'system',
  lightBg: 'paper',
  viewMode: 'grid',
  sidebarCollapsed: false,
  homeFolderMode: 'last',
  homeFolderId: '',
};

export type ThemeHydrationStatus = 'pending' | 'ready' | 'fallback';

export interface SettingsSnapshot {
  readonly settings: UserSettings;
  readonly hydration: ThemeHydrationStatus;
  readonly lightBgHydration: ThemeHydrationStatus;
  /**
   * Whether the authoritative chrome.storage.local read has settled for non-visual preferences
   * (home folder mode). 'pending' until the initial get() resolves; 'fallback' when it failed or timed out.
   */
  readonly prefsHydration: ThemeHydrationStatus;
}

export interface SettingsStoreOptions {
  readonly initTimeoutMs?: number;
}

const STORAGE_KEYS = Object.keys(DEFAULT_SETTINGS) as readonly SettingKey[];
const DEFAULT_INIT_TIMEOUT_MS = 1500;
const MAX_HOME_FOLDER_ID_LENGTH = 64;

type SettingValidators = { readonly [K in SettingKey]: (v: unknown) => v is UserSettings[K] };

const VALIDATORS: SettingValidators = {
  theme: (v): v is ThemePreference => v === 'system' || v === 'light' || v === 'dark',
  lightBg: (v): v is LightBgPreset =>
    v === 'paper' || v === 'neutral' || v === 'zinc' || v === 'slate' || v === 'stone',
  viewMode: (v): v is ViewMode => v === 'grid' || v === 'list',
  sidebarCollapsed: (v): v is boolean => typeof v === 'boolean',
  homeFolderMode: (v): v is HomeFolderMode => v === 'last' || v === 'bookmarks-bar' || v === 'fixed',
  homeFolderId: (v): v is string =>
    // eslint-disable-next-line no-control-regex
    typeof v === 'string' && v.length <= MAX_HOME_FOLDER_ID_LENGTH && !/[\u0000-\u001f\u007f]/.test(v),
};

function sanitizeSettings(raw: Record<string, unknown>): UserSettings {
  const out: Record<string, unknown> = {};
  for (const key of STORAGE_KEYS) {
    const validate = VALIDATORS[key] as (v: unknown) => boolean;
    out[key] = validate(raw[key]) ? raw[key] : DEFAULT_SETTINGS[key];
  }
  return out as unknown as UserSettings;
}

function zeroCounters(): Record<SettingKey, number> {
  return Object.fromEntries(STORAGE_KEYS.map((k) => [k, 0])) as Record<SettingKey, number>;
}

function pick(source: UserSettings | Record<string, unknown>, keys: readonly SettingKey[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) out[k] = (source as Record<string, unknown>)[k];
  return out;
}

/**
 * Unidirectional write to the read-only first-paint cache.
 * localStorage NEVER writes back to chrome.storage.local,
 * and MUST ONLY be written with authoritatively confirmed values.
 */
export function writeThemeFirstPaintCache(theme: ThemePreference): void {
  try {
    globalThis.localStorage?.setItem(THEME_CACHE_KEY, theme);
  } catch {
    // Storage access may be restricted in hardened environments; ignore safely.
  }
}

export function writeLightBgFirstPaintCache(lightBg: LightBgPreset): void {
  try {
    globalThis.localStorage?.setItem(LIGHT_BG_CACHE_KEY, lightBg);
  } catch {
    // Storage access may be restricted in hardened environments; ignore safely.
  }
}

export function resolveTone(theme: ThemePreference): ResolvedTone {
  if (theme === 'light' || theme === 'dark') return theme;
  const prefersDark =
    typeof globalThis.matchMedia === 'function' &&
    globalThis.matchMedia('(prefers-color-scheme: dark)').matches;
  return prefersDark ? 'dark' : 'light';
}

export function applyToneToDocument(theme: ThemePreference): ResolvedTone {
  const tone = resolveTone(theme);
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.tone = tone;
    document.documentElement.style.colorScheme = tone;
  }
  return tone;
}

export function applyLightBgToDocument(lightBg: LightBgPreset): LightBgPreset {
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.lightBg = lightBg;
  }
  return lightBg;
}

export interface UpdateSettingResult {
  readonly ok: boolean;
  readonly stale: boolean;
}

export interface SettingsStore {
  init: (onUpdate: (snapshot: SettingsSnapshot) => void) => () => void;
  updateSetting: <K extends SettingKey>(
    key: K,
    value: UserSettings[K],
  ) => Promise<UpdateSettingResult>;
  /**
   * Writes several keys in ONE storage.local.set() call and confirms them as a group.
   * On failure the page display rolls back to the last confirmed values (subscribers are notified),
   * so callers never show success for a write that did not persist.
   */
  updateSettingsGroup: (patch: Partial<UserSettings>) => Promise<UpdateSettingResult>;
}

/**
 * Per-page authoritative settings controller with strict confirmed vs optimistic separation:
 * - `confirmed` holds only values authoritatively confirmed by chrome.storage.local (init get,
 *   storage.onChanged, or resolved storage.local.set).
 * - `display` holds the current page's UI state (allows immediate optimistic feedback on click).
 * - First-paint caches ONLY ever receive `confirmed.theme` / `confirmed.lightBg` once confirmed.
 *   Therefore a failed optimistic write during pending init can NEVER leak into localStorage,
 *   even when the delayed init get() resolves afterwards.
 */
export function createSettingsStore(options: SettingsStoreOptions = {}): SettingsStore {
  const initTimeoutMs = options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;

  let display: UserSettings = { ...DEFAULT_SETTINGS };
  let confirmed: UserSettings = { ...DEFAULT_SETTINGS };
  let hydration: ThemeHydrationStatus = 'pending';
  let lightBgHydration: ThemeHydrationStatus = 'pending';
  let prefsHydration: ThemeHydrationStatus = 'pending';
  let confirmedThemeKnown = false;
  let confirmedLightBgKnown = false;

  // Every UI/optimistic or authoritative transition per key (protects UI from stale init overwrite)
  const uiGen = zeroCounters();
  // ONLY authoritatively confirmed transitions per key (protects confirmed cache from stale init)
  const confirmedGen = zeroCounters();
  // Active local in-flight writes per key: an earlier write's storage.onChanged echo updates
  // confirmed/cache without bumping uiGen or suppressing a newer in-flight write's failure feedback.
  const inFlightLocalWrites = zeroCounters();
  // Keys whose display was rolled back to `confirmed` after a failed group write and not touched since:
  // a still-pending init read may then replace them with the authoritative value.
  const rolledBack = new Set<SettingKey>();

  // Active subscribers registered via init() so post-write reconciliation notifies live mounts only
  const subscribers = new Set<() => void>();

  function notifySubscribers(): void {
    for (const fn of subscribers) {
      fn();
    }
  }

  function getStorageApi(): typeof chrome.storage | null {
    return globalThis.chrome?.storage ?? null;
  }

  function cacheConfirmedVisuals(keys: readonly SettingKey[], markHydrated: boolean): void {
    if (keys.includes('theme')) {
      confirmedThemeKnown = true;
      if (markHydrated) hydration = 'ready';
      writeThemeFirstPaintCache(confirmed.theme);
    }
    if (keys.includes('lightBg')) {
      confirmedLightBgKnown = true;
      if (markHydrated) lightBgHydration = 'ready';
      writeLightBgFirstPaintCache(confirmed.lightBg);
    }
  }

  async function writeKeys(
    patch: Partial<UserSettings>,
    rollbackOnFailure: boolean,
  ): Promise<UpdateSettingResult> {
    const keys = (Object.keys(patch) as SettingKey[]).filter((k) => STORAGE_KEYS.includes(k));
    if (keys.length === 0) return { ok: true, stale: false };

    const writeGens = zeroCounters();
    const confirmedAtStart = zeroCounters();
    for (const k of keys) {
      writeGens[k] = ++uiGen[k];
      confirmedAtStart[k] = confirmedGen[k];
      rolledBack.delete(k);
    }
    const rollback = () => {
      display = sanitizeSettings({ ...display, ...pick(confirmed, keys) });
      for (const k of keys) rolledBack.add(k);
      notifySubscribers();
    };
    const isStale = () => keys.some((k) => uiGen[k] !== writeGens[k]);

    display = sanitizeSettings({ ...display, ...patch });
    const target = pick(display, keys);
    // Note: Do NOT mark confirmed*Known = true until storage.local.set succeeds!
    if (keys.includes('theme')) hydration = 'ready';
    if (keys.includes('lightBg')) lightBgHydration = 'ready';

    const storageApi = getStorageApi();
    if (!storageApi?.local) {
      const stale = isStale();
      if (rollbackOnFailure && !stale) rollback();
      return { ok: false, stale };
    }

    for (const k of keys) inFlightLocalWrites[k] += 1;
    const settleInFlight = () => {
      for (const k of keys) inFlightLocalWrites[k] = Math.max(0, inFlightLocalWrites[k] - 1);
    };

    try {
      await storageApi.local.set(target);
      settleInFlight();

      const confirmedChangedDuringWrite = keys.some((k) => confirmedGen[k] !== confirmedAtStart[k]);

      // Case 1: A newer local user action superseded this write. Storage still holds our values
      // (writes are serialized), so record them as confirmed: if the newer write then fails, its
      // rollback must land on what is actually persisted, not on an older value.
      if (isStale()) {
        if (!confirmedChangedDuringWrite) {
          for (const k of keys) confirmedGen[k] += 1;
          confirmed = sanitizeSettings({ ...confirmed, ...target });
          cacheConfirmedVisuals(keys, false);
        }
        return { ok: true, stale: true };
      }

      if (!confirmedChangedDuringWrite) {
        // Case 2: No authoritative storage.onChanged arrived during write -> confirm our values directly
        for (const k of keys) confirmedGen[k] += 1;
        confirmed = sanitizeSettings({ ...confirmed, ...target });
        cacheConfirmedVisuals(keys, false);
        return { ok: true, stale: false };
      }

      if (keys.every((k) => confirmed[k] === target[k])) {
        // Case 3: Authoritative event(s) during write converged to our exact values (own-write echo)
        cacheConfirmedVisuals(keys, false);
        return { ok: true, stale: false };
      }

      // Case 4: Another tab committed different authoritative values while our write was in flight ->
      // NEVER clobber confirmed/cache with our stale values; reconcile authoritatively.
      const reconcileUiGen = pick(uiGen as unknown as UserSettings, keys);
      const reconcileConfirmedGen = pick(confirmedGen as unknown as UserSettings, keys);
      try {
        const raw = await storageApi.local.get([...keys]);
        if (
          keys.some(
            (k) => uiGen[k] !== reconcileUiGen[k] || confirmedGen[k] !== reconcileConfirmedGen[k],
          )
        ) {
          return { ok: true, stale: true };
        }
        const reconciled = sanitizeSettings({ ...confirmed, ...pick(raw ?? {}, keys) });
        for (const k of keys) confirmedGen[k] += 1;
        confirmed = reconciled;
        display = sanitizeSettings({ ...display, ...pick(reconciled, keys) });
        cacheConfirmedVisuals(keys, true);
        notifySubscribers();
      } catch {
        // Reconcile read failed: preserve already-confirmed cache untouched
      }
      return { ok: true, stale: true };
    } catch {
      settleInFlight();
      const stale = isStale();
      if (rollbackOnFailure && !stale) rollback();
      return { ok: false, stale };
    }
  }

  return {
    init(onUpdate) {
      let disposed = false;
      let initSettled = false;
      const storageApi = getStorageApi();

      const emit = () => {
        if (!disposed) {
          onUpdate({ settings: display, hydration, lightBgHydration, prefsHydration });
        }
      };
      subscribers.add(emit);

      const onChanged = (
        changes: Record<string, chrome.storage.StorageChange>,
        areaName: string,
      ) => {
        if (disposed || areaName !== 'local') return;
        const changedKeys: SettingKey[] = [];
        const nextDisplay: Record<string, unknown> = { ...display };
        const nextConfirmed: Record<string, unknown> = { ...confirmed };

        for (const key of STORAGE_KEYS) {
          const change = changes[key];
          if (!change) continue;
          confirmedGen[key] += 1;
          nextConfirmed[key] = change.newValue;
          // Only overwrite current-page display & uiGen when no local write for this key is still in flight
          if (inFlightLocalWrites[key] === 0) {
            uiGen[key] += 1;
            nextDisplay[key] = change.newValue;
          }
          changedKeys.push(key);
        }

        if (changedKeys.length === 0) return;
        display = sanitizeSettings(nextDisplay);
        confirmed = sanitizeSettings(nextConfirmed);
        cacheConfirmedVisuals(changedKeys, true);
        emit();
      };

      if (storageApi?.onChanged) {
        storageApi.onChanged.addListener(onChanged);
      }

      const snapshotUiGen = { ...uiGen };
      const snapshotConfirmedGen = { ...confirmedGen };
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

      const markFallback = (reason: string): boolean => {
        let changed = false;
        if (!confirmedThemeKnown && hydration === 'pending') {
          hydration = 'fallback';
          changed = true;
        }
        if (!confirmedLightBgKnown && lightBgHydration === 'pending') {
          lightBgHydration = 'fallback';
          changed = true;
        }
        if (prefsHydration === 'pending') {
          prefsHydration = 'fallback';
          changed = true;
        }
        if (changed) {
          console.warn(`[settings] Authoritative chrome.storage.local read ${reason}; using fallback values.`);
        }
        return changed;
      };

      if (storageApi?.local) {
        timeoutHandle = setTimeout(() => {
          if (disposed || initSettled) return;
          initSettled = true;
          if (markFallback('timed out')) emit();
        }, initTimeoutMs);

        void storageApi.local
          .get([...STORAGE_KEYS])
          .then((raw) => {
            if (timeoutHandle) {
              clearTimeout(timeoutHandle);
              timeoutHandle = null;
            }
            if (disposed) return;
            initSettled = true;

            const parsed = sanitizeSettings(raw ?? {});
            const nextConfirmed: Record<string, unknown> = {};
            const nextDisplay: Record<string, unknown> = {};
            for (const key of STORAGE_KEYS) {
              // Authoritative confirmed state only for keys with no newer confirmed write/event
              nextConfirmed[key] =
                confirmedGen[key] === snapshotConfirmedGen[key] ? parsed[key] : confirmed[key];
              // UI display only for keys the user hasn't already changed on this page (a failed, rolled-back
              // group write with nothing in flight counts as unchanged: show the authoritative value)
              const untouched =
                uiGen[key] === snapshotUiGen[key] || (rolledBack.has(key) && inFlightLocalWrites[key] === 0);
              nextDisplay[key] = untouched ? nextConfirmed[key] : display[key];
            }
            confirmed = sanitizeSettings(nextConfirmed);
            display = sanitizeSettings(nextDisplay);
            confirmedThemeKnown = true;
            confirmedLightBgKnown = true;

            hydration = 'ready';
            lightBgHydration = 'ready';
            prefsHydration = 'ready';
            // ALWAYS cache confirmed values, NEVER unconfirmed/failed optimistic display values
            writeThemeFirstPaintCache(confirmed.theme);
            writeLightBgFirstPaintCache(confirmed.lightBg);
            emit();
          })
          .catch(() => {
            if (timeoutHandle) {
              clearTimeout(timeoutHandle);
              timeoutHandle = null;
            }
            if (disposed) return;
            initSettled = true;
            markFallback('failed');
            emit();
          });
      } else {
        hydration = 'fallback';
        lightBgHydration = 'fallback';
        prefsHydration = 'fallback';
        emit();
      }

      return () => {
        disposed = true;
        subscribers.delete(emit);
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
        if (storageApi?.onChanged) {
          storageApi.onChanged.removeListener(onChanged);
        }
      };
    },

    updateSetting(key, value) {
      return writeKeys({ [key]: value } as Partial<UserSettings>, false);
    },

    updateSettingsGroup(patch) {
      return writeKeys(patch, true);
    },
  };
}

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  HomeFolderMode,
  LightBgPreset,
  ResolvedTone,
  ThemePreference,
  UserSettings,
  ViewMode,
} from '../domain/types';
import {
  applyLightBgToDocument,
  applyToneToDocument,
  createSettingsStore,
  DEFAULT_SETTINGS,
  resolveTone,
  type SettingsStore,
  type ThemeHydrationStatus,
  type UpdateSettingResult,
} from '../platform/chrome/settings';
import { showToast } from '../ui/Toast';

function readInitialPaintedTone(): ResolvedTone {
  // Respect the synchronous first-paint tone applied by public/theme-init.js while hydration is pending
  const tone = typeof document !== 'undefined' ? document.documentElement.dataset.tone : undefined;
  if (tone === 'dark' || tone === 'light') return tone;
  return resolveTone('system');
}

export interface SettingsController {
  readonly settings: UserSettings;
  readonly hydration: ThemeHydrationStatus;
  readonly lightBgHydration: ThemeHydrationStatus;
  readonly prefsHydration: ThemeHydrationStatus;
  readonly effectiveTone: ResolvedTone;
  readonly setSidebarCollapsed: (collapsed: boolean) => void;
  readonly selectView: (mode: ViewMode) => void;
  readonly selectTheme: (value: ThemePreference) => void;
  readonly selectLightBg: (preset: LightBgPreset) => void;
  /**
   * Group write of homeFolderMode + homeFolderId. Both keys are ALWAYS submitted together (one set(),
   * one generation per key bumped in lockstep); resolves only after both keys are confirmed.
   */
  readonly setHomeFolder: (mode: HomeFolderMode, folderId: string) => Promise<UpdateSettingResult>;
}

/**
 * Settings hydration and optimistic updates. Tone / light background are never applied while their
 * hydration is pending (first paint already came from the localStorage cache).
 */
export function useSettings(): SettingsController {
  const storeRef = useRef<SettingsStore | null>(null);
  if (!storeRef.current) storeRef.current = createSettingsStore();

  const [settings, setSettings] = useState<UserSettings>(DEFAULT_SETTINGS);
  const [hydration, setHydration] = useState<ThemeHydrationStatus>('pending');
  const [lightBgHydration, setLightBgHydration] = useState<ThemeHydrationStatus>('pending');
  const [prefsHydration, setPrefsHydration] = useState<ThemeHydrationStatus>('pending');
  const [systemTone, setSystemTone] = useState<ResolvedTone>(() => resolveTone('system'));
  const [initialPaintedTone] = useState<ResolvedTone>(readInitialPaintedTone);

  useEffect(() => {
    return storeRef.current!.init((snapshot) => {
      setSettings(snapshot.settings);
      setHydration(snapshot.hydration);
      setLightBgHydration(snapshot.lightBgHydration);
      setPrefsHydration(snapshot.prefsHydration);
      if (snapshot.hydration !== 'pending') applyToneToDocument(snapshot.settings.theme);
      if (snapshot.lightBgHydration !== 'pending') applyLightBgToDocument(snapshot.settings.lightBg);
    });
  }, []);

  useEffect(() => {
    if (hydration === 'pending') return;
    applyToneToDocument(settings.theme);
    if (settings.theme !== 'system' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    setSystemTone(mq.matches ? 'dark' : 'light');
    const onSystemChange = () => {
      applyToneToDocument('system');
      setSystemTone(mq.matches ? 'dark' : 'light');
    };
    mq.addEventListener('change', onSystemChange);
    return () => mq.removeEventListener('change', onSystemChange);
  }, [hydration, settings.theme]);

  useEffect(() => {
    if (lightBgHydration === 'pending') return;
    applyLightBgToDocument(settings.lightBg);
  }, [lightBgHydration, settings.lightBg]);

  const setSidebarCollapsed = useCallback((collapsed: boolean) => {
    setSettings((prev) => ({ ...prev, sidebarCollapsed: collapsed }));
    void storeRef.current!.updateSetting('sidebarCollapsed', collapsed).then((res) => {
      if (!res.stale && !res.ok) {
        showToast('侧栏状态已应用于当前页，但持久化保存失败（下次打开将沿用上次已保存状态）');
      }
    });
  }, []);

  const selectView = useCallback((mode: ViewMode) => {
    setSettings((prev) => ({ ...prev, viewMode: mode }));
    void storeRef.current!.updateSetting('viewMode', mode).then((res) => {
      if (!res.stale && !res.ok) {
        showToast('视图模式已应用于当前页，但持久化保存失败（下次打开将沿用上次已保存视图）');
      }
    });
  }, []);

  const selectTheme = useCallback((value: ThemePreference) => {
    setSettings((prev) => ({ ...prev, theme: value }));
    setHydration('ready');
    applyToneToDocument(value);
    void storeRef.current!.updateSetting('theme', value).then((res) => {
      if (!res.stale && !res.ok) {
        showToast('主题已应用于当前页，但持久化保存失败（下次打开将沿用上次已保存主题）');
      }
    });
  }, []);

  const selectLightBg = useCallback((preset: LightBgPreset) => {
    setSettings((prev) => ({ ...prev, lightBg: preset }));
    setLightBgHydration('ready');
    applyLightBgToDocument(preset);
    void storeRef.current!.updateSetting('lightBg', preset).then((res) => {
      if (!res.stale && !res.ok) {
        showToast('背景色已应用于当前页，但持久化保存失败（下次打开将沿用上次已保存背景）');
      }
    });
  }, []);

  const setHomeFolder = useCallback((mode: HomeFolderMode, folderId: string) => {
    const patch: Partial<UserSettings> = { homeFolderMode: mode, homeFolderId: folderId };
    setSettings((prev) => ({ ...prev, ...patch }));
    // The store rolls the display back (and notifies us) when the group write fails
    return storeRef.current!.updateSettingsGroup(patch);
  }, []);

  const effectiveTone: ResolvedTone =
    hydration === 'pending'
      ? initialPaintedTone
      : settings.theme === 'system'
        ? systemTone
        : settings.theme;

  return {
    settings,
    hydration,
    lightBgHydration,
    prefsHydration,
    effectiveTone,
    setSidebarCollapsed,
    selectView,
    selectTheme,
    selectLightBg,
    setHomeFolder,
  };
}

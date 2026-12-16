import { useEffect, useLayoutEffect, useRef, type KeyboardEvent, type RefObject } from 'react';
import type {
  HomeFolderMode,
  LightBgPreset,
  ResolvedTone,
  ThemePreference,
  UserSettings,
} from '../domain/types';
import type { ThemeHydrationStatus } from '../platform/chrome/settings';
import { CheckIcon, MoonIcon, SunIcon, SystemIcon } from './icons';

const THEME_OPTIONS: ReadonlyArray<{ value: ThemePreference; label: string }> = [
  { value: 'system', label: '跟随系统' },
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
];

const LIGHT_BG_OPTIONS: ReadonlyArray<{
  readonly value: LightBgPreset;
  readonly label: string;
  readonly desc: string;
  /** Slightly deeper than the canvas for Zinc/Slate/Stone so 24px swatches stay distinguishable */
  readonly previewColor: string;
}> = [
  { value: 'paper', label: '暖纸', desc: '默认暖白', previewColor: '#f9f8f5' },
  { value: 'neutral', label: '纯白', desc: 'Shadcn Neutral', previewColor: '#ffffff' },
  { value: 'zinc', label: '锌灰', desc: 'Shadcn Zinc', previewColor: '#e4e4e7' },
  { value: 'slate', label: '青岩', desc: 'Shadcn Slate', previewColor: '#dbe4f0' },
  { value: 'stone', label: '暖石', desc: 'Shadcn Stone', previewColor: '#e7e5e4' },
];

const HOME_MODES: readonly HomeFolderMode[] = ['last', 'bookmarks-bar', 'fixed'];

function ThemeOptionIcon({ value }: { readonly value: ThemePreference }) {
  if (value === 'light') return <SunIcon />;
  if (value === 'dark') return <MoonIcon />;
  return <SystemIcon />;
}

export interface PreferencesMenuProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly buttonRef: RefObject<HTMLButtonElement | null>;
  readonly settings: UserSettings;
  readonly hydration: ThemeHydrationStatus;
  readonly lightBgHydration: ThemeHydrationStatus;
  readonly prefsHydration: ThemeHydrationStatus;
  readonly effectiveTone: ResolvedTone;
  /** Display name of the pinned home folder ('' when unset or no longer live). */
  readonly fixedFolderLabel: string;
  /** Mode is 'fixed' but the pinned folder no longer exists. */
  readonly fixedFolderBroken: boolean;
  readonly canPinCurrent: boolean;
  readonly onSelectTheme: (value: ThemePreference) => void;
  readonly onSelectLightBg: (preset: LightBgPreset) => void;
  readonly onSelectHomeMode: (mode: HomeFolderMode) => void;
  readonly onPinCurrentFolder: () => void;
}

export function PreferencesMenu({
  open,
  onOpenChange,
  buttonRef,
  settings,
  hydration,
  lightBgHydration,
  prefsHydration,
  effectiveTone,
  fixedFolderLabel,
  fixedFolderBroken,
  canPinCurrent,
  onSelectTheme,
  onSelectLightBg,
  onSelectHomeMode,
  onPinCurrentFolder,
}: PreferencesMenuProps) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const focusInLightBgRef = useRef(false);

  // Dismiss on outside click
  useEffect(() => {
    if (!open) return;
    const onDocClick = (ev: globalThis.MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(ev.target as Node)) onOpenChange(false);
    };
    document.addEventListener('click', onDocClick);
    return () => document.removeEventListener('click', onDocClick);
  }, [open, onOpenChange]);

  // Recover focus synchronously before switching to dark unmounts the focused light-bg swatch
  useLayoutEffect(() => {
    if (!open) {
      focusInLightBgRef.current = false;
      return;
    }
    if (effectiveTone === 'dark' && focusInLightBgRef.current) {
      focusInLightBgRef.current = false;
      const fallbackTarget =
        menuRef.current?.querySelector<HTMLButtonElement>('.theme-opt-btn[aria-pressed="true"]') ??
        menuRef.current?.querySelector<HTMLButtonElement>('.theme-opt-btn') ??
        buttonRef.current;
      fallbackTarget?.focus({ preventScroll: true });
    }
  }, [effectiveTone, open, buttonRef]);

  const currentThemeLabel = THEME_OPTIONS.find((o) => o.value === settings.theme)?.label ?? '跟随系统';
  const currentLightBgLabel = LIGHT_BG_OPTIONS.find((o) => o.value === settings.lightBg)?.label ?? '暖纸';
  const homeKnown = prefsHydration !== 'pending';
  const checkedHome: HomeFolderMode | null = homeKnown ? settings.homeFolderMode : null;
  // Mode switches always resubmit the stored home folder ID; until the authoritative read succeeded that
  // ID is unknown (not "empty"), so switching would erase a pinned folder. Only explicit pins (H1) stay usable.
  const homeModeEditable = prefsHydration === 'ready';

  const homeLabel = (mode: HomeFolderMode) => {
    if (mode === 'last') return '上次浏览的目录';
    if (mode === 'bookmarks-bar') return '书签栏';
    return fixedFolderLabel && !fixedFolderBroken ? `固定目录：${fixedFolderLabel}` : '固定目录';
  };

  const handleHomeKeyDown = (ev: KeyboardEvent<HTMLDivElement>) => {
    const dir = ev.key === 'ArrowDown' || ev.key === 'ArrowRight' ? 1 : ev.key === 'ArrowUp' || ev.key === 'ArrowLeft' ? -1 : 0;
    if (dir === 0) return;
    ev.preventDefault();
    if (!homeModeEditable) return;
    const current = HOME_MODES.indexOf(checkedHome ?? 'last');
    const next = HOME_MODES[(current + dir + HOME_MODES.length) % HOME_MODES.length]!;
    if (next === 'fixed' && !canPinCurrent && !settings.homeFolderId) return;
    onSelectHomeMode(next);
    requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLButtonElement>(`[data-home-mode="${next}"]`)?.focus({ preventScroll: true });
    });
  };

  return (
    <div
      ref={wrapRef}
      className="theme-wrap"
      onBlur={(ev) => {
        if (!ev.currentTarget.contains(ev.relatedTarget as Node)) onOpenChange(false);
      }}
    >
      <button
        ref={buttonRef}
        id="themeBtn"
        className="icon-btn"
        type="button"
        aria-expanded={open}
        aria-controls="themeMenu"
        aria-label={`外观与偏好 · ${currentThemeLabel}`}
        title={`外观与偏好 · ${currentThemeLabel}`}
        onClick={() => onOpenChange(!open)}
      >
        <ThemeOptionIcon value={effectiveTone} />
      </button>
      <div
        ref={menuRef}
        id="themeMenu"
        className="theme-menu"
        role="group"
        aria-label="外观与偏好"
        hidden={!open}
      >
        {THEME_OPTIONS.map((opt) => (
          <button
            key={opt.value}
            type="button"
            className="theme-opt-btn"
            aria-pressed={hydration !== 'pending' && settings.theme === opt.value}
            onClick={() => {
              onSelectTheme(opt.value);
              onOpenChange(false);
              buttonRef.current?.focus({ preventScroll: true });
            }}
          >
            <ThemeOptionIcon value={opt.value} />
            <span>{opt.label}</span>
            {hydration !== 'pending' && settings.theme === opt.value && <CheckIcon className="check" />}
          </button>
        ))}

        {effectiveTone === 'light' && (
          <>
            <div className="theme-menu-sep" role="separator" />
            <div
              className="light-bg-section"
              role="group"
              aria-label="浅色背景色"
              onFocus={() => {
                focusInLightBgRef.current = true;
              }}
              onBlur={(ev) => {
                if (!ev.currentTarget.contains(ev.relatedTarget as Node)) focusInLightBgRef.current = false;
              }}
            >
              <div className="light-bg-head">
                <span>浅色背景</span>
                <span className="light-bg-active">{lightBgHydration === 'pending' ? '' : currentLightBgLabel}</span>
              </div>
              <div className="light-bg-row">
                {LIGHT_BG_OPTIONS.map((opt) => {
                  const active = lightBgHydration !== 'pending' && settings.lightBg === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      className="light-bg-swatch"
                      data-light-bg-option={opt.value}
                      aria-pressed={active}
                      aria-label={`浅色背景：${opt.label}（${opt.desc}）`}
                      title={`${opt.label} · ${opt.desc}`}
                      style={{ backgroundColor: opt.previewColor }}
                      onClick={() => onSelectLightBg(opt.value)}
                    />
                  );
                })}
              </div>
            </div>
          </>
        )}

        <div className="theme-menu-sep" role="separator" />
        <div className="pref-section">
          <div className="pref-head" id="homeModeLabel">
            新标签页首页
          </div>
          <div
            id="homeModeGroup"
            role="radiogroup"
            aria-labelledby="homeModeLabel"
            onKeyDown={handleHomeKeyDown}
          >
            {HOME_MODES.map((mode) => {
              const checked = checkedHome === mode;
              const disabled = !homeModeEditable || (mode === 'fixed' && !canPinCurrent && !settings.homeFolderId);
              const label = homeLabel(mode);
              return (
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  className="theme-opt-btn home-opt-btn"
                  data-home-mode={mode}
                  aria-checked={checked}
                  aria-disabled={disabled ? 'true' : undefined}
                  tabIndex={checked || (checkedHome === null && mode === 'last') ? 0 : -1}
                  title={label}
                  onClick={() => {
                    if (!disabled) onSelectHomeMode(mode);
                  }}
                >
                  <span className="radio-dot" aria-hidden="true" />
                  <span className="clip">{label}</span>
                </button>
              );
            })}
          </div>
          {!homeModeEditable && (
            <div className="pref-warn" role="status" id="homeModeLocked">
              <span>
                {prefsHydration === 'pending'
                  ? '正在读取首页设置…'
                  : '首页设置读取失败，暂不能切换；可用目录标题旁的「设为首页」固定目录'}
              </span>
            </div>
          )}
          {fixedFolderBroken && (
            <div className="pref-warn" role="status">
              <span>固定目录已不存在，新标签页将回退到书签栏</span>
              {canPinCurrent && (
                <button type="button" className="pref-link-btn" onClick={onPinCurrentFolder}>
                  改为当前目录
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

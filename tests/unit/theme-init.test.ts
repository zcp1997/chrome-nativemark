import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const SCRIPT_PATH = path.resolve(process.cwd(), 'public/theme-init.js');
const SCRIPT_SOURCE = fs.readFileSync(SCRIPT_PATH, 'utf8');

function runThemeInit() {
  const fn = new Function(SCRIPT_SOURCE);
  fn();
}

describe('public/theme-init.js', () => {
  const originalMatchMedia = window.matchMedia;
  const originalLocalStorageDesc = Object.getOwnPropertyDescriptor(window, 'localStorage');

  beforeEach(() => {
    localStorage.clear();
    delete document.documentElement.dataset.tone;
    delete document.documentElement.dataset.themeInit;
    document.documentElement.style.colorScheme = '';
  });

  afterEach(() => {
    window.matchMedia = originalMatchMedia;
    if (originalLocalStorageDesc) {
      Object.defineProperty(window, 'localStorage', originalLocalStorageDesc);
    }
    vi.restoreAllMocks();
  });

  it('applies cached dark/light immediately before main module', () => {
    localStorage.setItem('bn_theme_cache', 'dark');
    runThemeInit();
    expect(document.documentElement.dataset.tone).toBe('dark');
    expect(document.documentElement.dataset.themeInit).toBe('1');
    expect(document.documentElement.style.colorScheme).toBe('dark');

    localStorage.setItem('bn_theme_cache', 'light');
    runThemeInit();
    expect(document.documentElement.dataset.tone).toBe('light');
  });

  it('falls back to prefers-color-scheme when cache is missing, system, or corrupted', () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia;

    runThemeInit();
    expect(document.documentElement.dataset.tone).toBe('dark');

    localStorage.setItem('bn_theme_cache', 'corrupted-value');
    window.matchMedia = vi.fn().mockReturnValue({ matches: false }) as unknown as typeof window.matchMedia;
    runThemeInit();
    expect(document.documentElement.dataset.tone).toBe('light');
  });

  it('S8: genuinely intercepts throwing getItem AND throwing localStorage getter across Node versions', () => {
    // Case 1: getItem throws (verified via explicit call assertion!)
    const throwingGetItem = vi.fn(() => {
      throw new Error('SecurityError');
    });
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: { getItem: throwingGetItem },
    });
    window.matchMedia = vi.fn().mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia;

    expect(() => runThemeInit()).not.toThrow();
    expect(throwingGetItem).toHaveBeenCalledWith('bn_theme_cache');
    expect(document.documentElement.dataset.tone).toBe('dark');

    // Case 2: accessing window.localStorage getter itself throws
    const throwingGetter = vi.fn(() => {
      throw new Error('Storage disabled');
    });
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get: throwingGetter,
    });
    window.matchMedia = vi.fn().mockReturnValue({ matches: false }) as unknown as typeof window.matchMedia;

    expect(() => runThemeInit()).not.toThrow();
    expect(throwingGetter).toHaveBeenCalled();
    expect(document.documentElement.dataset.tone).toBe('light');
  });
});

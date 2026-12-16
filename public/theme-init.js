(function () {
  'use strict';
  var THEME_CACHE_KEY = 'bn_theme_cache';
  var LIGHT_BG_CACHE_KEY = 'bn_light_bg_cache';
  var cachedTheme = null;
  var cachedLightBg = null;
  try {
    cachedTheme = window.localStorage.getItem(THEME_CACHE_KEY);
    cachedLightBg = window.localStorage.getItem(LIGHT_BG_CACHE_KEY);
  } catch {
    cachedTheme = null;
    cachedLightBg = null;
  }

  var resolved;
  if (cachedTheme === 'light' || cachedTheme === 'dark') {
    resolved = cachedTheme;
  } else {
    var prefersDark =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches;
    resolved = prefersDark ? 'dark' : 'light';
  }

  var resolvedLightBg =
    cachedLightBg === 'paper' ||
    cachedLightBg === 'neutral' ||
    cachedLightBg === 'zinc' ||
    cachedLightBg === 'slate' ||
    cachedLightBg === 'stone'
      ? cachedLightBg
      : 'paper';

  var root = document.documentElement;
  root.dataset.tone = resolved;
  root.dataset.lightBg = resolvedLightBg;
  root.dataset.themeInit = '1';
  root.style.colorScheme = resolved;
})();

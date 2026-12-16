import type { UrlClassification } from '../../domain/types';

/**
 * Computes the DPR-appropriate Chrome native /_favicon/ pixel size.
 * Uses 32px for standard displays and 64px for high-DPI Retina displays.
 */
export function resolveFaviconSize(devicePixelRatio?: number): 32 | 64 {
  const dpr =
    typeof devicePixelRatio === 'number' && Number.isFinite(devicePixelRatio) && devicePixelRatio > 0
      ? devicePixelRatio
      : typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio)
        ? window.devicePixelRatio
        : 1;
  return dpr > 1.5 ? 64 : 32;
}

/**
 * Constructs a local Chrome MV3 /_favicon/ URL for HTTP/HTTPS bookmarks only.
 * Strips URL hash fragments while preserving path and query parameters to maximize
 * hit rate against Chrome's local Favicons SQLite cache. Never contacts external servers.
 */
export function getNativeFaviconUrl(
  urlInfo: UrlClassification,
  devicePixelRatio?: number,
): string | null {
  if (urlInfo.tier !== 'http') return null;

  const runtimeApi = globalThis.chrome?.runtime;
  if (!runtimeApi || typeof runtimeApi.getURL !== 'function') {
    return null;
  }

  let pageUrl = urlInfo.safeHref;
  try {
    const parsed = new URL(urlInfo.safeHref);
    parsed.hash = '';
    pageUrl = parsed.toString();
  } catch {
    return null;
  }

  try {
    const faviconEndpoint = new URL(runtimeApi.getURL('/_favicon/'));
    faviconEndpoint.searchParams.set('pageUrl', pageUrl);
    faviconEndpoint.searchParams.set('size', String(resolveFaviconSize(devicePixelRatio)));
    return faviconEndpoint.toString();
  } catch {
    return null;
  }
}

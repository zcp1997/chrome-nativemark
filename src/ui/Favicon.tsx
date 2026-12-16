import { useEffect, useMemo, useRef, useState } from 'react';
import { analyzeFaviconPixels, NO_PLATES, type FaviconPlates } from '../domain/faviconContrast';
import { getMonogram } from '../domain/monogram';
import type { UrlClassification } from '../domain/types';
import { getNativeFaviconUrl } from '../platform/chrome/favicon';

export interface FaviconProps {
  readonly title: string;
  readonly urlInfo: UrlClassification;
  readonly eager?: boolean;
}

const ANALYSIS_SIZE = 32;
/** Page-lifetime cache keyed by favicon URL (deleted / edited bookmarks leave keys behind, hence the cap). */
const PLATE_CACHE_MAX = 1024;
const plateCache = new Map<string, FaviconPlates>();
let analysisCanvas: HTMLCanvasElement | null = null;

function rememberPlates(url: string, plates: FaviconPlates): void {
  if (!plateCache.has(url) && plateCache.size >= PLATE_CACHE_MAX) {
    const oldest = plateCache.keys().next().value;
    if (oldest !== undefined) plateCache.delete(oldest);
  }
  plateCache.set(url, plates);
}

/**
 * Reads the decoded favicon. /_favicon/ is this extension's own origin, so the canvas normally stays
 * origin-clean; any failure returns null (no plate, and nothing cached so a later load can retry).
 */
function measurePlates(img: HTMLImageElement): FaviconPlates | null {
  try {
    analysisCanvas ??= document.createElement('canvas');
    analysisCanvas.width = ANALYSIS_SIZE;
    analysisCanvas.height = ANALYSIS_SIZE;
    const ctx = analysisCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.clearRect(0, 0, ANALYSIS_SIZE, ANALYSIS_SIZE);
    ctx.drawImage(img, 0, 0, ANALYSIS_SIZE, ANALYSIS_SIZE);
    return analyzeFaviconPixels(ctx.getImageData(0, 0, ANALYSIS_SIZE, ANALYSIS_SIZE).data);
  } catch {
    return null;
  }
}

function whenIdle(fn: () => void): () => void {
  if (typeof window.requestIdleCallback === 'function') {
    const id = window.requestIdleCallback(fn, { timeout: 800 });
    return () => window.cancelIdleCallback(id);
  }
  const id = window.setTimeout(fn, 50);
  return () => window.clearTimeout(id);
}

function plateClass(plates: FaviconPlates): string {
  return (plates.onDark ? ' plate-on-dark' : '') + (plates.onLight ? ' plate-on-light' : '');
}

/**
 * Renders Chrome native /_favicon/ directly at 24px with NO outer frame for maximum visual clarity.
 * Only when the favicon URL is unavailable or genuinely fails to load/decode does it fall back
 * cleanly (single-shot state, zero onError recursion) to a soft neutral grapheme monogram well.
 */
export function Favicon({ title, urlInfo, eager = false }: FaviconProps) {
  const faviconUrl = useMemo(() => getNativeFaviconUrl(urlInfo), [urlInfo]);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  const showImage = Boolean(faviconUrl) && failedUrl !== faviconUrl;
  // Legibility plate (faviconContrast.ts): measured once per favicon URL after load, in idle time.
  const [plates, setPlates] = useState<{ url: string; plates: FaviconPlates } | null>(null);
  // Bumped on every successful load, so A -> B -> A re-schedules even though the URL value repeats.
  const [loadTick, setLoadTick] = useState(0);
  const imgRef = useRef<HTMLImageElement>(null);
  const cached = faviconUrl ? plateCache.get(faviconUrl) : undefined;

  useEffect(() => {
    if (!faviconUrl || loadTick === 0 || plateCache.has(faviconUrl)) return;
    return whenIdle(() => {
      // Another instance (card + search result) may have measured it meanwhile.
      const hit = plateCache.get(faviconUrl);
      if (hit) {
        setPlates({ url: faviconUrl, plates: hit });
        return;
      }
      // Only measure the image that is actually showing this URL (the node may have been reused).
      const img = imgRef.current;
      if (!img || !img.complete || img.naturalWidth === 0) return;
      if (img.currentSrc !== new URL(faviconUrl, document.baseURI).href) return;
      const measured = measurePlates(img);
      if (!measured) return;
      rememberPlates(faviconUrl, measured);
      setPlates({ url: faviconUrl, plates: measured });
    });
  }, [faviconUrl, loadTick]);

  const activePlates = cached ?? (plates && plates.url === faviconUrl ? plates.plates : NO_PLATES);

  if (!showImage) {
    return (
      <span className="fav is-monogram" aria-hidden="true">
        {getMonogram(title, urlInfo.hostLabel)}
      </span>
    );
  }

  return (
    <span className={`fav${plateClass(activePlates)}`} aria-hidden="true">
      <img
        ref={imgRef}
        src={faviconUrl!}
        alt=""
        width={24}
        height={24}
        loading={eager ? 'eager' : 'lazy'}
        decoding="async"
        draggable={false}
        onError={() => setFailedUrl(faviconUrl)}
        onLoad={(ev) => {
          if (ev.currentTarget.naturalWidth === 0) {
            setFailedUrl(faviconUrl);
          } else {
            setLoadTick((t) => t + 1);
          }
        }}
      />
    </span>
  );
}

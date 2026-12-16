import { describe, expect, it } from 'vitest';
import { analyzeFaviconPixels } from '../../src/domain/faviconContrast';

const N = 32;
type RGBA = readonly [number, number, number, number];
const TRANSPARENT: RGBA = [0, 0, 0, 0];

/** Paints a 32x32 RGBA buffer: `paint(x, y)` returns the pixel or null for the default. */
function icon(paint: (x: number, y: number) => RGBA | null, base: RGBA = TRANSPARENT): Uint8ClampedArray {
  const out = new Uint8ClampedArray(N * N * 4);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      out.set(paint(x, y) ?? base, (y * N + x) * 4);
    }
  }
  return out;
}

const inCircle = (x: number, y: number, r: number) => (x - 15.5) ** 2 + (y - 15.5) ** 2 <= r * r;
const inSquare = (x: number, y: number, from: number, to: number) => x >= from && x < to && y >= from && y < to;

describe('favicon legibility plates', () => {
  it('dark glyph on transparent: plate in the dark theme only (GitHub-like disc)', () => {
    const px = icon((x, y) => (inCircle(x, y, 15) && !inCircle(x, y, 6) ? [24, 23, 23, 255] : null));
    expect(analyzeFaviconPixels(px)).toEqual({ onDark: true, onLight: false });
  });

  it('white glyph on transparent: plate in the light theme only', () => {
    const px = icon((x, y) => (inSquare(x, y, 6, 26) ? [255, 255, 255, 255] : null));
    expect(analyzeFaviconPixels(px)).toEqual({ onDark: false, onLight: true });
  });

  it('colorful icon on its own tile: never plated', () => {
    const px = icon((x, y) => (inSquare(x, y, 1, 31) ? [255, 36, 66, 255] : null));
    expect(analyzeFaviconPixels(px)).toEqual({ onDark: false, onLight: false });
  });

  it('black tile with a white glyph (X-like) stays readable on dark: no plate', () => {
    const px = icon((x, y) => {
      if (!inSquare(x, y, 0, 32)) return null;
      return Math.abs(x - y) <= 2 || Math.abs(x + y - 31) <= 2 ? [255, 255, 255, 255] : [0, 0, 0, 255];
    });
    expect(analyzeFaviconPixels(px).onDark).toBe(false);
  });

  it('white tile with a dark glyph stays readable on white: no plate', () => {
    const px = icon((x, y) => (inSquare(x, y, 10, 22) ? [20, 20, 20, 255] : [255, 255, 255, 255]));
    expect(analyzeFaviconPixels(px)).toEqual({ onDark: false, onLight: false });
  });

  it('dark logo with a small colored accent still gets a plate on dark', () => {
    const px = icon((x, y) => {
      if (inSquare(x, y, 14, 18)) return [230, 60, 40, 255];
      return inCircle(x, y, 14) ? [30, 30, 30, 255] : null;
    });
    expect(analyzeFaviconPixels(px).onDark).toBe(true);
  });

  it('mid-grey icon (Chrome default globe) is visible on both: no plate', () => {
    const px = icon((x, y) => (inCircle(x, y, 13) && !inCircle(x, y, 10) ? [128, 134, 139, 255] : null));
    expect(analyzeFaviconPixels(px)).toEqual({ onDark: false, onLight: false });
  });

  it('anti-aliased semi-transparent dark edges count by their alpha', () => {
    const px = icon((x, y) => (inCircle(x, y, 14) ? [10, 10, 10, inCircle(x, y, 12) ? 255 : 90] : null));
    expect(analyzeFaviconPixels(px).onDark).toBe(true);
  });

  // Known, accepted edges of the heuristic, pinned so a threshold change is a visible decision:
  it('edge: opaque black tile with only ~6% thin white lines DOES get a plate on dark', () => {
    const px = icon((x, y) => (x % 16 === 0 || (x === 15 && y < 2) ? [255, 255, 255, 255] : [0, 0, 0, 255]));
    expect(analyzeFaviconPixels(px).onDark).toBe(true);
  });

  it('edge: dark body whose bright accent just exceeds 8% of the square gets NO plate', () => {
    const px = icon((x, y) => {
      if (x >= 11 && x < 21 && y >= 11 && y < 21) return [250, 200, 40, 255]; // 100 px ~ 9.8%
      return inCircle(x, y, 15) ? [20, 20, 20, 255] : null;
    });
    expect(analyzeFaviconPixels(px).onDark).toBe(false);
  });

  it('empty / nearly blank and degenerate inputs: no plate', () => {
    expect(analyzeFaviconPixels(icon(() => null))).toEqual({ onDark: false, onLight: false });
    expect(analyzeFaviconPixels(icon((x, y) => (x === 0 && y === 0 ? [0, 0, 0, 255] : null)))).toEqual({
      onDark: false,
      onLight: false,
    });
    expect(analyzeFaviconPixels(new Uint8ClampedArray(0))).toEqual({ onDark: false, onLight: false });
  });
});

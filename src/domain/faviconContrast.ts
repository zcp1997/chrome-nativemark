/**
 * Favicon legibility (v0.3.0): some favicons are a dark glyph on a transparent background and vanish on the
 * dark theme (and white-on-transparent ones vanish on the light theme). The rendered pixels are analysed once
 * and only icons whose ink is mostly invisible against the card surface get a contrasting plate.
 *
 * The decision is made per theme from fixed representative surfaces, so switching themes is pure CSS.
 */

/** Darkest card surface of the dark theme and the (white) light-theme card surface. */
export const DARK_SURFACE: readonly [number, number, number] = [0x1b, 0x1b, 0x19];
export const LIGHT_SURFACE: readonly [number, number, number] = [0xff, 0xff, 0xff];

/** A composited pixel counts as visible when its contrast ratio against the surface reaches this. */
export const VISIBLE_CONTRAST = 2;
/** Plate only when less than this share of the icon's ink is visible ... */
export const MAX_VISIBLE_INK_SHARE = 0.3;
/** ... and the visible part covers less than this share of the whole square (a glyph inside an own tile stays readable). */
export const MAX_VISIBLE_AREA = 0.08;
/** Icons with less ink than this (empty / nearly blank) are left alone. */
export const MIN_INK_AREA = 0.02;

export interface FaviconPlates {
  readonly onDark: boolean;
  readonly onLight: boolean;
}

export const NO_PLATES: FaviconPlates = { onDark: false, onLight: false };

function channelToLinear(c: number): number {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function luminance(r: number, g: number, b: number): number {
  return 0.2126 * channelToLinear(r) + 0.7152 * channelToLinear(g) + 0.0722 * channelToLinear(b);
}

function contrast(l1: number, l2: number): number {
  return l1 > l2 ? (l1 + 0.05) / (l2 + 0.05) : (l2 + 0.05) / (l1 + 0.05);
}

function needsPlate(rgba: ArrayLike<number>, pixels: number, surface: readonly [number, number, number]): boolean {
  const [sr, sg, sb] = surface;
  const surfaceL = luminance(sr, sg, sb);
  let ink = 0;
  let visible = 0;
  for (let i = 0; i < pixels; i++) {
    const a = rgba[i * 4 + 3]! / 255;
    if (a === 0) continue;
    ink += a;
    const r = rgba[i * 4]! * a + sr * (1 - a);
    const g = rgba[i * 4 + 1]! * a + sg * (1 - a);
    const b = rgba[i * 4 + 2]! * a + sb * (1 - a);
    if (contrast(luminance(r, g, b), surfaceL) >= VISIBLE_CONTRAST) visible += a;
  }
  if (ink < pixels * MIN_INK_AREA) return false;
  return visible / ink < MAX_VISIBLE_INK_SHARE && visible / pixels < MAX_VISIBLE_AREA;
}

/** `rgba` is straight (non-premultiplied) RGBA as returned by getImageData. */
export function analyzeFaviconPixels(rgba: ArrayLike<number>): FaviconPlates {
  const pixels = Math.floor(rgba.length / 4);
  if (pixels === 0) return NO_PLATES;
  return { onDark: needsPlate(rgba, pixels, DARK_SURFACE), onLight: needsPlate(rgba, pixels, LIGHT_SURFACE) };
}

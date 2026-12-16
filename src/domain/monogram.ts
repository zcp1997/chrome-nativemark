const graphemeSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('zh', { granularity: 'grapheme' })
    : null;

function splitGraphemes(text: string): string[] {
  if (graphemeSegmenter) {
    return Array.from(graphemeSegmenter.segment(text), (s) => s.segment);
  }
  return Array.from(text);
}

function isLatinAlnumGrapheme(grapheme: string): boolean {
  // Matches single Latin letter/digit grapheme including NFC/NFD combining diacritics (e.g. "é", "e\u0301")
  return /^[\p{Script=Latin}\p{Nd}]\p{M}*$/u.test(grapheme);
}

function upperSingleGrapheme(grapheme: string): string {
  const upper = grapheme.toUpperCase();
  const segs = splitGraphemes(upper);
  // Guard against uppercase expansion (e.g. German 'ß' -> 'SS'): keep at most 1 grapheme per slot
  return segs[0] ?? upper;
}

/**
 * Generates a calm 1-2 grapheme typographic monogram for missing/failed favicons.
 * - Normalizes to NFC first and operates strictly on Intl.Segmenter grapheme clusters
 *   so surrogate pairs, ZWJ emoji ("👩🏽‍💻"), and combining accents ("e\u0301") are never split.
 */
export function getMonogram(title: string, fallbackHost: string): string {
  const raw = title.trim() || fallbackHost.trim();
  if (!raw) return '?';

  const clean = typeof raw.normalize === 'function' ? raw.normalize('NFC') : raw;
  const graphemes = splitGraphemes(clean);
  const g0 = graphemes[0];
  if (!g0) return '?';

  if (isLatinAlnumGrapheme(g0)) {
    // Split into Latin/numeric word tokens strictly along grapheme boundaries
    const words: string[][] = [];
    let current: string[] = [];
    for (const g of graphemes) {
      if (isLatinAlnumGrapheme(g)) {
        current.push(g);
      } else if (current.length > 0) {
        words.push(current);
        current = [];
      }
    }
    if (current.length > 0) words.push(current);

    if (words.length >= 2) {
      const first = words[0]?.[0];
      const second = words[1]?.[0];
      if (first && second) {
        return upperSingleGrapheme(first) + upperSingleGrapheme(second);
      }
    }

    const g1 = graphemes[1];
    if (g1 && isLatinAlnumGrapheme(g1)) {
      return upperSingleGrapheme(g0) + upperSingleGrapheme(g1);
    }
  }

  return upperSingleGrapheme(g0);
}

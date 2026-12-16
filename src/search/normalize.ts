export interface GraphemeRange {
  readonly start: number;
  readonly end: number;
}

export interface NormalizedText {
  readonly raw: string;
  readonly folded: string;
  /**
   * Maps every UTF-16 code unit index in `folded` back to the complete original grapheme
   * UTF-16 half-open interval [start, end) in `raw`. Guarantees highlights NEVER split
   * surrogate pairs, ZWJ emoji, combining accents, or NFKC ligature expansions.
   */
  readonly foldedToRawRange: readonly GraphemeRange[];
}

export interface NormalizedQuery {
  readonly raw: string;
  readonly folded: string;
  readonly tokens: readonly string[];
  /** Raw pre-NFKC, case-preserved tokens aligned 1:1 with `tokens` for semantic WHATWG URL matching (R2-B1) */
  readonly rawTokens: readonly string[];
}

const graphemeSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('zh', { granularity: 'grapheme' })
    : null;

export interface RawGrapheme {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

export function segmentGraphemesWithRanges(text: string): RawGrapheme[] {
  const out: RawGrapheme[] = [];
  if (!text) return out;

  if (graphemeSegmenter) {
    for (const seg of graphemeSegmenter.segment(text)) {
      out.push({
        text: seg.segment,
        start: seg.index,
        end: seg.index + seg.segment.length,
      });
    }
    return out;
  }

  let i = 0;
  for (const ch of text) {
    const start = i;
    i += ch.length;
    out.push({ text: ch, start, end: i });
  }
  return out;
}

export function normalizeWithGraphemeMap(raw: string): NormalizedText {
  if (!raw) {
    return { raw: '', folded: '', foldedToRawRange: [] };
  }

  const graphemes = segmentGraphemesWithRanges(raw);
  let folded = '';
  const foldedToRawRange: GraphemeRange[] = [];

  for (const g of graphemes) {
    const piece = g.text.normalize('NFKC').toLowerCase();
    if (!piece) continue;
    folded += piece;
    const range: GraphemeRange = { start: g.start, end: g.end };
    for (let k = 0; k < piece.length; k++) {
      foldedToRawRange.push(range);
    }
  }

  return { raw, folded, foldedToRawRange };
}

/**
 * Maps a half-open [fStart, fEnd) interval in `norm.folded` back to the minimal
 * grapheme-aligned [rawStart, rawEnd) interval in `norm.raw`.
 */
export function mapFoldedSpanToRawRange(
  norm: NormalizedText,
  fStart: number,
  fEnd: number,
): GraphemeRange | null {
  if (fStart < 0 || fEnd <= fStart || fEnd > norm.foldedToRawRange.length) {
    return null;
  }
  const first = norm.foldedToRawRange[fStart];
  const last = norm.foldedToRawRange[fEnd - 1];
  if (!first || !last) return null;
  return { start: first.start, end: last.end };
}

export function normalizeQuery(rawQuery: string): NormalizedQuery {
  const clipped = rawQuery.slice(0, 256);
  const trimmed = clipped.trim();
  const folded = trimmed.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!folded) {
    return { raw: clipped, folded: '', tokens: [], rawTokens: [] };
  }

  const seen = new Set<string>();
  const tokens: string[] = [];
  const rawTokens: string[] = [];
  // R2-B1: Split original trimmed input BEFORE NFKC so fullwidth URL characters (e.g. `Ａ`, `＆`, `？`, `＃`)
  // keep their exact percent-encoded URL semantics while normal keyword tokens still benefit from NFKC.
  for (const rawPart of trimmed.split(/\s+/)) {
    if (!rawPart) continue;
    const nfkcParts = rawPart
      .normalize('NFKC')
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (nfkcParts.length === 1) {
      const foldedPart = nfkcParts[0]!;
      if (!seen.has(foldedPart)) {
        seen.add(foldedPart);
        tokens.push(foldedPart);
        rawTokens.push(rawPart);
      }
    } else {
      for (const subPart of nfkcParts) {
        if (!seen.has(subPart)) {
          seen.add(subPart);
          tokens.push(subPart);
          rawTokens.push(subPart);
        }
      }
    }
  }

  return { raw: clipped, folded, tokens, rawTokens };
}

export function mergeHighlightRanges(
  ranges: readonly GraphemeRange[],
  maxLen: number,
): GraphemeRange[] {
  if (ranges.length === 0 || maxLen <= 0) return [];

  const valid: GraphemeRange[] = [];
  for (const r of ranges) {
    const s = Math.max(0, Math.min(maxLen, r.start));
    const e = Math.max(0, Math.min(maxLen, r.end));
    if (e > s) valid.push({ start: s, end: e });
  }
  if (valid.length === 0) return [];

  valid.sort((a, b) => a.start - b.start || b.end - a.end);

  const merged: GraphemeRange[] = [valid[0]!];
  for (let i = 1; i < valid.length; i++) {
    const prev = merged[merged.length - 1]!;
    const cur = valid[i]!;
    if (cur.start <= prev.end) {
      if (cur.end > prev.end) {
        merged[merged.length - 1] = { start: prev.start, end: cur.end };
      }
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

export function isSingleAsciiAlnum(token: string): boolean {
  return /^[a-z0-9]$/.test(token);
}

export function containsHanzi(text: string): boolean {
  return /\p{Script=Han}/u.test(text);
}

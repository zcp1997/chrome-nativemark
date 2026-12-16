import { perfEnd, perfStart } from '../perf/marks';
import { containsHanzi, segmentGraphemesWithRanges, type GraphemeRange } from './normalize';

export type PinyinArrayFn = (
  phrase: string,
  options: { toneType: 'none'; type: 'array'; v: true },
) => string[];

export interface PhoneticRun {
  /** Concatenated initials of this contiguous Hanzi run (e.g. "xhs" for "小红书") */
  readonly initials: string;
  /** Original raw UTF-16 grapheme range for each character in `initials` */
  readonly initialRawRanges: readonly GraphemeRange[];
  /** Concatenated full syllables of this Hanzi run (e.g. "xiaohongshu") */
  readonly full: string;
  /** Original raw UTF-16 grapheme range for each code unit in `full` */
  readonly fullCharRawRanges: readonly GraphemeRange[];
  /** Start offsets in `full` where each Hanzi syllable begins (for syllable-boundary matching) */
  readonly syllableStarts: ReadonlySet<number>;
  /** Per-Hanzi syllables of this run (e.g. ["xiao", "hong", "shu"]), kept for mixed full/initial input */
  readonly syllables: readonly string[];
  /** Raw grapheme range of each entry in `syllables` */
  readonly syllableRawRanges: readonly GraphemeRange[];
}

export interface PhoneticField {
  readonly runs: readonly PhoneticRun[];
  /** Flattened initials across all Hanzi runs (e.g. "b站" + "创作" -> "z" + "cz" -> "zcz") */
  readonly combinedInitials: string;
  readonly combinedInitialRawRanges: readonly GraphemeRange[];
  /** Indices in `combinedInitials` that start a Hanzi run (word-start priority) */
  readonly runStartPositions: ReadonlySet<number>;
  /**
   * Cross-script sequence: each Hanzi contributes its initial, each ASCII letter/digit itself; other
   * characters are boundaries (e.g. "简单AI" -> "jdai", "B站" -> "bz", "腾讯云 API" -> "txyapi").
   */
  readonly mixed: string;
  readonly mixedRawRanges: readonly GraphemeRange[];
  /** Per position in `mixed`: true when it comes from a Hanzi */
  readonly mixedIsHan: readonly boolean[];
  /** Positions in `mixed` that start a Hanzi run or an ASCII word */
  readonly mixedStarts: ReadonlySet<number>;
}

/** 'not-needed': the snapshot contains no user-visible Hanzi, so pinyin-pro is never loaded. */
export type PhoneticsStatus = 'idle' | 'loading' | 'ready' | 'failed' | 'not-needed';

const PHRASE_CACHE_LIMIT = 5000;
/**
 * Page-lifetime whole-phrase syllable cache, scoped per pinyin function instance. Whole phrases
 * (not single characters) keep polyphone accuracy (银行 / 重庆). Insertion-order eviction.
 */
const phraseCacheByFn = new WeakMap<PinyinArrayFn, Map<string, readonly string[]>>();

function getPhraseSyllables(phrase: string, pinyinFn: PinyinArrayFn): readonly string[] {
  let cache = phraseCacheByFn.get(pinyinFn);
  if (!cache) {
    cache = new Map();
    phraseCacheByFn.set(pinyinFn, cache);
  }
  const hit = cache.get(phrase);
  if (hit) return hit;
  const syllables = pinyinFn(phrase, { toneType: 'none', type: 'array', v: true });
  if (Array.isArray(syllables)) {
    if (cache.size >= PHRASE_CACHE_LIMIT) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(phrase, syllables);
  }
  return syllables;
}

let cachedPinyinFn: PinyinArrayFn | null = null;
let inFlightPinyinPromise: Promise<PinyinArrayFn | null> | null = null;

/**
 * Synchronously returns the already-loaded `pinyin-pro` function once hydrated so subsequent
 * bookmark snapshot updates build Tier 1 synchronously without transiently dropping back to Tier 0.
 */
export function getLoadedPinyinFn(): PinyinArrayFn | null {
  return cachedPinyinFn;
}

/**
 * Lazily loads `pinyin-pro` via dynamic import() AFTER first paint so FCP stays tiny.
 * Deduplicates concurrent loads while clearing failed promises so controlled retry on a later
 * explicit search open remains possible (S2).
 */
export function loadPinyinModule(): Promise<PinyinArrayFn | null> {
  if (cachedPinyinFn) return Promise.resolve(cachedPinyinFn);
  if (!inFlightPinyinPromise) {
    const loadStart = perfStart();
    inFlightPinyinPromise = import('pinyin-pro')
      .then((mod) => {
        if (typeof mod?.pinyin === 'function') {
          cachedPinyinFn = mod.pinyin as PinyinArrayFn;
          perfEnd('bn:pinyin-load', loadStart);
          return cachedPinyinFn;
        }
        return null;
      })
      .catch(() => null)
      .finally(() => {
        inFlightPinyinPromise = null;
      });
  }
  return inFlightPinyinPromise;
}

const HAN_CHAR_RE = /\p{Script=Han}/u;

/**
 * Converts contiguous Hanzi runs via whole-phrase pinyin segmentation (accurate for polyphones like
 * 银行 -> yin hang, 重庆 -> chong qing, 腾讯云 -> teng xun yun) while maintaining exact
 * 1:1 original raw grapheme UTF-16 ranges for every syllable and initial.
 */
export function buildPhoneticField(
  rawText: string,
  pinyinFn: PinyinArrayFn,
): PhoneticField | null {
  if (!rawText || !containsHanzi(rawText)) return null;

  const graphemes = segmentGraphemesWithRanges(rawText);
  const hanRuns: Array<Array<{ text: string; start: number; end: number }>> = [];
  let currentRun: Array<{ text: string; start: number; end: number }> = [];

  for (const g of graphemes) {
    if (HAN_CHAR_RE.test(g.text)) {
      currentRun.push(g);
    } else if (currentRun.length > 0) {
      hanRuns.push(currentRun);
      currentRun = [];
    }
  }
  if (currentRun.length > 0) hanRuns.push(currentRun);
  if (hanRuns.length === 0) return null;

  const runs: PhoneticRun[] = [];
  const initialByGraphemeStart = new Map<number, string>();
  let combinedInitials = '';
  const combinedInitialRawRanges: GraphemeRange[] = [];
  const runStartPositions = new Set<number>();

  for (const run of hanRuns) {
    const phrase = run.map((g) => g.text).join('');
    let syllables: readonly string[];
    try {
      syllables = getPhraseSyllables(phrase, pinyinFn);
    } catch {
      continue;
    }

    if (!Array.isArray(syllables) || syllables.length !== run.length) {
      continue;
    }

    let initials = '';
    const initialRawRanges: GraphemeRange[] = [];
    let full = '';
    const fullCharRawRanges: GraphemeRange[] = [];
    const syllableStarts = new Set<number>();
    const runSyllables: string[] = [];
    const syllableRawRanges: GraphemeRange[] = [];

    const combinedStartOffset = combinedInitials.length;
    let addedToRun = false;

    for (let i = 0; i < run.length; i++) {
      const syl = (syllables[i] ?? '').toLowerCase().replace(/[^a-z]/g, '');
      const g = run[i]!;
      if (!syl) continue;

      if (!addedToRun) {
        runStartPositions.add(combinedStartOffset);
        addedToRun = true;
      }

      const range: GraphemeRange = { start: g.start, end: g.end };
      initials += syl[0]!;
      initialRawRanges.push(range);

      combinedInitials += syl[0]!;
      combinedInitialRawRanges.push(range);
      initialByGraphemeStart.set(g.start, syl[0]!);

      syllableStarts.add(full.length);
      runSyllables.push(syl);
      syllableRawRanges.push(range);
      full += syl;
      for (let k = 0; k < syl.length; k++) {
        fullCharRawRanges.push(range);
      }
    }

    if (full.length > 0) {
      runs.push({
        initials,
        initialRawRanges,
        full,
        fullCharRawRanges,
        syllableStarts,
        syllables: runSyllables,
        syllableRawRanges,
      });
    }
  }

  if (runs.length === 0) return null;

  let mixed = '';
  const mixedRawRanges: GraphemeRange[] = [];
  const mixedIsHan: boolean[] = [];
  const mixedStarts = new Set<number>();
  let prev: 'han' | 'ascii' | 'boundary' = 'boundary';
  // Pure-Hanzi titles can never satisfy the cross-script condition: skip the sequence entirely
  const hasAscii = /[A-Za-z0-9]/.test(rawText);
  for (const g of hasAscii ? graphemes : []) {
    const initial = initialByGraphemeStart.get(g.start);
    if (initial !== undefined) {
      if (prev !== 'han') mixedStarts.add(mixed.length);
      mixed += initial;
      mixedIsHan.push(true);
      prev = 'han';
    } else if (/^[A-Za-z0-9]$/.test(g.text)) {
      if (prev !== 'ascii') mixedStarts.add(mixed.length);
      mixed += g.text.toLowerCase();
      mixedIsHan.push(false);
      prev = 'ascii';
    } else {
      prev = 'boundary';
      continue;
    }
    mixedRawRanges.push({ start: g.start, end: g.end });
  }

  return {
    runs,
    combinedInitials,
    combinedInitialRawRanges,
    runStartPositions,
    mixed,
    mixedRawRanges,
    mixedIsHan,
    mixedStarts,
  };
}

/** A cross-script initials match: starts a Hanzi run / ASCII word and spans both scripts. */
function matchMixed(token: string, field: PhoneticField): readonly GraphemeRange[] | null {
  let idx = field.mixed.indexOf(token);
  while (idx !== -1) {
    if (field.mixedStarts.has(idx)) {
      const span = field.mixedIsHan.slice(idx, idx + token.length);
      if (span.includes(true) && span.includes(false)) {
        return field.mixedRawRanges.slice(idx, idx + token.length);
      }
    }
    idx = field.mixed.indexOf(token, idx + 1);
  }
  return null;
}

export interface PhoneticMatchResult {
  readonly kind: 'initials-start' | 'initials-mid' | 'full';
  readonly ranges: readonly GraphemeRange[];
}

/**
 * Matches an ASCII query token (length >= 2) against a precomputed PhoneticField.
 * - Full pinyin match requires starting on a Hanzi syllable boundary (e.g. `tengxun`, `gongsi`, `xiaohong`),
 *   mapping back to exact original Hanzi UTF-16 ranges!
 * - Initials match distinguishes word/run-start (`initials-start`, higher score) vs mid-phrase (`initials-mid`, lower score).
 */
export function matchPhoneticField(
  token: string,
  field: PhoneticField | null,
): PhoneticMatchResult | null {
  if (!field || token.length < 2 || !/^[a-z]+$/.test(token)) return null;

  // 1. Check initials at run/word start first (highest phonetic precision)
  let initIdx = field.combinedInitials.indexOf(token);
  let midInitialMatchIdx = -1;
  while (initIdx !== -1) {
    if (field.runStartPositions.has(initIdx)) {
      const ranges = field.combinedInitialRawRanges.slice(initIdx, initIdx + token.length);
      return { kind: 'initials-start', ranges };
    }
    if (midInitialMatchIdx === -1) {
      midInitialMatchIdx = initIdx;
    }
    initIdx = field.combinedInitials.indexOf(token, initIdx + 1);
  }

  // 2. Check full pinyin (starting on a syllable boundary within any Hanzi run)
  for (const run of field.runs) {
    let pos = run.full.indexOf(token);
    while (pos !== -1) {
      if (run.syllableStarts.has(pos)) {
        const ranges = run.fullCharRawRanges.slice(pos, pos + token.length);
        return { kind: 'full', ranges };
      }
      pos = run.full.indexOf(token, pos + 1);
    }
  }

  // 3. Cross-script initials (e.g. `jdai` -> 简单AI, `bz` -> B站): ranked like word-start initials
  const mixedRanges = matchMixed(token, field);
  if (mixedRanges) return { kind: 'initials-start', ranges: mixedRanges };

  // 4. Mid-phrase initials match (lower score than aliases & word-start initials)
  if (midInitialMatchIdx !== -1) {
    const ranges = field.combinedInitialRawRanges.slice(
      midInitialMatchIdx,
      midInitialMatchIdx + token.length,
    );
    return { kind: 'initials-mid', ranges };
  }

  return null;
}

/** Upper bounds for mixed full / initial input. */
export const MIXED_PINYIN_MAX_TOKEN = 64;
export const MIXED_PINYIN_MAX_SYLLABLES = 32;

/**
 * Mixed full-pinyin + initials input inside ONE contiguous Hanzi run (e.g. `xiaohs` / `xhshu` -> 小红书,
 * `txyun` / `tengxy` -> 腾讯云). Starting at any syllable boundary, each consecutive syllable is consumed
 * either as its full spelling or as its initial; the LAST consumed syllable may also be a proper prefix of
 * >= 2 letters. A match needs at least one full (or >= 2-letter prefix) syllable AND at least one initial,
 * so pure initials / pure full pinyin stay with their own (higher) rules. Pure lowercase Latin tokens only;
 * at most 32 syllables per match window.
 *
 * Title-only by design: deliberately NOT part of the shared `matchPhoneticField`, which also serves
 * folder names and folder paths.
 */
export function matchMixedPinyin(token: string, field: PhoneticField | null): readonly GraphemeRange[] | null {
  if (!field || token.length < 3 || token.length > MIXED_PINYIN_MAX_TOKEN || !/^[a-z]+$/.test(token)) return null;

  for (const run of field.runs) {
    const syls = run.syllables;
    if (syls.length < 2) continue;
    for (let start = 0; start < syls.length; start++) {
      if (syls[start]![0] !== token[0]) continue;
      const consumed = matchMixedFrom(token, syls, start);
      if (consumed > 0) return run.syllableRawRanges.slice(start, start + consumed);
    }
  }
  return null;
}

/** Returns the number of syllables consumed from `start` (0 = no match). Memoized DFS over (pos, syllable, flags). */
function matchMixedFrom(token: string, syls: readonly string[], start: number): number {
  const end = Math.min(syls.length, start + MIXED_PINYIN_MAX_SYLLABLES);
  // flags: bit0 = has full / prefix syllable, bit1 = has initial
  const failed = new Set<number>();
  const visit = (pos: number, i: number, flags: number): number => {
    if (pos === token.length) return flags === 3 ? i - start : 0;
    if (i >= end) return 0;
    const key = (pos * 64 + (i - start)) * 4 + flags;
    if (failed.has(key)) return 0;
    const syl = syls[i]!;
    const rest = token.length - pos;
    // Full syllable (single-letter syllables count as initials only)
    if (syl.length >= 2 && token.startsWith(syl, pos)) {
      const r = visit(pos + syl.length, i + 1, flags | 1);
      if (r > 0) return r;
    }
    // Initial
    if (token[pos] === syl[0]) {
      const r = visit(pos + 1, i + 1, flags | 2);
      if (r > 0) return r;
    }
    // Trailing proper prefix (>= 2 letters) of the last consumed syllable
    if (rest >= 2 && rest < syl.length && syl.startsWith(token.slice(pos)) && (flags | 1) === 3) {
      return i + 1 - start;
    }
    failed.add(key);
    return 0;
  };
  return visit(0, start, 0);
}

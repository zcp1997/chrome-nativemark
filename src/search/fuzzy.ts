import type { GraphemeRange } from './normalize';

export interface IndexedLatinWord {
  readonly word: string;
  readonly rawRange: GraphemeRange;
}

/**
 * Eligible fuzzy token contract:
 * - Length 4..24 characters.
 * - Pure Latin alphanumeric with at least one [a-z] letter (pure numeric ports & IP addresses NEVER enter fuzzy fallback).
 */
export function isFuzzyEligibleToken(token: string): boolean {
  if (token.length < 4 || token.length > 24) return false;
  if (!/^[a-z0-9]+$/.test(token)) return false;
  return /[a-z]/.test(token);
}

export function maxOsaDistanceForToken(token: string): number {
  return token.length <= 5 ? 1 : 2;
}

/**
 * Bounded Optimal String Alignment (Damerau-Levenshtein with adjacent transposition cost = 1).
 * Uses 3 rolling rows, length-diff pruning, and row-minimum early abort.
 * Returns `maxDist + 1` whenever true distance exceeds `maxDist`.
 */
export function osaDistanceBounded(a: string, b: string, maxDist: number): number {
  const lenA = a.length;
  const lenB = b.length;
  if (Math.abs(lenA - lenB) > maxDist) return maxDist + 1;
  if (a === b) return 0;
  if (lenA === 0) return lenB <= maxDist ? lenB : maxDist + 1;
  if (lenB === 0) return lenA <= maxDist ? lenA : maxDist + 1;

  let prevPrev = new Int16Array(lenB + 1);
  let prev = new Int16Array(lenB + 1);
  let curr = new Int16Array(lenB + 1);

  for (let j = 0; j <= lenB; j++) {
    prev[j] = j;
  }

  for (let i = 1; i <= lenA; i++) {
    curr[0] = i;
    let rowMin = i;
    const chA = a.charCodeAt(i - 1);

    for (let j = 1; j <= lenB; j++) {
      const chB = b.charCodeAt(j - 1);
      const cost = chA === chB ? 0 : 1;

      let best = prev[j]! + 1; // deletion
      const ins = curr[j - 1]! + 1; // insertion
      if (ins < best) best = ins;
      const sub = prev[j - 1]! + cost; // substitution
      if (sub < best) best = sub;

      // Adjacent transposition (OSA)
      if (
        i > 1 &&
        j > 1 &&
        chA === b.charCodeAt(j - 2) &&
        a.charCodeAt(i - 2) === chB
      ) {
        const trans = prevPrev[j - 2]! + 1;
        if (trans < best) best = trans;
      }

      curr[j] = best;
      if (best < rowMin) rowMin = best;
    }

    if (rowMin > maxDist) return maxDist + 1;

    const tmp = prevPrev;
    prevPrev = prev;
    prev = curr;
    curr = tmp;
  }

  const finalDist = prev[lenB]!;
  return finalDist <= maxDist ? finalDist : maxDist + 1;
}

export interface FuzzyMatchHit {
  readonly score: number;
  /** Raw range in the displayed title ('title') or in urlInfo.hostLabel ('host'). */
  readonly rawRange: GraphemeRange;
  readonly source: 'title' | 'host';
}

/**
 * Matches a single eligible Latin query token against pre-tokenized title words, then host words, via
 * bounded OSA. Title words are tried first and only a strictly smaller distance can replace the current
 * best, so a title word wins ties; host-word hits also score one point lower (57 / 47 vs 58 / 48) so a
 * title hit outranks an equal-distance host hit in another bookmark.
 * Score is strictly bounded <= 60 (fallback tier).
 */
export function matchTokenFuzzy(
  token: string,
  words: readonly IndexedLatinWord[],
  hostWords: readonly IndexedLatinWord[] = [],
): FuzzyMatchHit | null {
  if (!isFuzzyEligibleToken(token) || (words.length === 0 && hostWords.length === 0)) return null;

  const maxDist = maxOsaDistanceForToken(token);
  let bestDist = maxDist + 1;
  let best: FuzzyMatchHit | null = null;

  const lists = [
    [words, 'title'],
    [hostWords, 'host'],
  ] as const;
  for (const [list, source] of lists) {
    for (const w of list) {
      if (bestDist === 1) break;
      if (w.word.length < 3) continue;
      const d = osaDistanceBounded(token, w.word, Math.min(maxDist, bestDist - 1));
      // Distance 0 = an exact word: the direct layer owns exact hits (including the ones it deliberately
      // rejects, such as pure-TLD tokens), so fuzzy fallback never re-admits them.
      if (d === 0) continue;
      if (d < bestDist) {
        bestDist = d;
        const score = (d === 1 ? 58 : 48) - (source === 'host' ? 1 : 0);
        best = { score, rawRange: w.rawRange, source };
      }
    }
  }

  return best && bestDist <= maxDist ? best : null;
}

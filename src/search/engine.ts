import { getDescendantLinkIds } from '../domain/snapshot';
import type { BookmarkSnapshot, FolderEntry, LinkEntry } from '../domain/types';
import { isFuzzyEligibleToken, matchTokenFuzzy } from './fuzzy';
import {
  isSingleAsciiAlnum,
  mapFoldedSpanToRawRange,
  mergeHighlightRanges,
  normalizeQuery,
  type GraphemeRange,
} from './normalize';
import { matchPhoneticField } from './phonetics';
import type { SearchIndex } from './searchIndex';
import {
  findBestDirectTokenMatch,
  isPureTldQuery,
  parseUrlQueryCandidate,
  type UrlQueryCandidate,
} from './tokenMatch';

// Index construction and token matching live in ./searchIndex and ./tokenMatch (v0.3.0 M2 split);
// the public index API is re-exported here so existing imports keep working.
export {
  buildBaseSearchIndex,
  enrichSearchIndexWithPhonetics,
  snapshotNeedsPhonetics,
  type EnglishSegment,
  type IndexedFolder,
  type IndexedLink,
  type SearchIndex,
} from './searchIndex';

export interface SearchResultItem {
  readonly link: LinkEntry;
  readonly pathStr: string;
  readonly titleRanges: readonly GraphemeRange[];
  readonly hostRanges: readonly GraphemeRange[];
  readonly pathRanges: readonly GraphemeRange[];
  readonly score: number;
  readonly directTier: 0 | 1;
  readonly wholeTitleExact: 0 | 1;
  readonly matchedByAlias: boolean;
  readonly matchedByFuzzy: boolean;
}

export interface SearchQueryOptions {
  readonly scope: 'all' | 'current';
  readonly activeFolderId: string | null;
}

function compareSearchResults(a: SearchResultItem, b: SearchResultItem): number {
  if (a.wholeTitleExact !== b.wholeTitleExact) return b.wholeTitleExact - a.wholeTitleExact;
  if (a.directTier !== b.directTier) return b.directTier - a.directTier;
  if (a.score !== b.score) return b.score - a.score;
  if (a.link.order !== b.link.order) return a.link.order - b.link.order;
  if (a.link.id < b.link.id) return -1;
  if (a.link.id > b.link.id) return 1;
  return 0;
}

/**
 * Executes a deterministic local search against the current SearchIndex & BookmarkSnapshot:
 * - Multi-token AND across fields with best-per-token score.
 * - Scope filtering ('all' vs 'current' folder via O(k) Euler tour slice).
 * - Bounded OSA fuzzy fallback ONLY when direct AND returns 0 results (at most 1 eligible Latin token);
 *   fuzzy results rank by their uncapped average token score first (public score capped at 60).
 * - Exact sort key:
 *   wholeTitleExact DESC -> directTier DESC -> (avgTokenScore + wholeContainsBonus) DESC -> order ASC -> id ASC.
 */
export function runBookmarkSearch(
  index: SearchIndex,
  snapshot: BookmarkSnapshot,
  rawQuery: string,
  options: SearchQueryOptions,
): SearchResultItem[] {
  const candidateIds =
    options.scope === 'current' && options.activeFolderId
      ? getDescendantLinkIds(snapshot, options.activeFolderId)
      : index.orderedLinkIds;

  const { folded: fullQueryFolded, tokens, rawTokens } = normalizeQuery(rawQuery);

  // Empty query returns scoped bookmarks in exact native DFS order
  if (tokens.length === 0) {
    const out: SearchResultItem[] = [];
    for (const id of candidateIds) {
      const doc = index.byLinkId.get(id);
      if (!doc) continue;
      out.push({
        link: doc.link,
        pathStr: doc.pathStr,
        titleRanges: [],
        hostRanges: [],
        pathRanges: [],
        score: 0,
        directTier: 1,
        wholeTitleExact: 0,
        matchedByAlias: false,
        matchedByFuzzy: false,
      });
    }
    return out;
  }

  // N2: Parse URL query candidates ONCE per query token (not per bookmark!)
  const urlCandidates: readonly UrlQueryCandidate[] = rawTokens.map(parseUrlQueryCandidate);

  // Pass 1: Direct AND match across all query tokens
  const directResults: SearchResultItem[] = [];
  for (const id of candidateIds) {
    const doc = index.byLinkId.get(id);
    if (!doc) continue;

    let scoreSum = 0;
    let allMatched = true;
    let matchedByAlias = false;
    const titleRanges: GraphemeRange[] = [];
    const hostRanges: GraphemeRange[] = [];
    const pathRanges: GraphemeRange[] = [];

    for (let t = 0; t < tokens.length; t++) {
      const hit = findBestDirectTokenMatch(
        tokens[t]!,
        urlCandidates[t] ?? null,
        doc,
        index.folderPhoneticsByLabel,
      );
      if (!hit) {
        allMatched = false;
        break;
      }
      scoreSum += hit.score;
      if (hit.viaAlias) matchedByAlias = true;
      for (const r of hit.titleRanges) titleRanges.push(r);
      for (const r of hit.hostRanges) hostRanges.push(r);
      for (const r of hit.pathRanges) pathRanges.push(r);
    }

    if (!allMatched) continue;

    const wholeTitleExact: 0 | 1 =
      doc.titleNorm.folded.length > 0 && doc.titleNorm.folded === fullQueryFolded ? 1 : 0;
    // Apply +6 whole-phrase bonus only on multi-token contiguous matches so single-token
    // substring hits (82) never inflate to 88 and outrank aliases (87) or acronyms (86)
    const wholeContainsBonus =
      tokens.length >= 2 && wholeTitleExact === 0 && doc.titleNorm.folded.includes(fullQueryFolded)
        ? 6
        : 0;
    const avgScore = scoreSum / tokens.length + wholeContainsBonus;

    directResults.push({
      link: doc.link,
      pathStr: doc.pathStr,
      titleRanges: mergeHighlightRanges(titleRanges, doc.link.displayTitle.length),
      hostRanges: mergeHighlightRanges(hostRanges, doc.link.urlInfo.hostLabel.length),
      pathRanges: mergeHighlightRanges(pathRanges, doc.pathStr.length),
      score: avgScore,
      directTier: 1,
      wholeTitleExact,
      matchedByAlias,
      matchedByFuzzy: false,
    });
  }

  if (directResults.length > 0) {
    directResults.sort(compareSearchResults);
    return directResults;
  }

  // Pass 2: Bounded OSA fuzzy fallback ONLY when direct AND result set is empty
  // Allow at most 1 eligible Latin token (len 4..24, contains [a-z]) to fall back to OSA
  const hasAnyFuzzyEligible = tokens.some(isFuzzyEligibleToken);
  if (!hasAnyFuzzyEligible) return [];

  const fuzzyResults: SearchResultItem[] = [];
  /** Uncapped average per result: the public fuzzy score is capped at 60, which would flatten multi-token
   * queries (`grafana mointor`) into ties and lose distance / title-before-host order to native order. */
  const fuzzyRank = new Map<SearchResultItem, number>();
  for (const id of candidateIds) {
    const doc = index.byLinkId.get(id);
    if (!doc) continue;

    let scoreSum = 0;
    let fuzzyUsed = 0;
    let allMatched = true;
    let matchedByAlias = false;
    const titleRanges: GraphemeRange[] = [];
    const hostRanges: GraphemeRange[] = [];
    const pathRanges: GraphemeRange[] = [];

    for (let t = 0; t < tokens.length; t++) {
      const token = tokens[t]!;
      const directHit = findBestDirectTokenMatch(
        token,
        urlCandidates[t] ?? null,
        doc,
        index.folderPhoneticsByLabel,
      );
      if (directHit) {
        scoreSum += directHit.score;
        if (directHit.viaAlias) matchedByAlias = true;
        for (const r of directHit.titleRanges) titleRanges.push(r);
        for (const r of directHit.hostRanges) hostRanges.push(r);
        for (const r of directHit.pathRanges) pathRanges.push(r);
        continue;
      }

      if (fuzzyUsed >= 1 || !isFuzzyEligibleToken(token)) {
        allMatched = false;
        break;
      }

      // Pure-TLD tokens (`cloud`, `online`) are kept out of host matching by the direct layer; host-word
      // fuzzy honours the same rule (title words still apply)
      const fuzzyHit = matchTokenFuzzy(token, doc.fuzzyWords, isPureTldQuery(token) ? [] : doc.hostFuzzyWords);
      if (!fuzzyHit) {
        allMatched = false;
        break;
      }

      fuzzyUsed += 1;
      scoreSum += fuzzyHit.score;
      // Highlight where the word actually matched: the displayed title or the displayed host
      if (fuzzyHit.source === 'host') hostRanges.push(fuzzyHit.rawRange);
      else titleRanges.push(fuzzyHit.rawRange);
    }

    if (!allMatched || fuzzyUsed === 0) continue;

    const fuzzyItem: SearchResultItem = {
      link: doc.link,
      pathStr: doc.pathStr,
      titleRanges: mergeHighlightRanges(titleRanges, doc.link.displayTitle.length),
      hostRanges: mergeHighlightRanges(hostRanges, doc.link.urlInfo.hostLabel.length),
      pathRanges: mergeHighlightRanges(pathRanges, doc.pathStr.length),
      score: Math.min(60, scoreSum / tokens.length),
      directTier: 0,
      wholeTitleExact: 0,
      matchedByAlias,
      matchedByFuzzy: true,
    };
    fuzzyRank.set(fuzzyItem, scoreSum / tokens.length);
    fuzzyResults.push(fuzzyItem);
  }

  fuzzyResults.sort((a, b) => fuzzyRank.get(b)! - fuzzyRank.get(a)! || compareSearchResults(a, b));
  return fuzzyResults;
}

export interface FolderResult {
  readonly folder: FolderEntry;
  readonly pathStr: string;
  readonly labelRanges: readonly GraphemeRange[];
  readonly score: number;
  /** Query equals the folder's whole name (without origin disambiguation). */
  readonly wholeFolderExact: boolean;
}

export const MAX_FOLDER_RESULTS = 5;

function isStrictDescendantFolder(
  snapshot: BookmarkSnapshot,
  folder: FolderEntry,
  ancestorId: string,
): boolean {
  if (folder.id === ancestorId) return false;
  const visited = new Set<string>();
  let cursor = folder.parentId;
  while (cursor !== null && !visited.has(cursor)) {
    if (cursor === ancestorId) return true;
    visited.add(cursor);
    const entry = snapshot.byId.get(cursor);
    if (!entry || entry.kind !== 'folder') return false;
    cursor = entry.parentId;
  }
  return false;
}

/**
 * Folder-name search (independent from bookmark results; never triggers or uses fuzzy fallback).
 * Scores per token on the folder name only: exact 100 / prefix 95 / contains 82 /
 * pinyin initials word-start 85 / full pinyin 76 / mid initials 74. All tokens must match.
 * Scope 'current' returns only strict descendant folders of the active folder (via ancestor chain).
 */
export function runFolderSearch(
  index: SearchIndex,
  snapshot: BookmarkSnapshot,
  rawQuery: string,
  options: SearchQueryOptions,
): FolderResult[] {
  const { folded: fullQueryFolded, tokens } = normalizeQuery(rawQuery);
  if (tokens.length === 0) return [];

  const results: FolderResult[] = [];
  for (const doc of index.folders) {
    if (
      options.scope === 'current' &&
      options.activeFolderId &&
      !isStrictDescendantFolder(snapshot, doc.folder, options.activeFolderId)
    ) {
      continue;
    }
    const labelFolded = doc.labelNorm.folded;
    const phonetic = index.folderPhoneticsByLabel.get(doc.folder.disambiguatedLabel) ?? null;
    let scoreSum = 0;
    let allMatched = true;
    const ranges: GraphemeRange[] = [];

    for (const token of tokens) {
      const singleAscii = isSingleAsciiAlnum(token);
      let best = 0;
      let bestRanges: readonly GraphemeRange[] = [];
      if (!singleAscii && labelFolded === token) {
        const r = mapFoldedSpanToRawRange(doc.labelNorm, 0, labelFolded.length);
        best = 100;
        bestRanges = r ? [r] : [];
      } else if (labelFolded.startsWith(token)) {
        const r = mapFoldedSpanToRawRange(doc.labelNorm, 0, token.length);
        best = 95;
        bestRanges = r ? [r] : [];
      } else if (!singleAscii) {
        const idx = labelFolded.indexOf(token);
        if (idx !== -1) {
          const r = mapFoldedSpanToRawRange(doc.labelNorm, idx, idx + token.length);
          best = 82;
          bestRanges = r ? [r] : [];
        }
      }
      if (best < 85 && phonetic && token.length >= 2) {
        const pm = matchPhoneticField(token, phonetic);
        if (pm) {
          const score = pm.kind === 'initials-start' ? 85 : pm.kind === 'full' ? 76 : 74;
          if (score > best) {
            best = score;
            bestRanges = pm.ranges;
          }
        }
      }
      if (best === 0) {
        allMatched = false;
        break;
      }
      scoreSum += best;
      for (const r of bestRanges) ranges.push(r);
    }
    if (!allMatched) continue;

    results.push({
      folder: doc.folder,
      pathStr: doc.pathStr,
      labelRanges: mergeHighlightRanges(ranges, doc.folder.disambiguatedLabel.length),
      score: scoreSum / tokens.length,
      wholeFolderExact: doc.titleFolded.length > 0 && doc.titleFolded === fullQueryFolded,
    });
  }

  results.sort((a, b) => {
    if (a.wholeFolderExact !== b.wholeFolderExact) return a.wholeFolderExact ? -1 : 1;
    if (a.score !== b.score) return b.score - a.score;
    return a.folder.order - b.folder.order;
  });
  return results.slice(0, MAX_FOLDER_RESULTS);
}

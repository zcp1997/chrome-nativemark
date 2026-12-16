import { getDescendantLinkIds, getFolderChain } from '../domain/snapshot';
import { perfEnd, perfStart } from '../perf/marks';
import type { BookmarkSnapshot, FolderEntry, LinkEntry } from '../domain/types';
import { getSiteAliasesForHostname } from './aliases';
import { isFuzzyEligibleToken, matchTokenFuzzy, type IndexedLatinWord } from './fuzzy';
import {
  containsHanzi,
  isSingleAsciiAlnum,
  mapFoldedSpanToRawRange,
  mergeHighlightRanges,
  normalizeQuery,
  normalizeWithGraphemeMap,
  segmentGraphemesWithRanges,
  type GraphemeRange,
  type NormalizedText,
} from './normalize';
import {
  buildPhoneticField,
  matchPhoneticField,
  type PhoneticField,
  type PinyinArrayFn,
} from './phonetics';

const COMMON_TLDS = new Set([
  'com',
  'net',
  'org',
  'cn',
  'io',
  'co',
  'me',
  'app',
  'dev',
  'ai',
  'edu',
  'gov',
  'uk',
  'de',
  'jp',
  'tv',
  'cc',
  'xyz',
  'top',
  'moe',
  'gg',
  'so',
  'do',
  'sb',
  'la',
  'im',
  'sh',
  'to',
  'in',
  'us',
  'eu',
  'info',
  'biz',
  'tech',
  'cloud',
  'site',
  'online',
  'pro',
  'vip',
  'ltd',
  'icu',
  'work',
  'page',
  'link',
]);

interface PathSegmentSpan {
  readonly label: string;
  readonly offsetInPathStr: number;
}

interface IndexedHttpUrl {
  readonly kind: 'http';
  readonly protocol: string;
  readonly canonicalHref: string;
  readonly exactHostPort: string;
  readonly noWwwHostPort: string;
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
  readonly exactPathSearchHash: string;
  readonly decodedPathSearchHash: string;
  readonly foldedPathSearchHash: string;
  readonly decodedFoldedPathSearchHash: string;
}

interface IndexedInternalUrl {
  readonly kind: 'internal';
  readonly canonicalHref: string;
  readonly canonicalHrefNoSlash: string;
}

type IndexedUrlMeta = IndexedHttpUrl | IndexedInternalUrl | null;

interface HttpUrlQueryCandidate {
  readonly kind: 'http';
  readonly hadScheme: boolean;
  readonly protocol: string;
  readonly canonicalHref: string;
  readonly exactHostPort: string;
  readonly noWwwHostPort: string;
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
  readonly hasNonRootPathOrQuery: boolean;
  readonly hasExplicitHostBoundary: boolean;
  readonly exactPathSearchHash: string;
  readonly decodedPathSearchHash: string;
  readonly foldedPathSearchHash: string;
  readonly decodedFoldedPathSearchHash: string;
}

interface InternalUrlQueryCandidate {
  readonly kind: 'internal';
  readonly rawLower: string;
  readonly rawNoSlash: string;
}

type UrlQueryCandidate = HttpUrlQueryCandidate | InternalUrlQueryCandidate | null;

export interface IndexedLink {
  readonly link: LinkEntry;
  readonly titleNorm: NormalizedText;
  readonly englishAcronym: string;
  readonly englishAcronymRanges: readonly GraphemeRange[];
  readonly englishAcronymStarts: ReadonlySet<number>;
  readonly fuzzyWords: readonly IndexedLatinWord[];
  /**
   * CamelCase / separator segments that do NOT start the title (e.g. `Seek` in `NodeSeek`,
   * `Guard` in `WireGuard`, `IP` in `查看我的 IP 地址`), with one raw range per character.
   */
  readonly englishSegments: readonly EnglishSegment[];
  /** Displayed hostname (exact prefix of urlInfo.hostLabel without :port) so host highlight offsets never drift (S5) */
  readonly displayHostname: string;
  readonly hostCore: string;
  readonly port: string;
  readonly hostLabelNorm: NormalizedText;
  readonly safePathNorm: NormalizedText;
  /** Pre-parsed sanitized URL metadata derived strictly from urlInfo.safeHref (never populated for blocked/credentialed URLs) */
  readonly urlMeta: IndexedUrlMeta;
  readonly pathStr: string;
  readonly pathNorm: NormalizedText;
  readonly pathSegments: readonly PathSegmentSpan[];
  readonly aliases: readonly string[];
  readonly titlePhonetic: PhoneticField | null;
}

export interface EnglishSegment {
  readonly text: string;
  readonly charRanges: readonly GraphemeRange[];
}

export interface IndexedFolder {
  readonly folder: FolderEntry;
  /** Normalized disambiguated label (what is displayed and highlighted). */
  readonly labelNorm: NormalizedText;
  /** Normalized display title without origin disambiguation, for whole-name exactness. */
  readonly titleFolded: string;
  /** Parent path (root -> parent) used to tell same-named folders apart. */
  readonly pathStr: string;
}

export interface SearchIndex {
  readonly revision: number;
  readonly phoneticsReady: boolean;
  readonly byLinkId: ReadonlyMap<string, IndexedLink>;
  readonly orderedLinkIds: readonly string[];
  readonly folderPhoneticsByLabel: ReadonlyMap<string, PhoneticField>;
  /** All folders in native DFS order (independent result set; never mixed into bookmark results). */
  readonly folders: readonly IndexedFolder[];
}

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

function getDisplayHostname(hostLabel: string, port: string): string {
  const lower = hostLabel.toLowerCase();
  if (port && lower.endsWith(`:${port}`)) {
    return lower.slice(0, -(port.length + 1));
  }
  return lower;
}

function extractHostCore(displayHostname: string): string {
  if (!displayHostname) return '';
  // Preserve IPv4 / IPv6 literals intact
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(displayHostname) || displayHostname.includes(':')) {
    return displayHostname;
  }
  const parts = displayHostname.split('.').filter(Boolean);
  while (parts.length > 1 && COMMON_TLDS.has(parts[parts.length - 1]!)) {
    parts.pop();
  }
  return parts.join('.');
}

function isPureTldQuery(token: string): boolean {
  const bare = token.startsWith('.') ? token.slice(1) : token;
  return bare.length > 0 && COMMON_TLDS.has(bare);
}

function stripSingleTrailingSlash(value: string): string {
  return value.length > 1 && value.endsWith('/') ? value.slice(0, -1) : value;
}

function safeDecodeUri(value: string): string {
  if (!value.includes('%')) return value;
  try {
    return decodeURI(value);
  } catch {
    return value;
  }
}

function stripLeadingWwwHost(hostLower: string): string {
  if (hostLower.startsWith('www.') && hostLower.length > 4) {
    return hostLower.slice(4);
  }
  return hostLower;
}

function buildIndexedUrlMeta(entry: LinkEntry): IndexedUrlMeta {
  const info = entry.urlInfo;
  if (!info.safeHref) return null;

  if (info.tier === 'internal-allow') {
    const lower = info.safeHref.toLowerCase();
    return {
      kind: 'internal',
      canonicalHref: lower,
      canonicalHrefNoSlash: stripSingleTrailingSlash(lower),
    };
  }

  if (info.tier !== 'http') return null;

  try {
    const parsed = new URL(info.safeHref);
    const exactHostPort = parsed.host.toLowerCase();
    const noWwwHostPort = info.hostLabel.toLowerCase();
    const exactPathSearchHash = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    const decodedPathSearchHash = safeDecodeUri(exactPathSearchHash);
    const foldedPathSearchHash = exactPathSearchHash.toLowerCase();
    const decodedFoldedPathSearchHash =
      decodedPathSearchHash === exactPathSearchHash
        ? foldedPathSearchHash
        : decodedPathSearchHash.toLowerCase();

    return {
      kind: 'http',
      protocol: parsed.protocol.toLowerCase(),
      canonicalHref: parsed.href,
      exactHostPort,
      noWwwHostPort,
      pathname: parsed.pathname,
      search: parsed.search,
      hash: parsed.hash,
      exactPathSearchHash,
      decodedPathSearchHash,
      foldedPathSearchHash,
      decodedFoldedPathSearchHash,
    };
  } catch {
    return null;
  }
}

function looksLikeHostAuthority(authority: string): boolean {
  if (!authority) return false;
  const lower = authority.toLowerCase();
  if (lower === 'localhost' || lower.startsWith('localhost:')) return true;
  if (lower.startsWith('[')) return lower.includes(']');
  // Must contain a dot with non-empty segments on both sides (rejects '.', '.com', 'www.')
  const hostOnly = lower.split(':')[0] ?? '';
  if (!hostOnly.includes('.')) return false;
  if (hostOnly.startsWith('.') || hostOnly.endsWith('.')) return false;
  return true;
}

/**
 * Parses a single case-preserved query token ONCE per search into a unified WHATWG URL
 * candidate (fixes B1 case/trailing-slash precision, B2 default ports/root slash/IDN, and S1 host boundary).
 * Purely for local comparison — NEVER used for navigation.
 */
function parseUrlQueryCandidate(rawToken: string): UrlQueryCandidate {
  if (!rawToken) return null;

  if (/^chrome:\/\/.+$/i.test(rawToken)) {
    const lower = rawToken.toLowerCase();
    return {
      kind: 'internal',
      rawLower: lower,
      rawNoSlash: stripSingleTrailingSlash(lower),
    };
  }

  const hasHttpScheme = /^https?:\/\//i.test(rawToken);
  let parseTarget: string | null = null;
  let hasExplicitHostBoundary = false;

  if (hasHttpScheme) {
    const afterScheme = rawToken.replace(/^https?:\/\//i, '');
    // Reject bare scheme noise ('https://', 'http://', 'https://www.')
    if (!afterScheme || afterScheme.toLowerCase() === 'www.') return null;
    hasExplicitHostBoundary =
      afterScheme.includes('/') || afterScheme.includes('?') || afterScheme.includes('#');
    parseTarget = rawToken;
  } else {
    // R2-S1: Reject non-HTTP leading schemes (file://, ftp://, etc.) while allowing nested URLs inside query params
    if (
      /^[a-z][a-z0-9+.-]*:\/\//i.test(rawToken) ||
      rawToken.startsWith('/') ||
      rawToken.startsWith('?') ||
      rawToken.startsWith('#') ||
      rawToken.startsWith('.') ||
      rawToken.toLowerCase() === 'www.'
    ) {
      return null;
    }

    const boundaryIdx = rawToken.search(/[/?#]/);
    if (boundaryIdx > 0) {
      const authority = rawToken.slice(0, boundaryIdx);
      if (!looksLikeHostAuthority(authority)) return null;
      hasExplicitHostBoundary = true;
      parseTarget = `https://${rawToken}`;
    } else if (/^www\..+/i.test(rawToken)) {
      hasExplicitHostBoundary = false;
      parseTarget = `https://${rawToken}`;
    } else {
      return null;
    }
  }

  try {
    const parsed = new URL(parseTarget);
    if (!parsed.hostname || parsed.username || parsed.password) return null;
    const exactHostPort = parsed.host.toLowerCase();
    const noWwwHost = stripLeadingWwwHost(parsed.hostname.toLowerCase());
    const noWwwHostPort = parsed.port ? `${noWwwHost}:${parsed.port}` : noWwwHost;
    const exactPathSearchHash = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    const decodedPathSearchHash = safeDecodeUri(exactPathSearchHash);
    const foldedPathSearchHash = exactPathSearchHash.toLowerCase();
    const decodedFoldedPathSearchHash =
      decodedPathSearchHash === exactPathSearchHash
        ? foldedPathSearchHash
        : decodedPathSearchHash.toLowerCase();

    return {
      kind: 'http',
      hadScheme: hasHttpScheme,
      protocol: parsed.protocol.toLowerCase(),
      canonicalHref: parsed.href,
      exactHostPort,
      noWwwHostPort,
      pathname: parsed.pathname,
      search: parsed.search,
      hash: parsed.hash,
      hasNonRootPathOrQuery:
        parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '',
      hasExplicitHostBoundary,
      exactPathSearchHash,
      decodedPathSearchHash,
      foldedPathSearchHash,
      decodedFoldedPathSearchHash,
    };
  } catch {
    return null;
  }
}

interface LatinGraphemeUnit {
  /** Case-preserved single ASCII letter/digit derived via NFKC + combining-mark stripping */
  readonly char: string;
  readonly start: number;
  readonly end: number;
}

/**
 * Extracts grapheme-aligned CamelCase & separator-delimited English words for both acronym
 * matching (ns, wg, at, ab) and bounded OSA fuzzy matching (nodsek -> NodeSeek, cafee -> Cafe\u0301).
 * Operates on Intl.Segmenter graphemes so combining diacritics (A\u0301, Cafe\u0301) and fullwidth
 * Latin letters (Ａlpha Ｂeta) are never split mid-grapheme (S4).
 */
function extractEnglishStructures(rawTitle: string): {
  acronym: string;
  acronymRanges: GraphemeRange[];
  acronymStarts: Set<number>;
  fuzzyWords: IndexedLatinWord[];
  segments: EnglishSegment[];
} {
  let acronym = '';
  const acronymRanges: GraphemeRange[] = [];
  const acronymStarts = new Set<number>();
  const fuzzyWords: IndexedLatinWord[] = [];
  const segments: EnglishSegment[] = [];
  const seenFuzzy = new Set<string>();

  if (!rawTitle) {
    return { acronym, acronymRanges, acronymStarts, fuzzyWords, segments };
  }

  const graphemes = segmentGraphemesWithRanges(rawTitle);
  const runs: LatinGraphemeUnit[][] = [];
  let currentRun: LatinGraphemeUnit[] = [];

  for (const g of graphemes) {
    // NFKC handles fullwidth Latin (Ａ -> A) and ligatures (ﬁ -> fi); NFD + strip \p{M} preserves base ASCII letter
    const base = g.text
      .normalize('NFKC')
      .normalize('NFD')
      .replace(/\p{M}+/gu, '');
    if (base.length > 0 && /^[A-Za-z0-9]+$/.test(base)) {
      for (let k = 0; k < base.length; k++) {
        currentRun.push({ char: base[k]!, start: g.start, end: g.end });
      }
    } else if (currentRun.length > 0) {
      runs.push(currentRun);
      currentRun = [];
    }
  }
  if (currentRun.length > 0) runs.push(currentRun);

  for (const units of runs) {
    const runText = units.map((u) => u.char).join('');
    const runStart = units[0]!.start;
    const runEnd = units[units.length - 1]!.end;
    const lowerRun = runText.toLowerCase();

    if (/[a-z]/.test(lowerRun) && lowerRun.length >= 3) {
      const key = `${lowerRun}@${runStart}`;
      if (!seenFuzzy.has(key)) {
        seenFuzzy.add(key);
        fuzzyWords.push({ word: lowerRun, rawRange: { start: runStart, end: runEnd } });
      }
    }

    // Split CamelCase / acronym boundaries while preserving exact original grapheme ranges
    const camelRe = /[A-Z]+(?=[A-Z][a-z]|\d|$)|[A-Z]?[a-z]+|\d+/g;
    let sub: RegExpExecArray | null;
    let isFirstInRun = true;
    while ((sub = camelRe.exec(runText)) !== null) {
      const part = sub[0];
      const firstUnit = units[sub.index]!;
      const lastUnit = units[sub.index + part.length - 1]!;
      const lowerPart = part.toLowerCase();

      if (isFirstInRun) {
        acronymStarts.add(acronym.length);
        isFirstInRun = false;
      }
      acronym += lowerPart[0]!;
      acronymRanges.push({ start: firstUnit.start, end: firstUnit.end });

      // Segments not starting the title (title start is already covered by the 95 title-prefix tier)
      if (firstUnit.start > 0) {
        segments.push({
          text: lowerPart,
          charRanges: units
            .slice(sub.index, sub.index + part.length)
            .map((u) => ({ start: u.start, end: u.end })),
        });
      }

      if (/[a-z]/.test(lowerPart) && lowerPart.length >= 3 && part.length < runText.length) {
        const subKey = `${lowerPart}@${firstUnit.start}`;
        if (!seenFuzzy.has(subKey)) {
          seenFuzzy.add(subKey);
          fuzzyWords.push({
            word: lowerPart,
            rawRange: { start: firstUnit.start, end: lastUnit.end },
          });
        }
      }
    }
  }

  return { acronym, acronymRanges, acronymStarts, fuzzyWords, segments };
}

function buildIndexedFolders(snapshot: BookmarkSnapshot): IndexedFolder[] {
  // byId preserves pre-order DFS insertion, so every parent is visited before its children:
  // each folder's full path is derived from its parent's in O(1) amortized (no O(N^2) chain walks).
  const fullPathById = new Map<string, string>();
  const folders: IndexedFolder[] = [];
  for (const entry of snapshot.byId.values()) {
    if (entry.kind !== 'folder') continue;
    const parentPath = entry.parentId !== null ? (fullPathById.get(entry.parentId) ?? '') : '';
    const label = entry.disambiguatedLabel;
    fullPathById.set(entry.id, parentPath ? `${parentPath} / ${label}` : label);
    folders.push({
      folder: entry,
      labelNorm: normalizeWithGraphemeMap(label),
      titleFolded: normalizeWithGraphemeMap(entry.displayTitle).folded,
      pathStr: parentPath,
    });
  }
  return folders;
}

/**
 * Tier 0 (synchronous): builds the base search index immediately alongside the BookmarkSnapshot
 * with zero pinyin dependency in the FCP bundle.
 */
export function buildBaseSearchIndex(snapshot: BookmarkSnapshot): SearchIndex {
  const perfStartedAt = perfStart();
  const byLinkId = new Map<string, IndexedLink>();
  const pathCacheByFolderId = new Map<
    string,
    { pathStr: string; pathNorm: NormalizedText; segments: readonly PathSegmentSpan[] }
  >();

  for (const linkId of snapshot.linkIds) {
    const entry = snapshot.byId.get(linkId);
    if (!entry || entry.kind !== 'link') continue;

    let folderPathInfo = pathCacheByFolderId.get(entry.parentId);
    if (!folderPathInfo) {
      const chain = getFolderChain(snapshot, entry.parentId);
      const segments: PathSegmentSpan[] = [];
      let pathStr = '';
      for (const f of chain) {
        if (pathStr.length > 0) pathStr += ' / ';
        segments.push({ label: f.disambiguatedLabel, offsetInPathStr: pathStr.length });
        pathStr += f.disambiguatedLabel;
      }
      folderPathInfo = {
        pathStr,
        pathNorm: normalizeWithGraphemeMap(pathStr),
        segments,
      };
      pathCacheByFolderId.set(entry.parentId, folderPathInfo);
    }

    // S1: Untitled bookmarks score via host/port/alias/path (NOT as synthetic title text),
    // preventing untitled links from bypassing pure TLD filtering or getting inflated title scores.
    const realTitle = entry.isUntitled ? '' : entry.displayTitle;
    const titleNorm = normalizeWithGraphemeMap(realTitle);
    const { acronym, acronymRanges, acronymStarts, fuzzyWords, segments } =
      extractEnglishStructures(realTitle);
    const info = entry.urlInfo;
    const displayHostname = info.hostname ? getDisplayHostname(info.hostLabel, info.port) : '';
    const hostCore = extractHostCore(displayHostname);
    const hostLabelNorm = normalizeWithGraphemeMap(info.hostLabel);
    const safePathNorm = normalizeWithGraphemeMap(info.safePath);
    const aliases = info.tier === 'http' ? getSiteAliasesForHostname(info.hostname) : [];
    const urlMeta = buildIndexedUrlMeta(entry);

    byLinkId.set(linkId, {
      link: entry,
      titleNorm,
      englishAcronym: acronym,
      englishAcronymRanges: acronymRanges,
      englishAcronymStarts: acronymStarts,
      fuzzyWords,
      englishSegments: segments,
      displayHostname,
      hostCore,
      port: info.port,
      hostLabelNorm,
      safePathNorm,
      urlMeta,
      pathStr: folderPathInfo.pathStr,
      pathNorm: folderPathInfo.pathNorm,
      pathSegments: folderPathInfo.segments,
      aliases,
      titlePhonetic: null,
    });
  }

  const folders = buildIndexedFolders(snapshot);
  perfEnd('bn:index-base', perfStartedAt);
  return {
    revision: snapshot.revision,
    phoneticsReady: false,
    byLinkId,
    orderedLinkIds: snapshot.linkIds,
    folderPhoneticsByLabel: new Map(),
    folders,
  };
}

/**
 * Tier 1 (lazy, immutable): enriches a Tier 0 SearchIndex with whole-phrase pinyin mappings
 * for all titles containing Hanzi AND all unique folder labels containing Hanzi.
 */
export function enrichSearchIndexWithPhonetics(
  baseIndex: SearchIndex,
  snapshot: BookmarkSnapshot,
  pinyinFn: PinyinArrayFn,
): SearchIndex {
  const perfStartedAt = perfStart();
  const folderPhoneticsByLabel = new Map<string, PhoneticField>();

  // Deduplicate unique folder labels across the entire snapshot so each unique folder is converted ONCE
  for (const entry of snapshot.byId.values()) {
    if (entry.kind !== 'folder') continue;
    const label = entry.disambiguatedLabel;
    if (!folderPhoneticsByLabel.has(label) && containsHanzi(label)) {
      const pf = buildPhoneticField(label, pinyinFn);
      if (pf) folderPhoneticsByLabel.set(label, pf);
    }
  }

  const enrichedByLinkId = new Map<string, IndexedLink>();
  for (const [linkId, doc] of baseIndex.byLinkId) {
    const titlePhonetic =
      !doc.link.isUntitled && containsHanzi(doc.link.displayTitle)
        ? buildPhoneticField(doc.link.displayTitle, pinyinFn)
        : null;

    if (titlePhonetic) {
      enrichedByLinkId.set(linkId, {
        ...doc,
        titlePhonetic,
      });
    } else {
      enrichedByLinkId.set(linkId, doc);
    }
  }

  perfEnd('bn:index-phonetic', perfStartedAt);
  return {
    revision: baseIndex.revision,
    phoneticsReady: true,
    byLinkId: enrichedByLinkId,
    orderedLinkIds: baseIndex.orderedLinkIds,
    folderPhoneticsByLabel,
    folders: baseIndex.folders,
  };
}

interface TokenMatch {
  readonly score: number;
  readonly titleRanges: readonly GraphemeRange[];
  readonly hostRanges: readonly GraphemeRange[];
  readonly pathRanges: readonly GraphemeRange[];
  readonly viaAlias: boolean;
}

function findBestDirectTokenMatch(
  token: string,
  urlCandidate: UrlQueryCandidate,
  doc: IndexedLink,
  folderPhoneticsByLabel: ReadonlyMap<string, PhoneticField>,
): TokenMatch | null {
  const singleAscii = isSingleAsciiAlnum(token);
  const pureTld = isPureTldQuery(token);
  const titleFolded = doc.titleNorm.folded;
  const hostLabelFolded = doc.hostLabelNorm.folded;

  let best: TokenMatch | null = null;
  let bestTitleHighlight: readonly GraphemeRange[] = [];
  let bestTitleHighlightScore = -1;
  let bestHostHighlight: readonly GraphemeRange[] = [];
  let bestHostHighlightScore = -1;
  let bestPathHighlight: readonly GraphemeRange[] = [];
  let bestPathHighlightScore = -1;

  const consider = (candidate: TokenMatch) => {
    if (candidate.titleRanges.length > 0 && candidate.score > bestTitleHighlightScore) {
      bestTitleHighlightScore = candidate.score;
      bestTitleHighlight = candidate.titleRanges;
    }
    if (candidate.hostRanges.length > 0 && candidate.score > bestHostHighlightScore) {
      bestHostHighlightScore = candidate.score;
      bestHostHighlight = candidate.hostRanges;
    }
    if (candidate.pathRanges.length > 0 && candidate.score > bestPathHighlightScore) {
      bestPathHighlightScore = candidate.score;
      bestPathHighlight = candidate.pathRanges;
    }
    if (!best || candidate.score > best.score) {
      best = candidate;
    }
  };

  // 1. Title exact (100) / Title prefix (95) / Title contains (82)
  if (titleFolded) {
    if (!singleAscii && titleFolded === token) {
      const r = mapFoldedSpanToRawRange(doc.titleNorm, 0, titleFolded.length);
      consider({
        score: 100,
        titleRanges: r ? [r] : [],
        hostRanges: [],
        pathRanges: [],
        viaAlias: false,
      });
    } else if (titleFolded.startsWith(token)) {
      const r = mapFoldedSpanToRawRange(doc.titleNorm, 0, token.length);
      consider({
        score: 95,
        titleRanges: r ? [r] : [],
        hostRanges: [],
        pathRanges: [],
        viaAlias: false,
      });
    } else if (!singleAscii) {
      const idx = titleFolded.indexOf(token);
      if (idx !== -1) {
        const r = mapFoldedSpanToRawRange(doc.titleNorm, idx, idx + token.length);
        consider({
          score: 82,
          titleRanges: r ? [r] : [],
          hostRanges: [],
          pathRanges: [],
          viaAlias: false,
        });
      }
    }
  }

  // 1b. English word / CamelCase segment-start prefix (len >= 3: 89, len === 2: 84).
  // Strictly below title prefix (95) and above alias (87) only for 3+ chars; 2-char stays below aliases.
  if (token.length >= 2 && titleFolded && !titleFolded.startsWith(token) && /^[a-z0-9]+$/.test(token)) {
    for (const seg of doc.englishSegments) {
      if (seg.text.length >= token.length && seg.text.startsWith(token)) {
        consider({
          score: token.length >= 3 ? 89 : 84,
          titleRanges: seg.charRanges.slice(0, token.length),
          hostRanges: [],
          pathRanges: [],
          viaAlias: false,
        });
        break;
      }
    }
  }

  // 2. Host full (92) / Host prefix (88) / Host or independent port contains (72)
  if (doc.displayHostname || doc.port) {
    // Independent port match (NEVER stripped by TLD filter! Handles "8080", ":8080", "9090")
    const barePort = token.startsWith(':') ? token.slice(1) : token;
    if (doc.port && /^\d{2,5}$/.test(barePort) && (doc.port === barePort || doc.port.startsWith(barePort))) {
      const portNeedle = `:${doc.port}`;
      const portPos = hostLabelFolded.lastIndexOf(portNeedle);
      const hr =
        portPos !== -1
          ? mapFoldedSpanToRawRange(
              doc.hostLabelNorm,
              portPos + (token.startsWith(':') ? 0 : 1),
              portPos + 1 + barePort.length,
            )
          : null;
      consider({
        score: doc.port === barePort ? 72 : 70,
        titleRanges: [],
        hostRanges: hr ? [hr] : [],
        pathRanges: [],
        viaAlias: false,
      });
    }

    if (!singleAscii && (token === doc.displayHostname || token === hostLabelFolded)) {
      const hr = mapFoldedSpanToRawRange(doc.hostLabelNorm, 0, token.length);
      consider({
        score: 92,
        titleRanges: [],
        hostRanges: hr ? [hr] : [],
        pathRanges: [],
        viaAlias: false,
      });
    } else if (!pureTld) {
      // Host prefix against hostCore (or full hostLabel when token includes '.')
      const prefixTarget = token.includes('.') ? hostLabelFolded : doc.hostCore;
      if (prefixTarget && prefixTarget.startsWith(token)) {
        const hr = mapFoldedSpanToRawRange(doc.hostLabelNorm, 0, token.length);
        consider({
          score: 88,
          titleRanges: [],
          hostRanges: hr ? [hr] : [],
          pathRanges: [],
          viaAlias: false,
        });
      } else if (!singleAscii) {
        const containsTarget = token.includes('.') ? hostLabelFolded : doc.hostCore;
        const hIdx = containsTarget.indexOf(token);
        if (hIdx !== -1) {
          const hr = mapFoldedSpanToRawRange(doc.hostLabelNorm, hIdx, hIdx + token.length);
          consider({
            score: 72,
            titleRanges: [],
            hostRanges: hr ? [hr] : [],
            pathRanges: [],
            viaAlias: false,
          });
        }
      }
    } else if (doc.hostCore.startsWith(token)) {
      // Pure TLD token (e.g. "com") still matches a domain whose core actually starts with "com" (e.g. "company.example")
      const hr = mapFoldedSpanToRawRange(doc.hostLabelNorm, 0, token.length);
      consider({
        score: 88,
        titleRanges: [],
        hostRanges: hr ? [hr] : [],
        pathRanges: [],
        viaAlias: false,
      });
    }
  }

  // 3. P0 Built-in site aliases (87 — strictly > word-start pinyin initials 85 & mid-string 74!)
  if (!singleAscii && doc.aliases.length > 0 && doc.aliases.includes(token)) {
    consider({
      score: 87,
      titleRanges: [],
      hostRanges: [],
      pathRanges: [],
      viaAlias: true,
    });
  }

  // 4. English acronym (len >= 2: word-start 86, mid-start 74)
  if (token.length >= 2 && /^[a-z0-9]+$/.test(token) && doc.englishAcronym.length >= token.length) {
    let pos = doc.englishAcronym.indexOf(token);
    let midPos = -1;
    let startHitPos = -1;
    while (pos !== -1) {
      if (doc.englishAcronymStarts.has(pos)) {
        startHitPos = pos;
        break;
      }
      if (midPos === -1) midPos = pos;
      pos = doc.englishAcronym.indexOf(token, pos + 1);
    }
    if (startHitPos !== -1) {
      consider({
        score: 86,
        titleRanges: doc.englishAcronymRanges.slice(startHitPos, startHitPos + token.length),
        hostRanges: [],
        pathRanges: [],
        viaAlias: false,
      });
    } else if (midPos !== -1) {
      consider({
        score: 74,
        titleRanges: doc.englishAcronymRanges.slice(midPos, midPos + token.length),
        hostRanges: [],
        pathRanges: [],
        viaAlias: false,
      });
    }
  }

  // 5. Title Pinyin (word-start initials 85, full pinyin 76, mid-phrase initials 74)
  if (token.length >= 2 && doc.titlePhonetic) {
    const pm = matchPhoneticField(token, doc.titlePhonetic);
    if (pm) {
      const score = pm.kind === 'initials-start' ? 85 : pm.kind === 'full' ? 76 : 74;
      consider({
        score,
        titleRanges: pm.ranges,
        hostRanges: [],
        pathRanges: [],
        viaAlias: false,
      });
    }
  }

  // 6. Folder Pinyin (full 66, word-start initials 62, mid initials 56) & Folder Path text (55)
  if (!singleAscii) {
    if (token.length >= 2 && /^[a-z]+$/.test(token)) {
      for (const seg of doc.pathSegments) {
        const fpf = folderPhoneticsByLabel.get(seg.label);
        if (!fpf) continue;
        const pm = matchPhoneticField(token, fpf);
        if (pm) {
          const score = pm.kind === 'full' ? 66 : pm.kind === 'initials-start' ? 62 : 56;
          const shifted = pm.ranges.map((r) => ({
            start: r.start + seg.offsetInPathStr,
            end: r.end + seg.offsetInPathStr,
          }));
          consider({
            score,
            titleRanges: [],
            hostRanges: [],
            pathRanges: shifted,
            viaAlias: false,
          });
        }
      }
    }

    const pIdx = doc.pathNorm.folded.indexOf(token);
    if (pIdx !== -1) {
      const pr = mapFoldedSpanToRawRange(doc.pathNorm, pIdx, pIdx + token.length);
      consider({
        score: 55,
        titleRanges: [],
        hostRanges: [],
        pathRanges: pr ? [pr] : [],
        viaAlias: false,
      });
    }

    // 7. Safe pathname contains (48)
    if (doc.safePathNorm.folded && doc.safePathNorm.folded.includes(token)) {
      consider({
        score: 48,
        titleRanges: [],
        hostRanges: [],
        pathRanges: [],
        viaAlias: false,
      });
    }

    // 8. Unified WHATWG URL matching (case-sensitive exact > loose variant > host+path prefix)
    // Pre-parsed once per query token; respects exact hostname+port boundaries (B1/B2/S1/N2)
    if (urlCandidate && doc.urlMeta) {
      const fullHostRange = mapFoldedSpanToRawRange(
        doc.hostLabelNorm,
        0,
        doc.hostLabelNorm.folded.length,
      );

      if (urlCandidate.kind === 'internal' && doc.urlMeta.kind === 'internal') {
        if (doc.urlMeta.canonicalHref === urlCandidate.rawLower) {
          consider({
            score: 96,
            titleRanges: [],
            hostRanges: fullHostRange ? [fullHostRange] : [],
            pathRanges: [],
            viaAlias: false,
          });
        } else if (doc.urlMeta.canonicalHrefNoSlash === urlCandidate.rawNoSlash) {
          consider({
            score: 95,
            titleRanges: [],
            hostRanges: fullHostRange ? [fullHostRange] : [],
            pathRanges: [],
            viaAlias: false,
          });
        } else if (doc.urlMeta.canonicalHref.startsWith(urlCandidate.rawLower)) {
          consider({
            score: 90,
            titleRanges: [],
            hostRanges: fullHostRange ? [fullHostRange] : [],
            pathRanges: [],
            viaAlias: false,
          });
        }
      } else if (urlCandidate.kind === 'http' && doc.urlMeta.kind === 'http') {
        const q = urlCandidate;
        const m = doc.urlMeta;
        const exactHostMatch = m.exactHostPort === q.exactHostPort;
        const noWwwHostMatch = m.noWwwHostPort === q.noWwwHostPort;

        if (exactHostMatch || noWwwHostMatch) {
          const exactPshMatch =
            m.exactPathSearchHash === q.exactPathSearchHash ||
            m.decodedPathSearchHash === q.decodedPathSearchHash;

          if (q.hadScheme && m.canonicalHref === q.canonicalHref) {
            // Tier 96: Strict semantic exact URL match (exact scheme, host, port, case-sensitive path/query/hash & trailing slash)
            consider({
              score: 96,
              titleRanges: [],
              hostRanges: fullHostRange ? [fullHostRange] : [],
              pathRanges: [],
              viaAlias: false,
            });
          } else if (exactPshMatch) {
            // Tier 95: Case-sensitive exact path/query/hash differing only in scheme, www., or scheme-less form (e.g. `wzyp.cn/`, `wzyp.cn/shop/aliyun`)
            consider({
              score: 95,
              titleRanges: [],
              hostRanges: fullHostRange ? [fullHostRange] : [],
              pathRanges: [],
              viaAlias: false,
            });
          } else if (
            q.search === '' &&
            q.hash === '' &&
            m.search === '' &&
            m.hash === '' &&
            (stripSingleTrailingSlash(m.pathname) === stripSingleTrailingSlash(q.pathname) ||
              stripSingleTrailingSlash(m.decodedPathSearchHash) ===
                stripSingleTrailingSlash(q.decodedPathSearchHash))
          ) {
            // Tier 94: Trailing-slash-only variant (strictly below exact 96 so `/docs` beats `/docs/`)
            consider({
              score: 94,
              titleRanges: [],
              hostRanges: fullHostRange ? [fullHostRange] : [],
              pathRanges: [],
              viaAlias: false,
            });
          } else if (!q.hasNonRootPathOrQuery) {
            // Tier 92: Bare host URL query (e.g. `https://wzyp.cn/`, `wzyp.cn/`, `www.wzyp.cn`) matches bookmarks on that exact host+port
            consider({
              score: 92,
              titleRanges: [],
              hostRanges: fullHostRange ? [fullHostRange] : [],
              pathRanges: [],
              viaAlias: false,
            });
          } else if (
            m.foldedPathSearchHash === q.foldedPathSearchHash ||
            m.decodedFoldedPathSearchHash === q.decodedFoldedPathSearchHash ||
            (q.search === '' &&
              q.hash === '' &&
              m.search === '' &&
              m.hash === '' &&
              (stripSingleTrailingSlash(m.foldedPathSearchHash) ===
                stripSingleTrailingSlash(q.foldedPathSearchHash) ||
                stripSingleTrailingSlash(m.decodedFoldedPathSearchHash) ===
                  stripSingleTrailingSlash(q.decodedFoldedPathSearchHash)))
          ) {
            // Tier 91: Case-insensitive path/query/hash fallback (strictly below exact 96 so `/shop/aliyun` beats `/shop/ALIYUN`)
            consider({
              score: 91,
              titleRanges: [],
              hostRanges: fullHostRange ? [fullHostRange] : [],
              pathRanges: [],
              viaAlias: false,
            });
          } else if (
            m.exactPathSearchHash.startsWith(q.exactPathSearchHash) ||
            m.decodedPathSearchHash.startsWith(q.decodedPathSearchHash)
          ) {
            // Tier 90: Case-sensitive host + path prefix (preserves `/a/` boundary vs `/about`)
            consider({
              score: 90,
              titleRanges: [],
              hostRanges: fullHostRange ? [fullHostRange] : [],
              pathRanges: [],
              viaAlias: false,
            });
          } else if (
            m.foldedPathSearchHash.startsWith(q.foldedPathSearchHash) ||
            m.decodedFoldedPathSearchHash.startsWith(q.decodedFoldedPathSearchHash)
          ) {
            // Tier 89: Case-insensitive host + path prefix
            consider({
              score: 89,
              titleRanges: [],
              hostRanges: fullHostRange ? [fullHostRange] : [],
              pathRanges: [],
              viaAlias: false,
            });
          }
        } else if (!q.hasExplicitHostBoundary && m.noWwwHostPort.startsWith(q.noWwwHostPort)) {
          // S1: Only allow hostname prefix recall while user is still typing hostname (no `/`, `?`, `#` boundary yet)
          const hlLen = Math.min(q.noWwwHostPort.length, doc.hostLabelNorm.folded.length);
          const hr = mapFoldedSpanToRawRange(doc.hostLabelNorm, 0, hlLen);
          consider({
            score: 88,
            titleRanges: [],
            hostRanges: hr ? [hr] : [],
            pathRanges: [],
            viaAlias: false,
          });
        }
      }
    }
  }

  if (best) {
    const matched = best as TokenMatch;
    return {
      ...matched,
      titleRanges: bestTitleHighlight,
      hostRanges: bestHostHighlight,
      pathRanges: bestPathHighlight,
    };
  }

  return null;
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
 * - Bounded OSA fuzzy fallback ONLY when direct AND returns 0 results (at most 1 eligible Latin token).
 * - Exact DEV_SPEC §4.2 sort key:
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

      const fuzzyHit = matchTokenFuzzy(token, doc.fuzzyWords);
      if (!fuzzyHit) {
        allMatched = false;
        break;
      }

      fuzzyUsed += 1;
      scoreSum += fuzzyHit.score;
      titleRanges.push(fuzzyHit.rawRange);
    }

    if (!allMatched || fuzzyUsed === 0) continue;

    fuzzyResults.push({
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
    });
  }

  fuzzyResults.sort(compareSearchResults);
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

/**
 * Whether any user-visible title or user folder name contains Hanzi. Root container titles are
 * excluded: in a Chinese Chrome UI 「书签栏」「其他书签」 are always Chinese and must not force loading.
 */
export function snapshotNeedsPhonetics(snapshot: BookmarkSnapshot): boolean {
  const rootIds = new Set(snapshot.rootIds);
  for (const entry of snapshot.byId.values()) {
    if (entry.kind === 'folder') {
      // Raw title: an untitled folder's display fallback ("未命名文件夹") must not force the pinyin chunk
      if (!rootIds.has(entry.id) && containsHanzi(entry.title)) return true;
    } else if (!entry.isUntitled && containsHanzi(entry.displayTitle)) {
      return true;
    }
  }
  return false;
}

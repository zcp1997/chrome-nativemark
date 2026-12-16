/**
 * Search index construction (v0.3.0 M2 split from engine.ts, pure move): per-link title / host / path /
 * URL metadata / English structure / alias precomputation, folder index, and the phonetic enrichment layer.
 */
import { getFolderChain } from '../domain/snapshot';
import { perfEnd, perfStart } from '../perf/marks';
import type { BookmarkSnapshot, FolderEntry, LinkEntry } from '../domain/types';
import { getSiteAliasesForHostname } from './aliases';
import type { IndexedLatinWord } from './fuzzy';
import {
  containsHanzi,
  normalizeWithGraphemeMap,
  segmentGraphemesWithRanges,
  type GraphemeRange,
  type NormalizedText,
} from './normalize';
import { buildPhoneticField, type PhoneticField, type PinyinArrayFn } from './phonetics';

export const COMMON_TLDS = new Set([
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

export interface IndexedLink {
  readonly link: LinkEntry;
  readonly titleNorm: NormalizedText;
  readonly englishAcronym: string;
  readonly englishAcronymRanges: readonly GraphemeRange[];
  readonly englishAcronymStarts: ReadonlySet<number>;
  readonly fuzzyWords: readonly IndexedLatinWord[];
  /** Host words for fuzzy fallback; ranges index `urlInfo.hostLabel` (see extractHostFuzzyWords). */
  readonly hostFuzzyWords: readonly IndexedLatinWord[];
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

const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
/** Second-level labels of compound public suffixes (`example.com.cn`, `example.co.uk`). */
const COMPOUND_SECOND_LEVEL = new Set(['com', 'net', 'org', 'edu', 'gov', 'co', 'ac']);
const HOST_WORD_RE = /^[a-z0-9]{3,24}$/;
const NO_WORDS: readonly IndexedLatinWord[] = [];

/**
 * Host words eligible for fuzzy fallback (v0.3.0 M3). Only HTTP(S) bookmarks (internal pages, files and
 * blocked URLs never enter); never IP literals (extractHostCore keeps them verbatim, so they are excluded
 * here explicitly); the final label (TLD) is dropped, plus the second-level label of a compound suffix
 * under a two-letter ccTLD (`com.cn`, `co.uk`) only, so real words such as `cloud` in admin.cloud.com stay;
 * `www`, pure-digit and non-ASCII parts are skipped; labels are split on `-`. `displayHostname` is an exact
 * prefix of `urlInfo.hostLabel`, so ranges index the displayed host directly (ports are never part of it).
 */
function extractHostFuzzyWords(tier: LinkEntry['urlInfo']['tier'], displayHostname: string): readonly IndexedLatinWord[] {
  if (tier !== 'http' || !displayHostname) return NO_WORDS;
  if (IPV4_RE.test(displayHostname) || displayHostname.includes(':') || displayHostname.startsWith('[')) return NO_WORDS;
  const labels: Array<{ text: string; start: number }> = [];
  let offset = 0;
  for (const text of displayHostname.split('.')) {
    if (text) labels.push({ text, start: offset });
    offset += text.length + 1;
  }
  if (labels.length > 1) {
    const tld = labels.pop()!.text;
    if (tld.length === 2 && labels.length > 1 && COMPOUND_SECOND_LEVEL.has(labels[labels.length - 1]!.text)) labels.pop();
  }

  const words: IndexedLatinWord[] = [];
  const seen = new Set<string>();
  for (const label of labels) {
    let partStart = label.start;
    for (const part of label.text.split('-')) {
      if (part !== 'www' && HOST_WORD_RE.test(part) && /[a-z]/.test(part) && !seen.has(part)) {
        seen.add(part);
        words.push({ word: part, rawRange: { start: partStart, end: partStart + part.length } });
      }
      partStart += part.length + 1;
    }
  }
  return words.length > 0 ? words : NO_WORDS;
}

export function stripSingleTrailingSlash(value: string): string {
  return value.length > 1 && value.endsWith('/') ? value.slice(0, -1) : value;
}

export function safeDecodeUri(value: string): string {
  if (!value.includes('%')) return value;
  try {
    return decodeURI(value);
  } catch {
    return value;
  }
}

export function stripLeadingWwwHost(hostLower: string): string {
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
    const hostFuzzyWords = extractHostFuzzyWords(info.tier, displayHostname);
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
      hostFuzzyWords,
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

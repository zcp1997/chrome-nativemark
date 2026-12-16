/**
 * Single-token matching and scoring with highlight ranges (v0.3.0 M2 split from engine.ts, pure move),
 * plus URL-shaped query parsing.
 */
import { isSingleAsciiAlnum, mapFoldedSpanToRawRange, type GraphemeRange } from './normalize';
import { matchMixedPinyin, matchPhoneticField, type PhoneticField } from './phonetics';
import {
  COMMON_TLDS,
  safeDecodeUri,
  stripLeadingWwwHost,
  stripSingleTrailingSlash,
  type IndexedLink,
} from './searchIndex';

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

export type UrlQueryCandidate = HttpUrlQueryCandidate | InternalUrlQueryCandidate | null;

export function isPureTldQuery(token: string): boolean {
  const bare = token.startsWith('.') ? token.slice(1) : token;
  return bare.length > 0 && COMMON_TLDS.has(bare);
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
export function parseUrlQueryCandidate(rawToken: string): UrlQueryCandidate {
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

interface TokenMatch {
  readonly score: number;
  readonly titleRanges: readonly GraphemeRange[];
  readonly hostRanges: readonly GraphemeRange[];
  readonly pathRanges: readonly GraphemeRange[];
  readonly viaAlias: boolean;
}

export function findBestDirectTokenMatch(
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

  // 5. Title Pinyin (word-start initials 85, full pinyin 76, mixed full + initials 75, mid-phrase initials 74)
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
    // Mixed input is title-only and only worth trying when nothing at or above 75 matched the title
    if (!pm || pm.kind === 'initials-mid') {
      const mixedRanges = matchMixedPinyin(token, doc.titlePhonetic);
      if (mixedRanges) {
        consider({
          score: 75,
          titleRanges: mixedRanges,
          hostRanges: [],
          pathRanges: [],
          viaAlias: false,
        });
      }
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

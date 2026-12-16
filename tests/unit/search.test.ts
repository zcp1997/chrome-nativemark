import { pinyin } from 'pinyin-pro';
import { describe, expect, it } from 'vitest';
import { buildBookmarkSnapshot } from '../../src/domain/snapshot';
import type { NativeBookmarkNode } from '../../src/domain/types';
import { getSiteAliasesForHostname, matchesHostSuffixBoundary } from '../../src/search/aliases';
import {
  buildBaseSearchIndex,
  enrichSearchIndexWithPhonetics,
  runBookmarkSearch,
} from '../../src/search/engine';
import { isFuzzyEligibleToken, osaDistanceBounded } from '../../src/search/fuzzy';
import {
  mapFoldedSpanToRawRange,
  mergeHighlightRanges,
  normalizeWithGraphemeMap,
} from '../../src/search/normalize';
import type { PinyinArrayFn } from '../../src/search/phonetics';

const realPinyinFn = pinyin as unknown as PinyinArrayFn;

function buildTestSnapshot(): ReturnType<typeof buildBookmarkSnapshot> {
  const raw: NativeBookmarkNode[] = [
    {
      id: '0',
      title: '',
      children: [
        {
          id: 'bar',
          title: '书签栏',
          folderType: 'bookmarks-bar',
          syncing: true,
          children: [
            { id: 'ns', parentId: 'bar', title: 'NodeSeek', url: 'https://nodeseek.com/' },
            { id: 'wg', parentId: 'bar', title: 'WireGuard Tools', url: 'https://wireguardconfig.com/' },
            { id: 'xhs', parentId: 'bar', title: '小红书创作服务平台', url: 'https://creator.xiaohongshu.com/' },
            { id: 'bili', parentId: 'bar', title: '创作中心 - 哔哩哔哩', url: 'https://member.bilibili.com/' },
            { id: 'txy', parentId: 'bar', title: '腾讯云控制台', url: 'https://console.cloud.tencent.com/' },
            { id: 'cf-real', parentId: 'bar', title: 'DNS Dashboard', url: 'https://dash.cloudflare.com/' },
            { id: 'cf-evil', parentId: 'bar', title: 'Fake Mirror', url: 'https://evil-cloudflare.com/' },
            { id: 'cf-pinyin', parentId: 'bar', title: '除法复习资料', url: 'https://math.example/' },
            { id: 'cf-mid', parentId: 'bar', title: '报销扣除费用表', url: 'https://finance.example/' },
            { id: 'bank', parentId: 'bar', title: '招商银行网银', url: 'https://cmb.example/' },
            { id: 'cq', parentId: 'bar', title: '重庆旅游攻略', url: 'https://travel.example/' },
            { id: 'comp', parentId: 'bar', title: 'Portal', url: 'https://company.example/' },
            { id: 'port8080', parentId: 'bar', title: 'Grafana Monitor', url: 'http://10.0.0.8:8080/dash' },
            { id: 'port9090', parentId: 'bar', title: 'Prometheus', url: 'http://203.0.113.222:9090/metrics' },
            { id: 'emoji', parentId: 'bar', title: '🚀Rocket ﬁle Docs', url: 'https://docs.example/' },
            {
              id: 'f-company',
              parentId: 'bar',
              title: '公司',
              children: [
                { id: 'crm', parentId: 'f-company', title: '欢迎使用客户管理CRM', url: 'http://crm.demo-corp.example:5013/' },
              ],
            },
            {
              id: 'f-vps',
              parentId: 'bar',
              title: 'VPS',
              children: [
                { id: 'ip-check', parentId: 'f-vps', title: '查看我的 IP 地址', url: 'https://ip.skk.moe/' },
              ],
            },
          ],
        },
      ],
    },
  ];
  return buildBookmarkSnapshot(raw, 1);
}

describe('M4 local smart search engine', () => {
  it('normalizeWithGraphemeMap preserves grapheme integrity across NFKC ligatures & emoji surrogate pairs', () => {
    const norm = normalizeWithGraphemeMap('🚀Rocket ﬁle');
    const fileIdx = norm.folded.indexOf('file');
    expect(fileIdx).toBeGreaterThan(0);
    const rawRange = mapFoldedSpanToRawRange(norm, fileIdx, fileIdx + 4);
    expect(rawRange).not.toBeNull();
    expect(norm.raw.slice(rawRange!.start, rawRange!.end)).toBe('ﬁle');

    expect(
      mergeHighlightRanges(
        [
          { start: 2, end: 5 },
          { start: 4, end: 8 },
          { start: 0, end: 1 },
        ],
        10,
      ),
    ).toEqual([
      { start: 0, end: 1 },
      { start: 2, end: 8 },
    ]);
  });

  it('enforces strict domain suffix boundary on P0 site aliases (never loose includes)', () => {
    expect(matchesHostSuffixBoundary('cloudflare.com', 'cloudflare.com')).toBe(true);
    expect(matchesHostSuffixBoundary('dash.cloudflare.com', 'cloudflare.com')).toBe(true);
    expect(matchesHostSuffixBoundary('evil-cloudflare.com', 'cloudflare.com')).toBe(false);
    expect(matchesHostSuffixBoundary('mycloudflare.com', 'cloudflare.com')).toBe(false);
    expect(getSiteAliasesForHostname('dash.cloudflare.com')).toContain('cf');
    expect(getSiteAliasesForHostname('evil-cloudflare.com')).toEqual([]);
  });

  it('ranks P0 alias `cf` strictly above pinyin initials & excludes non-suffix spoof domains (M4 hard assertion)', () => {
    const snap = buildTestSnapshot();
    const base = buildBaseSearchIndex(snap);
    const full = enrichSearchIndexWithPhonetics(base, snap, realPinyinFn);

    const res = runBookmarkSearch(full, snap, 'cf', { scope: 'all', activeFolderId: 'bar' });
    expect(res.length).toBeGreaterThanOrEqual(3);
    // Cloudflare MUST be #1 (alias 87 > word-start pinyin 85 > mid-phrase pinyin 74)
    expect(res[0]!.link.id).toBe('cf-real');
    expect(res[0]!.matchedByAlias).toBe(true);
    expect(res[1]!.link.id).toBe('cf-pinyin');
    expect(res[2]!.link.id).toBe('cf-mid');
    // evil-cloudflare.com MUST NOT match `cf`!
    expect(res.some((r) => r.link.id === 'cf-evil')).toBe(false);
  });

  it('supports independent port search (8080, :8080, 9090, 5013) while filtering pure TLD noise (.com, com)', () => {
    const snap = buildTestSnapshot();
    const base = buildBaseSearchIndex(snap);

    const r8080 = runBookmarkSearch(base, snap, '8080', { scope: 'all', activeFolderId: 'bar' });
    expect(r8080.map((r) => r.link.id)).toEqual(['port8080']);
    expect(
      r8080[0]!.link.urlInfo.hostLabel.slice(
        r8080[0]!.hostRanges[0]!.start,
        r8080[0]!.hostRanges[0]!.end,
      ),
    ).toBe('8080');

    const rColon8080 = runBookmarkSearch(base, snap, ':8080', { scope: 'all', activeFolderId: 'bar' });
    expect(rColon8080.map((r) => r.link.id)).toEqual(['port8080']);

    const r9090 = runBookmarkSearch(base, snap, '9090', { scope: 'all', activeFolderId: 'bar' });
    expect(r9090.map((r) => r.link.id)).toEqual(['port9090']);

    const r5013 = runBookmarkSearch(base, snap, '5013', { scope: 'all', activeFolderId: 'bar' });
    expect(r5013.map((r) => r.link.id)).toEqual(['crm']);

    // Pure TLD `.com` must NOT flood with every .com domain; `com` only matches `company.example`
    const rDotCom = runBookmarkSearch(base, snap, '.com', { scope: 'all', activeFolderId: 'bar' });
    expect(rDotCom).toEqual([]);
    const rCom = runBookmarkSearch(base, snap, 'com', { scope: 'all', activeFolderId: 'bar' });
    expect(rCom.map((r) => r.link.id)).toEqual(['comp']);

    // Full domain `nodeseek.com` still scores 92 cleanly
    const rFullHost = runBookmarkSearch(base, snap, 'nodeseek.com', { scope: 'all', activeFolderId: 'bar' });
    expect(rFullHost[0]!.link.id).toBe('ns');
  });

  it('Tier 1 real pinyin-pro supports whole-phrase polyphones, initials, folder pinyin (`gongsi`), multi-token AND (`vps ip`), and aliases (`b站`) with exact Hanzi highlights', () => {
    const snap = buildTestSnapshot();
    const full = enrichSearchIndexWithPhonetics(buildBaseSearchIndex(snap), snap, realPinyinFn);

    // Title initials `txy` -> 腾讯云控制台, highlighting exact Hanzi "腾讯云"
    const rTxy = runBookmarkSearch(full, snap, 'txy', { scope: 'all', activeFolderId: 'bar' });
    expect(rTxy[0]!.link.id).toBe('txy');
    expect(
      rTxy[0]!.link.displayTitle.slice(rTxy[0]!.titleRanges[0]!.start, rTxy[0]!.titleRanges[0]!.end),
    ).toBe('腾讯云');

    // Title initials `xhs` -> 小红书创作服务平台, highlighting "小红书"
    const rXhs = runBookmarkSearch(full, snap, 'xhs', { scope: 'all', activeFolderId: 'bar' });
    expect(rXhs[0]!.link.id).toBe('xhs');
    expect(
      rXhs[0]!.link.displayTitle.slice(rXhs[0]!.titleRanges[0]!.start, rXhs[0]!.titleRanges[0]!.end),
    ).toBe('小红书');

    // Folder pinyin `gongsi` -> finds CRM inside 公司 folder and highlights "公司" in pathStr!
    const rGongsi = runBookmarkSearch(full, snap, 'gongsi', { scope: 'all', activeFolderId: 'bar' });
    expect(rGongsi.map((r) => r.link.id)).toContain('crm');
    const crmHit = rGongsi.find((r) => r.link.id === 'crm')!;
    expect(crmHit.pathStr.slice(crmHit.pathRanges[0]!.start, crmHit.pathRanges[0]!.end)).toBe('公司');

    // Polyphones: 银行 -> yinhang, 重庆 -> chongqing
    expect(
      runBookmarkSearch(full, snap, 'yinhang', { scope: 'all', activeFolderId: 'bar' }).map((r) => r.link.id),
    ).toEqual(['bank']);
    expect(
      runBookmarkSearch(full, snap, 'chongqing', { scope: 'all', activeFolderId: 'bar' }).map((r) => r.link.id),
    ).toEqual(['cq']);

    // Multi-token AND `vps ip`: highlights BOTH folder `VPS` and title `IP`
    const rVpsIp = runBookmarkSearch(full, snap, 'vps ip', { scope: 'all', activeFolderId: 'bar' });
    expect(rVpsIp.map((r) => r.link.id)).toEqual(['ip-check']);
    expect(rVpsIp[0]!.pathStr.slice(rVpsIp[0]!.pathRanges[0]!.start, rVpsIp[0]!.pathRanges[0]!.end)).toBe('VPS');
    expect(
      rVpsIp[0]!.link.displayTitle.slice(rVpsIp[0]!.titleRanges[0]!.start, rVpsIp[0]!.titleRanges[0]!.end),
    ).toBe('IP');

    // Alias `b站` & English acronyms `ns`, `wg`
    expect(
      runBookmarkSearch(full, snap, 'b站', { scope: 'all', activeFolderId: 'bar' })[0]!.link.id,
    ).toBe('bili');
    expect(
      runBookmarkSearch(full, snap, 'ns', { scope: 'all', activeFolderId: 'bar' })[0]!.link.id,
    ).toBe('ns');
    expect(
      runBookmarkSearch(full, snap, 'wg', { scope: 'all', activeFolderId: 'bar' })[0]!.link.id,
    ).toBe('wg');
  });

  it('enforces CJK single-char pass vs ASCII single-char prefix-only noise guard & scope filtering', () => {
    const snap = buildTestSnapshot();
    const base = buildBaseSearchIndex(snap);

    // Single ASCII `o` should NOT match NodeSeek or Portal (not a prefix!)
    const rO = runBookmarkSearch(base, snap, 'o', { scope: 'all', activeFolderId: 'bar' });
    expect(rO.some((r) => r.link.id === 'ns' || r.link.id === 'comp')).toBe(false);

    // Single CJK `书` matches 小红书创作服务平台 via title contains
    const rShu = runBookmarkSearch(base, snap, '书', { scope: 'all', activeFolderId: 'bar' });
    expect(rShu.some((r) => r.link.id === 'xhs')).toBe(true);

    // Scope `current` strictly limits candidates to active folder's Euler subtree
    const rScoped = runBookmarkSearch(base, snap, 'ip', { scope: 'current', activeFolderId: 'f-company' });
    expect(rScoped).toEqual([]);
    const rScopedVps = runBookmarkSearch(base, snap, 'ip', { scope: 'current', activeFolderId: 'f-vps' });
    expect(rScopedVps.map((r) => r.link.id)).toEqual(['ip-check']);
  });

  it('activates bounded OSA fuzzy fallback ONLY when direct AND returns empty, blocking numeric ports & IPs', () => {
    expect(osaDistanceBounded('wiregaurd', 'wireguard', 1)).toBe(1);
    expect(osaDistanceBounded('nodsek', 'nodeseek', 2)).toBe(2);
    expect(isFuzzyEligibleToken('8080')).toBe(false);
    expect(isFuzzyEligibleToken('203.0.113.222')).toBe(false);
    expect(isFuzzyEligibleToken('abc')).toBe(false);
    expect(isFuzzyEligibleToken('nodsek')).toBe(true);

    const snap = buildTestSnapshot();
    const base = buildBaseSearchIndex(snap);

    const rNodsek = runBookmarkSearch(base, snap, 'nodsek', { scope: 'all', activeFolderId: 'bar' });
    expect(rNodsek.map((r) => r.link.id)).toEqual(['ns']);
    expect(rNodsek[0]!.matchedByFuzzy).toBe(true);
    expect(rNodsek[0]!.directTier).toBe(0);
    expect(rNodsek[0]!.score).toBeLessThanOrEqual(60);

    const rWg = runBookmarkSearch(base, snap, 'wiregaurd', { scope: 'all', activeFolderId: 'bar' });
    expect(rWg.map((r) => r.link.id)).toEqual(['wg']);

    // Pure numeric near-miss `8081` MUST NOT fuzzy-match port 8080
    expect(runBookmarkSearch(base, snap, '8081', { scope: 'all', activeFolderId: 'bar' })).toEqual([]);
  });

  it('S1, S4, S5: untitled TLD filtering & scoring, grapheme-safe combining/fullwidth English highlights, www.www host alignment, and IPv6+port', () => {
    const raw: NativeBookmarkNode[] = [
      {
        id: '0',
        title: '',
        children: [
          {
            id: 'bar',
            title: '书签栏',
            folderType: 'bookmarks-bar',
            children: [
              { id: 'untitled-port', parentId: 'bar', title: '', url: 'https://example.com:8080/app' },
              { id: 'titled-port', parentId: 'bar', title: 'Service', url: 'https://example.com:9090/' },
              { id: 'double-www', parentId: 'bar', title: 'Demo Site', url: 'https://www.www.demo.dev/' },
              { id: 'ipv6-port', parentId: 'bar', title: 'Local IPv6', url: 'http://[::1]:8443/' },
              { id: 'comb-acronym', parentId: 'bar', title: 'A\u0301 Test', url: 'https://a.example/' },
              { id: 'comb-fuzzy', parentId: 'bar', title: 'Cafe\u0301', url: 'https://cafe.example/' },
              { id: 'fullwidth', parentId: 'bar', title: 'Ａlpha Ｂeta', url: 'https://fw.example/' },
            ],
          },
        ],
      },
    ];
    const snap = buildBookmarkSnapshot(raw, 1);
    const base = buildBaseSearchIndex(snap);

    // S1: Untitled bookmark MUST NOT bypass pure TLD filtering
    expect(runBookmarkSearch(base, snap, '.com', { scope: 'all', activeFolderId: 'bar' })).toEqual([]);
    expect(runBookmarkSearch(base, snap, 'com', { scope: 'all', activeFolderId: 'bar' })).toEqual([]);
    const rUntitledPort = runBookmarkSearch(base, snap, '8080', { scope: 'all', activeFolderId: 'bar' });
    expect(rUntitledPort.map((r) => r.link.id)).toEqual(['untitled-port']);
    expect(rUntitledPort[0]!.score).toBe(72); // same port score as titled bookmark (not inflated 82)
    expect(rUntitledPort[0]!.titleRanges).toEqual([]);
    expect(
      rUntitledPort[0]!.link.urlInfo.hostLabel.slice(
        rUntitledPort[0]!.hostRanges[0]!.start,
        rUntitledPort[0]!.hostRanges[0]!.end,
      ),
    ).toBe('8080');

    // S5: https://www.www.demo.dev/ displayed as `www.demo.dev` -> `demo` highlights exact `demo` (NOT `www.`)
    const rDoubleWww = runBookmarkSearch(base, snap, 'demo', { scope: 'all', activeFolderId: 'bar' });
    const wwwHit = rDoubleWww.find((r) => r.link.id === 'double-www')!;
    expect(
      wwwHit.link.urlInfo.hostLabel.slice(wwwHit.hostRanges[0]!.start, wwwHit.hostRanges[0]!.end),
    ).toBe('demo');

    // IPv6 + port
    const rIpv6 = runBookmarkSearch(base, snap, '8443', { scope: 'all', activeFolderId: 'bar' });
    expect(rIpv6.map((r) => r.link.id)).toEqual(['ipv6-port']);

    // S4: Combining accent acronym & fuzzy highlights + fullwidth Latin acronym
    const rCombAcronym = runBookmarkSearch(base, snap, 'at', { scope: 'all', activeFolderId: 'bar' });
    const combHit = rCombAcronym.find((r) => r.link.id === 'comb-acronym')!;
    expect(
      combHit.titleRanges.map((r) => combHit.link.displayTitle.slice(r.start, r.end)),
    ).toEqual(['A\u0301', 'T']);

    const rCombFuzzy = runBookmarkSearch(base, snap, 'cafee', { scope: 'all', activeFolderId: 'bar' });
    expect(rCombFuzzy.map((r) => r.link.id)).toEqual(['comb-fuzzy']);
    expect(
      rCombFuzzy[0]!.link.displayTitle.slice(
        rCombFuzzy[0]!.titleRanges[0]!.start,
        rCombFuzzy[0]!.titleRanges[0]!.end,
      ),
    ).toBe('Cafe\u0301');

    const rFullwidth = runBookmarkSearch(base, snap, 'ab', { scope: 'all', activeFolderId: 'bar' });
    const fwHit = rFullwidth.find((r) => r.link.id === 'fullwidth')!;
    expect(
      fwHit.titleRanges.map((r) => fwHit.link.displayTitle.slice(r.start, r.end)),
    ).toEqual(['Ａ', 'Ｂ']);
  });

  it('matches pasted full URLs, host+path, www-prefixed URLs, UTF-8 encoded paths, and chrome://inspect/#devices without scheme noise', () => {
    const raw: NativeBookmarkNode[] = [
      {
        id: '0',
        title: '',
        children: [
          {
            id: 'bar',
            title: '书签栏',
            folderType: 'bookmarks-bar',
            children: [
              {
                id: 'wzyp',
                parentId: 'bar',
                title: '阿里云服务器的小店 - 链动小铺',
                url: 'https://wzyp.cn/shop/aliyun',
              },
              {
                id: 'wzyp-other',
                parentId: 'bar',
                title: '其他页面',
                url: 'https://wzyp.cn/about',
              },
              {
                id: 'www-site',
                parentId: 'bar',
                title: 'NodeSeek Post',
                url: 'https://www.nodeseek.com/post-1?a=1#top',
              },
              {
                id: 'cjk-path',
                parentId: 'bar',
                title: '维基百科',
                url: 'https://zh.wikipedia.org/wiki/%E4%B9%A6%E7%AD%BE',
              },
              {
                id: 'inspect-dev',
                parentId: 'bar',
                title: 'Inspect with Chrome Developer Tools',
                url: 'chrome://inspect/#devices',
              },
              {
                id: 'cred-blocked',
                parentId: 'bar',
                title: 'Blocked Cred',
                url: 'https://secretuser:secretpass@blocked.example/path',
              },
            ],
          },
        ],
      },
    ];
    const snap = buildBookmarkSnapshot(raw, 1);
    const base = buildBaseSearchIndex(snap);

    // Exact pasted full URL (the exact user-reported case!)
    const exactFull = runBookmarkSearch(base, snap, 'https://wzyp.cn/shop/aliyun', {
      scope: 'all',
      activeFolderId: 'bar',
    });
    expect(exactFull.map((r) => r.link.id)).toEqual(['wzyp']);
    expect(exactFull[0]!.score).toBe(96);
    expect(
      exactFull[0]!.link.urlInfo.hostLabel.slice(
        exactFull[0]!.hostRanges[0]!.start,
        exactFull[0]!.hostRanges[0]!.end,
      ),
    ).toBe('wzyp.cn');

    // Trailing slash, http scheme variant, www-prefixed variant, and host+path without scheme
    for (const q of [
      'https://wzyp.cn/shop/aliyun/',
      'http://wzyp.cn/shop/aliyun',
      'https://www.wzyp.cn/shop/aliyun',
      'wzyp.cn/shop/aliyun',
      'wzyp.cn/shop',
      'wzyp.cn/shop/',
    ]) {
      const r = runBookmarkSearch(base, snap, q, { scope: 'all', activeFolderId: 'bar' });
      expect(r.map((x) => x.link.id), `query="${q}"`).toEqual(['wzyp']);
    }

    // Trailing slash boundary must NOT falsely match sibling path prefix (`wzyp.cn/a/` vs `wzyp.cn/about`)
    expect(
      runBookmarkSearch(base, snap, 'https://wzyp.cn/a/', { scope: 'all', activeFolderId: 'bar' }),
    ).toEqual([]);

    // Pasted www URL & scheme-less www stripping
    expect(
      runBookmarkSearch(base, snap, 'https://nodeseek.com/post-1', {
        scope: 'all',
        activeFolderId: 'bar',
      }).map((r) => r.link.id),
    ).toEqual(['www-site']);
    expect(
      runBookmarkSearch(base, snap, 'www.nodeseek.com', {
        scope: 'all',
        activeFolderId: 'bar',
      }).map((r) => r.link.id),
    ).toEqual(['www-site']);

    // CJK decoded & percent-encoded URL matching
    expect(
      runBookmarkSearch(base, snap, 'https://zh.wikipedia.org/wiki/书签', {
        scope: 'all',
        activeFolderId: 'bar',
      }).map((r) => r.link.id),
    ).toEqual(['cjk-path']);

    // chrome://inspect/#devices & chrome://inspect/
    expect(
      runBookmarkSearch(base, snap, 'chrome://inspect/#devices', {
        scope: 'all',
        activeFolderId: 'bar',
      }).map((r) => r.link.id),
    ).toEqual(['inspect-dev']);
    expect(
      runBookmarkSearch(base, snap, 'chrome://inspect/', {
        scope: 'all',
        activeFolderId: 'bar',
      }).map((r) => r.link.id),
    ).toEqual(['inspect-dev']);

    // Scheme-only & www-only anti-noise guards MUST NOT return all bookmarks
    for (const noisy of ['https://', 'http://', 'https', 'http', 'www.', 'https://www.']) {
      expect(
        runBookmarkSearch(base, snap, noisy, { scope: 'all', activeFolderId: 'bar' }),
        `noisy="${noisy}"`,
      ).toEqual([]);
    }

    // Blocked credentialed URLs MUST NEVER be indexed or searchable by credentials/path
    expect(
      runBookmarkSearch(base, snap, 'https://secretuser:secretpass@blocked.example/path', {
        scope: 'all',
        activeFolderId: 'bar',
      }),
    ).toEqual([]);
  });

  it('B1/B2/S1: preserves case/query/trailing-slash exactness, normalizes equivalent URLs (root slash, :443, ?x=2, IDN), and blocks cross-domain host bleed', () => {
    const raw: NativeBookmarkNode[] = [
      {
        id: '0',
        title: '',
        children: [
          {
            id: 'bar',
            title: '书签栏',
            folderType: 'bookmarks-bar',
            children: [
              // B1: put the WRONG variant FIRST in native DFS order to prove exact score wins!
              { id: 'upper-path', parentId: 'bar', title: 'Upper Path', url: 'https://wzyp.cn/shop/ALIYUN' },
              { id: 'lower-path', parentId: 'bar', title: 'Lower Path', url: 'https://wzyp.cn/shop/aliyun' },
              { id: 'upper-query', parentId: 'bar', title: 'Upper Query', url: 'https://wzyp.cn/view?k=ABC' },
              { id: 'lower-query', parentId: 'bar', title: 'Lower Query', url: 'https://wzyp.cn/view?k=abc' },
              { id: 'docs-slash', parentId: 'bar', title: 'Docs Slash', url: 'https://wzyp.cn/docs/' },
              { id: 'docs-bare', parentId: 'bar', title: 'Docs Bare', url: 'https://wzyp.cn/docs' },
              // B2: root slash, default port, query without slash, IDN punycode
              { id: 'wzyp-root', parentId: 'bar', title: 'WZYP Home', url: 'https://wzyp.cn/' },
              { id: 'demo-query', parentId: 'bar', title: 'Demo Query', url: 'https://demo.org/?x=2' },
              { id: 'idn-book', parentId: 'bar', title: 'IDN Book', url: 'https://xn--fsqu00a.xn--0zwm56d/%E4%B9%A6' },
              // S1: longer sibling domain that must NOT match `https://wzyp.cn/`
              { id: 'other-domain', parentId: 'bar', title: 'Other Domain', url: 'https://wzyp.cn.other.test/' },
            ],
          },
        ],
      },
    ];
    const snap = buildBookmarkSnapshot(raw, 1);
    const base = buildBaseSearchIndex(snap);

    // B1 Case 1: path case exactness
    const rPath = runBookmarkSearch(base, snap, 'https://wzyp.cn/shop/aliyun', {
      scope: 'all',
      activeFolderId: 'bar',
    });
    expect(rPath[0]!.link.id).toBe('lower-path');
    expect(rPath[0]!.score).toBe(96);
    expect(rPath.find((r) => r.link.id === 'upper-path')!.score).toBeLessThan(96);

    // B1 Case 2: query param case exactness
    const rQuery = runBookmarkSearch(base, snap, 'https://wzyp.cn/view?k=abc', {
      scope: 'all',
      activeFolderId: 'bar',
    });
    expect(rQuery[0]!.link.id).toBe('lower-query');
    expect(rQuery[0]!.score).toBe(96);
    expect(rQuery.find((r) => r.link.id === 'upper-query')!.score).toBeLessThan(96);

    // B1 Case 3: trailing slash exactness
    const rDocs = runBookmarkSearch(base, snap, 'https://wzyp.cn/docs', {
      scope: 'all',
      activeFolderId: 'bar',
    });
    expect(rDocs[0]!.link.id).toBe('docs-bare');
    expect(rDocs[0]!.score).toBe(96);
    expect(rDocs.find((r) => r.link.id === 'docs-slash')!.score).toBe(94);

    // B2 Case 1: scheme-less root slash `wzyp.cn/`
    const rRootSlash = runBookmarkSearch(base, snap, 'wzyp.cn/', {
      scope: 'all',
      activeFolderId: 'bar',
    });
    expect(rRootSlash[0]!.link.id).toBe('wzyp-root');
    expect(rRootSlash[0]!.score).toBe(95);

    // B2 Case 2: default port `:443`
    const rPort443 = runBookmarkSearch(base, snap, 'https://wzyp.cn:443/shop/aliyun', {
      scope: 'all',
      activeFolderId: 'bar',
    });
    expect(rPort443[0]!.link.id).toBe('lower-path');
    expect(rPort443[0]!.score).toBe(96);

    // B2 Case 3: missing slash before query (`https://demo.org?x=2`)
    const rDemoQuery = runBookmarkSearch(base, snap, 'https://demo.org?x=2', {
      scope: 'all',
      activeFolderId: 'bar',
    });
    expect(rDemoQuery.map((r) => r.link.id)).toEqual(['demo-query']);
    expect(rDemoQuery[0]!.score).toBe(96);

    // B2 Case 4: IDN punycode + UTF-8 path (`https://例子.测试/书`)
    const rIdn = runBookmarkSearch(base, snap, 'https://例子.测试/书', {
      scope: 'all',
      activeFolderId: 'bar',
    });
    expect(rIdn.map((r) => r.link.id)).toEqual(['idn-book']);
    expect(rIdn[0]!.score).toBe(96);

    // S1: terminated hostname `https://wzyp.cn/` or `wzyp.cn/` MUST NOT match `https://wzyp.cn.other.test/`
    const rTerminated = runBookmarkSearch(base, snap, 'https://wzyp.cn/', {
      scope: 'all',
      activeFolderId: 'bar',
    });
    expect(rTerminated[0]!.link.id).toBe('wzyp-root');
    expect(rTerminated.some((r) => r.link.id === 'other-domain')).toBe(false);
    expect(rRootSlash.some((r) => r.link.id === 'other-domain')).toBe(false);
  });

  it('R2-B1 & R2-S1: preserves pre-NFKC fullwidth URL semantics (`Ａ`, `＆`) and allows nested URLs in scheme-less query params', () => {
    const raw: NativeBookmarkNode[] = [
      {
        id: '0',
        title: '',
        children: [
          {
            id: 'bar',
            title: '书签栏',
            folderType: 'bookmarks-bar',
            children: [
              // Put ASCII sibling FIRST in DFS order to prove fullwidth exact URL wins!
              { id: 'ascii-a', parentId: 'bar', title: 'ASCII A', url: 'https://wzyp.cn/x/A' },
              { id: 'fw-a', parentId: 'bar', title: 'Fullwidth A', url: 'https://wzyp.cn/x/%EF%BC%A1' },
              {
                id: 'ascii-amp',
                parentId: 'bar',
                title: 'ASCII Amp',
                url: 'https://wzyp.cn/p?term=1&tag=2',
              },
              {
                id: 'fw-amp',
                parentId: 'bar',
                title: 'Fullwidth Amp',
                url: 'https://wzyp.cn/p?term=1%EF%BC%86tag=2',
              },
              {
                id: 'nested-jump',
                parentId: 'bar',
                title: 'Jump Redirect',
                url: 'https://wzyp.cn/jump?target=https://demo.org/',
              },
            ],
          },
        ],
      },
    ];
    const snap = buildBookmarkSnapshot(raw, 1);
    const base = buildBaseSearchIndex(snap);

    // R2-B1 Case 1: fullwidth `Ａ` in path MUST match `/x/%EF%BC%A1` (NOT `/x/A`)
    const rFwA = runBookmarkSearch(base, snap, 'https://wzyp.cn/x/Ａ', {
      scope: 'all',
      activeFolderId: 'bar',
    });
    expect(rFwA[0]!.link.id).toBe('fw-a');
    expect(rFwA[0]!.score).toBe(96);

    // R2-B1 Case 2: fullwidth `＆` inside query value MUST match `%EF%BC%86` (NOT split as `&tag=2`)
    const rFwAmp = runBookmarkSearch(base, snap, 'https://wzyp.cn/p?term=1＆tag=2', {
      scope: 'all',
      activeFolderId: 'bar',
    });
    expect(rFwAmp[0]!.link.id).toBe('fw-amp');
    expect(rFwAmp[0]!.score).toBe(96);

    // R2-S1: scheme-less host+path with nested `https://` in query param MUST match
    const rNested = runBookmarkSearch(base, snap, 'wzyp.cn/jump?target=https://demo.org/', {
      scope: 'all',
      activeFolderId: 'bar',
    });
    expect(rNested.map((r) => r.link.id)).toEqual(['nested-jump']);
    expect(rNested[0]!.score).toBe(95);
  });
});

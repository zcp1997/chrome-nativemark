import type { NativeBookmarkNode } from '../../src/domain/types';

/**
 * Search relevance regression corpus.
 *
 * Rules:
 * - `status: 'current'` cases describe behavior the engine already has and must keep.
 * - `status: 'target'` cases are features not implemented yet; they run as `test.fails` and must
 *   be verified to actually fail on the current code. When a feature ships, flip them to 'current'.
 * - Every target case carries a competing fixture placed EARLIER in native order, proving that the
 *   new rule changes ranking (not just recall).
 * - Queries that hit a site alias (xhs, gh, cf, txy…) are only used as alias-priority regressions.
 */
export interface RelevanceCase {
  readonly query: string;
  readonly scope?: 'all' | 'current';
  readonly activeFolderId?: string;
  /** Expected first bookmark result (by title). */
  readonly expectTop1?: string;
  /** Unordered titles that must appear in the first three bookmark results. */
  readonly expectTop3?: readonly string[];
  readonly mustNotContain?: readonly string[];
  /** Expected first folder result (by folder label); 3.4 only. */
  readonly expectFolderTop1?: string;
  /** Expected default selection in the composed view: a bookmark title or `folder:<label>`. */
  readonly expectDefault?: string;
  readonly highlight?: { readonly field: 'title' | 'host' | 'path'; readonly text: string };
  /** Default false: any fuzzy result fails the case. */
  readonly allowFuzzy?: boolean;
  /** The first result must come from fuzzy matching (use with `highlight` to pin the matched source). */
  readonly expectFuzzy?: boolean;
  /** Exact score of the first bookmark result. */
  readonly expectScore?: number;
  /**
   * Pinyin not loaded yet (base index only): the auto selection must defer Enter (pending-Enter rule).
   * Checked on the base index; the remaining expectations still run on the phonetic index.
   */
  readonly pendingEnter?: boolean;
  readonly status: 'current' | 'target';
  readonly feature?: '3.1' | '3.2' | '3.3' | '3.4';
  readonly note?: string;
}

const L = (id: string, parentId: string, title: string, url: string): NativeBookmarkNode => ({
  id,
  parentId,
  title,
  url,
});

export const CORPUS_TREE: NativeBookmarkNode[] = [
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
          // Competitors placed first in native order (3.1 segment-start must override order tie-break)
          L('vanguard', 'bar', 'Vanguard 基金', 'https://investor.vanguard.example/'),
          L('hideseek', 'bar', 'Hideandseek Arcade', 'https://arcade.example/'),
          L('ns', 'bar', 'NodeSeek', 'https://www.nodeseek.com/'),
          L('wg', 'bar', 'WireGuard Tools', 'https://wireguardconfig.com/'),
          L('xhs', 'bar', '小红书创作服务平台', 'https://creator.xiaohongshu.com/'),
          L('txy', 'bar', '腾讯云控制台', 'https://console.cloud.tencent.com/'),
          L('cf', 'bar', 'Cloudflare Dashboard', 'https://dash.cloudflare.com/'),
          // Host word equal in distance to a later title word: the title word must win (v0.3.0 M3)
          L('mon-host', 'bar', '监控大屏', 'https://monitor.example/'),
          L('cf-pinyin', 'bar', '除法复习资料', 'https://math.example/'),
          L('gh', 'bar', 'GitHub', 'https://github.com/'),
          L('gpt', 'bar', 'ChatGPT', 'https://chatgpt.com/'),
          L('v2', 'bar', 'V2EX', 'https://www.v2ex.com/'),
          L('qt', 'bar', '青藤笔记', 'https://notes-hub.example/n/1'), // host must not match qtbj / qingteng
          L('kd', 'bar', '简单AI', 'https://ai.demo-suite.example/'),
          L('txapi', 'bar', '腾讯云 API 文档', 'https://cloud.tencent.com/document/api'),
          L('bili', 'bar', '创作中心 - 哔哩哔哩', 'https://member.bilibili.com/'),
          L('trans', 'bar', 'Google 翻译', 'https://translate.google.com/'),
          L('grafana', 'bar', 'Grafana Monitor', 'http://10.0.0.8:8080/dash'),
          L('prom', 'bar', 'Prometheus', 'http://203.0.113.222:9090/metrics'),
          // Chinese title + English host: only host-word fuzzy can find it (v0.3.0 M3)
          L('duo', 'bar', '语言学习', 'https://www.duolingo.com/'),
          {
            id: 'f-company',
            parentId: 'bar',
            title: '公司',
            children: [L('crm', 'f-company', '欢迎使用客户管理CRM', 'http://crm.demo-corp.example:5013/')],
          },
          {
            id: 'f-vps',
            parentId: 'bar',
            title: 'VPS',
            children: [
              L('ip', 'f-vps', '查看我的 IP 地址', 'https://ip.skk.moe/'),
              L('panel', 'f-vps', 'Server Panel', 'http://10.0.0.1:9090/'),
            ],
          },
          {
            id: 'f-github',
            parentId: 'bar',
            title: 'GitHub',
            children: [L('gh-issues', 'f-github', 'Issues Board', 'https://issues.example/')],
          },
        ],
      },
    ],
  },
];

export const RELEVANCE_CASES: readonly RelevanceCase[] = [
  // Alias priority regressions
  { query: 'cf', expectTop1: 'Cloudflare Dashboard', status: 'current' },
  { query: 'gh', expectTop1: 'GitHub', status: 'current' },
  { query: 'gpt', expectTop1: 'ChatGPT', status: 'current' },
  { query: 'ns', expectTop1: 'NodeSeek', status: 'current' },
  { query: 'v2', expectTop1: 'V2EX', status: 'current' },
  { query: 'xhs', expectTop1: '小红书创作服务平台', status: 'current', note: 'alias hit, not pinyin' },
  { query: 'b站', expectTop1: '创作中心 - 哔哩哔哩', status: 'current' },
  // Ports, IP, multi-token
  { query: 'ip', expectTop1: '查看我的 IP 地址', status: 'current' },
  { query: '8080', expectTop1: 'Grafana Monitor', status: 'current' },
  { query: ':9090', expectTop3: ['Prometheus', 'Server Panel'], status: 'current' },
  { query: 'vps ip', expectTop1: '查看我的 IP 地址', status: 'current' },
  // Pinyin (non-alias fixtures)
  { query: 'qtbj', expectTop1: '青藤笔记', highlight: { field: 'title', text: '青藤笔记' }, status: 'current' },
  { query: 'qingteng', expectTop1: '青藤笔记', status: 'current' },
  { query: 'tengxun', expectTop1: '腾讯云控制台', status: 'current' },
  // Cross-script initials: Hanzi initials + ASCII letters (real-device report: jd ok, jdai empty)
  { query: 'jdai', expectTop1: '简单AI', expectScore: 85, highlight: { field: 'title', text: '简单AI' }, status: 'current' },
  { query: 'jda', expectTop1: '简单AI', status: 'current' },
  { query: 'txyapi', expectTop1: '腾讯云 API 文档', status: 'current' },
  { query: 'gongsi', expectTop1: '欢迎使用客户管理CRM', highlight: { field: 'path', text: '公司' }, status: 'current' },
  // Fuzzy (title words)
  {
    query: 'nodsek',
    expectTop1: 'NodeSeek',
    allowFuzzy: true,
    expectFuzzy: true,
    highlight: { field: 'title', text: 'NodeSeek' },
    status: 'current',
  },
  {
    query: 'githbu',
    expectTop1: 'GitHub',
    allowFuzzy: true,
    expectFuzzy: true,
    highlight: { field: 'title', text: 'GitHub' },
    status: 'current',
    note: 'title-word fuzzy (does not prove host-word fuzzy)',
  },
  {
    query: 'mointor',
    expectTop1: 'Grafana Monitor',
    allowFuzzy: true,
    expectFuzzy: true,
    highlight: { field: 'title', text: 'Monitor' },
    status: 'current',
    note: 'equal distance: title word beats the earlier host word monitor.example',
  },
  // Pure TLDs never become fuzzy host words
  { query: 'comm', status: 'current', note: 'no fuzzy hit on .com hosts' },
  // Pure full pinyin + trailing prefix already works (NOT evidence of mixed input)
  { query: 'xiaohongs', expectTop1: '小红书创作服务平台', status: 'current' },
  // 3.1 English segment-start prefix (competitor placed earlier in order)
  {
    query: 'guard',
    expectTop1: 'WireGuard Tools',
    status: 'current',
    feature: '3.1',
    note: 'Vanguard (contains, 82) precedes WireGuard in native order',
  },
  {
    query: 'seek',
    expectTop1: 'NodeSeek',
    status: 'current',
    feature: '3.1',
    note: 'Hideandseek (contains, 82) precedes NodeSeek in native order',
  },
  { query: 'cf', expectTop1: 'Cloudflare Dashboard', status: 'current', feature: '3.1', note: 'alias 87 > segment 84' },
  // 3.4 folder search (independent folder group + composed default selection)
  {
    query: 'vps',
    expectFolderTop1: 'VPS',
    expectDefault: 'folder:VPS',
    status: 'current',
    feature: '3.4',
    note: 'whole-name folder hit while best bookmark is only a path match (55)',
  },
  {
    query: 'gongsi',
    expectFolderTop1: '公司',
    expectDefault: '欢迎使用客户管理CRM',
    status: 'current',
    feature: '3.4',
    note: 'pinyin folder hit is listed but does not steal the default (not whole-name exact)',
  },
  {
    query: 'github',
    expectFolderTop1: 'GitHub',
    expectDefault: 'GitHub',
    status: 'current',
    feature: '3.4',
    note: 'same-named folder and bookmark: default stays on the bookmark',
  },
  { query: 'vps', scope: 'current', activeFolderId: 'f-vps', expectFolderTop1: undefined, status: 'current', feature: '3.4', note: 'current scope excludes the folder itself' },
  // 3.3 mixed full pinyin + initials (P1)
  {
    query: 'xiaohs',
    expectTop1: '小红书创作服务平台',
    expectScore: 75,
    highlight: { field: 'title', text: '小红书' },
    status: 'current',
    feature: '3.3',
  },
  { query: 'xhshu', expectTop1: '小红书创作服务平台', expectScore: 75, status: 'current', feature: '3.3' },
  { query: 'txyun', expectTop1: '腾讯云控制台', expectScore: 75, status: 'current', feature: '3.3' },
  { query: 'tengxy', expectTop1: '腾讯云控制台', expectScore: 75, status: 'current', feature: '3.3' },
  // Mixed input needs pinyin: before it loads, Enter on the auto selection is deferred
  { query: 'xiaohs', pendingEnter: true, status: 'current', note: 'pending-Enter covers mixed input' },
  // Mixed input is title-only: folders and folder paths do not support it
  {
    query: 'gsi',
    expectFolderTop1: undefined,
    mustNotContain: ['欢迎使用客户管理CRM'],
    status: 'current',
    feature: '3.4',
    note: 'g + si would be mixed input for 公司; folders stay unsupported',
  },
  // 3.2 host-word fuzzy (P1): title is Chinese, host contains `tencent` / `duolingo`
  {
    query: 'tencnet',
    expectTop1: '腾讯云控制台',
    allowFuzzy: true,
    expectFuzzy: true,
    highlight: { field: 'host', text: 'tencent' },
    status: 'current',
    feature: '3.2',
  },
  {
    query: 'duoligno',
    expectTop1: '语言学习',
    allowFuzzy: true,
    expectFuzzy: true,
    highlight: { field: 'host', text: 'duolingo' },
    status: 'current',
    feature: '3.2',
  },
];

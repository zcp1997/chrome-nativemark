export interface SiteAliasRule {
  readonly matchHost: string;
  readonly aliases: readonly string[];
}

/**
 * Curated P0 high-consensus site alias table (DEV_SPEC §0 & §4.1).
 * Matched strictly by domain suffix boundary (`hostname === rule.matchHost || hostname.endsWith('.' + rule.matchHost)`),
 * NEVER via loose `.includes()`.
 */
export const P0_SITE_ALIAS_RULES: readonly SiteAliasRule[] = [
  { matchHost: 'bilibili.com', aliases: ['b站', 'bzhan', 'blbl', 'bilibili'] },
  { matchHost: 'github.com', aliases: ['gh', 'github'] },
  { matchHost: 'cloudflare.com', aliases: ['cf', 'cloudflare'] },
  { matchHost: 'chatgpt.com', aliases: ['gpt', 'chatgpt'] },
  { matchHost: 'openai.com', aliases: ['gpt', 'chatgpt', 'openai'] },
  { matchHost: 'xiaohongshu.com', aliases: ['xhs', '小红书'] },
  { matchHost: 'nodeseek.com', aliases: ['ns', 'nodeseek'] },
  { matchHost: 'v2ex.com', aliases: ['v2', 'v2ex'] },
  { matchHost: 'linux.do', aliases: ['ld', 'linuxdo', 'l站'] },
  { matchHost: 'zhihu.com', aliases: ['zh', '知乎'] },
  { matchHost: 'youtube.com', aliases: ['yt', 'ytb', '油管'] },
  { matchHost: 'google.com', aliases: ['gg', '谷歌'] },
  { matchHost: 'cloud.tencent.com', aliases: ['txy', '腾讯云'] },
  { matchHost: 'aliyun.com', aliases: ['aly', '阿里云'] },
  { matchHost: 'claude.ai', aliases: ['claude'] },
  { matchHost: 'yuque.com', aliases: ['yq', '语雀'] },
  { matchHost: 'feishu.cn', aliases: ['fs', '飞书'] },
  { matchHost: 'notion.so', aliases: ['notion'] },
  { matchHost: 'wireguardconfig.com', aliases: ['wg', 'wireguard'] },
  { matchHost: 'exmail.qq.com', aliases: ['qqmail', '企业邮箱'] },
];

export function matchesHostSuffixBoundary(hostname: string, matchHost: string): boolean {
  const h = hostname.trim().toLowerCase();
  const target = matchHost.trim().toLowerCase();
  if (!h || !target) return false;
  return h === target || h.endsWith(`.${target}`);
}

export function getSiteAliasesForHostname(hostname: string): readonly string[] {
  if (!hostname) return [];
  const found = new Set<string>();
  for (const rule of P0_SITE_ALIAS_RULES) {
    if (matchesHostSuffixBoundary(hostname, rule.matchHost)) {
      for (const alias of rule.aliases) {
        found.add(alias.normalize('NFKC').toLowerCase());
      }
    }
  }
  return Array.from(found);
}

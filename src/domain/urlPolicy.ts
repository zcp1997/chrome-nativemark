import type { AllowedInternalHost, AllowedInternalUrl, UrlClassification } from './types';

interface InternalAllowSpec {
  readonly safeHref: AllowedInternalUrl;
  readonly hostname: AllowedInternalHost;
  readonly hostLabel: string;
}

/** Exact-root-only internal pages (v1.3): `chrome://x` and `chrome://x/`, nothing else. */
const ROOT_ONLY_INTERNAL_PAGES: ReadonlyArray<{
  readonly hostname: AllowedInternalHost;
  readonly safeHref: AllowedInternalUrl;
}> = [
  { hostname: 'bookmarks', safeHref: 'chrome://bookmarks/' },
  { hostname: 'history', safeHref: 'chrome://history/' },
  { hostname: 'downloads', safeHref: 'chrome://downloads/' },
  { hostname: 'settings', safeHref: 'chrome://settings/' },
];

function rootOnlyEntries(): Array<[string, InternalAllowSpec]> {
  const entries: Array<[string, InternalAllowSpec]> = [];
  for (const page of ROOT_ONLY_INTERNAL_PAGES) {
    const spec: InternalAllowSpec = {
      safeHref: page.safeHref,
      hostname: page.hostname,
      hostLabel: `chrome://${page.hostname}`,
    };
    entries.push([`chrome://${page.hostname}`, spec], [`chrome://${page.hostname}/`, spec]);
  }
  return entries;
}

const ALLOWED_INTERNAL_EXACT: ReadonlyMap<string, InternalAllowSpec> = new Map([
  [
    'chrome://extensions',
    { safeHref: 'chrome://extensions/', hostname: 'extensions', hostLabel: 'chrome://extensions' },
  ],
  [
    'chrome://extensions/',
    { safeHref: 'chrome://extensions/', hostname: 'extensions', hostLabel: 'chrome://extensions' },
  ],
  [
    'chrome://flags',
    { safeHref: 'chrome://flags/', hostname: 'flags', hostLabel: 'chrome://flags' },
  ],
  [
    'chrome://flags/',
    { safeHref: 'chrome://flags/', hostname: 'flags', hostLabel: 'chrome://flags' },
  ],
  [
    'chrome://inspect',
    { safeHref: 'chrome://inspect/', hostname: 'inspect', hostLabel: 'chrome://inspect' },
  ],
  [
    'chrome://inspect/',
    { safeHref: 'chrome://inspect/', hostname: 'inspect', hostLabel: 'chrome://inspect' },
  ],
  [
    'chrome://inspect/#devices',
    { safeHref: 'chrome://inspect/#devices', hostname: 'inspect', hostLabel: 'chrome://inspect' },
  ],
  [
    'chrome://inspect/#pages',
    { safeHref: 'chrome://inspect/#pages', hostname: 'inspect', hostLabel: 'chrome://inspect' },
  ],
  [
    'chrome://inspect/#extensions',
    { safeHref: 'chrome://inspect/#extensions', hostname: 'inspect', hostLabel: 'chrome://inspect' },
  ],
  [
    'chrome://inspect/#workers',
    { safeHref: 'chrome://inspect/#workers', hostname: 'inspect', hostLabel: 'chrome://inspect' },
  ],
  [
    'chrome://inspect/#service-workers',
    {
      safeHref: 'chrome://inspect/#service-workers',
      hostname: 'inspect',
      hostLabel: 'chrome://inspect',
    },
  ],
  [
    'chrome://inspect/#other',
    { safeHref: 'chrome://inspect/#other', hostname: 'inspect', hostLabel: 'chrome://inspect' },
  ],
  // v0.2.0: remote-debugging toggle page (newer Chrome); same page, one more built-in tab
  [
    'chrome://inspect/#remote-debugging',
    {
      safeHref: 'chrome://inspect/#remote-debugging',
      hostname: 'inspect',
      hostLabel: 'chrome://inspect',
    },
  ],
  ...rootOnlyEntries(),
]);

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

function extractFileName(pathname: string): string {
  const parts = pathname.split('/').filter(Boolean);
  const rawLast = parts[parts.length - 1];
  if (!rawLast) return '本地文件';
  let decoded = rawLast;
  try {
    decoded = decodeURIComponent(rawLast);
  } catch {
    decoded = rawLast;
  }
  // Prevent decoded %2F / %5C from introducing misleading path separators in display label
  return decoded.replace(/[/\\]+/g, '_') || '本地文件';
}

function stripLeadingWww(hostname: string): string {
  const lower = hostname.toLowerCase();
  if (lower.startsWith('www.') && lower.length > 4) {
    return lower.slice(4);
  }
  return lower;
}

/**
 * Classifies a bookmark URL (as returned by BookmarkTreeNode.url) strictly according to P0 security policy:
 * - Rejects control characters up front before URL parsing.
 * - HTTP/HTTPS without credentials -> openable native anchor (preserves host:port & IPv6).
 * - Exact chrome://extensions/, chrome://flags/, chrome://inspect/ (+ 7 approved tabs: #devices/#pages/#extensions/#workers/#service-workers/#other/#remote-debugging),
 *   and the exact roots chrome://bookmarks/, chrome://history/, chrome://downloads/, chrome://settings/ -> allowlisted internal button returning constant URL.
 * - file:// -> non-openable, sanitized filename-only display, copyable.
 * - Everything else -> blocked (non-allowlisted chrome:// with valid host copyable; bare chrome:/scripts/invalid non-copyable).
 */
export function classifyUrl(raw: string): UrlClassification {
  if (CONTROL_CHARS_RE.test(raw)) {
    return {
      tier: 'blocked',
      canOpen: false,
      canCopy: false,
      safeHref: null,
      hostname: '',
      port: '',
      hostLabel: '无效链接',
      safePath: '',
      reason: '安全策略：拒绝包含控制字符的链接',
    };
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      tier: 'blocked',
      canOpen: false,
      canCopy: false,
      safeHref: null,
      hostname: '',
      port: '',
      hostLabel: '无效链接',
      safePath: '',
      reason: 'URL 为空',
    };
  }

  // Exact BookmarkTreeNode.url allowlist check BEFORE URL parser normalization
  const exactSpec = ALLOWED_INTERNAL_EXACT.get(trimmed.toLowerCase());
  if (exactSpec) {
    return {
      tier: 'internal-allow',
      canOpen: true,
      canCopy: true,
      safeHref: exactSpec.safeHref,
      hostname: exactSpec.hostname,
      port: '',
      hostLabel: exactSpec.hostLabel,
      safePath: '',
      reason: '白名单内部页',
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      tier: 'blocked',
      canOpen: false,
      canCopy: false,
      safeHref: null,
      hostname: '',
      port: '',
      hostLabel: '无效链接',
      safePath: '',
      reason: 'URL 格式无效',
    };
  }

  const proto = parsed.protocol.toLowerCase();

  if (proto === 'http:' || proto === 'https:') {
    if (!parsed.hostname || parsed.username || parsed.password) {
      return {
        tier: 'blocked',
        canOpen: false,
        canCopy: false,
        safeHref: null,
        hostname: '',
        port: '',
        hostLabel: '受限链接',
        safePath: '',
        reason: '安全策略：拒绝含凭据或缺失主机名的链接',
      };
    }

    const hostname = stripLeadingWww(parsed.hostname);
    const port = parsed.port || '';
    const hostLabel = port ? `${hostname}:${port}` : hostname;
    const safePath = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';

    return {
      tier: 'http',
      canOpen: true,
      canCopy: true,
      safeHref: parsed.href,
      hostname,
      port,
      hostLabel,
      safePath,
      reason: '',
    };
  }

  if (proto === 'chrome:') {
    const internalHost = parsed.hostname.toLowerCase();
    if (!internalHost) {
      return {
        tier: 'blocked',
        canOpen: false,
        canCopy: false,
        safeHref: null,
        hostname: '',
        port: '',
        hostLabel: 'chrome: 无效内部页',
        safePath: '',
        reason: '内部页地址缺少主机名',
      };
    }
    return {
      tier: 'blocked',
      canOpen: false,
      canCopy: true,
      safeHref: null,
      hostname: '',
      port: '',
      hostLabel: `chrome://${internalHost}`,
      safePath: '',
      reason: '未在内部页白名单中',
    };
  }

  if (proto === 'file:') {
    return {
      tier: 'file',
      canOpen: false,
      canCopy: true,
      safeHref: null,
      hostname: '',
      port: '',
      hostLabel: `本地文件 · ${extractFileName(parsed.pathname)}`,
      safePath: '',
      reason: '浏览器限制直开本地文件，可显式复制地址',
    };
  }

  return {
    tier: 'blocked',
    canOpen: false,
    canCopy: false,
    safeHref: null,
    hostname: '',
    port: '',
    hostLabel: `${proto} 协议`,
    safePath: '',
    reason: '安全策略：禁止直接执行脚本或特殊协议',
  };
}

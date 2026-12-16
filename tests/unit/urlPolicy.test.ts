import { describe, expect, it } from 'vitest';
import { classifyUrl } from '../../src/domain/urlPolicy';

describe('classifyUrl', () => {
  it('allows standard http/https and preserves host, www. edge case, IPv6, and explicit ports', () => {
    expect(classifyUrl('https://www.nodeseek.com/post-1?a=1#top')).toMatchObject({
      tier: 'http',
      canOpen: true,
      canCopy: true,
      hostname: 'nodeseek.com',
      port: '',
      hostLabel: 'nodeseek.com',
      safePath: '/post-1',
    });

    expect(classifyUrl('http://192.168.1.1:8080/panel')).toMatchObject({
      tier: 'http',
      canOpen: true,
      hostname: '192.168.1.1',
      port: '8080',
      hostLabel: '192.168.1.1:8080',
      safePath: '/panel',
    });

    expect(classifyUrl('http://[::1]:3000/')).toMatchObject({
      tier: 'http',
      canOpen: true,
      hostname: '[::1]',
      port: '3000',
      hostLabel: '[::1]:3000',
    });

    // S7: https://www./ must NOT strip hostname to empty string
    expect(classifyUrl('https://www./')).toMatchObject({
      tier: 'http',
      hostname: 'www.',
      hostLabel: 'www.',
    });
  });

  it('allows ONLY exact chrome://extensions/, chrome://flags/, and chrome://inspect/ constants', () => {
    for (const valid of [
      'chrome://extensions',
      'chrome://extensions/',
      'CHROME://EXTENSIONS/',
      '  chrome://flags  ',
      'chrome://flags/',
      'chrome://inspect',
      'chrome://inspect/',
      'chrome://inspect/#devices',
      'CHROME://INSPECT/#PAGES',
      'chrome://inspect/#extensions',
      'chrome://inspect/#workers',
      'chrome://inspect/#service-workers',
      'chrome://inspect/#other',
      'chrome://inspect/#remote-debugging',
    ]) {
      const res = classifyUrl(valid);
      expect(res.tier).toBe('internal-allow');
      expect(res.canOpen).toBe(true);
      expect(
        res.safeHref === 'chrome://extensions/' ||
          res.safeHref === 'chrome://flags/' ||
          res.safeHref === 'chrome://inspect/' ||
          Boolean(res.safeHref?.startsWith('chrome://inspect/#')),
      ).toBe(true);
    }

    expect(classifyUrl('chrome://inspect/#devices')).toMatchObject({
      tier: 'internal-allow',
      safeHref: 'chrome://inspect/#devices',
      hostname: 'inspect',
      hostLabel: 'chrome://inspect',
    });
  });

  it('v1.3 allows the exact roots of chrome://bookmarks|history|downloads|settings with constant safeHref', () => {
    for (const host of ['bookmarks', 'history', 'downloads', 'settings'] as const) {
      for (const variant of [`chrome://${host}`, `chrome://${host}/`, `CHROME://${host.toUpperCase()}/`, `  chrome://${host}/  `]) {
        expect(classifyUrl(variant)).toMatchObject({
          tier: 'internal-allow',
          canOpen: true,
          canCopy: true,
          safeHref: `chrome://${host}/`,
          hostname: host,
          hostLabel: `chrome://${host}`,
        });
      }
    }
  });

  it('v1.3 blocks sub-paths, queries, fragments, ports, credentials, dot-segments and look-alike schemes of the new roots (still copyable)', () => {
    for (const tricky of [
      'chrome://settings/passwords',
      'chrome://settings/?search=pw',
      'chrome://settings//',
      'chrome://settings%2F',
      'chrome://history/?q=x',
      'chrome://history/../flags',
      'chrome://history/#x',
      'chrome://bookmarks/?id=1',
      'chrome://bookmarks/1',
      'chrome://downloads/#x',
      'chrome://downloads:443/',
      'chrome://u:p@settings/',
      'chrome://bookmarks-side-panel.top-chrome/',
    ]) {
      const res = classifyUrl(tricky);
      expect(res.tier, tricky).toBe('blocked');
      expect(res.canOpen).toBe(false);
      expect(res.safeHref).toBeNull();
    }
    expect(classifyUrl('chrome://settings/passwords').canCopy).toBe(true);
    for (const foreign of ['chrome-untrusted://settings/', 'edge://settings/', 'brave://settings/']) {
      const res = classifyUrl(foreign);
      expect(res.tier, foreign).toBe('blocked');
      expect(res.canOpen).toBe(false);
    }
  });

  it('rejects malformed, augmented, or hostless chrome:// URLs', () => {
    for (const tricky of [
      'chrome://extensions/?',
      'chrome://extensions/#',
      'chrome://extensions/?q=1',
      'chrome://extensions/#abc',
      'chrome://extensions:8080/',
      'chrome://inspect/?q=1',
      'chrome://inspect/#evil',
      'chrome://inspect/subpath',
      'chrome://inspect:9222/',
      'chrome://test:pw@flags/',
      'chrome://flags/a/../',
      'chrome://settings/passwords',
    ]) {
      const res = classifyUrl(tricky);
      expect(res.tier).toBe('blocked');
      expect(res.canOpen).toBe(false);
      expect(res.safeHref).toBeNull();
    }

    // S7: bare chrome: without host must NOT be copyable
    const bare = classifyUrl('chrome:');
    expect(bare).toMatchObject({ tier: 'blocked', canOpen: false, canCopy: false });
  });

  it('blocks control characters, credentialed http URLs, scripts, data URIs, and malformed inputs', () => {
    for (const dangerous of [
      'https://example.com/\nfoo',
      'https://example.com/\r\nbar',
      'https://user:pass@example.com/',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'blob:https://example.com/uuid',
      'not a valid url',
      '',
    ]) {
      const res = classifyUrl(dangerous);
      expect(res.tier).toBe('blocked');
      expect(res.canOpen).toBe(false);
      expect(res.canCopy).toBe(false);
      expect(res.safeHref).toBeNull();
    }
  });

  it('classifies file:// as non-openable, sanitized filename-only, copyable', () => {
    expect(classifyUrl('file:///Documents/archive/report%202026.pdf')).toMatchObject({
      tier: 'file',
      canOpen: false,
      canCopy: true,
      safeHref: null,
      hostLabel: '本地文件 · report 2026.pdf',
    });

    // S7: decoded %2F must not inject fake path separators
    expect(classifyUrl('file:///d/a%2Fb.txt')).toMatchObject({
      tier: 'file',
      hostLabel: '本地文件 · a_b.txt',
    });
  });

  it('v0.2.0: #remote-debugging is exact-only (no variants)', () => {
    expect(classifyUrl('chrome://inspect/#remote-debugging')).toMatchObject({
      tier: 'internal-allow',
      safeHref: 'chrome://inspect/#remote-debugging',
    });
    for (const bad of [
      'chrome://inspect/#remote-debugging?x=1',
      'chrome://inspect/#remote-debugging/',
      'chrome://inspect/#remote',
      'chrome://inspect/x#remote-debugging',
    ]) {
      expect(classifyUrl(bad).tier).toBe('blocked');
    }
  });
});

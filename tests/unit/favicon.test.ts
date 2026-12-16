import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyUrl } from '../../src/domain/urlPolicy';
import { getNativeFaviconUrl, resolveFaviconSize } from '../../src/platform/chrome/favicon';

describe('native MV3 /_favicon/ URL builder', () => {
  const originalChrome = globalThis.chrome;

  afterEach(() => {
    globalThis.chrome = originalChrome;
  });

  it('builds local /_favicon/ URL for HTTP/HTTPS stripping hash while keeping path & query', () => {
    globalThis.chrome = {
      runtime: {
        getURL: vi.fn((p: string) => `chrome-extension://abcdefghijklmnopabcdefghijklmnop${p}`),
      },
    } as unknown as typeof chrome;

    const urlInfo = classifyUrl('https://docs.example.com/sheet?id=42#section-1');
    const fav1x = getNativeFaviconUrl(urlInfo, 1);
    const fav2x = getNativeFaviconUrl(urlInfo, 2);

    expect(fav1x).not.toBeNull();
    expect(fav1x!.startsWith('chrome-extension://abcdefghijklmnopabcdefghijklmnop/_favicon/?')).toBe(
      true,
    );
    const u1 = new URL(fav1x!);
    expect(u1.protocol).toBe('chrome-extension:');
    expect(u1.host).toBe('abcdefghijklmnopabcdefghijklmnop');
    expect(u1.pathname).toBe('/_favicon/');
    expect(u1.searchParams.get('pageUrl')).toBe('https://docs.example.com/sheet?id=42');
    expect(u1.searchParams.get('size')).toBe('32');

    const u2 = new URL(fav2x!);
    expect(u2.searchParams.get('size')).toBe('64');
  });

  it('returns null for non-HTTP tiers (chrome://, file://, javascript:) and missing runtime API', () => {
    globalThis.chrome = {
      runtime: {
        getURL: vi.fn((p: string) => `chrome-extension://test${p}`),
      },
    } as unknown as typeof chrome;

    expect(getNativeFaviconUrl(classifyUrl('chrome://flags/'), 2)).toBeNull();
    expect(getNativeFaviconUrl(classifyUrl('file:///tmp/demo.pdf'), 2)).toBeNull();
    expect(getNativeFaviconUrl(classifyUrl('javascript:void(0)'), 2)).toBeNull();

    globalThis.chrome = {} as unknown as typeof chrome;
    expect(getNativeFaviconUrl(classifyUrl('https://nodeseek.com/'), 1)).toBeNull();
  });

  it('resolves favicon size from DPR accurately', () => {
    expect(resolveFaviconSize(1)).toBe(32);
    expect(resolveFaviconSize(1.5)).toBe(32);
    expect(resolveFaviconSize(2)).toBe(64);
    expect(resolveFaviconSize(3)).toBe(64);
  });
});

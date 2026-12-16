import { describe, expect, it } from 'vitest';
import { getMonogram } from '../../src/domain/monogram';

describe('getMonogram', () => {
  it('extracts initials from multi-word ASCII titles and two chars from single ASCII words', () => {
    expect(getMonogram('WireGuard Tools', 'vpn.example')).toBe('WT');
    expect(getMonogram('FLVX', 'flvx.example')).toBe('FL');
    expect(getMonogram('A', 'a.example')).toBe('A');
  });

  it('uses grapheme segmentation for CJK, ZWJ emoji, and combining accents without breaking clusters (S4)', () => {
    expect(getMonogram('腾讯云', 'cloud.tencent.com')).toBe('腾');
    expect(getMonogram('查看我的 IP 地址 | 查询本机 IP', 'ip.skk.moe')).toBe('查');
    expect(getMonogram('A🚀', '')).toBe('A');
    expect(getMonogram('🚀火箭控制台', '')).toBe('🚀');
    expect(getMonogram('👩🏽‍💻 Tech', '')).toBe('👩🏽‍💻');
    expect(getMonogram('Alpha e\u0301', '')).toBe('AÉ');
    expect(getMonogram('ßeta', '')).toBe('SE');
  });

  it('falls back cleanly to host or question mark when title is empty', () => {
    expect(getMonogram('', 'status.corp.example')).toBe('SC');
    expect(getMonogram('   ', 'monitor')).toBe('MO');
    expect(getMonogram('', '')).toBe('?');
  });
});

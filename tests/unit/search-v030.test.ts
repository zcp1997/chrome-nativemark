import { pinyin } from 'pinyin-pro';
import { describe, expect, it } from 'vitest';
import { buildBookmarkSnapshot } from '../../src/domain/snapshot';
import type { NativeBookmarkNode } from '../../src/domain/types';
import {
  buildBaseSearchIndex,
  enrichSearchIndexWithPhonetics,
  runBookmarkSearch,
  runFolderSearch,
} from '../../src/search/engine';
import { matchTokenFuzzy } from '../../src/search/fuzzy';
import {
  buildPhoneticField,
  matchMixedPinyin,
  matchPhoneticField,
  MIXED_PINYIN_MAX_SYLLABLES,
  type PinyinArrayFn,
} from '../../src/search/phonetics';

const py = pinyin as unknown as PinyinArrayFn;

function indexOf(children: NativeBookmarkNode[]) {
  const tree: NativeBookmarkNode[] = [
    { id: '0', title: '', children: [{ id: 'bar', title: '书签栏', folderType: 'bookmarks-bar', children }] },
  ];
  const snapshot = buildBookmarkSnapshot(tree, 1);
  const index = enrichSearchIndexWithPhonetics(buildBaseSearchIndex(snapshot), snapshot, py);
  const search = (q: string) => runBookmarkSearch(index, snapshot, q, { scope: 'all', activeFolderId: null });
  return { snapshot, index, search };
}

const L = (id: string, title: string, url: string): NativeBookmarkNode => ({ id, parentId: 'bar', title, url });
const hostText = (r: { link: { urlInfo: { hostLabel: string } }; hostRanges: readonly { start: number; end: number }[] }) =>
  r.hostRanges.map((x) => r.link.urlInfo.hostLabel.slice(x.start, x.end)).join('');

describe('host-word fuzzy (M3 §5.1)', () => {
  it('indexes only http host words: no TLD / second-level TLD / www / digits / IP / internal pages', () => {
    const { index } = indexOf([
      L('a', '甲', 'https://www.duolingo.com/'),
      L('b', '乙', 'https://shop.example.com.cn/'),
      L('c', '丙', 'http://203.0.113.9:8080/'),
      L('d', '丁', 'chrome://settings/'),
      L('e', '戊', 'https://notes-hub.example/'),
      L('f', '己', 'https://123.example/'),
      L('g', '庚', 'file:///tmp/a.txt'),
      L('h', '辛', 'https://admin.cloud.com/'),
    ]);
    const words = (id: string) => index.byLinkId.get(id)!.hostFuzzyWords.map((w) => w.word);
    expect(words('a')).toEqual(['duolingo']);
    expect(words('b')).toEqual(['shop', 'example']);
    expect(words('h')).toEqual(['admin', 'cloud']); // only real compound suffixes are stripped
    expect(words('c')).toEqual([]);
    expect(words('d')).toEqual([]);
    expect(words('e')).toEqual(['notes', 'hub']);
    expect(words('f')).toEqual([]);
    expect(words('g')).toEqual([]);
    // ranges index the displayed host label
    const e = index.byLinkId.get('e')!;
    expect(e.hostFuzzyWords.map((w) => e.link.urlInfo.hostLabel.slice(w.rawRange.start, w.rawRange.end))).toEqual([
      'notes',
      'hub',
    ]);
  });

  it('a Chinese title is found through its English host, highlighted in the host', () => {
    const { search } = indexOf([L('a', '语言学习', 'https://www.duolingo.com/'), L('b', '数学', 'https://math.example/')]);
    const [top] = search('duoligno');
    expect(top?.link.id).toBe('a');
    expect(top?.matchedByFuzzy).toBe(true);
    expect(top?.titleRanges).toEqual([]);
    expect(hostText(top!)).toBe('duolingo');
  });

  it('IP, port and internal-page hosts never become fuzzy matches', () => {
    const { search } = indexOf([
      L('ip', '面板', 'http://203.0.113.9:8080/'),
      L('set', '设置', 'chrome://settings/'),
    ]);
    expect(search('settigns')).toEqual([]);
    expect(search('80800')).toEqual([]);
  });

  it('equal distance: a title word wins inside one bookmark and across bookmarks', () => {
    const titleHit = matchTokenFuzzy(
      'mointor',
      [{ word: 'monitor', rawRange: { start: 0, end: 7 } }],
      [{ word: 'monitor', rawRange: { start: 0, end: 7 } }],
    );
    expect(titleHit).toMatchObject({ source: 'title', score: 58 });
    const hostOnly = matchTokenFuzzy('mointor', [], [{ word: 'monitor', rawRange: { start: 0, end: 7 } }]);
    expect(hostOnly).toMatchObject({ source: 'host', score: 57 });
    // a strictly closer host word still beats a farther title word
    const closerHost = matchTokenFuzzy(
      'tencnet',
      [{ word: 'tenement', rawRange: { start: 0, end: 8 } }],
      [{ word: 'tencent', rawRange: { start: 0, end: 7 } }],
    );
    expect(closerHost?.source).toBe('host');
  });

  it('still at most one fuzzy token per query', () => {
    const { search } = indexOf([L('a', 'Learning 语言', 'https://www.duolingo.com/')]);
    // each misspelling alone is recoverable (one via the title, one via the host)...
    expect(search('lerning')[0]?.link.id).toBe('a');
    expect(search('duoligno')[0]?.link.id).toBe('a');
    // ...but two fuzzy tokens in one query are not
    expect(search('duoligno lerning')).toEqual([]);
  });

  it('pure-TLD tokens never reach host-word fuzzy (and exact words never come back through fuzzy)', () => {
    const { search } = indexOf([
      L('a', '甲', 'https://clout.example/'),
      L('b', '乙', 'https://docs.cloud.tencent.com/'),
      L('c', '丙', 'https://onlinee.example/'),
      L('d', '丁', 'https://infoo.example/'),
    ]);
    for (const q of ['cloud', 'online', 'info']) expect(search(q).filter((r) => r.matchedByFuzzy)).toEqual([]);
    // title words still apply to such tokens
    const { search: search2 } = indexOf([L('t', 'Clouds Gallery', 'https://gallery.example/')]);
    expect(search2('cloud')[0]?.link.id).toBe('t');
  });

  it('multi-token fuzzy: title before host at equal distance in either native order', () => {
    for (const order of [0, 1]) {
      const hostOnly = L('h', 'Grafana 大屏', 'https://monitor.example/');
      const titled = L('t', 'Grafana Monitor', 'https://aaa.example/');
      const { search } = indexOf(order === 0 ? [hostOnly, titled] : [titled, hostOnly]);
      const ids = search('grafana mointor').map((r) => r.link.id);
      expect(ids).toEqual(['t', 'h']);
    }
  });

  it('multi-token fuzzy: distance 1 before distance 2 despite the 60 cap', () => {
    // monitro = one transposition from monitor; mnoitro = two. The farther one comes first in native order.
    const { search } = indexOf([
      L('d2', 'Grafana Mnoitro', 'https://c.example/'),
      L('d1', 'Grafana Monitro', 'https://b.example/'),
    ]);
    const res = search('grafana monitor');
    expect(res.map((r) => r.link.id)).toEqual(['d1', 'd2']);
    expect(res.every((r) => r.score === 60)).toBe(true); // public score still capped
  });
});

describe('mixed full pinyin + initials (M3 §5.2)', () => {
  const field = (t: string) => buildPhoneticField(t, py);

  it('scores 75: below full pinyin (76), above mid initials (74); cross-script 85 unchanged', () => {
    const { search } = indexOf([
      L('xhs', '小红书创作服务平台', 'https://creator.xiaohongshu.com/'),
      L('full', '小红花', 'https://flower.example/'),
      L('jd', '简单AI', 'https://ai.demo-suite.example/'),
    ]);
    expect(search('xiaohs')[0]).toMatchObject({ score: 75 });
    expect(search('xiaohs')[0]?.link.id).toBe('xhs');
    expect(search('xiaohong').map((r) => r.score)).toEqual([76, 76]);
    expect(search('jdai')[0]).toMatchObject({ score: 85 });
  });

  it('needs both a full syllable and an initial; trailing prefix >= 2 letters allowed', () => {
    const f = field('腾讯云控制台')!;
    expect(matchMixedPinyin('txyun', f)).not.toBeNull();
    expect(matchMixedPinyin('tengxy', f)).not.toBeNull();
    expect(matchMixedPinyin('tengxyu', f)).not.toBeNull(); // last syllable as a 2-letter prefix
    expect(matchMixedPinyin('txy', f)).toBeNull(); // pure initials -> other rule
    expect(matchMixedPinyin('tengxunyun', f)).toBeNull(); // pure full -> other rule
    expect(matchMixedPinyin('kongzt', f)).not.toBeNull(); // may start at any syllable boundary
    expect(matchMixedPinyin('engxy', f)).toBeNull(); // not on a syllable boundary
  });

  it('stays inside one contiguous Hanzi run', () => {
    const f = field('腾讯 云控')!;
    expect(matchMixedPinyin('tengxy', f)).toBeNull();
    expect(matchMixedPinyin('tengx', f)).not.toBeNull();
  });

  it('pure Latin only; the shared matcher (folders / paths) is unchanged', () => {
    const f = field('小红书')!;
    expect(matchMixedPinyin('xiao2s', f)).toBeNull();
    expect(matchPhoneticField('xiaohs', f)).toBeNull();
  });

  it('folders do not support mixed input', () => {
    const tree: NativeBookmarkNode[] = [
      {
        id: '0',
        title: '',
        children: [
          {
            id: 'bar',
            title: '书签栏',
            folderType: 'bookmarks-bar',
            children: [{ id: 'f', parentId: 'bar', title: '腾讯云', children: [L('x', 'Console', 'https://c.example/')] }],
          },
        ],
      },
    ];
    const snapshot = buildBookmarkSnapshot(tree, 1);
    const index = enrichSearchIndexWithPhonetics(buildBaseSearchIndex(snapshot), snapshot, py);
    const opts = { scope: 'all' as const, activeFolderId: null };
    expect(runFolderSearch(index, snapshot, 'txyun', opts)).toEqual([]);
    expect(runBookmarkSearch(index, snapshot, 'txyun', opts)).toEqual([]);
  });

  it('long Han runs: any boundary start, highlight covers only the window, window capped at 32 syllables', () => {
    const long = `${'哈'.repeat(40)}笑话大全`;
    const f = field(long)!;
    const ranges = matchMixedPinyin('xiaohdq', f);
    expect(ranges).not.toBeNull();
    expect(ranges!.map((r) => long.slice(r.start, r.end)).join('')).toBe('笑话大全');
    // 33 syllables would be needed: rejected; 31 initials + one full syllable fits
    expect(matchMixedPinyin(`${'h'.repeat(MIXED_PINYIN_MAX_SYLLABLES)}ha`, f)).toBeNull();
    expect(matchMixedPinyin(`${'h'.repeat(MIXED_PINYIN_MAX_SYLLABLES - 1)}ha`, f)).not.toBeNull();
  });

  it('stress inputs resolve deterministically (timings live in tests/perf/search.perf.ts)', () => {
    const f = field('哈'.repeat(60))!;
    expect(matchMixedPinyin('hahahahahahahahahahahb', f)).toBeNull();
    expect(matchMixedPinyin(`${'h'.repeat(40)}x`, f)).toBeNull();
    expect(matchMixedPinyin(`${'hahh'.repeat(10)}z`, f)).toBeNull();
    expect(matchMixedPinyin('zzzzzz', f)).toBeNull();
    expect(matchMixedPinyin('hahahah', f)).not.toBeNull();
  });

  it('token length bound: 64 letters accepted, 65 rejected (otherwise valid)', () => {
    const f = field('庄'.repeat(40))!; // zhuang x 40
    const t64 = `${'zhuang'.repeat(10)}zzzz`; // 10 full + 4 initials = 14 syllables
    const t65 = `${'zhuang'.repeat(10)}zzzzz`; // 15 syllables, still within the window
    expect(t64.length).toBe(64);
    expect(matchMixedPinyin(t64, f)).not.toBeNull();
    expect(matchMixedPinyin(t65, f)).toBeNull();
  });
});

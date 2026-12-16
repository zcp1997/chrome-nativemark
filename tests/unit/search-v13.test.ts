import { pinyin } from 'pinyin-pro';
import { describe, expect, it, vi } from 'vitest';
import { buildBookmarkSnapshot } from '../../src/domain/snapshot';
import type { NativeBookmarkNode } from '../../src/domain/types';
import { pickDefaultSelection } from '../../src/search/compose';
import {
  buildBaseSearchIndex,
  enrichSearchIndexWithPhonetics,
  MAX_FOLDER_RESULTS,
  runBookmarkSearch,
  runFolderSearch,
  snapshotNeedsPhonetics,
} from '../../src/search/engine';
import { buildPhoneticField, matchPhoneticField, type PinyinArrayFn } from '../../src/search/phonetics';

const realPinyin = pinyin as unknown as PinyinArrayFn;

function tree(children: NativeBookmarkNode[], extraRoots: NativeBookmarkNode[] = []): NativeBookmarkNode[] {
  return [
    {
      id: '0',
      title: '',
      children: [
        { id: 'bar', title: '书签栏', folderType: 'bookmarks-bar', syncing: true, children },
        ...extraRoots,
      ],
    },
  ];
}

describe('v1.3 search additions', () => {
  it('3.1 segment-start prefix highlights the matched segment characters and keeps 2-char tokens below aliases', () => {
    const snap = buildBookmarkSnapshot(
      tree([
        { id: 'a', parentId: 'bar', title: 'Vanguard', url: 'https://v.example/' },
        { id: 'b', parentId: 'bar', title: 'WireGuard Tools', url: 'https://w.example/' },
        { id: 'c', parentId: 'bar', title: 'Some AI Hub', url: 'https://hub.example/' },
      ]),
      1,
    );
    const index = buildBaseSearchIndex(snap);
    const guard = runBookmarkSearch(index, snap, 'guard', { scope: 'all', activeFolderId: null });
    expect(guard[0]!.link.id).toBe('b');
    expect(guard[0]!.score).toBe(89);
    const r = guard[0]!.titleRanges[0]!;
    expect('WireGuard Tools'.slice(r.start, r.end)).toBe('Guard');

    const ai = runBookmarkSearch(index, snap, 'ai', { scope: 'all', activeFolderId: null });
    const hub = ai.find((x) => x.link.id === 'c')!;
    expect(hub.score).toBe(84);
  });

  it('3.4 folder search: whole-name exactness ignores origin tags, current scope keeps strict descendants only, max 5, highlight on label', () => {
    const snap = buildBookmarkSnapshot(
      tree(
        [
          {
            id: 'work',
            parentId: 'bar',
            title: 'Work',
            children: [
              { id: 'w1', parentId: 'work', title: 'Work Docs', children: [] },
              { id: 'w2', parentId: 'work', title: 'Archive', children: [{ id: 'w3', parentId: 'w2', title: 'Work Old', children: [] }] },
            ],
          },
          ...Array.from({ length: 6 }, (_, i) => ({ id: `wk${i}`, parentId: 'bar', title: `Workshop ${i}`, children: [] })),
        ],
        [{ id: 'bar2', title: '书签栏', folderType: 'bookmarks-bar', syncing: false, children: [] }],
      ),
      1,
    );
    const index = buildBaseSearchIndex(snap);
    const all = runFolderSearch(index, snap, 'work', { scope: 'all', activeFolderId: null });
    expect(all.length).toBe(MAX_FOLDER_RESULTS);
    expect(all[0]!.folder.id).toBe('work');
    expect(all[0]!.wholeFolderExact).toBe(true);
    expect(all[0]!.pathStr).toContain('书签栏');

    const scoped = runFolderSearch(index, snap, 'work', { scope: 'current', activeFolderId: 'work' });
    expect(scoped.map((f) => f.folder.id).sort()).toEqual(['w1', 'w3']);
    const deep = scoped.find((f) => f.folder.id === 'w3')!;
    expect(deep.pathStr).toBe('书签栏（账号） / Work / Archive');

    // Disambiguated root label: "书签栏（本地）" still counts as whole-name exact for "书签栏"
    const bars = runFolderSearch(index, snap, '书签栏', { scope: 'all', activeFolderId: null });
    expect(bars.length).toBe(2);
    expect(bars.every((f) => f.wholeFolderExact)).toBe(true);
    const lr = bars[0]!.labelRanges[0]!;
    expect(bars[0]!.folder.disambiguatedLabel.slice(lr.start, lr.end)).toBe('书签栏');
    expect(runFolderSearch(index, snap, '', { scope: 'all', activeFolderId: null })).toEqual([]);
  });

  it('3.4 folder pinyin uses Tier 1 folder phonetics; default selection prefers bookmarks unless whole-name folder hit beats a weak bookmark', () => {
    const snap = buildBookmarkSnapshot(
      tree([
        {
          id: 'gs',
          parentId: 'bar',
          title: '公司',
          children: [{ id: 'crm', parentId: 'gs', title: 'CRM', url: 'https://crm.example/' }],
        },
      ]),
      1,
    );
    const base = buildBaseSearchIndex(snap);
    expect(runFolderSearch(base, snap, 'gs', { scope: 'all', activeFolderId: null })).toEqual([]);
    const index = enrichSearchIndexWithPhonetics(base, snap, realPinyin);
    const folders = runFolderSearch(index, snap, 'gs', { scope: 'all', activeFolderId: null });
    expect(folders[0]?.folder.id).toBe('gs');
    expect(folders[0]?.wholeFolderExact).toBe(false);
    const links = runBookmarkSearch(index, snap, 'gs', { scope: 'all', activeFolderId: null });
    expect(pickDefaultSelection(links, folders, () => false)).toBe('l:crm');

    const exactFolders = runFolderSearch(index, snap, '公司', { scope: 'all', activeFolderId: null });
    const exactLinks = runBookmarkSearch(index, snap, '公司', { scope: 'all', activeFolderId: null });
    expect(exactLinks[0]!.score).toBeLessThan(82);
    expect(pickDefaultSelection(exactLinks, exactFolders, () => false)).toBe('f:gs');
    // No enabled bookmark -> first folder; nothing -> null
    expect(pickDefaultSelection(exactLinks, exactFolders, () => true)).toBe('f:gs');
    expect(pickDefaultSelection([], [], () => false)).toBeNull();
  });

  it('snapshotNeedsPhonetics ignores Chinese root container names', () => {
    const englishOnly = buildBookmarkSnapshot(
      tree([{ id: 'a', parentId: 'bar', title: 'GitHub', url: 'https://github.com/' }]),
      1,
    );
    expect(snapshotNeedsPhonetics(englishOnly)).toBe(false);
    const withChinese = buildBookmarkSnapshot(
      tree([{ id: 'a', parentId: 'bar', title: '小红书', url: 'https://xiaohongshu.com/' }]),
      1,
    );
    expect(snapshotNeedsPhonetics(withChinese)).toBe(true);
    const chineseFolder = buildBookmarkSnapshot(
      tree([{ id: 'f', parentId: 'bar', title: '工作', children: [] }]),
      1,
    );
    expect(snapshotNeedsPhonetics(chineseFolder)).toBe(true);
    // S3: an untitled folder displays "未命名文件夹" but its raw title has no Hanzi
    const untitledFolder = buildBookmarkSnapshot(
      tree([{ id: 'f', parentId: 'bar', title: '', children: [] }]),
      1,
    );
    expect(snapshotNeedsPhonetics(untitledFolder)).toBe(false);
  });

  it('phrase cache converts each whole phrase once per pinyin function', () => {
    const spy = vi.fn(realPinyin) as unknown as PinyinArrayFn;
    expect(buildPhoneticField('重庆银行', spy)).not.toBeNull();
    expect(buildPhoneticField('重庆银行', spy)).not.toBeNull();
    expect(spy).toHaveBeenCalledTimes(1);
    const field = buildPhoneticField('重庆银行', spy)!;
    expect(field.runs[0]!.full).toBe('chongqingyinhang');
  });
});

describe('v1.3 pending Enter rule while pinyin loads', () => {
  it('defers ASCII-letter queries unless the auto selection is confident', async () => {
    const { shouldDeferEnterForPhonetics, CONFIDENT_TIER0_SCORE } = await import('../../src/search/compose');
    // pinyin-looking query, weak / no Tier0 selection -> defer
    expect(shouldDeferEnterForPhonetics('qtbj', null)).toBe(true);
    expect(shouldDeferEnterForPhonetics('qtbj', { kind: 'link', score: 60 })).toBe(true);
    expect(shouldDeferEnterForPhonetics('vps xhs', { kind: 'link', score: 95 })).toBe(true);
    // confident single-word Tier0 hit (alias / exact / prefix) -> open now
    expect(shouldDeferEnterForPhonetics('gh', { kind: 'link', score: CONFIDENT_TIER0_SCORE })).toBe(false);
    expect(shouldDeferEnterForPhonetics('GitHub', { kind: 'link', score: 100 })).toBe(false);
    // whole-name folder hit -> open now
    expect(shouldDeferEnterForPhonetics('vps', { kind: 'folder', wholeFolderExact: true })).toBe(false);
    expect(shouldDeferEnterForPhonetics('vp', { kind: 'folder', wholeFolderExact: false })).toBe(true);
    // non-letter queries never wait for pinyin
    expect(shouldDeferEnterForPhonetics('8080', null)).toBe(false);
    expect(shouldDeferEnterForPhonetics('青藤', null)).toBe(false);
    expect(shouldDeferEnterForPhonetics('a', null)).toBe(false);
    expect(shouldDeferEnterForPhonetics('   ', null)).toBe(false);
  });

  it('option DOM ids keep folder and link namespaces apart', async () => {
    const { optionDomId, folderKey, linkKey } = await import('../../src/search/compose');
    expect(optionDomId(folderKey('12'))).toBe('search-opt-f-12');
    expect(optionDomId(linkKey('12'))).toBe('search-opt-l-12');
  });

  it('cross-script initials: Hanzi initials + ASCII, anchored at a run / word start and spanning both scripts', () => {
    const kd = buildPhoneticField('简单AI', realPinyin);
    expect(kd?.mixed).toBe('jdai');
    const hit = matchPhoneticField('jdai', kd);
    expect(hit?.kind).toBe('initials-start');
    expect(hit?.ranges.map((r) => r.start)).toEqual([0, 1, 2, 3]);
    // must start at a Hanzi run / ASCII word start
    expect(matchPhoneticField('dai', kd)).toBeNull();
    // pure-ASCII span never goes through the mixed path (left to English matching)
    expect(matchPhoneticField('ai', kd)).toBeNull();
    // spaces / punctuation are boundaries but not skipped characters
    const tx = buildPhoneticField('腾讯云 API 文档', realPinyin);
    expect(tx?.mixed).toBe('txyapiwd');
    expect(matchPhoneticField('txyapi', tx)?.kind).toBe('initials-start');
    expect(matchPhoneticField('apiwd', tx)?.kind).toBe('initials-start');
    // ASCII first, then Hanzi
    expect(matchPhoneticField('bz', buildPhoneticField('B站', realPinyin))?.kind).toBe('initials-start');
    // ASCII mid-word start is rejected: `piw` exists in `xapiwd` but starts inside the word XAPI
    const xapi = buildPhoneticField('XAPI文档', realPinyin);
    expect(xapi?.mixed).toBe('xapiwd');
    expect(matchPhoneticField('piw', xapi)).toBeNull();
    expect(matchPhoneticField('xapiwd', xapi)?.kind).toBe('initials-start');
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildBookmarkSnapshot } from '../../src/domain/snapshot';
import type { NativeBookmarkNode } from '../../src/domain/types';
import {
  applyListOps,
  decidePrune,
  EXPANDED_KEY,
  initialTreeExpansion,
  treeExpansionOnActive,
  treeExpansionOnToggle,
  visibleTreeExpansion,
  isSectionKeyValid,
  persistSectionIntent,
  persistTreeIntent,
  pruneUiState,
  readInitialUiState,
  readUiList,
  SECTIONS_COLLAPSED_KEY,
  TREE_COLLAPSED_KEY,
  UI_STATE_MAX_ENTRIES,
} from '../../src/domain/uiState';

function snap() {
  const roots: NativeBookmarkNode[] = [
    {
      id: '1',
      title: '书签栏',
      folderType: 'bookmarks-bar',
      children: [
        {
          id: '10',
          parentId: '1',
          title: 'VPS',
          children: [
            { id: '100', parentId: '10', title: 'a', url: 'https://a.example/' },
            { id: '101', parentId: '10', title: 'Sub', children: [] },
          ],
        },
        { id: '11', parentId: '1', title: 'AI', children: [] },
      ],
    },
  ];
  return buildBookmarkSnapshot([{ id: '0', title: '', children: roots }], 1);
}

const NONE: ReadonlySet<string> = new Set();

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe('readUiList degrades silently', () => {
  it('missing, malformed JSON, non-array and invalid entries', () => {
    expect(readUiList(EXPANDED_KEY)).toEqual([]);
    localStorage.setItem(EXPANDED_KEY, '{oops');
    expect(readUiList(EXPANDED_KEY)).toEqual([]);
    localStorage.setItem(EXPANDED_KEY, '{"a":1}');
    expect(readUiList(EXPANDED_KEY)).toEqual([]);
    localStorage.setItem(EXPANDED_KEY, JSON.stringify(['10', 7, '', 'x\u0000y', 'z'.repeat(200), '11', '10']));
    // de-duplicated keeping the most recent position
    expect(readUiList(EXPANDED_KEY)).toEqual(['11', '10']);
  });

  it('over-cap lists keep the most recent entries; oversized raw values are ignored', () => {
    const many = Array.from({ length: UI_STATE_MAX_ENTRIES + 20 }, (_, i) => String(i));
    localStorage.setItem(EXPANDED_KEY, JSON.stringify(many));
    const list = readUiList(EXPANDED_KEY);
    expect(list).toHaveLength(UI_STATE_MAX_ENTRIES);
    expect(list[0]).toBe('20');
    localStorage.setItem(EXPANDED_KEY, JSON.stringify(['x'.repeat(140 * 1024)]));
    expect(readUiList(EXPANDED_KEY)).toEqual([]);
  });

  it('storage that throws on read or write is tolerated', () => {
    vi.spyOn(localStorage, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    expect(readUiList(EXPANDED_KEY)).toEqual([]);
    expect(() => persistTreeIntent('10', true)).not.toThrow();
    expect(readInitialUiState().expanded.size).toBe(0);
  });
});

describe('applyListOps', () => {
  it('re-appends adds as most recent and evicts the oldest over the cap', () => {
    expect(applyListOps(['a', 'b', 'c'], ['a'], [])).toEqual(['b', 'c', 'a']);
    expect(applyListOps(['a', 'b', 'c'], [], ['b'])).toEqual(['a', 'c']);
    expect(applyListOps(['a', 'b', 'c'], ['d'], [], 3)).toEqual(['b', 'c', 'd']);
  });
});

describe('incremental saves', () => {
  it('two tabs expanding different folders both survive (no whole-set write-back)', () => {
    // Tab A and tab B both started from an empty store; each records only its own result
    persistTreeIntent('10', true);
    persistTreeIntent('11', true);
    expect(readUiList(EXPANDED_KEY)).toEqual(['10', '11']);
  });

  it('expand and collapse intents are mutually exclusive and never toggled against the stored value', () => {
    persistTreeIntent('10', true);
    persistTreeIntent('10', true);
    expect(readUiList(EXPANDED_KEY)).toEqual(['10']);
    persistTreeIntent('10', false);
    expect(readUiList(EXPANDED_KEY)).toEqual([]);
    expect(readUiList(TREE_COLLAPSED_KEY)).toEqual(['10']);
    persistTreeIntent('10', false);
    expect(readUiList(TREE_COLLAPSED_KEY)).toEqual(['10']);
  });

  it('section intents: collapse adds, expand removes, bulk applies in one write', () => {
    persistSectionIntent(['direct:1', 'folder:1:10'], true);
    persistSectionIntent(['folder:1:11'], true);
    expect(readUiList(SECTIONS_COLLAPSED_KEY)).toEqual(['direct:1', 'folder:1:10', 'folder:1:11']);
    const setItem = vi.spyOn(localStorage, 'setItem');
    persistSectionIntent(['direct:1', 'folder:1:10', 'folder:1:11'], false);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(readUiList(SECTIONS_COLLAPSED_KEY)).toEqual([]);
  });

  it('unchanged results do not write', () => {
    persistSectionIntent(['direct:1'], true);
    const setItem = vi.spyOn(localStorage, 'setItem');
    persistSectionIntent(['direct:1'], true);
    persistSectionIntent(['direct:9'], false);
    expect(setItem).not.toHaveBeenCalled();
  });
});

describe('pruning', () => {
  it('section key validity', () => {
    const s = snap();
    expect(isSectionKeyValid(s, NONE, 'direct:10')).toBe(true);
    expect(isSectionKeyValid(s, NONE, 'direct:100')).toBe(false); // a link, not a folder
    expect(isSectionKeyValid(s, NONE, 'direct:999')).toBe(false);
    expect(isSectionKeyValid(s, NONE, 'folder:1:10')).toBe(true);
    expect(isSectionKeyValid(s, NONE, 'folder:10:101')).toBe(true);
    // B moved elsewhere: the old (A, B) pairing is retired
    expect(isSectionKeyValid(s, NONE, 'folder:1:101')).toBe(false);
    expect(isSectionKeyValid(s, NONE, 'folder:1:')).toBe(false);
    expect(isSectionKeyValid(s, NONE, 'folder::10')).toBe(false);
    expect(isSectionKeyValid(s, NONE, 'weird')).toBe(false);
    // only invalidated (maybe mid-move): kept
    expect(isSectionKeyValid(s, new Set(['999']), 'folder:1:999')).toBe(true);
    expect(isSectionKeyValid(s, new Set(['999']), 'direct:999')).toBe(true);
  });

  it('removes stale tree and section entries incrementally, keeps invalidated ones', () => {
    localStorage.setItem(EXPANDED_KEY, JSON.stringify(['10', '999', '100', '888']));
    localStorage.setItem(TREE_COLLAPSED_KEY, JSON.stringify(['11', '777']));
    localStorage.setItem(SECTIONS_COLLAPSED_KEY, JSON.stringify(['direct:10', 'folder:1:101', 'folder:10:101', 'x']));
    pruneUiState(snap(), new Set(['888']));
    expect(readUiList(EXPANDED_KEY)).toEqual(['10', '888']);
    expect(readUiList(TREE_COLLAPSED_KEY)).toEqual(['11']);
    expect(readUiList(SECTIONS_COLLAPSED_KEY)).toEqual(['direct:10', 'folder:10:101']);
  });

  it('a clean store is not rewritten', () => {
    localStorage.setItem(EXPANDED_KEY, JSON.stringify(['10']));
    const setItem = vi.spyOn(localStorage, 'setItem');
    pruneUiState(snap(), NONE);
    expect(setItem).not.toHaveBeenCalled();
  });
});

describe('decidePrune (sync gate)', () => {
  const base = { isImporting: false, refreshError: null, isRefreshing: false, isImportBlockedSnapshot: false, alreadyPruned: false };

  it('a settled authoritative snapshot is pruned once', () => {
    expect(decidePrune(base)).toBe('schedule');
    expect(decidePrune({ ...base, alreadyPruned: true })).toBe('wait');
  });

  it('refresh failure or a read in flight waits', () => {
    expect(decidePrune({ ...base, refreshError: '书签同步失败' })).toBe('wait');
    expect(decidePrune({ ...base, isRefreshing: true })).toBe('wait');
  });

  it('import: the snapshot seen during import stays blocked after import ends until a new snapshot lands', () => {
    // S1 committed (or still current) while importing -> blocked
    expect(decidePrune({ ...base, isImporting: true })).toBe('block-import');
    // import ended, post-import re-read not landed yet: still S1
    expect(decidePrune({ ...base, isImportBlockedSnapshot: true })).toBe('wait');
    // the post-import read commits S2
    expect(decidePrune(base)).toBe('schedule');
  });
});

describe('tree expansion state (§3.2)', () => {
  const start = (expanded: string[] = [], collapsed: string[] = []) =>
    initialTreeExpansion({ expanded: new Set(expanded), treeCollapsed: new Set(collapsed), sectionsCollapsed: new Set() });
  const visible = (s: Parameters<typeof visibleTreeExpansion>[0]) => [...visibleTreeExpansion(s)].sort();

  it('an id stored in both tree lists restores as collapsed, also when it is the active folder', () => {
    let s = start(['A', 'C'], ['A']);
    expect(visible(s)).toEqual(['C']);
    s = treeExpansionOnActive(s, ['root', 'A'], true);
    expect(visible(s)).toEqual(['C', 'root']);
  });

  it('A -> B -> A: an explicit collapse of A wins over its earlier auto-expansion as an ancestor', () => {
    let s = start([], ['A']);
    s = treeExpansionOnActive(s, ['root', 'A'], true);
    expect(visible(s)).toEqual(['root']);
    s = treeExpansionOnActive(s, ['root', 'A', 'B'], true);
    expect(visible(s)).toEqual(['A', 'B', 'root']);
    s = treeExpansionOnActive(s, ['root', 'A'], true);
    expect(visible(s)).toEqual(['root']);
    expect([...s.explicitCollapsed]).toEqual(['A']);
  });

  it('A -> B -> another branch: the old branch folds back, explicit expansions stay', () => {
    let s = start(['X'], ['A']);
    s = treeExpansionOnActive(s, ['root', 'A', 'B'], true);
    s = treeExpansionOnActive(s, ['root', 'C'], true);
    expect(visible(s)).toEqual(['C', 'X', 'root']);
    expect([...s.explicitExpanded]).toEqual(['X']);
  });

  it('a manually collapsed current branch stays collapsed across refreshes until the next navigation', () => {
    let s = treeExpansionOnActive(start(), ['root', 'A', 'B'], true);
    s = treeExpansionOnToggle(s, 'A', false);
    expect(visible(s)).toEqual(['B', 'root']);
    s = treeExpansionOnActive(s, ['root', 'A', 'B'], false); // plain refresh, same path
    expect(visible(s)).not.toContain('A');
    s = treeExpansionOnActive(s, ['root', 'A', 'B'], true); // explicit navigation
    expect(visible(s)).toContain('A');
  });

  it('the active folder moved under another folder: the new ancestors expand on refresh', () => {
    let s = treeExpansionOnActive(start(), ['root', 'A', 'B'], true);
    s = treeExpansionOnActive(s, ['root', 'Y', 'B'], false);
    expect(visible(s)).toEqual(['B', 'Y', 'root']);
  });

  it('toggles keep expand / collapse intents exclusive', () => {
    let s = treeExpansionOnToggle(start(), 'A', true);
    expect([...s.explicitExpanded]).toEqual(['A']);
    s = treeExpansionOnToggle(s, 'A', false);
    expect([...s.explicitExpanded]).toEqual([]);
    expect([...s.explicitCollapsed]).toEqual(['A']);
  });
});

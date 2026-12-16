import { pinyin } from 'pinyin-pro';
import { describe, expect, it } from 'vitest';
import { buildBookmarkSnapshot } from '../../src/domain/snapshot';
import {
  buildBaseSearchIndex,
  enrichSearchIndexWithPhonetics,
  runBookmarkSearch,
  runFolderSearch,
  type SearchResultItem,
} from '../../src/search/engine';
import { parseOptionKey, pickDefaultSelection, shouldDeferEnterForPhonetics } from '../../src/search/compose';
import type { PinyinArrayFn } from '../../src/search/phonetics';
import { CORPUS_TREE, RELEVANCE_CASES, type RelevanceCase } from '../fixtures/search-corpus';

const snapshot = buildBookmarkSnapshot(CORPUS_TREE, 1);
const baseIndex = buildBaseSearchIndex(snapshot);
const index = enrichSearchIndexWithPhonetics(baseIndex, snapshot, pinyin as unknown as PinyinArrayFn);

/** What SearchDialog would auto-select before pinyin loads, in pending-Enter terms. */
function baseOnlySelection(query: string) {
  const opts = { scope: 'all' as const, activeFolderId: null };
  const links = runBookmarkSearch(baseIndex, snapshot, query, opts);
  const folders = runFolderSearch(baseIndex, snapshot, query, opts);
  const key = pickDefaultSelection(links, folders, (r) => !r.link.urlInfo.canOpen);
  if (!key) return null;
  const parsed = parseOptionKey(key);
  if (parsed.kind === 'folder') {
    const f = folders.find((x) => x.folder.id === parsed.id);
    return f ? { kind: 'folder' as const, wholeFolderExact: f.wholeFolderExact } : null;
  }
  const l = links.find((x) => x.link.id === parsed.id);
  return l ? { kind: 'link' as const, score: l.score } : null;
}

function rangeText(text: string, ranges: readonly { start: number; end: number }[]): string {
  return ranges.map((r) => text.slice(r.start, r.end)).join('');
}

function checkCase(c: RelevanceCase): void {
  if (c.pendingEnter) {
    expect(shouldDeferEnterForPhonetics(c.query, baseOnlySelection(c.query)), `pending Enter for ${c.query}`).toBe(true);
  }
  const results: SearchResultItem[] = runBookmarkSearch(index, snapshot, c.query, {
    scope: c.scope ?? 'all',
    activeFolderId: c.activeFolderId ?? null,
  });
  const titles = results.map((r) => r.link.displayTitle);

  if (!c.allowFuzzy) {
    expect(results.some((r) => r.matchedByFuzzy), `unexpected fuzzy result for ${c.query}`).toBe(false);
  }
  if (c.expectTop1) {
    expect(titles[0], `top1 for ${c.query}: ${JSON.stringify(titles.slice(0, 5))}`).toBe(c.expectTop1);
  }
  if (c.expectFuzzy) {
    expect(results[0]?.matchedByFuzzy, `top1 of ${c.query} should be a fuzzy match`).toBe(true);
  }
  if (c.expectScore !== undefined) {
    expect(results[0]?.score, `top1 score for ${c.query}`).toBe(c.expectScore);
  }
  if (c.expectTop3) {
    const top3 = titles.slice(0, 3);
    for (const t of c.expectTop3) expect(top3).toContain(t);
  }
  for (const t of c.mustNotContain ?? []) expect(titles).not.toContain(t);
  if (c.feature === '3.4') {
    const folders = runFolderSearch(index, snapshot, c.query, {
      scope: c.scope ?? 'all',
      activeFolderId: c.activeFolderId ?? null,
    });
    expect(folders[0]?.folder.displayTitle, `folder top1 for ${c.query}`).toBe(c.expectFolderTop1);
    if (c.expectDefault) {
      const key = pickDefaultSelection(results, folders, (r) => !r.link.urlInfo.canOpen);
      expect(key).not.toBeNull();
      const parsed = parseOptionKey(key!);
      const label =
        parsed.kind === 'folder'
          ? `folder:${snapshot.byId.get(parsed.id)?.title}`
          : snapshot.byId.get(parsed.id)?.title;
      expect(label, `default selection for ${c.query}`).toBe(c.expectDefault);
    }
  }
  if (c.highlight) {
    const top = results[0]!;
    const text =
      c.highlight.field === 'title'
        ? rangeText(top.link.displayTitle, top.titleRanges)
        : c.highlight.field === 'host'
          ? rangeText(top.link.urlInfo.hostLabel, top.hostRanges)
          : rangeText(top.pathStr, top.pathRanges);
    expect(text).toBe(c.highlight.text);
  }
}

describe('search relevance corpus (M5.0-2)', () => {
  for (const c of RELEVANCE_CASES) {
    const name = `${c.status}${c.feature ? `[${c.feature}]` : ''}: ${c.query}${c.note ? ` — ${c.note}` : ''}`;
    if (c.status === 'target') {
      it.fails(name, () => checkCase(c));
    } else {
      it(name, () => checkCase(c));
    }
  }
});

import fs from 'node:fs';
import path from 'node:path';
import { pinyin } from 'pinyin-pro';
import { expect, test } from 'vitest';
import { buildBookmarkSnapshot } from '../../src/domain/snapshot';
import type { NativeBookmarkNode } from '../../src/domain/types';
import { buildBaseSearchIndex, enrichSearchIndexWithPhonetics, runBookmarkSearch } from '../../src/search/engine';
import type { PinyinArrayFn } from '../../src/search/phonetics';
// @ts-expect-error plain ESM helper without type declarations
import { BROWSER_DATASETS } from './datasets.mjs';

/**
 * Engine-level query timings on the mixed1k dataset with pinyin ready.
 * Measures pure matching cost per query (no rendering), so it isolates what M3 changes:
 * frequent English, host typo without a direct hit, mixed pinyin hit / miss, a long Han run with
 * repeated syllables, and continuous typing + backspacing.
 */
interface SpecNode {
  readonly title: string;
  readonly url?: string;
  readonly children?: readonly SpecNode[];
}

function toNative(spec: readonly SpecNode[]): NativeBookmarkNode[] {
  let id = 10;
  const convert = (node: SpecNode, parentId: string): NativeBookmarkNode => {
    const nid = String(id++);
    return node.url
      ? { id: nid, parentId, title: node.title, url: node.url }
      : { id: nid, parentId, title: node.title, children: (node.children ?? []).map((c) => convert(c, nid)) };
  };
  const bar: NativeBookmarkNode = {
    id: '1',
    parentId: '0',
    title: '书签栏',
    folderType: 'bookmarks-bar',
    children: spec.map((n) => convert(n, '1')),
  };
  return [{ id: '0', title: '', children: [bar] }];
}

const LONG_HAN = '哈'.repeat(24) + '笑话大全哈哈哈哈合集';

function percentile(sorted: number[], p: number): number {
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(sorted.length, rank) - 1]!;
}

test('mixed1k engine query timings (pinyin ready)', () => {
  const spec = [
    ...(BROWSER_DATASETS.mixed1k() as SpecNode[]),
    { title: '语言学习', url: 'https://www.duolingo.com/' },
    { title: LONG_HAN, url: 'https://jokes.example/' },
  ];
  const snapshot = buildBookmarkSnapshot(toNative(spec), 1);
  const index = enrichSearchIndexWithPhonetics(
    buildBaseSearchIndex(snapshot),
    snapshot,
    pinyin as unknown as PinyinArrayFn,
  );
  const opts = { scope: 'all' as const, activeFolderId: null };

  const typing = (word: string) => {
    const seq: string[] = [];
    for (let i = 1; i <= word.length; i++) seq.push(word.slice(0, i));
    for (let i = word.length - 1; i >= 1; i--) seq.push(word.slice(0, i));
    return seq;
  };
  const scenarios: Record<string, readonly string[]> = {
    englishFrequent: ['console', 'dash', 'cloud', 'monitor', 'docs'],
    hostTypo: ['duoligno', 'exmaple', 'sitee'],
    mixedHit: ['qingtbj', 'qtbiji', 'kongzt'],
    mixedMiss: ['xqzvbn', 'zhongqwx', 'qtbjzz'],
    longHanRepeated: ['hahahahahahahahahahahb', 'hahahahaxiaohua', 'hhhhhhhhxhdq'],
    typeAndBackspace: typing('qingtengbiji'),
  };

  // Warm up the JIT once over everything
  for (const qs of Object.values(scenarios)) for (const q of qs) runBookmarkSearch(index, snapshot, q, opts);

  const summary: Record<string, { n: number; p50: number; p95: number; max: number }> = {};
  for (const [name, queries] of Object.entries(scenarios)) {
    const samples: number[] = [];
    for (let i = 0; i < 30; i++) {
      for (const q of queries) {
        const t = performance.now();
        runBookmarkSearch(index, snapshot, q, opts);
        samples.push(performance.now() - t);
      }
    }
    const sorted = samples.sort((a, b) => a - b);
    summary[name] = { n: sorted.length, p50: percentile(sorted, 50), p95: percentile(sorted, 95), max: sorted[sorted.length - 1]! };
  }
  expect(runBookmarkSearch(index, snapshot, 'console', opts).length).toBeGreaterThan(0);

  const out = process.env.BN_SEARCH_OUT;
  if (out) {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify({ links: index.orderedLinkIds.length, summary }, null, 2));
  } else {
    console.log(JSON.stringify(summary, null, 1));
  }
});

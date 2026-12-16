import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { buildBookmarkSnapshot } from '../../src/domain/snapshot';
import type { NativeBookmarkNode } from '../../src/domain/types';
import { buildBaseSearchIndex, runBookmarkSearch } from '../../src/search/engine';

/**
 * Synthetic domain-model dataset (DEV_PLAN v1.3 M5.0-1 `edge`): structures that the real
 * bookmarks API cannot create (multiple same-type roots, managed roots, syncing flags) plus
 * duplicate hosts/ports/URLs, empty folders, untitled links, and blocked protocols.
 */
function buildEdgeTree(): NativeBookmarkNode[] {
  let id = 100;
  const next = () => String(id++);
  const link = (parentId: string, title: string, url: string): NativeBookmarkNode => ({
    id: next(),
    parentId,
    title,
    url,
  });
  const folder = (
    parentId: string,
    title: string,
    children: (pid: string) => NativeBookmarkNode[],
    extra: Partial<NativeBookmarkNode> = {},
  ): NativeBookmarkNode => {
    const fid = next();
    return { id: fid, parentId, title, children: children(fid), ...extra };
  };
  const roots: NativeBookmarkNode[] = [
    folder('0', '书签栏', (p) => [
      link(p, 'GitHub', 'https://github.com/'),
      link(p, 'GitHub', 'https://github.com/'),
      link(p, '', 'https://example.com:8080/a'),
      link(p, 'Script', 'javascript:void(0)'),
      link(p, 'Settings', 'chrome://settings/'),
      folder(p, 'VPS', (q) => [
        link(q, 'Panel 1', 'http://10.0.0.1:9090/'),
        link(q, 'Panel 2', 'http://10.0.0.1:9090/'),
        folder(q, '空目录', () => []),
      ]),
      folder(p, 'VPS', (q) => [link(q, '腾讯云', 'https://cloud.tencent.com/')]),
    ], { folderType: 'bookmarks-bar', syncing: true }),
    folder('0', '书签栏', (p) => [link(p, 'Local only', 'https://local.example/')], {
      folderType: 'bookmarks-bar',
      syncing: false,
    }),
    folder('0', 'Managed', (p) => [link(p, 'Intranet', 'https://intranet.example/')], {
      folderType: 'managed',
      unmodifiable: 'managed',
    }),
    folder('0', '其他书签', (p) =>
      Array.from({ length: 40 }, (_, i) => link(p, `杂项 ${i}`, `file:///tmp/f${i}.txt`)),
    { folderType: 'other', syncing: true }),
  ];
  return [{ id: '0', title: '', children: roots }];
}

function percentile(sorted: number[], p: number): number {
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(sorted.length, rank) - 1]!;
}

test('edge synthetic dataset timings', () => {
  const tree = buildEdgeTree();
  const timings: Record<string, number[]> = { snapshot: [], indexBase: [], search: [] };
  for (let i = 0; i < 30; i++) {
    let t = performance.now();
    const snap = buildBookmarkSnapshot(tree, i + 1);
    timings.snapshot!.push(performance.now() - t);
    t = performance.now();
    const index = buildBaseSearchIndex(snap);
    timings.indexBase!.push(performance.now() - t);
    t = performance.now();
    const res = runBookmarkSearch(index, snap, 'vps', { scope: 'all', activeFolderId: null });
    timings.search!.push(performance.now() - t);
    expect(snap.rootIds.length).toBe(4);
    expect(res.length).toBeGreaterThan(0);
  }
  const summary = Object.fromEntries(
    Object.entries(timings).map(([k, v]) => {
      const sorted = [...v].sort((a, b) => a - b);
      return [k, { n: sorted.length, p50: percentile(sorted, 50), p95: percentile(sorted, 95) }];
    }),
  );
  const out = process.env.BN_EDGE_OUT;
  if (out) {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify({ summary }, null, 2));
  }
});

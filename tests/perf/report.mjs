/** Summary helpers for tests/perf/bench.mjs. */

/** Absolute budgets (ms / MB) used only for CI warnings. */
export const BUDGETS = {
  real100: { warmFirstCardMs: 250, coldFirstCardMs: 600, inputToPaintMs: 30 },
  mixed1k: {
    warmFirstCardMs: 250,
    coldFirstCardMs: 600,
    inputToPaintMs: 50,
    syncConvergeMs: 500,
    heapAfterSearchMB: 35,
  },
};

/** Nearest-rank percentile. */
export function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(sorted.length, rank) - 1];
}

export function summarize(values) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  const sorted = [...nums].sort((a, b) => a - b);
  return {
    n: sorted.length,
    min: sorted[0] ?? null,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    max: sorted[sorted.length - 1] ?? null,
  };
}

const fmt = (v) => (typeof v === 'number' ? (Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1)) : '—');

const METRIC_LABELS = {
  coldFirstCardMs: '冷启动首张卡片可交互 (ms)',
  warmFirstCardMs: '暖启动首张卡片可交互 (ms)',
  coldFirstControlMs: '冷启动首个有效控件可操作 (ms)',
  warmFirstControlMs: '暖启动首个有效控件可操作 (ms)',
  warmCollapsedFirstControlMs: '暖启动·全部分组已折叠：首个有效控件可操作 (ms)',
  warmCollapsedTiles: '全部分组已折叠场景：可见卡片数（v0.3.0 起应为 0）',
  searchOpenMs: '按 / 到输入框可输入 (ms)',
  firstPinyinQueryMs: '首次拼音查询 qtbj：完整输入 + 夹具被选中且高亮 (ms)',
  inputToDomMs: '稳态输入到结果 DOM 首次变更 (ms)',
  inputToPaintMs: '稳态输入到结果绘制（DOM 变更后双帧）(ms)',
  tier1IndexBaseCount: 'Tier1 就绪后基础索引构建次数（必须 1）',
  tier1IndexPhoneticCount: 'Tier1 就绪后拼音增强次数（必须 1）',
  revealLongtasks: '无变更切回：250ms 窗口内长任务数',
  revealWorkMs: '无变更切回：同步+索引工作量 (ms)',
  revealIndexBaseCount: '无变更切回：基础索引构建次数',
  syncConvergeMs: '书签变更到页面可见 (ms)',
  coldIndexBaseCount: '冷启动基础索引构建次数',
  coldLongtasks: '冷启动长任务数',
  pinyinLoadedBeforeSearch: '未打开搜索时已加载拼音 (1=是)',
  heapBrowseMB: 'GC 后堆：只浏览 (MB)',
  heapAfterSearchMB: 'GC 后堆：搜索后 (MB)',
  heap5TabsIncrementMB: 'GC 后堆：5 个标签页相对单页增量 (MB)',
  heap5TabsIsolates: '5 个标签页的 isolate 数',
};

export function renderMarkdown(report) {
  const lines = [];
  lines.push(`# Bookmark Native 基准报告（${report.label}）`);
  lines.push('');
  lines.push(`- 时间：${report.createdAt}`);
  lines.push(`- Chrome：${report.env.chrome ?? 'unknown'}；OS：${report.env.os}；CPU：${report.env.cpu} ×${report.env.cpus}；DPR：${report.env.dpr}`);
  lines.push(`- 构建 hash：\`${report.env.buildHash}\`；每项采样：${report.env.samples}`);
  lines.push('');
  for (const ds of report.datasets) {
    lines.push(`## ${ds.dataset}（${ds.links} 条链接）`);
    lines.push('');
    lines.push('| 指标 | n | P50 | P95 | 最大 |');
    lines.push('|---|---|---|---|---|');
    for (const [key, s] of Object.entries(ds.summary)) {
      if (key.startsWith('cold:')) continue;
      lines.push(`| ${METRIC_LABELS[key] ?? key} | ${s.n} | ${fmt(s.p50)} | ${fmt(s.p95)} | ${fmt(s.max)} |`);
    }
    const coldParts = Object.entries(ds.summary).filter(([k]) => k.startsWith('cold:'));
    if (coldParts.length > 0) {
      lines.push('');
      lines.push('冷启动分段（`bn:*` measure，P50 / P95 ms）：' +
        coldParts.map(([k, s]) => `${k.slice(5)} ${fmt(s.p50)} / ${fmt(s.p95)}`).join('；'));
    }
    lines.push('');
    lines.push(`主动外联请求数：${ds.externalRequests}`);
    lines.push('');
  }
  if (report.edge) {
    lines.push('## edge（合成领域模型，Node）');
    lines.push('');
    lines.push('| 步骤 | P50 (ms) | P95 (ms) |');
    lines.push('|---|---|---|');
    for (const [k, s] of Object.entries(report.edge.summary ?? {})) {
      lines.push(`| ${k} | ${fmt(s.p50)} | ${fmt(s.p95)} |`);
    }
    lines.push('');
    if (report.edge.search) {
      lines.push(`## 引擎查询耗时（mixed1k，${report.edge.search.links} 条链接，拼音就绪，Node）`);
      lines.push('');
      lines.push('| 场景 | n | P50 (ms) | P95 (ms) | 最大 (ms) |');
      lines.push('|---|---|---|---|---|');
      for (const [k, s] of Object.entries(report.edge.search.summary ?? {})) {
        lines.push(`| ${k} | ${s.n} | ${fmt(s.p50)} | ${fmt(s.p95)} | ${fmt(s.max)} |`);
      }
      lines.push('');
    }
  }
  return lines.join('\n');
}

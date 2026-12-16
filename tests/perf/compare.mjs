/**
 * Relative perf comparison for CI.
 *
 * Shared CI runners are several times slower than the local reference machine, so absolute budgets do not
 * apply there. Instead the base build and the branch build are benchmarked on the same runner with the same
 * harness, and only relative P95 regressions are reported (GitHub `::warning::`, never failing the job).
 *
 * Usage: node tests/perf/compare.mjs <base.json> <head.json> [--ratio 1.25] [--floor-ms 5]
 * A metric warns when head P95 > base P95 × ratio AND the absolute increase exceeds the floor
 * (ms metrics: --floor-ms; MB metrics: 2 MB; counts: any increase of a contract count).
 */
import fs from 'node:fs';

function getArg(name, fallback) {
  const idx = process.argv.indexOf(name);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const [basePath, headPath] = process.argv.slice(2).filter((a, i, arr) => !a.startsWith('--') && !arr[i - 1]?.startsWith('--'));
if (!basePath || !headPath) {
  console.error('usage: node tests/perf/compare.mjs <base.json> <head.json> [--ratio 1.25] [--floor-ms 5]');
  process.exit(2);
}
const ratio = Number(getArg('--ratio', '1.25'));
const floorMs = Number(getArg('--floor-ms', '5'));

/** Counts that are contracts (must not grow at all). */
const CONTRACT_COUNTS = new Set(['tier1IndexBaseCount', 'tier1IndexPhoneticCount', 'pinyinLoadedBeforeSearch', 'revealIndexBaseCount', 'coldIndexBaseCount']);

const base = JSON.parse(fs.readFileSync(basePath, 'utf8'));
const head = JSON.parse(fs.readFileSync(headPath, 'utf8'));

const fmt = (v) => (typeof v === 'number' ? (Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1)) : '—');
const lines = [`# Perf compare (base ${base.env?.buildHash ?? '?'} → head ${head.env?.buildHash ?? '?'}, ratio ${ratio}, floor ${floorMs}ms)`, ''];
const warnings = [];

for (const hds of head.datasets ?? []) {
  const bds = (base.datasets ?? []).find((d) => d.dataset === hds.dataset);
  for (const v of hds.contractViolations ?? []) warnings.push(`${hds.dataset} contract: ${v}`);
  // The all-collapsed start is only comparable when the base build also restores the collapsed state
  const headCollapsedTiles = hds.summary?.warmCollapsedTiles?.max;
  if (typeof headCollapsedTiles === 'number' && headCollapsedTiles > 0) {
    warnings.push(`${hds.dataset} warmCollapsed scenario not collapsed on head (max ${headCollapsedTiles} visible cards)`);
  }
  const baseCollapsedTiles = bds?.summary?.warmCollapsedTiles?.max;
  // Both sides must actually have started collapsed, otherwise the relative delta means nothing
  const collapsedComparable = baseCollapsedTiles === 0 && headCollapsedTiles === 0;
  lines.push(`## ${hds.dataset}`, '', '| metric | base P95 (max for contracts) | head | Δ | |', '|---|---|---|---|---|');
  for (const [metric, hs] of Object.entries(hds.summary ?? {})) {
    if (metric.startsWith('cold:')) continue;
    const bs = bds?.summary?.[metric];
    // Contract counts must hold in every sample: compare the maximum, not the P95
    const field = CONTRACT_COUNTS.has(metric) ? 'max' : 'p95';
    const b = bs?.[field];
    const h = hs[field];
    if (metric.startsWith('warmCollapsed') && !collapsedComparable) {
      const why = baseCollapsedTiles !== 0 ? 'base lacks persisted collapse' : 'head did not start collapsed';
      lines.push(`| ${metric} | ${fmt(b)} | ${fmt(h)} | — | not compared (${why}) |`);
      continue;
    }
    let flag = '';
    if (typeof b === 'number' && typeof h === 'number') {
      const delta = h - b;
      if (CONTRACT_COUNTS.has(metric)) {
        if (h > b) flag = 'REGRESSION';
      } else if (/Longtasks|Isolates|Tiles$/.test(metric)) {
        flag = '';
      } else {
        const floor = metric.endsWith('MB') ? 2 : floorMs;
        if (h > b * ratio && delta > floor) flag = 'REGRESSION';
      }
      if (flag) warnings.push(`${hds.dataset} ${metric} ${field === 'max' ? 'max' : 'P95'} ${fmt(b)} → ${fmt(h)}`);
      lines.push(`| ${metric} | ${fmt(b)} | ${fmt(h)} | ${fmt(delta)} | ${flag} |`);
    } else {
      lines.push(`| ${metric} | ${fmt(b)} | ${fmt(h)} | — | new |`);
    }
  }
  lines.push('');
}

console.log(lines.join('\n'));
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
for (const w of warnings) console.log(`::warning::[bench] relative regression vs base: ${w}`);
if (warnings.length === 0) console.log('[compare] no relative regressions');

/* global PerformanceObserver, requestAnimationFrame, performance, MutationObserver, Event */
/**
 * Bookmark Native local performance benchmark.
 *
 * Usage:
 *   pnpm build && pnpm bench [--datasets real100,mixed1k] [--samples 30] [--dir .output/chrome-mv3] [--label baseline]
 *   (add --no-index-assert when benchmarking an older baseline build)
 *   [--key-gap 120]   pause between clearing the query and the measured key (40 = rhythm-sensitivity observation)
 *   pnpm bench:ci            # real100 + mixed1k + edge, 10 samples; report only (CI compares vs base: compare.mjs)
 *
 * Definitions:
 * - cold: every sample launches a fresh browser process on an already-seeded profile and opens chrome://newtab/ once.
 * - warm: inside one browser process, the 2nd..Nth chrome://newtab/ navigations.
 * - "first card interactive": appReady === '1', a real enabled bookmark tile exists, and elementFromPoint hits it;
 *   then two animation frames are awaited before the timestamp is taken (double-frame paint confirmation).
 * - "first usable control" (v0.3.0): appReady === '1', the folder H1 exists, and either an enabled tile or a
 *   section toggle is hit-testable (double frame). Unlike the first card it also completes when every section
 *   is collapsed (persisted state), where no card is visible at all.
 * - `--out <file>` writes the raw JSON report to a fixed path (used by the CI relative comparison).
 * Raw samples go to tests/perf/out/<label>-<timestamp>.json (git-ignored); a Markdown summary is printed.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  deriveUnpackedExtensionId,
  findChromeExecutable,
  launchWithExtension,
  resolveExtensionDir,
} from '../support/chrome.mjs';
import {
  BROWSER_DATASETS,
  countLinks,
  PINYIN_FIXTURE_QUERY,
  PINYIN_FIXTURE_TITLE,
  seedInPage,
} from './datasets.mjs';
import { BUDGETS, renderMarkdown, summarize } from './report.mjs';

function getArg(name, fallback) {
  const idx = process.argv.indexOf(name);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const isCi = process.argv.includes('--ci');
// Baseline builds predate the "no base-index rebuild on Tier1" fix: record the counts without failing
const assertIndexContract = !process.argv.includes('--no-index-assert');
const extDir = resolveExtensionDir();
const datasetNames = getArg('--datasets', isCi ? 'real100,mixed1k' : 'real100,mixed1k').split(',');
const samples = Number(getArg('--samples', isCi ? '10' : '30'));
const label = getArg('--label', isCi ? 'ci' : 'local');
const fixedOut = getArg('--out', null);
const keyGapMs = Number(getArg('--key-gap', '120'));
const outDir = path.resolve(process.cwd(), 'tests/perf/out');

function hashBuild(dir) {
  const h = crypto.createHash('sha256');
  const stack = [dir];
  const files = [];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else files.push(full);
    }
  }
  files.sort();
  for (const f of files) {
    h.update(path.relative(dir, f));
    h.update(fs.readFileSync(f));
  }
  return h.digest('hex').slice(0, 12);
}

/** Injected into every bench page before any app script runs. */
function benchInitScript() {
  window.__bn = { firstCard: null, firstControl: null, longtasks: 0, t0: null, t1: null, tDom: null };
  try {
    new PerformanceObserver((list) => {
      window.__bn.longtasks += list.getEntries().length;
    }).observe({ type: 'longtask', buffered: true });
  } catch {
    // longtask unsupported
  }
  const doubleFrame = (cb) => requestAnimationFrame(() => requestAnimationFrame(cb));
  const checkFirstCard = () => {
    if (document.documentElement.dataset.appReady === '1') {
      const tile = document.querySelector('.tile[data-bookmark-id]:not([aria-disabled="true"])');
      if (tile) {
        const r = tile.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (hit && tile.contains(hit)) {
          doubleFrame(() => {
            window.__bn.firstCard = performance.now();
          });
          return;
        }
      }
    }
    requestAnimationFrame(checkFirstCard);
  };
  requestAnimationFrame(checkFirstCard);

  const hits = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return Boolean(hit && el.contains(hit));
  };
  const checkFirstControl = () => {
    if (document.documentElement.dataset.appReady === '1' && document.querySelector('h1.sec-title')) {
      const tile = document.querySelector('.tile[data-bookmark-id]:not([aria-disabled="true"])');
      const toggle = document.querySelector('main .sec-toggle');
      if (hits(tile) || hits(toggle)) {
        doubleFrame(() => {
          window.__bn.firstControl = performance.now();
        });
        return;
      }
    }
    requestAnimationFrame(checkFirstControl);
  };
  requestAnimationFrame(checkFirstControl);

  const conditions = {
    searchOpen: () =>
      document.getElementById('searchDlg')?.open === true && document.activeElement?.id === 'q',
    // Full query typed + the fixture (by ID) is the selected option + its title is highlighted
    firstPinyin: ({ query, id }) => {
      if (document.getElementById('q')?.value !== query) return false;
      const sel = document.querySelector('#results .opt[aria-selected="true"]');
      return sel?.getAttribute('data-search-id') === id && sel.querySelector('.opt-title mark') !== null;
    },
  };

  /**
   * Arms a keydown -> condition -> double frame timer.
   * With `mutationTargetId`, the double frame starts directly inside the first MutationObserver callback
   * after keydown (childList / characterData only; attribute-only changes are ignored), so no rAF polling
   * delay is added. Otherwise `cond` is polled once per frame.
   */
  window.__bnArm = (cond, arg, mutationTargetId) => {
    window.__bn.t0 = null;
    window.__bn.t1 = null;
    window.__bn.tDom = null;
    document.addEventListener(
      'keydown',
      () => {
        if (window.__bn.t0 === null) window.__bn.t0 = performance.now();
      },
      { capture: true, once: true },
    );
    if (mutationTargetId) {
      const target = document.getElementById(mutationTargetId);
      const mo = new MutationObserver(() => {
        if (window.__bn.t0 === null || window.__bn.tDom !== null) return;
        window.__bn.tDom = performance.now();
        mo.disconnect();
        doubleFrame(() => {
          window.__bn.t1 = performance.now();
        });
      });
      if (target) mo.observe(target, { childList: true, subtree: true, characterData: true });
      return;
    }
    const loop = () => {
      if (window.__bn.t0 !== null && conditions[cond](arg)) {
        doubleFrame(() => {
          window.__bn.t1 = performance.now();
        });
        return;
      }
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  };
}

async function waitFirstCard(page) {
  await page.waitForFunction(() => window.__bn && window.__bn.firstCard !== null, undefined, {
    timeout: 30000,
  });
  return page.evaluate(() => ({ firstCard: window.__bn.firstCard, longtasks: window.__bn.longtasks }));
}

async function waitFirstControl(page) {
  await page.waitForFunction(() => window.__bn && window.__bn.firstControl !== null, undefined, {
    timeout: 30000,
  });
  return page.evaluate(() => window.__bn.firstControl);
}

async function waitArmed(page) {
  await page.waitForFunction(() => window.__bn.t1 !== null, undefined, { timeout: 15000 });
  return page.evaluate(() => ({
    total: window.__bn.t1 - window.__bn.t0,
    dom: window.__bn.tDom !== null ? window.__bn.tDom - window.__bn.t0 : null,
  }));
}

async function readMeasures(page, sinceMs) {
  return page.evaluate((since) => {
    const out = {};
    for (const e of performance.getEntriesByType('measure')) {
      if (!e.name.startsWith('bn:') || e.startTime < since) continue;
      (out[e.name] ??= []).push(e.duration);
    }
    return out;
  }, sinceMs);
}

async function heapOf(context, page) {
  const cdp = await context.newCDPSession(page);
  await cdp.send('HeapProfiler.enable');
  await cdp.send('HeapProfiler.collectGarbage');
  const usage = await cdp.send('Runtime.getHeapUsage');
  let isolateId = null;
  try {
    isolateId = (await cdp.send('Runtime.getIsolateId')).id;
  } catch {
    isolateId = null;
  }
  await cdp.detach();
  return { usedMB: usage.usedSize / 1e6, isolateId };
}

async function openNewtab(context) {
  const page = await context.newPage();
  await page.addInitScript(benchInitScript);
  await page.goto('chrome://newtab/', { waitUntil: 'domcontentloaded' });
  return page;
}

async function runDataset(name, executablePath, extId) {
  const spec = BROWSER_DATASETS[name]();
  const linkCount = countLinks(spec);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), `bn-bench-${name}-`));
  const extNewtabUrl = `chrome-extension://${extId}/newtab.html`;
  const result = { dataset: name, links: linkCount, metrics: {} };
  const push = (k, v) => {
    if (v === null || v === undefined || Number.isNaN(v)) return;
    (result.metrics[k] ??= []).push(v);
  };
  const externalRequests = [];

  try {
    // Seed once
    {
      const ctx = await launchWithExtension(userDataDir, extDir, executablePath);
      const page = ctx.pages()[0] ?? (await ctx.newPage());
      await page.goto(extNewtabUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => document.documentElement.dataset.appReady === '1', undefined, {
        timeout: 15000,
      });
      const started = Date.now();
      const seeded = await page.evaluate(seedInPage, spec);
      process.stdout.write(`[bench] ${name}: seeded ${seeded.created} nodes in ${Date.now() - started}ms\n`);
      await ctx.close();
    }

    // Cold samples
    for (let i = 0; i < samples; i++) {
      const ctx = await launchWithExtension(userDataDir, extDir, executablePath);
      ctx.on('request', (req) => {
        if (/^https?:\/\//i.test(req.url())) externalRequests.push(req.url());
      });
      const page = ctx.pages()[0] ?? (await ctx.newPage());
      await page.addInitScript(benchInitScript);
      await page.goto('chrome://newtab/', { waitUntil: 'domcontentloaded' });
      const r = await waitFirstCard(page);
      push('coldFirstCardMs', r.firstCard);
      push('coldFirstControlMs', await waitFirstControl(page));
      push('coldLongtasks', r.longtasks);
      const m = await readMeasures(page, 0);
      for (const [k, arr] of Object.entries(m)) {
        if (k === 'bn:index-base') push('coldIndexBaseCount', arr.length);
        push(`cold:${k}`, arr[0]);
      }
      await ctx.close();
    }

    // Warm samples + interactions inside one browser process
    const ctx = await launchWithExtension(userDataDir, extDir, executablePath);
    ctx.on('request', (req) => {
      if (/^https?:\/\//i.test(req.url())) externalRequests.push(req.url());
    });
    // Keeper tab: stays open for the whole warm phase so later tabs are genuinely "warm" (shared
    // process / disk cache); it is never measured itself.
    const keeper = ctx.pages()[0] ?? (await ctx.newPage());
    await keeper.addInitScript(benchInitScript);
    await keeper.goto('chrome://newtab/', { waitUntil: 'domcontentloaded' });
    await waitFirstCard(keeper);
    const fixtureId = await keeper.evaluate(async (title) => {
      const hits = await chrome.bookmarks.search({ title });
      return hits[0]?.id ?? null;
    }, PINYIN_FIXTURE_TITLE);
    if (!fixtureId) throw new Error(`pinyin fixture ${PINYIN_FIXTURE_TITLE} not found`);

    for (let i = 0; i < samples; i++) {
      const page = await openNewtab(ctx);
      const r = await waitFirstCard(page);
      push('warmFirstCardMs', r.firstCard);
      push('warmFirstControlMs', await waitFirstControl(page));

      // Pinyin chunk must not be requested before search is opened (on-demand loading)
      const pinyinBefore = await page.evaluate(
        () => performance.getEntriesByName('bn:pinyin-load').length > 0 ||
          performance.getEntriesByType('resource').some((e) => /chunks\/esm-/.test(e.name)),
      );
      push('pinyinLoadedBeforeSearch', pinyinBefore ? 1 : 0);

      // Search open latency
      await page.locator('#toggleSide').focus();
      await page.evaluate(() => window.__bnArm('searchOpen'));
      await page.keyboard.press('/');
      const open = await waitArmed(page);
      push('searchOpenMs', open.total);

      // First pinyin query (non-alias fixture, matched by ID / selection / highlight)
      await page.evaluate(
        (arg) => window.__bnArm('firstPinyin', arg),
        { query: PINYIN_FIXTURE_QUERY, id: fixtureId },
      );
      await page.keyboard.type(PINYIN_FIXTURE_QUERY);
      const fp = await waitArmed(page);
      push('firstPinyinQueryMs', fp.total);
      await page.close();
    }

    // Warm start with persisted state where every section of the start folder is collapsed (no card visible)
    {
      await keeper.evaluate(async () => {
        const tree = await chrome.bookmarks.getTree();
        const roots = tree[0]?.children ?? [];
        const bar = roots.find((n) => n.folderType === 'bookmarks-bar') ?? roots[0];
        const keys = [`direct:${bar.id}`];
        for (const child of bar.children ?? []) if (!child.url) keys.push(`folder:${bar.id}:${child.id}`);
        localStorage.setItem('bn_collapsed', JSON.stringify(keys));
      });
      for (let i = 0; i < samples; i++) {
        const page = await openNewtab(ctx);
        push('warmCollapsedFirstControlMs', await waitFirstControl(page));
        // Sanity: proves the scenario is really collapsed (0 on v0.3.0+, > 0 on builds without persistence)
        push('warmCollapsedTiles', await page.evaluate(() => document.querySelectorAll('main .tile').length));
        await page.close();
      }
      await keeper.evaluate(() => localStorage.removeItem('bn_collapsed'));
    }

    // Steady-state input latency (pinyin ready)
    {
      const page = await openNewtab(ctx);
      await waitFirstCard(page);
      await page.locator('#toggleSide').focus();
      await page.keyboard.press('/');
      await page.waitForFunction(() => document.activeElement?.id === 'q');
      await page.fill('#q', PINYIN_FIXTURE_QUERY);
      await page.waitForFunction(
        (id) => document.querySelector('#results .opt[aria-selected="true"]')?.getAttribute('data-search-id') === id,
        fixtureId,
        { timeout: 15000 },
      );
      // Tier1 ready on an unchanged snapshot: the base index must not be rebuilt, phonetics enriched once
      const indexCounts = await page.evaluate(() => ({
        base: performance.getEntriesByName('bn:index-base').length,
        phonetic: performance.getEntriesByName('bn:index-phonetic').length,
      }));
      push('tier1IndexBaseCount', indexCounts.base);
      push('tier1IndexPhoneticCount', indexCounts.phonetic);
      if (assertIndexContract && (indexCounts.base !== 1 || indexCounts.phonetic !== 1)) {
        const msg = `[bench] index rebuild contract violated after Tier1: ${JSON.stringify(indexCounts)}`;
        // CI keeps going so the full report and the comparison still get written (compare.mjs flags it)
        if (!isCi) throw new Error(msg);
        (result.contractViolations ??= []).push(msg);
        console.log(`::warning::${msg}`);
      }
      for (let i = 0; i < samples; i++) {
        await page.fill('#q', '');
        // 120ms ≈ a typing interval. With a 40ms gap the result depends on frame-scheduler phase left
        // by the bulk clear (fill), not on per-keystroke cost.
        await page.waitForTimeout(keyGapMs);
        await page.evaluate(() => window.__bnArm('resultsMutated', null, 'results'));
        await page.keyboard.press('c');
        const r = await waitArmed(page);
        push('inputToPaintMs', r.total);
        push('inputToDomMs', r.dom);
      }
      await page.keyboard.press('Escape');
      const heapAfterSearch = await heapOf(ctx, page);
      push('heapAfterSearchMB', heapAfterSearch.usedMB);

      // Reveal without bookmark change: synthetic pageshow triggers the authoritative reconcile path
      for (let i = 0; i < samples; i++) {
        const { since, lt0 } = await page.evaluate(() => ({ since: performance.now(), lt0: window.__bn.longtasks }));
        await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
        await page.waitForTimeout(250);
        const m = await readMeasures(page, since);
        const work = Object.values(m).flat().reduce((a, b) => a + b, 0);
        push('revealWorkMs', work);
        push('revealIndexBaseCount', m['bn:index-base']?.length ?? 0);
        push('revealLongtasks', (await page.evaluate(() => window.__bn.longtasks)) - lt0);
      }

      // Change convergence: rename the first visible bookmark
      for (let i = 0; i < samples; i++) {
        const ms = await page.evaluate(async (iter) => {
          const tiles = document.querySelectorAll('.tile[data-bookmark-id]');
          const tile = tiles[1] ?? tiles[0];
          const id = tile?.getAttribute('data-bookmark-id');
          if (!id) return null;
          const newTitle = `Bench Renamed ${iter}`;
          const t0 = performance.now();
          await chrome.bookmarks.update(id, { title: newTitle });
          return new Promise((resolve) => {
            const loop = () => {
              const el = document.querySelector(`[data-bookmark-id="${id}"] .card-title`);
              if (el?.textContent?.trim() === newTitle) {
                requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now() - t0)));
              } else {
                requestAnimationFrame(loop);
              }
            };
            loop();
          });
        }, i);
        push('syncConvergeMs', ms);
      }
      await page.close();
    }

    // Heap: browse-only and 5 concurrent tabs (deduplicated by isolate, reported as increment)
    {
      const single = await openNewtab(ctx);
      await waitFirstCard(single);
      const base = await heapOf(ctx, single);
      push('heapBrowseMB', base.usedMB);
      const extra = [];
      for (let i = 0; i < 4; i++) {
        const p = await openNewtab(ctx);
        await waitFirstCard(p);
        extra.push(p);
      }
      const byIsolate = new Map();
      for (const p of [single, ...extra]) {
        const h = await heapOf(ctx, p);
        byIsolate.set(h.isolateId ?? `page-${byIsolate.size}`, h.usedMB);
      }
      const total = [...byIsolate.values()].reduce((a, b) => a + b, 0);
      push('heap5TabsIncrementMB', total - base.usedMB);
      push('heap5TabsIsolates', byIsolate.size);
      for (const p of extra) await p.close();
      await single.close();
    }

    await ctx.close();
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }

  result.externalRequests = externalRequests.length;
  return result;
}

/** Node-side perf files (vitest.perf.config.ts): edge synthetic model + mixed1k engine query timings. */
function runEdge() {
  const outFile = path.join(outDir, 'edge.json');
  const searchFile = path.join(outDir, 'search.json');
  execFileSync('pnpm', ['exec', 'vitest', 'run', '--config', 'vitest.perf.config.ts'], {
    stdio: 'inherit',
    env: { ...process.env, BN_EDGE_OUT: outFile, BN_SEARCH_OUT: searchFile },
  });
  return {
    ...JSON.parse(fs.readFileSync(outFile, 'utf8')),
    search: JSON.parse(fs.readFileSync(searchFile, 'utf8')),
  };
}

async function main() {
  if (!fs.existsSync(path.join(extDir, 'manifest.json'))) {
    throw new Error(`${extDir}/manifest.json missing. Run pnpm build first.`);
  }
  fs.mkdirSync(outDir, { recursive: true });
  const executablePath = findChromeExecutable();
  const extId = deriveUnpackedExtensionId(extDir);

  const report = {
    label,
    createdAt: new Date().toISOString(),
    env: {
      os: `${os.type()} ${os.release()} ${os.arch()}`,
      cpu: os.cpus()[0]?.model ?? 'unknown',
      cpus: os.cpus().length,
      node: process.version,
      chromeExecutable: path.basename(executablePath),
      dpr: 1,
      buildHash: hashBuild(extDir),
      samples,
      keyGapMs,
    },
    datasets: [],
  };

  // Read Chrome version once
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bn-bench-ver-'));
    const ctx = await launchWithExtension(tmp, extDir, executablePath);
    report.env.chrome = ctx.browser()?.version() ?? 'unknown';
    await ctx.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  for (const name of datasetNames) {
    if (name === 'edge') continue;
    if (!BROWSER_DATASETS[name]) throw new Error(`Unknown dataset ${name}`);
    process.stdout.write(`[bench] running ${name} (${samples} samples)…\n`);
    const r = await runDataset(name, executablePath, extId);
    r.summary = Object.fromEntries(Object.entries(r.metrics).map(([k, v]) => [k, summarize(v)]));
    report.datasets.push(r);
  }

  // Node-side perf measures the CURRENT worktree's source, not `--dir`: run it only when asked for, so a
  // base-build report never carries head engine numbers
  if (datasetNames.includes('edge')) {
    report.edge = runEdge();
  }

  const stamp = report.createdAt.replace(/[:.]/g, '-');
  const outFile = path.join(outDir, `${label}-${stamp}.json`);
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
  if (fixedOut) fs.writeFileSync(path.resolve(process.cwd(), fixedOut), JSON.stringify(report, null, 2));
  const md = renderMarkdown(report);
  fs.writeFileSync(outFile.replace(/\.json$/, '.md'), md);
  process.stdout.write(`\n${md}\n[bench] raw samples: ${path.relative(process.cwd(), outFile)}\n`);

  // Absolute budgets are calibrated on the local reference machine (docs/ARCHITECTURE.md); shared CI runners are much
  // slower, so CI only compares against the base build on the same runner (tests/perf/compare.mjs).
  if (!isCi) {
    for (const ds of report.datasets) {
      const budgets = BUDGETS[ds.dataset] ?? {};
      for (const [metric, limit] of Object.entries(budgets)) {
        const p95 = ds.summary[metric]?.p95;
        if (typeof p95 === 'number' && p95 > limit) {
          console.log(`[bench] WARN ${ds.dataset} ${metric} P95 ${p95.toFixed(1)} exceeds local budget ${limit}`);
        }
      }
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

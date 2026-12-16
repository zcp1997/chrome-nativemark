/**
 * Minimal local performance instrumentation for `pnpm bench`.
 *
 * - Uses `performance.measure(name, { end, start })` only, so no marks are left behind.
 * - Never stores, persists, or transmits anything; entries live in the page's own timeline.
 * - Each measure name keeps at most MAX_ENTRIES_PER_NAME entries so a long-lived new tab page
 *   cannot accumulate an unbounded timeline. The benchmark only cares about startup and the
 *   first search interaction, which always fall inside that window.
 */

export type PerfMeasureName =
  | 'bn:tree-api'
  | 'bn:tree-post'
  | 'bn:snapshot-build'
  | 'bn:index-base'
  | 'bn:index-phonetic'
  | 'bn:pinyin-load';

const MAX_ENTRIES_PER_NAME = 50;
const entryCounts = new Map<PerfMeasureName, number>();

function getPerformance(): Performance | null {
  const perf = globalThis.performance;
  if (!perf || typeof perf.now !== 'function' || typeof perf.measure !== 'function') {
    return null;
  }
  return perf;
}

/** Returns a start timestamp for a later `perfEnd`, or NaN when Performance Timing is unavailable. */
export function perfStart(): number {
  return getPerformance()?.now() ?? Number.NaN;
}

export function perfEnd(name: PerfMeasureName, start: number): void {
  const perf = getPerformance();
  if (!perf || !Number.isFinite(start)) return;
  try {
    const count = entryCounts.get(name) ?? 0;
    if (count >= MAX_ENTRIES_PER_NAME) {
      perf.clearMeasures?.(name);
      entryCounts.set(name, 0);
    }
    // Property order is deliberate: a `{ start, end }` literal holding these fractional timestamps would share
    // V8's hidden class with the search index's integer GraphemeRange objects and turn their fields into boxed
    // doubles for every range (~1 MB on mixed1k, docs/ARCHITECTURE.md). `{ end, start }` is a separate shape.
    perf.measure(name, { end: perf.now(), start });
    entryCounts.set(name, (entryCounts.get(name) ?? 0) + 1);
  } catch {
    // Instrumentation must never affect product behavior.
  }
}

/** Measures a synchronous function call under `name`. */
export function perfMeasureSync<T>(name: PerfMeasureName, fn: () => T): T {
  const start = perfStart();
  try {
    return fn();
  } finally {
    perfEnd(name, start);
  }
}

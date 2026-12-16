import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  scanBuiltOutputForBookmarkWrites,
  scanSourceForBookmarkViolations,
} from '../../scripts/check-readonly.mjs';

describe('check-readonly convergent AST guard & real WXT prod isolation', () => {
  it('passes all actual production files including bookmarks.readonly.ts, settings.ts, navigation.ts', () => {
    for (const rel of [
      'src/platform/chrome/bookmarks.readonly.ts',
      'src/platform/chrome/settings.ts',
      'src/platform/chrome/navigation.ts',
      'entrypoints/newtab/App.tsx',
      'public/theme-init.js',
    ]) {
      const text = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
      expect(scanSourceForBookmarkViolations(rel, text), `Unexpected violation in ${rel}`).toEqual([]);
    }
  });

  it('does NOT false-positive on TypeScript type-only references or ordinary business objects with .bookmarks.create', () => {
    const safeCode = `
      type Bm = typeof chrome.bookmarks;
      type Node = chrome.bookmarks.BookmarkTreeNode;
      const store = { bookmarks: { create: (x: string) => x, remove: () => {} } };
      export function demo(obj: { bookmarks: { create: (x: string) => string } } = store) {
        return obj.bookmarks.create('ok');
      }
      export type Unused = Bm | Node;
    `;
    expect(scanSourceForBookmarkViolations('src/domain/demo.ts', safeCode)).toEqual([]);

    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'bn-safe-biz-'));
    try {
      fs.writeFileSync(
        path.join(tmpOut, 'biz.js'),
        'const store = { bookmarks: { create(x){ return x; } } }; function run(o = store){ return o.bookmarks.create("ok"); } let localC; ({ chrome: localC } = { chrome: { ok: true } }); run(); void localC;',
      );
      expect(scanBuiltOutputForBookmarkWrites(tmpOut)).toEqual([]);
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });

  it('catches ALL B2, R2-B2, and R3-B1 bypass vectors outside adapter (default params, binding defaults, destructuring assignments, WXT aliases, nested destructuring)', () => {
    const cases: Array<[string, string]> = [
      ['entrypoints/newtab/App.tsx', 'chrome.bookmarks.getTree();'],
      ['public/theme-init.js', 'window.chrome.bookmarks.create({});'],
      ['src/a.ts', 'const k = "bookmarks"; chrome[k].create({});'],
      ['src/b.ts', 'globalThis["chrome"].bookmarks.getTree();'],
      ['src/b2.ts', 'const k = ["chr", "ome"].join(""); (globalThis as any)[k].bookmarks.getTree();'],
      ['src/b3.ts', 'const k = "chrome"; window[k as "chrome"].bookmarks.create({});'],
      ['src/c.ts', 'const { chrome: c } = globalThis; c.bookmarks.getTree();'],
      ['src/d.ts', 'import * as wxt from "wxt/browser"; wxt.browser.bookmarks.getTree();'],
      ['src/e.ts', 'import { fakeBrowser } from "wxt/testing"; fakeBrowser.bookmarks.create({});'],
      ['entrypoints/newtab/main.tsx', 'import "../../tests/fixtures/seed";'],
      ['entrypoints/newtab/main.tsx', 'import "@/tests/fixture-probe";'],
      ['entrypoints/newtab/main.tsx', 'import "~/tests/fixture-probe";'],
      ['src/f.ts', 'void import("@/tests/fixture-probe");'],
      ['src/g.ts', 'const { chrome: { bookmarks: { create: apiProbe } } } = globalThis; typeof apiProbe;'],
      ['src/h.ts', 'const { ...rest } = chrome; void rest;'],
      // R3-B1 specific vectors:
      ['entrypoints/newtab/main.tsx', 'function inspectApi({ bookmarks }: typeof chrome = chrome) { return typeof bookmarks.create; } inspectApi();'],
      ['src/r3-a.ts', 'function inspectApi(api = chrome) { return typeof api.bookmarks.create; } inspectApi();'],
      ['src/r3-b.ts', 'let bookmarks: unknown; ({ bookmarks } = chrome); void bookmarks;'],
      ['src/r3-c.ts', 'const { c = chrome } = {}; void c;'],
      ['src/r3-d.ts', 'let c: unknown; ({ chrome: c } = globalThis); void c;'],
    ];

    for (const [rel, code] of cases) {
      expect(scanSourceForBookmarkViolations(rel, code).length, `Expected violation for ${rel}: ${code}`).toBeGreaterThan(0);
    }
  });

  it('catches ALL adapter bypass vectors (parens, arrow getter, local-alias getter, nested destructuring, event non-listener method, default params, rest binding)', () => {
    const adapter = 'src/platform/chrome/bookmarks.readonly.ts';
    const cases = [
      '(chrome.bookmarks).create({ title: "x" });',
      'const getBm = () => chrome.bookmarks; const { create } = getBm(); create({});',
      'function getApi() { const api = globalThis.chrome?.bookmarks; return api; } typeof getApi().remove;',
      'const api = chrome.bookmarks; api.onCreated.hasListeners();',
      'const api = chrome.bookmarks; api["remove"]("1");',
      'const api = chrome.bookmarks; const m = "create"; api[m]({});',
      'const { chrome: { bookmarks: { create: x } } } = globalThis; typeof x;',
      'const { ...all } = chrome.bookmarks; void all;',
      'function leak({ bookmarks }: typeof chrome = chrome) { return typeof bookmarks.create; } leak();',
    ];

    for (const code of cases) {
      expect(scanSourceForBookmarkViolations(adapter, code).length, `Expected violation for: ${code}`).toBeGreaterThan(0);
    }
  });

  it('R2-S2: CLI works when script ITSELF is copied into a directory with spaces AND invoked via /tmp symlink', () => {
    const symlinkBase = fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
    const tmpBase = fs.mkdtempSync(path.join(symlinkBase, 'bn space sym '));
    try {
      fs.mkdirSync(path.join(tmpBase, 'scripts'), { recursive: true });
      fs.mkdirSync(path.join(tmpBase, 'public'), { recursive: true });
      fs.symlinkSync(path.resolve(process.cwd(), 'node_modules'), path.join(tmpBase, 'node_modules'));
      const copiedScript = path.join(tmpBase, 'scripts/check-readonly.mjs');
      fs.copyFileSync(path.resolve(process.cwd(), 'scripts/check-readonly.mjs'), copiedScript);
      fs.writeFileSync(path.join(tmpBase, 'public/bad.js'), 'chrome.bookmarks.create({});');

      let exitCode = 0;
      let stderr = '';
      try {
        execFileSync(process.execPath, [copiedScript], { cwd: tmpBase, stdio: 'pipe' });
      } catch (err) {
        const e = err as { status?: number; stderr?: Buffer };
        exitCode = e.status ?? 1;
        stderr = e.stderr?.toString('utf8') ?? '';
      }
      expect(exitCode).toBe(1);
      expect(stderr).toContain('FAILED');
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('Layer 3: catches compiled default params, assignment destructuring, nested destructuring, and aliased write references', () => {
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'bn-built-ast-'));
    try {
      const builtBadCases = [
        'function _e({bookmarks:e}=chrome){return typeof e.create}',
        'function _f(c=chrome){return typeof c.bookmarks.create}',
        'let b; ({bookmarks: b} = chrome); typeof b.remove;',
        'const { c = chrome } = {}; typeof c.bookmarks.create;',
        'const { chrome: { bookmarks: { create: p } } } = globalThis; console.log(typeof p);',
        'const b = chrome.bookmarks; typeof b.remove;',
        'let c; ({chrome:c}=globalThis); typeof c.bookmarks.create;',
        'let b; ({browser:b}=self); typeof b.bookmarks.remove;',
      ];

      for (const code of builtBadCases) {
        fs.writeFileSync(path.join(tmpOut, 'chunk.js'), code);
        expect(scanBuiltOutputForBookmarkWrites(tmpOut).length, `Expected Layer 3 violation for: ${code}`).toBeGreaterThan(0);
      }
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });

  it('R2-B2 real WXT build negative test: Vite production build FAILS when a production module indirectly imports a tests/ fixture via WXT alias', () => {
    const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), 'bn-wxt-neg-'));
    try {
      fs.symlinkSync(path.resolve(process.cwd(), 'node_modules'), path.join(tmpProj, 'node_modules'));
      fs.copyFileSync(path.resolve(process.cwd(), 'package.json'), path.join(tmpProj, 'package.json'));
      fs.copyFileSync(path.resolve(process.cwd(), 'wxt.config.ts'), path.join(tmpProj, 'wxt.config.ts'));
      fs.mkdirSync(path.join(tmpProj, 'scripts'), { recursive: true });
      fs.copyFileSync(
        path.resolve(process.cwd(), 'scripts/third-party-notices.mjs'),
        path.join(tmpProj, 'scripts/third-party-notices.mjs'),
      );
      fs.mkdirSync(path.join(tmpProj, 'public'), { recursive: true });
      fs.mkdirSync(path.join(tmpProj, 'entrypoints/newtab'), { recursive: true });
      fs.mkdirSync(path.join(tmpProj, 'src'), { recursive: true });
      fs.mkdirSync(path.join(tmpProj, 'tests/fixtures'), { recursive: true });

      fs.writeFileSync(path.join(tmpProj, 'public/theme-init.js'), 'document.documentElement.dataset.tone="light";');
      fs.writeFileSync(path.join(tmpProj, 'tests/fixtures/secret.ts'), 'export const SECRET_FIXTURE = "leaked";');
      fs.writeFileSync(path.join(tmpProj, 'src/bridge.ts'), 'export { SECRET_FIXTURE } from "@/tests/fixtures/secret";');
      fs.writeFileSync(
        path.join(tmpProj, 'entrypoints/newtab/index.html'),
        '<!doctype html><html><head><script src="/theme-init.js"></script></head><body><script type="module" src="./main.ts"></script></body></html>',
      );
      fs.writeFileSync(
        path.join(tmpProj, 'entrypoints/newtab/main.ts'),
        'import { SECRET_FIXTURE } from "../../src/bridge"; document.title = SECRET_FIXTURE;',
      );

      const wxtBin = path.resolve(process.cwd(), 'node_modules/.bin/wxt');
      let failed = false;
      let output = '';
      try {
        execFileSync(wxtBin, ['build'], { cwd: tmpProj, stdio: 'pipe' });
      } catch (err) {
        failed = true;
        const e = err as { stdout?: Buffer; stderr?: Buffer };
        output = `${e.stdout?.toString('utf8') ?? ''}\n${e.stderr?.toString('utf8') ?? ''}`;
      }
      expect(failed).toBe(true);
      expect(output).toContain('[prod-isolation]');
    } finally {
      fs.rmSync(tmpProj, { recursive: true, force: true });
    }
  }, 20_000);
});

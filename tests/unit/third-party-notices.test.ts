import { describe, expect, it } from 'vitest';
import { collectPackageRoots, normalizeModuleId, renderNotices, type NoticesFs } from '../../scripts/third-party-notices.mjs';

/** In-memory fs keyed by POSIX paths (what the module uses for every access). */
function memFs(files: Record<string, string>): NoticesFs {
  return {
    existsSync: (p) => p in files,
    readFileSync: (p) => {
      if (!(p in files)) throw new Error(`ENOENT ${p}`);
      return files[p]!;
    },
    readdirSync: (dir) =>
      Object.keys(files)
        .filter((f) => f.startsWith(`${dir}/`) && !f.slice(dir.length + 1).includes('/'))
        .map((f) => f.slice(dir.length + 1)),
  };
}

const PNPM_REACT = 'D:/app/node_modules/.pnpm/react@19.3.1/node_modules/react';
const files = memFs({
  [`${PNPM_REACT}/package.json`]: JSON.stringify({ name: 'react', version: '19.3.1', license: 'MIT' }),
  [`${PNPM_REACT}/LICENSE`]: 'MIT License\n\nCopyright (c) Meta Platforms, Inc. and affiliates.',
  [`${PNPM_REACT}/cjs/package.json`]: JSON.stringify({ type: 'commonjs' }), // nested, nameless: skipped
  '/app/node_modules/pinyin-pro/package.json': JSON.stringify({ name: 'pinyin-pro', version: '3.29.5', license: 'MIT' }),
  '/app/node_modules/pinyin-pro/LICENSE': 'MIT License\n\nCopyright (c) zh-lx',
  '/app/node_modules/nolicense/package.json': JSON.stringify({ name: 'nolicense', version: '1.0.0' }),
});

describe('third-party notices (R1-W: Vite ids are forward-slash on every platform)', () => {
  it('normalizes Windows forward-slash, Windows backslash and POSIX ids; drops virtual / relative ids', () => {
    expect(normalizeModuleId('D:/app/node_modules/react/index.js?commonjs-proxy')).toBe('D:/app/node_modules/react/index.js');
    expect(normalizeModuleId('D:\\app\\node_modules\\react\\index.js')).toBe('D:/app/node_modules/react/index.js');
    expect(normalizeModuleId('/app/node_modules/react/index.js')).toBe('/app/node_modules/react/index.js');
    expect(normalizeModuleId('\0commonjsHelpers.js')).toBeNull();
    expect(normalizeModuleId('src/main.tsx')).toBeNull();
  });

  it('finds the package root for Windows forward-slash, backslash and pnpm-nested ids', () => {
    for (const id of [
      `${PNPM_REACT}/cjs/react.production.js`,
      `${PNPM_REACT.replace(/\//g, '\\')}\\cjs\\react.production.js`,
      `${PNPM_REACT}/index.js?commonjs-module`,
    ]) {
      expect(collectPackageRoots([id], files)).toEqual([PNPM_REACT]);
    }
    expect(collectPackageRoots(['/app/node_modules/pinyin-pro/dist/index.mjs'], files)).toEqual(['/app/node_modules/pinyin-pro']);
    expect(collectPackageRoots(['D:/app/src/main.tsx', '\0virtual'], files)).toEqual([]);
  });

  it('renders every bundled package with its license text, and fails when a license is missing', () => {
    const text = renderNotices(
      collectPackageRoots([`${PNPM_REACT}/index.js`, '/app/node_modules/pinyin-pro/dist/index.mjs'], files),
      files,
    );
    expect(text).toContain('\npinyin-pro@3.29.5 (MIT)\n\nMIT License\n\nCopyright (c) zh-lx');
    expect(text).toContain('\nreact@19.3.1 (MIT)\n\nMIT License\n\nCopyright (c) Meta Platforms');
    expect(text.indexOf('pinyin-pro@')).toBeLessThan(text.indexOf('react@'));
    expect(() => renderNotices(['/app/node_modules/nolicense'], files)).toThrow(/nolicense/);
  });
});

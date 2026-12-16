/**
 * THIRD_PARTY_NOTICES.txt for the production build (used by wxt.config.ts): the copyright + license text of
 * every npm package whose code actually ends up in a chunk (MIT requires the notice to travel with copies).
 *
 * Module ids are compared in POSIX form: Vite normalizes ids to forward slashes on every platform (on Windows
 * `D:/app/node_modules/...`), so `path.sep` must never be used to inspect them. Node's fs accepts forward
 * slashes on Windows too, so the normalized form is also used for file access.
 */
import fs from 'node:fs';
import path from 'node:path';

const NODE_MODULES = '/node_modules/';
const LICENSE_FILE = /^(licen[cs]e|copying)(\.(md|txt))?$/i;

/** Absolute POSIX-style path of a module id, or null for virtual / relative ids. */
export function normalizeModuleId(id) {
  const clean = (id.split('?')[0] ?? '').replace(/\\/g, '/');
  if (!clean || clean.startsWith('\0')) return null;
  if (!clean.startsWith('/') && !/^[A-Za-z]:\//.test(clean)) return null;
  return clean;
}

/**
 * Package root directories (POSIX form) of all bundled modules under node_modules: the nearest ancestor
 * with a package.json that has a `name` (nested package.json files without one, e.g. `cjs/`, are skipped).
 */
export function collectPackageRoots(moduleIds, fsImpl = fs) {
  const roots = new Set();
  for (const id of moduleIds) {
    const file = normalizeModuleId(id);
    if (!file || !file.includes(NODE_MODULES)) continue;
    let dir = path.posix.dirname(file);
    while (dir.includes(NODE_MODULES)) {
      const pkgPath = `${dir}/package.json`;
      if (fsImpl.existsSync(pkgPath) && JSON.parse(fsImpl.readFileSync(pkgPath, 'utf8')).name) {
        roots.add(dir);
        break;
      }
      dir = path.posix.dirname(dir);
    }
  }
  return [...roots];
}

/** Notices text for the given package roots; throws when a bundled package ships no license file. */
export function renderNotices(roots, fsImpl = fs) {
  const sections = roots
    .map((root) => {
      const pkg = JSON.parse(fsImpl.readFileSync(`${root}/package.json`, 'utf8'));
      const licenseFile = fsImpl.readdirSync(root).find((f) => LICENSE_FILE.test(f));
      if (!licenseFile) throw new Error(`[third-party-notices] ${pkg.name} is bundled but ships no LICENSE file.`);
      const text = String(fsImpl.readFileSync(`${root}/${licenseFile}`, 'utf8')).trim();
      return { name: pkg.name, body: `${pkg.name}@${pkg.version} (${pkg.license ?? 'see below'})\n\n${text}` };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  const rule = '-'.repeat(72);
  return [
    'Bookmark Native bundles the following third-party software.',
    'Each package is used under the license reproduced below.',
    '',
    ...sections.flatMap((s) => [rule, s.body, '']),
  ].join('\n');
}

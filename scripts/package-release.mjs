#!/usr/bin/env node
/**
 * Packages the ALREADY VERIFIED build directory into the release ZIP (never rebuilds; `wxt zip` would).
 *
 *   node scripts/package-release.mjs [--dir .output/chrome-mv3] [--out .output/release]
 *
 * - zips from inside the build dir so manifest.json sits at the ZIP root; the ZIP is written outside it;
 * - excludes dotfiles, .DS_Store and __MACOSX;
 * - unzips into a temp dir and compares the file list + per-file SHA256 with the source dir
 *   (content equality only; byte-reproducible ZIPs are not required);
 * - refuses test files, fixtures, manifest.key and source maps;
 * - writes <zip>.sha256 and release-notes.md extracted from CHANGELOG.md `## <version>`.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function getArg(name, fallback) {
  const idx = process.argv.indexOf(name);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

function fail(msg) {
  console.error(`[package-release] FAILED: ${msg}`);
  process.exit(1);
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

const isPackagedName = (name) => !name.startsWith('.') && name !== '__MACOSX';

/** Relative POSIX paths of all packaged files (dotfiles / __MACOSX skipped), sorted. */
function listFiles(root) {
  const out = [];
  const stack = [''];
  while (stack.length > 0) {
    const rel = stack.pop();
    for (const ent of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      if (!isPackagedName(ent.name)) continue;
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) stack.push(childRel);
      else if (ent.isFile()) out.push(childRel);
    }
  }
  return out.sort();
}

export function extractChangelogSection(changelog, version) {
  const lines = changelog.split(/\r?\n/);
  const headRe = new RegExp(`^##\\s+\\[?${version.replace(/\./g, '\\.')}\\]?(\\s|$)`);
  const start = lines.findIndex((l) => headRe.test(l));
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const body = lines.slice(start + 1, end).join('\n').trim();
  return body.length > 0 ? body : null;
}

const srcDir = path.resolve(process.cwd(), getArg('--dir', '.output/chrome-mv3'));
const outDir = path.resolve(process.cwd(), getArg('--out', '.output/release'));

if (!fs.existsSync(path.join(srcDir, 'manifest.json'))) fail(`${srcDir}/manifest.json not found`);
if (outDir === srcDir || outDir.startsWith(`${srcDir}${path.sep}`)) fail('output dir must be outside the packaged dir');

const manifest = JSON.parse(fs.readFileSync(path.join(srcDir, 'manifest.json'), 'utf8'));
const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));
const version = manifest.version;
if (!version || version !== pkg.version) fail(`manifest version ${version} != package.json ${pkg.version}`);
if ('key' in manifest) fail('manifest.json must not contain "key"');

const srcFiles = listFiles(srcDir);
const forbidden = srcFiles.filter(
  (f) => f.split('/').includes('tests') || /fixtures?/i.test(f) || path.basename(f) === 'manifest.key' || f.endsWith('.map'),
);
if (forbidden.length > 0) fail(`forbidden files in build: ${forbidden.join(', ')}`);

fs.mkdirSync(outDir, { recursive: true });
const zipName = `bookmark-native-${version}-chrome.zip`;
const zipPath = path.join(outDir, zipName);
fs.rmSync(zipPath, { force: true });

execFileSync('zip', ['-X', '-q', '-r', zipPath, ...srcFiles], { cwd: srcDir, stdio: 'inherit' });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bn-release-'));
try {
  execFileSync('unzip', ['-q', zipPath, '-d', tmp], { stdio: 'inherit' });
  const zipFiles = listFiles(tmp);
  if (!zipFiles.includes('manifest.json')) fail('manifest.json is not at the ZIP root');
  if (JSON.stringify(zipFiles) !== JSON.stringify(srcFiles)) {
    fail(`file list mismatch:\n  zip: ${zipFiles.join(', ')}\n  src: ${srcFiles.join(', ')}`);
  }
  for (const f of srcFiles) {
    if (sha256File(path.join(tmp, f)) !== sha256File(path.join(srcDir, f))) fail(`content mismatch: ${f}`);
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

const zipHash = sha256File(zipPath);
fs.writeFileSync(`${zipPath}.sha256`, `${zipHash}  ${zipName}\n`);

const changelogPath = path.resolve(process.cwd(), 'CHANGELOG.md');
if (!fs.existsSync(changelogPath)) fail('CHANGELOG.md not found');
const notes = extractChangelogSection(fs.readFileSync(changelogPath, 'utf8'), version);
if (!notes) fail(`CHANGELOG.md has no non-empty "## ${version}" section`);
fs.writeFileSync(path.join(outDir, 'release-notes.md'), `${notes}\n`);

console.log(
  `[package-release] OK — ${zipName} (${srcFiles.length} files, content verified) sha256=${zipHash}; release-notes.md written`,
);

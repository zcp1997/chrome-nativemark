import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { parse as parseHtml } from 'parse5';
import { scanBuiltOutputForBookmarkWrites } from './check-readonly.mjs';

const EXPECTED_PERMISSIONS = ['bookmarks', 'favicon', 'storage'];

const EXPECTED_CSP_MAP = new Map([
  ['script-src', new Set(["'self'"])],
  ['object-src', new Set(["'none'"])],
  ['connect-src', new Set(["'none'"])],
  ['img-src', new Set(["'self'", 'data:'])],
  ['base-uri', new Set(["'none'"])],
  ['form-action', new Set(["'none'"])],
  ['frame-src', new Set(["'none'"])],
]);

const EXPECTED_ICON_SIZES = [16, 32, 48, 128];

/** `dependencies` of package.json: every one of them must appear in THIRD_PARTY_NOTICES.txt. */
const REPO_ROOT = import.meta.url.startsWith('file:')
  ? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  : process.cwd(); // jsdom-style test environments rewrite import.meta.url
const RUNTIME_DEPENDENCIES = Object.keys(
  JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).dependencies ?? {},
);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/**
 * PNG structural-integrity check (not a full decoder: duplicate IHDR or invalid row filters are not checked).
 * Width/height, or null: signature, IHDR first, every chunk CRC, IEND last, and the inflated (non-interlaced)
 * image data exactly as long as the header says, with inflation capped at that expected size.
 */
export function readPngSize(file) {
  const buf = fs.readFileSync(file);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  let pos = 8;
  let header = null;
  const idat = [];
  let ended = false;
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    if (pos + 12 + len > buf.length) return null;
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (zlib.crc32(buf.subarray(pos + 4, pos + 8 + len)) !== buf.readUInt32BE(pos + 8 + len)) return null;
    if (!header && type !== 'IHDR') return null;
    if (type === 'IHDR') {
      if (len !== 13) return null;
      header = { width: data.readUInt32BE(0), height: data.readUInt32BE(4), depth: data[8], color: data[9], interlace: data[12] };
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = pos + 12 + len === buf.length;
      break;
    }
    pos += 12 + len;
  }
  if (!header || !ended || idat.length === 0 || header.interlace !== 0) return null;
  const channels = PNG_CHANNELS[header.color];
  if (!channels || header.depth !== 8) return null;
  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: header.height * (1 + header.width * channels) + 1 });
  } catch {
    return null;
  }
  if (raw.length !== header.height * (1 + header.width * channels)) return null;
  return { width: header.width, height: header.height };
}

function isInsideDir(baseDir, targetPath) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  return resolvedTarget.startsWith(resolvedBase + path.sep);
}

function resolveLocalAsset(outDir, htmlPath, rawRef) {
  const clean = rawRef.split('?')[0].split('#')[0].trim();
  if (!clean) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(clean) || clean.startsWith('//')) return null;
  const candidate = clean.startsWith('/')
    ? path.resolve(outDir, clean.slice(1))
    : path.resolve(path.dirname(htmlPath), clean);
  if (!isInsideDir(outDir, candidate)) return null;
  return candidate;
}

function parseAndVerifyCsp(csp, errors) {
  if (typeof csp !== 'string' || !csp.trim()) {
    errors.push('Missing content_security_policy.extension_pages in production manifest.');
    return;
  }

  const parsed = new Map();
  const segments = csp.split(';');
  for (const seg of segments) {
    const trimmed = seg.trim();
    if (!trimmed) continue;
    const tokens = trimmed.split(/\s+/);
    const name = tokens[0].toLowerCase();
    const sources = tokens.slice(1);
    if (parsed.has(name)) {
      errors.push(`Duplicate CSP directive "${name}" in: ${csp}`);
      continue;
    }
    if (sources.length === 0) {
      errors.push(`CSP directive "${name}" has no source tokens.`);
      continue;
    }
    parsed.set(name, new Set(sources));
  }

  // Exact directive key set equality
  if (parsed.size !== EXPECTED_CSP_MAP.size) {
    errors.push(
      `CSP directive set mismatch. Expected ${JSON.stringify([...EXPECTED_CSP_MAP.keys()].sort())}, got ${JSON.stringify([...parsed.keys()].sort())}`,
    );
    return;
  }

  for (const [dirName, expectedTokens] of EXPECTED_CSP_MAP.entries()) {
    const actualTokens = parsed.get(dirName);
    if (!actualTokens) {
      errors.push(`Missing required CSP directive "${dirName}".`);
      continue;
    }
    const expSorted = [...expectedTokens].sort();
    const actSorted = [...actualTokens].sort();
    if (JSON.stringify(expSorted) !== JSON.stringify(actSorted)) {
      errors.push(
        `CSP directive "${dirName}" mismatch. Expected ${JSON.stringify(expSorted)}, got ${JSON.stringify(actSorted)}`,
      );
    }
  }
}

function getAttr(node, name) {
  return node.attrs?.find((a) => a.name.toLowerCase() === name)?.value;
}

function hasAttr(node, name) {
  return Boolean(node.attrs?.some((a) => a.name.toLowerCase() === name));
}

function getTextContent(node) {
  if (!node.childNodes) return '';
  let out = '';
  for (const child of node.childNodes) {
    if (child.nodeName === '#text') out += child.value ?? '';
    else out += getTextContent(child);
  }
  return out;
}

function collectElements(node, out = []) {
  if (node.tagName) out.push(node);
  if (node.childNodes) {
    for (const c of node.childNodes) collectElements(c, out);
  }
  return out;
}

/**
 * Pure verification routine exported for CLI execution and negative unit tests.
 */
export function verifyManifestOutput(outDir) {
  const errors = [];
  const resolvedOut = path.resolve(outDir);

  if (!fs.existsSync(resolvedOut)) {
    return [`Build output directory not found: ${resolvedOut}`];
  }

  const manifestPath = path.join(resolvedOut, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return ['manifest.json missing in build output'];
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return [`Invalid manifest.json: ${String(err)}`];
  }

  if (manifest.manifest_version !== 3) {
    errors.push(`Expected manifest_version 3, got ${manifest.manifest_version}`);
  }

  if (manifest.minimum_chrome_version !== '134') {
    errors.push(`Expected minimum_chrome_version "134", got ${JSON.stringify(manifest.minimum_chrome_version)}`);
  }

  const perms = Array.isArray(manifest.permissions) ? [...manifest.permissions].sort() : [];
  if (JSON.stringify(perms) !== JSON.stringify(EXPECTED_PERMISSIONS)) {
    errors.push(`Expected exact permissions ${JSON.stringify(EXPECTED_PERMISSIONS)}, got ${JSON.stringify(perms)}`);
  }

  for (const forbidden of [
    'background',
    'content_scripts',
    'host_permissions',
    'optional_permissions',
    'optional_host_permissions',
    'key',
    'web_accessible_resources',
  ]) {
    if (manifest[forbidden] !== undefined) {
      errors.push(`Unexpected manifest field "${forbidden}" present in production build.`);
    }
  }

  // Chrome Web Store: name <= 75 chars, description <= 132 chars; icons 16/32/48/128 as real PNGs of that size.
  if (typeof manifest.name !== 'string' || !manifest.name.trim() || [...manifest.name].length > 75) {
    errors.push(`Manifest name must be 1-75 characters, got ${JSON.stringify(manifest.name)}`);
  }
  if (typeof manifest.description !== 'string' || !manifest.description.trim() || [...manifest.description].length > 132) {
    errors.push(`Manifest description must be 1-132 characters, got ${JSON.stringify(manifest.description)}`);
  }
  const icons = manifest.icons ?? {};
  if (JSON.stringify(Object.keys(icons).sort()) !== JSON.stringify(EXPECTED_ICON_SIZES.map(String).sort())) {
    errors.push(`Expected icons ${JSON.stringify(EXPECTED_ICON_SIZES)}, got ${JSON.stringify(icons)}`);
  } else {
    for (const size of EXPECTED_ICON_SIZES) {
      const rel = String(icons[size]);
      const iconPath = path.resolve(resolvedOut, rel);
      const dims = isInsideDir(resolvedOut, iconPath) && fs.existsSync(iconPath) ? readPngSize(iconPath) : null;
      if (!dims || dims.width !== size || dims.height !== size) {
        errors.push(`Icon ${size} must be a ${size}x${size} PNG inside the build, got ${rel} ${JSON.stringify(dims)}`);
      }
    }
  }

  const overrides = manifest.chrome_url_overrides;
  if (!overrides || Object.keys(overrides).length !== 1 || typeof overrides.newtab !== 'string') {
    errors.push(`Expected chrome_url_overrides to contain only "newtab", got ${JSON.stringify(overrides)}`);
    return errors;
  }

  const rawNewtab = overrides.newtab.trim();
  if (!rawNewtab || rawNewtab.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(rawNewtab)) {
    errors.push(`Invalid chrome_url_overrides.newtab path: ${JSON.stringify(rawNewtab)}`);
    return errors;
  }

  const newtabPath = path.resolve(resolvedOut, rawNewtab);
  if (!isInsideDir(resolvedOut, newtabPath)) {
    errors.push(`chrome_url_overrides.newtab escapes build directory: ${rawNewtab}`);
    return errors;
  }
  if (!fs.existsSync(newtabPath) || fs.statSync(newtabPath).size === 0) {
    errors.push(`Override HTML file missing or empty: ${rawNewtab}`);
    return errors;
  }

  parseAndVerifyCsp(manifest.content_security_policy?.extension_pages, errors);

  // Third-party license notices travel with the build (MIT): one entry per runtime dependency at least
  const noticesPath = path.join(resolvedOut, 'THIRD_PARTY_NOTICES.txt');
  const notices = fs.existsSync(noticesPath) ? fs.readFileSync(noticesPath, 'utf8') : '';
  for (const dep of RUNTIME_DEPENDENCIES) {
    if (!notices.includes(`\n${dep}@`)) errors.push(`THIRD_PARTY_NOTICES.txt missing or lacks an entry for "${dep}".`);
  }

  // Verify theme-init.js file exists & is non-empty
  const themeInitPath = path.join(resolvedOut, 'theme-init.js');
  if (!fs.existsSync(themeInitPath) || fs.statSync(themeInitPath).size === 0) {
    errors.push('theme-init.js missing or empty in build output.');
  }

  // Real HTML AST inspection with parse5 (immune to comments, data-src, unquoted attrs)
  const html = fs.readFileSync(newtabPath, 'utf8');
  const doc = parseHtml(html);
  const elements = collectElements(doc);
  const scripts = elements.filter((el) => el.tagName === 'script');

  const themeScriptIndices = [];
  let firstModuleIndex = -1;
  let moduleCount = 0;

  scripts.forEach((scriptEl, idx) => {
    const inlineBody = getTextContent(scriptEl).trim();
    if (inlineBody.length > 0) {
      errors.push(`Inline <script> body detected in ${rawNewtab} (violates MV3 CSP).`);
    }

    const src = getAttr(scriptEl, 'src');
    const type = getAttr(scriptEl, 'type')?.trim().toLowerCase();
    const isModule = type === 'module';

    if (!src) {
      errors.push(`<script> element #${idx} has no src attribute.`);
      return;
    }

    const resolvedSrc = resolveLocalAsset(resolvedOut, newtabPath, src);
    if (!resolvedSrc || !fs.existsSync(resolvedSrc) || fs.statSync(resolvedSrc).size === 0) {
      errors.push(`<script src="${src}"> does not resolve to an existing non-empty file inside build output.`);
      return;
    }

    if (isModule) {
      moduleCount += 1;
      if (firstModuleIndex === -1) firstModuleIndex = idx;
    }

    if (resolvedSrc === themeInitPath) {
      themeScriptIndices.push(idx);
      if (hasAttr(scriptEl, 'async') || hasAttr(scriptEl, 'defer') || hasAttr(scriptEl, 'nomodule')) {
        errors.push(`theme-init.js <script> must not have async, defer, or nomodule.`);
      }
      if (type && type !== 'text/javascript') {
        errors.push(`theme-init.js <script> has disallowed type="${type}" (must be synchronous classic script).`);
      }
    }
  });

  if (themeScriptIndices.length !== 1) {
    errors.push(`Expected exactly 1 synchronous theme-init.js <script> tag, found ${themeScriptIndices.length}.`);
  }
  if (moduleCount === 0 || firstModuleIndex === -1) {
    errors.push(`Expected at least 1 valid <script type="module" src="..."> in ${rawNewtab}.`);
  }
  if (themeScriptIndices.length === 1 && firstModuleIndex !== -1 && themeScriptIndices[0] > firstModuleIndex) {
    errors.push('theme-init.js <script> must appear strictly BEFORE the first module script.');
  }

  // Verify every stylesheet / modulepreload / preload local <link> resolves to an existing file
  for (const linkEl of elements.filter((el) => el.tagName === 'link')) {
    const rel = (getAttr(linkEl, 'rel') ?? '').toLowerCase();
    const href = getAttr(linkEl, 'href');
    if (!href) continue;
    if (rel === 'stylesheet' || rel === 'modulepreload' || rel === 'preload') {
      const resolvedHref = resolveLocalAsset(resolvedOut, newtabPath, href);
      if (!resolvedHref || !fs.existsSync(resolvedHref) || fs.statSync(resolvedHref).size === 0) {
        errors.push(`<link rel="${rel}" href="${href}"> does not resolve to an existing non-empty file inside build output.`);
      }
    }
  }

  // Layer 3: AST scan built JS/MJS artifacts for any bookmarks write calls
  errors.push(...scanBuiltOutputForBookmarkWrites(resolvedOut));

  return errors;
}

function isDirectCliExecution(metaUrl, argv1) {
  if (!argv1) return false;
  try {
    return fs.realpathSync(fileURLToPath(metaUrl)) === fs.realpathSync(path.resolve(argv1));
  } catch {
    return false;
  }
}

/** `--dir <path>` selects a prebuilt extension directory (release workflow); defaults to the local build. */
function resolveOutDir(argv) {
  const idx = argv.indexOf('--dir');
  const rel = idx !== -1 && argv[idx + 1] ? argv[idx + 1] : '.output/chrome-mv3';
  return path.resolve(process.cwd(), rel);
}

if (isDirectCliExecution(import.meta.url, process.argv[1])) {
  const outDir = resolveOutDir(process.argv);
  const errors = verifyManifestOutput(outDir);
  if (errors.length > 0) {
    console.error(`[check:manifest] FAILED (${errors.length} issue(s)):`);
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  console.log('[check:manifest] OK — MV3 manifest, exact CSP, parse5 HTML/theme-init.js, and built AST verified.');
}

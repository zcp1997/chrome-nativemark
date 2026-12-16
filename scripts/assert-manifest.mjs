import fs from 'node:fs';
import path from 'node:path';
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

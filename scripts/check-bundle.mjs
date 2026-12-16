import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { parse as parseHtml } from 'parse5';
import ts from 'typescript';

export const DEFAULT_FCP_GZIP_LIMIT = 120_000; // 120 KB (decimal)
/** Internal early-warning line: printed as a warning, never fails the build. */
export const FCP_GZIP_WARN = 115_000;
export const DEFAULT_TOTAL_GZIP_LIMIT = 300_000; // 300 KB (decimal)

const COUNTED_EXTS = new Set(['.js', '.mjs', '.css', '.json', '.wasm']);

function isInsideDir(baseDir, targetPath) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  return resolvedTarget.startsWith(resolvedBase + path.sep);
}

function walkTrackedAssets(outDir, dir = outDir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTrackedAssets(outDir, full, out);
    } else {
      const ext = path.extname(entry.name).toLowerCase();
      if (COUNTED_EXTS.has(ext) && path.relative(outDir, full) !== 'manifest.json') {
        out.push(full);
      }
    }
  }
  return out;
}

function resolveLocalRef(outDir, baseFile, rawRef) {
  const clean = rawRef.split('?')[0].split('#')[0].trim();
  if (!clean || /^[a-z][a-z0-9+.-]*:/i.test(clean) || clean.startsWith('//')) return null;
  const candidate = clean.startsWith('/')
    ? path.resolve(outDir, clean.slice(1))
    : path.resolve(path.dirname(baseFile), clean);
  if (!isInsideDir(outDir, candidate)) return null;
  return candidate;
}

function collectElements(node, out = []) {
  if (node.tagName) out.push(node);
  if (node.childNodes) {
    for (const c of node.childNodes) collectElements(c, out);
  }
  return out;
}

function getAttr(node, name) {
  return node.attrs?.find((a) => a.name.toLowerCase() === name)?.value;
}

function extractStaticJsImports(jsPath) {
  const code = fs.readFileSync(jsPath, 'utf8');
  const sf = ts.createSourceFile(jsPath, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const specs = [];
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      specs.push(stmt.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      specs.push(stmt.moduleSpecifier.text);
    }
  }
  return specs;
}

function extractCssImports(cssPath) {
  const css = fs.readFileSync(cssPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const specs = [];
  // Matches quoted @import "...", quoted @import url("..."), and unquoted @import url(...) with optional media queries
  for (const m of css.matchAll(
    /@import\s+(?:url\(\s*(?:["']([^"']+)["']|([^)\s'"]+))\s*\)|["']([^"']+)["'])/gi,
  )) {
    const target = m[1] || m[2] || m[3];
    if (target) specs.push(target.trim());
  }
  return specs;
}

export function verifyBundleOutput(
  outDir,
  limits = { fcpGzipLimit: DEFAULT_FCP_GZIP_LIMIT, totalGzipLimit: DEFAULT_TOTAL_GZIP_LIMIT },
) {
  const resolvedOut = path.resolve(outDir);
  const errors = [];

  if (!fs.existsSync(resolvedOut)) {
    return { errors: [`Build output not found: ${resolvedOut}`], assets: [], fcpRaw: 0, fcpGzip: 0, totalRaw: 0, totalGzip: 0 };
  }

  const manifestPath = path.join(resolvedOut, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return { errors: ['manifest.json missing in build output.'], assets: [], fcpRaw: 0, fcpGzip: 0, totalRaw: 0, totalGzip: 0 };
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const newtabRel = manifest.chrome_url_overrides?.newtab;
  if (typeof newtabRel !== 'string') {
    return { errors: ['manifest.chrome_url_overrides.newtab missing.'], assets: [], fcpRaw: 0, fcpGzip: 0, totalRaw: 0, totalGzip: 0 };
  }

  const htmlPath = path.resolve(resolvedOut, newtabRel);
  if (!isInsideDir(resolvedOut, htmlPath) || !fs.existsSync(htmlPath)) {
    return { errors: [`Entry HTML missing: ${newtabRel}`], assets: [], fcpRaw: 0, fcpGzip: 0, totalRaw: 0, totalGzip: 0 };
  }

  // Parse HTML with parse5 to gather ALL FCP refs: <script src>, stylesheet, modulepreload, preload
  const doc = parseHtml(fs.readFileSync(htmlPath, 'utf8'));
  const elements = collectElements(doc);
  const fcpSet = new Set();
  const jsQueue = [];
  const cssQueue = [];

  function registerFcp(ref, sourceLabel) {
    const resolved = resolveLocalRef(resolvedOut, htmlPath, ref);
    if (!resolved) return;
    if (!fs.existsSync(resolved)) {
      errors.push(`Missing FCP asset referenced by ${sourceLabel}: "${ref}"`);
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    if (!COUNTED_EXTS.has(ext)) return;
    if (!fcpSet.has(resolved)) {
      fcpSet.add(resolved);
      if (ext === '.js' || ext === '.mjs') jsQueue.push(resolved);
      if (ext === '.css') cssQueue.push(resolved);
    }
  }

  for (const el of elements) {
    if (el.tagName === 'script') {
      const src = getAttr(el, 'src');
      if (src) registerFcp(src, '<script>');
    } else if (el.tagName === 'link') {
      const rel = (getAttr(el, 'rel') ?? '').toLowerCase();
      const href = getAttr(el, 'href');
      if (href && (rel === 'stylesheet' || rel === 'modulepreload' || rel === 'preload')) {
        registerFcp(href, `<link rel="${rel}">`);
      }
    }
  }

  while (jsQueue.length > 0) {
    const cur = jsQueue.pop();
    for (const spec of extractStaticJsImports(cur)) {
      if (!spec.startsWith('./') && !spec.startsWith('../') && !spec.startsWith('/')) continue;
      const resolved = resolveLocalRef(resolvedOut, cur, spec);
      if (!resolved || !fs.existsSync(resolved)) {
        errors.push(`Missing static JS dependency "${spec}" imported from ${path.relative(resolvedOut, cur)}`);
        continue;
      }
      if (!fcpSet.has(resolved)) {
        fcpSet.add(resolved);
        const ext = path.extname(resolved).toLowerCase();
        if (ext === '.js' || ext === '.mjs') jsQueue.push(resolved);
        if (ext === '.css') cssQueue.push(resolved);
      }
    }
  }

  while (cssQueue.length > 0) {
    const cur = cssQueue.pop();
    for (const spec of extractCssImports(cur)) {
      const resolved = resolveLocalRef(resolvedOut, cur, spec);
      if (!resolved) continue;
      if (!fs.existsSync(resolved)) {
        errors.push(`Missing CSS @import "${spec}" from ${path.relative(resolvedOut, cur)}`);
        continue;
      }
      if (!fcpSet.has(resolved)) {
        fcpSet.add(resolved);
        cssQueue.push(resolved);
      }
    }
  }

  if (fcpSet.size === 0) {
    errors.push('Zero FCP assets discovered from entry HTML.');
  }

  const allFiles = walkTrackedAssets(resolvedOut).sort();
  let totalRaw = 0;
  let totalGzip = 0;
  let fcpRaw = 0;
  let fcpGzip = 0;
  const assets = [];

  for (const file of allFiles) {
    const buf = fs.readFileSync(file);
    const gz = zlib.gzipSync(buf, { level: 9 }).length;
    const isFcp = fcpSet.has(file);
    totalRaw += buf.length;
    totalGzip += gz;
    if (isFcp) {
      fcpRaw += buf.length;
      fcpGzip += gz;
    }
    assets.push({
      relPath: path.relative(resolvedOut, file),
      isFcp,
      raw: buf.length,
      gzip: gz,
    });
  }

  if (fcpGzip > limits.fcpGzipLimit) {
    errors.push(`FCP gzip ${fcpGzip} B exceeds limit ${limits.fcpGzipLimit} B.`);
  }
  if (totalGzip > limits.totalGzipLimit) {
    errors.push(`Total bundle gzip ${totalGzip} B exceeds limit ${limits.totalGzipLimit} B.`);
  }

  return { errors, assets, fcpRaw, fcpGzip, totalRaw, totalGzip };
}

function fmt(bytes) {
  return `${bytes.toLocaleString('en-US')} B (${(bytes / 1000).toFixed(2)} KB / ${(bytes / 1024).toFixed(2)} KiB)`;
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
  const res = verifyBundleOutput(outDir);

  console.log('[check:bundle] Production unique tracked assets (JS/MJS/CSS/JSON/WASM):');
  for (const a of res.assets) {
    console.log(`  - ${a.isFcp ? '[FCP]  ' : '[ASYNC]'} ${a.relPath}: raw ${fmt(a.raw)} | gzip ${fmt(a.gzip)}`);
  }
  console.log(`[check:bundle] FCP total   : raw ${fmt(res.fcpRaw)} | gzip ${fmt(res.fcpGzip)} (limit ${DEFAULT_FCP_GZIP_LIMIT.toLocaleString('en-US')} B)`);
  console.log(`[check:bundle] Bundle total: raw ${fmt(res.totalRaw)} | gzip ${fmt(res.totalGzip)} (limit ${DEFAULT_TOTAL_GZIP_LIMIT.toLocaleString('en-US')} B)`);

  if (res.errors.length > 0) {
    console.error(`[check:bundle] FAILED (${res.errors.length} issue(s)):`);
    for (const e of res.errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  if (res.fcpGzip > FCP_GZIP_WARN) {
    const msg = `FCP gzip ${res.fcpGzip} B is above the ${FCP_GZIP_WARN.toLocaleString('en-US')} B early-warning line`;
    console.log(process.env.GITHUB_ACTIONS ? `::warning::[check:bundle] ${msg}` : `[check:bundle] WARN ${msg}`);
  }
  console.log('[check:bundle] OK — within FCP and total bundle budgets.');
}

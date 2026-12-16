import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { parse as parseHtml } from 'parse5';
import { chromium } from 'playwright-core';

// `--dir <path>` runs against a prebuilt extension directory (release workflow); defaults to the local build
const EXT_DIR = (() => {
  const idx = process.argv.indexOf('--dir');
  const rel = idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : '.output/chrome-mv3';
  return path.resolve(process.cwd(), rel);
})();
// `--smoke`: launch + cold open + appReady + zero errors only (cross-platform CI smoke, e.g. windows-latest)
const SMOKE = process.argv.includes('--smoke');

function findCachedPlaywrightChromium() {
  const cacheRoots = [
    path.join(os.homedir(), 'Library/Caches/ms-playwright'),
    path.join(os.homedir(), '.cache/ms-playwright'),
  ];

  for (const root of cacheRoots) {
    if (!fs.existsSync(root)) continue;
    const dirs = fs
      .readdirSync(root)
      .filter((d) => d.startsWith('chromium-'))
      .sort()
      .reverse();
    for (const d of dirs) {
      const candidates = [
        path.join(root, d, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        path.join(root, d, 'chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        path.join(root, d, 'chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium'),
        path.join(root, d, 'chrome-linux/chrome'),
        path.join(root, d, 'chrome-linux64/chrome'),
        path.join(root, d, 'chrome-win/chrome.exe'),
        path.join(root, d, 'chrome-win64/chrome.exe'),
      ];
      for (const c of candidates) {
        if (fs.existsSync(c)) return c;
      }
    }
  }
  return null;
}

/** Minimal RGBA PNG encoder for the favicon-plate fixtures (§ legibility plates). */
function encodePng(size, paint) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) Buffer.from(paint(x, y)).copy(raw, y * (size * 4 + 1) + 1 + x * 4);
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([Buffer.from(type, 'ascii'), data])));
    return Buffer.concat([len, Buffer.from(type, 'ascii'), data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const inDisc = (x, y, r) => (x - 15.5) ** 2 + (y - 15.5) ** 2 <= r * r;
const FAV_PNGS = {
  dark: encodePng(32, (x, y) => (inDisc(x, y, 15) && !inDisc(x, y, 6) ? [24, 23, 23, 255] : [0, 0, 0, 0])),
  light: encodePng(32, (x, y) => (x >= 6 && x < 26 && y >= 6 && y < 26 ? [255, 255, 255, 255] : [0, 0, 0, 0])),
  color: encodePng(32, (x, y) => (x >= 1 && x < 31 && y >= 1 && y < 31 ? [255, 36, 66, 255] : [0, 0, 0, 0])),
};

function findChromeExecutable() {
  if (process.env.CHROME_EXECUTABLE_PATH) {
    if (!fs.existsSync(process.env.CHROME_EXECUTABLE_PATH)) {
      throw new Error(`CHROME_EXECUTABLE_PATH does not exist: ${process.env.CHROME_EXECUTABLE_PATH}`);
    }
    return process.env.CHROME_EXECUTABLE_PATH;
  }
  const cached = findCachedPlaywrightChromium();
  if (cached) return cached;

  const pwDefault = chromium.executablePath();
  if (pwDefault && fs.existsSync(pwDefault)) return pwDefault;

  throw new Error(
    'No Chrome for Testing / Chromium binary supporting --load-extension found. Set CHROME_EXECUTABLE_PATH or run Playwright Chromium install.',
  );
}

function deriveUnpackedExtensionId(extPath) {
  let realPath = fs.realpathSync(extPath);
  let inputBytes;
  if (process.platform === 'win32') {
    if (/^[a-z]:/.test(realPath)) {
      realPath = realPath[0].toUpperCase() + realPath.slice(1);
    }
    inputBytes = Buffer.from(realPath, 'utf16le');
  } else {
    inputBytes = Buffer.from(realPath, 'utf8');
  }
  const hash = crypto.createHash('sha256').update(inputBytes).digest();
  let id = '';
  for (let i = 0; i < 16; i++) {
    const byte = hash[i];
    id += String.fromCharCode(97 + ((byte >> 4) & 0x0f));
    id += String.fromCharCode(97 + (byte & 0x0f));
  }
  return id;
}

function findMainModuleSrc(outDir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
  const html = fs.readFileSync(path.join(outDir, manifest.chrome_url_overrides.newtab), 'utf8');
  const doc = parseHtml(html);

  let found = null;
  function walk(node) {
    if (found) return;
    if (node.tagName === 'script') {
      const type = node.attrs?.find((a) => a.name.toLowerCase() === 'type')?.value?.toLowerCase();
      const src = node.attrs?.find((a) => a.name.toLowerCase() === 'src')?.value;
      if (type === 'module' && src) {
        found = src;
        return;
      }
    }
    if (node.childNodes) {
      for (const c of node.childNodes) walk(c);
    }
  }
  walk(doc);
  if (!found) throw new Error('Could not locate main module script in built newtab.html');
  return found.startsWith('/') ? found.slice(1) : found;
}

function assert(cond, msg) {
  if (!cond) throw new Error(`[test:e2e] ASSERTION FAILED: ${msg}`);
}

async function selectThemeFromDropdown(page, label) {
  if (await page.locator('#themeMenu').isHidden()) {
    await page.locator('#themeBtn').click();
  }
  await page.waitForSelector('#themeMenu:not([hidden])', { timeout: 3000 });
  await page.locator('#themeMenu .theme-opt-btn', { hasText: label }).click();
}

async function main() {
  assert(
    fs.existsSync(path.join(EXT_DIR, 'manifest.json')),
    `${EXT_DIR}/manifest.json missing. Run pnpm build first (or pass --dir).`,
  );

  const executablePath = findChromeExecutable();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bn-e2e-'));
  const extId = deriveUnpackedExtensionId(EXT_DIR);
  const extNewtabUrl = `chrome-extension://${extId}/newtab.html`;
  const mainModuleRel = findMainModuleSrc(EXT_DIR);
  const mainModuleUrl = `chrome-extension://${extId}/${mainModuleRel}`;

  const externalRequests = [];
  const cspViolations = [];
  const pageErrors = [];
  const consoleErrors = [];

  const localHits = [];
  const localServer = http.createServer((req, res) => {
    localHits.push({ url: req.url, referer: req.headers.referer ?? null });
    const favMatch = /^\/fav-(dark|light|color)(\.png)?$/.exec(req.url ?? '');
    if (favMatch) {
      if (favMatch[2]) {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(FAV_PNGS[favMatch[1]]);
      } else {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><link rel="icon" type="image/png" href="/fav-${favMatch[1]}.png"><title>Fav</title>ok`);
      }
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>Local Target</title><body>OK</body>');
  });
  await new Promise((resolve) => localServer.listen(0, '127.0.0.1', resolve));
  const localPort = localServer.address().port;
  const localOrigin = `http://127.0.0.1:${localPort}`;

  let context = null;
  try {
    context = await chromium.launchPersistentContext(userDataDir, {
      executablePath,
      headless: true,
      ignoreDefaultArgs: ['--disable-extensions'],
      args: [
        '--headless=new',
        `--disable-extensions-except=${EXT_DIR}`,
        `--load-extension=${EXT_DIR}`,
        '--no-first-run',
        '--no-default-browser-check',
      ],
    });

    const browserVersion = context.browser()?.version() ?? 'unknown';
    const majorMatch = browserVersion.match(/^(\d+)\./);
    assert(majorMatch && Number(majorMatch[1]) >= 134, `Expected Chromium >= 134, got ${browserVersion}`);

    // Context-level network guard with strictly scoped probe & user-clicked nav phases
    let probePhaseActive = false;
    let probeObserved = false;
    let allowUserClickedLocalNav = false;
    context.on('request', (req) => {
      const url = req.url();
      if (probePhaseActive && url === 'http://probe.invalid/') {
        probeObserved = true;
        return;
      }
      if (
        allowUserClickedLocalNav &&
        url.startsWith(`${localOrigin}/`)
      ) {
        return;
      }
      if (/^https?:\/\//i.test(url)) {
        externalRequests.push(url);
      }
    });

    probePhaseActive = true;
    const probePage = await context.newPage();
    await probePage.route('http://probe.invalid/', (route) => route.abort());
    await probePage.goto('http://probe.invalid/').catch(() => {});
    await probePage.close();
    probePhaseActive = false;
    assert(probeObserved, 'Network monitor self-probe failed to observe test request.');

    // Cross-navigation CSP violation collector
    await context.exposeFunction('__recordCspViolation', (detail) => {
      cspViolations.push(detail);
    });
    await context.addInitScript(() => {
      window.addEventListener('securitypolicyviolation', (ev) => {
        window.__recordCspViolation?.(`${ev.violatedDirective}:${ev.blockedURI}`);
      });
    });

    // Context-level error collectors: every extension page (new tabs opened by the test included),
    // not just the first page. Third-party / chrome:// pages opened as navigation targets are excluded.
    const isExtensionPage = (p) => {
      const u = p.url();
      return u.startsWith('chrome-extension://') || u.startsWith('chrome://newtab');
    };
    const attachErrorCollectors = (p) => {
      p.on('pageerror', (err) => {
        if (isExtensionPage(p)) pageErrors.push(`${p.url()}: ${err.message}`);
      });
      p.on('console', (msg) => {
        if (msg.type() === 'error' && isExtensionPage(p)) consoleErrors.push(`${p.url()}: ${msg.text()}`);
      });
    };
    context.on('page', attachErrorCollectors);
    context.pages().forEach(attachErrorCollectors);
    const page = context.pages()[0] ?? (await context.newPage());

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: 'light' });

    // B4: Real CDP breakpoint at line 0 of built main module JS
    const cdp = await context.newCDPSession(page);
    await cdp.send('Debugger.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Debugger.setBreakpointByUrl', {
      url: mainModuleUrl,
      lineNumber: 0,
      columnNumber: 0,
    });

    const preMainSnapshots = [];
    cdp.on('Debugger.paused', async () => {
      try {
        const evalRes = await cdp.send('Runtime.evaluate', {
          expression:
            'JSON.stringify({ themeInit: document.documentElement.dataset.themeInit ?? null, tone: document.documentElement.dataset.tone ?? null, rootChildCount: document.getElementById("root")?.childElementCount ?? 0 })',
          returnByValue: true,
        });
        if (evalRes.result?.value) {
          preMainSnapshots.push(JSON.parse(evalRes.result.value));
        }
      } finally {
        await cdp.send('Debugger.resume').catch(() => {});
      }
    });

    // 1. Cold open via real chrome://newtab/ override
    await page.goto('chrome://newtab/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.documentElement.dataset.appReady === '1', undefined, {
      timeout: 10000,
    });

    if (SMOKE) {
      await page.waitForTimeout(500);
      assert(externalRequests.length === 0, `Smoke: external requests: ${externalRequests.join(', ')}`);
      assert(cspViolations.length === 0, `Smoke: CSP violations: ${cspViolations.join('; ')}`);
      assert(pageErrors.length === 0, `Smoke: page errors: ${pageErrors.join('; ')}`);
      assert(consoleErrors.length === 0, `Smoke: console errors: ${consoleErrors.join('; ')}`);
      console.log(`[test:e2e] SMOKE OK — Chromium ${browserVersion} on ${process.platform}: extension loaded, new tab ready, 0 errors.`);
      return;
    }

    assert(preMainSnapshots.length >= 1, 'CDP breakpoint at main module line 0 did not trigger on cold open.');
    assert(
      preMainSnapshots[0].themeInit === '1' &&
        preMainSnapshots[0].tone === 'light' &&
        preMainSnapshots[0].rootChildCount === 0,
      `Cold open theme-init failed: ${JSON.stringify(preMainSnapshots[0])}`,
    );

    // Check first focusable element inside page is #trigger
    const firstFocusableId = await page.evaluate(() => {
      const list = document.querySelectorAll('button, a[href], input, [tabindex]:not([tabindex="-1"])');
      return list[0]?.id ?? '';
    });
    assert(firstFocusableId === 'trigger', `Expected first focusable element to be #trigger, got ${firstFocusableId}`);
    // ...and a real first Tab lands there too (the sidebar's active-row scroll-in must not move Chrome's
    // sequential focus navigation starting point into the sidebar)
    {
      const tabPage = await context.newPage();
      await tabPage.goto('chrome://newtab/', { waitUntil: 'domcontentloaded' });
      await tabPage.waitForFunction(() => document.documentElement.dataset.appReady === '1', undefined, { timeout: 10000 });
      await tabPage.waitForSelector('#sidebar .tree-row.active', { timeout: 5000 });
      await tabPage.waitForTimeout(300);
      await tabPage.keyboard.press('Tab');
      const firstTabId = await tabPage.evaluate(() => document.activeElement?.id ?? '');
      assert(firstTabId === 'trigger', `Expected the first Tab to focus #trigger, got '${firstTabId}'`);
      await tabPage.close();
    }

    // 2. Switch to dark mode via Theme Dropdown -> verify storage + cache
    await selectThemeFromDropdown(page, '深色');
    await page.waitForFunction(() => window.localStorage.getItem('bn_theme_cache') === 'dark', undefined, {
      timeout: 5000,
    });
    const storedTheme = await page.evaluate(async () => (await chrome.storage.local.get('theme')).theme);
    assert(storedTheme === 'dark', `Expected chrome.storage.local.theme === "dark", got ${storedTheme}`);

    // 3. B1 + B4: Delayed hydration under opposite OS color scheme -> zero light flash
    await page.addInitScript(() => {
      window.__toneHistory = [];
      const record = () => {
        const t = document.documentElement?.dataset.tone;
        if (t && window.__toneHistory[window.__toneHistory.length - 1] !== t) {
          window.__toneHistory.push(t);
        }
      };
      const mo = new window.MutationObserver(record);
      mo.observe(document, { subtree: true, attributes: true, attributeFilter: ['data-tone'] });

      if (window.chrome?.storage?.local?.get) {
        const origGet = window.chrome.storage.local.get.bind(window.chrome.storage.local);
        window.chrome.storage.local.get = (...args) =>
          new Promise((resolve, reject) => {
            setTimeout(() => Promise.resolve(origGet(...args)).then(resolve, reject), 350);
          });
      }
    });

    const beforeDarkReloadCount = preMainSnapshots.length;
    await page.goto(extNewtabUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.documentElement.dataset.appReady === '1', undefined, {
      timeout: 10000,
    });
    await page.waitForTimeout(450);

    assert(preMainSnapshots.length > beforeDarkReloadCount, 'CDP breakpoint did not fire on dark reload.');
    const darkPreMain = preMainSnapshots[preMainSnapshots.length - 1];
    assert(
      darkPreMain.themeInit === '1' && darkPreMain.tone === 'dark' && darkPreMain.rootChildCount === 0,
      `Dark reload theme-init failed: ${JSON.stringify(darkPreMain)}`,
    );
    const antiFouc = await page.evaluate(() => ({
      toneHistory: window.__toneHistory,
      tone: document.documentElement.dataset.tone,
      bg: window.getComputedStyle(document.documentElement).backgroundColor,
    }));
    assert(
      !antiFouc.toneHistory.includes('light') && antiFouc.tone === 'dark' && antiFouc.bg === 'rgb(20, 20, 19)',
      `B1 Anti-FOUC failed: ${JSON.stringify(antiFouc)}`,
    );

    await cdp.send('Debugger.disable');

    // 3b. R2-B1: Failed save during delayed init + FULL RELOAD preserves confirmed dark cache with zero light flash frames
    const r2b1Page = await context.newPage();
    await r2b1Page.emulateMedia({ colorScheme: 'light' });
    await r2b1Page.addInitScript(() => {
      window.__r2b1ToneHistory = [];
      const mo = new window.MutationObserver(() => {
        const t = document.documentElement?.dataset.tone;
        if (t && window.__r2b1ToneHistory[window.__r2b1ToneHistory.length - 1] !== t) {
          window.__r2b1ToneHistory.push(t);
        }
      });
      mo.observe(document, { subtree: true, attributes: true, attributeFilter: ['data-tone'] });

      if (window.chrome?.storage?.local) {
        const origGet = window.chrome.storage.local.get.bind(window.chrome.storage.local);
        window.chrome.storage.local.get = (...args) =>
          new Promise((resolve, reject) => {
            setTimeout(() => Promise.resolve(origGet(...args)).then(resolve, reject), 350);
          });
        window.chrome.storage.local.set = () => Promise.reject(new Error('Injected write failure'));
      }
    });
    await r2b1Page.goto(extNewtabUrl, { waitUntil: 'domcontentloaded' });
    await r2b1Page.waitForFunction(() => document.documentElement.dataset.appReady === '1', undefined, {
      timeout: 10000,
    });
    await selectThemeFromDropdown(r2b1Page, '浅色');
    await r2b1Page.waitForTimeout(450);
    const cacheAfterFailedSave = await r2b1Page.evaluate(() => window.localStorage.getItem('bn_theme_cache'));
    assert(cacheAfterFailedSave === 'dark', `R2-B1 cache polluted to ${cacheAfterFailedSave}`);
    // Real reload after failed save -> must stay dark from frame 0 through delayed authoritative read!
    await r2b1Page.reload({ waitUntil: 'domcontentloaded' });
    await r2b1Page.waitForFunction(() => document.documentElement.dataset.appReady === '1', undefined, {
      timeout: 10000,
    });
    await r2b1Page.waitForTimeout(450);
    const r2b1ReloadAudit = await r2b1Page.evaluate(() => ({
      toneHistory: window.__r2b1ToneHistory,
      tone: document.documentElement.dataset.tone,
      bg: window.getComputedStyle(document.documentElement).backgroundColor,
    }));
    assert(
      !r2b1ReloadAudit.toneHistory.includes('light') &&
        r2b1ReloadAudit.tone === 'dark' &&
        r2b1ReloadAudit.bg === 'rgb(20, 20, 19)',
      `R2-B1 reload flashed light: ${JSON.stringify(r2b1ReloadAudit)}`,
    );
    await r2b1Page.close();

    // 4. M2 + M3: Seed realistic bookmark hierarchy (local HTTP, allowlisted chrome://flags & extensions, blocked script, untitled chrome://version (not allowlisted), nested folder + 336-char empty folder)
    const seeded = await page.evaluate(async (origin) => {
      const tree = await chrome.bookmarks.getTree();
      const roots = tree[0]?.children ?? [];
      const bar = roots.find((n) => n.folderType === 'bookmarks-bar') ?? roots[0];
      if (!bar) throw new Error('No bookmark bar root found');

      const bHttp = await chrome.bookmarks.create({
        parentId: bar.id,
        title: 'M3 Smoke HTTP',
        url: `${origin}/home`,
      });
      const bHttpSafe = await chrome.bookmarks.create({
        parentId: bar.id,
        title: 'M3 Safe HTTP',
        url: `${origin}/safe`,
      });
      const bHttpChange = await chrome.bookmarks.create({
        parentId: bar.id,
        title: 'M3 Old URL',
        url: `${origin}/old`,
      });
      const bFlags = await chrome.bookmarks.create({
        parentId: bar.id,
        title: 'M3 Allowlisted Flags',
        url: 'chrome://flags/',
      });
      const bExt = await chrome.bookmarks.create({
        parentId: bar.id,
        title: 'M3 Allowlisted Extensions',
        url: 'chrome://extensions/',
      });
      const bScript = await chrome.bookmarks.create({
        parentId: bar.id,
        title: 'M3 Blocked Script',
        url: 'javascript:void(0)',
      });
      const bBlockedUntitled = await chrome.bookmarks.create({
        parentId: bar.id,
        title: '',
        url: 'chrome://version/',
      });
      const parentFolder = await chrome.bookmarks.create({
        parentId: bar.id,
        title: 'M3 Parent Folder',
      });
      const childFolder = await chrome.bookmarks.create({
        parentId: parentFolder.id,
        title: 'M3 Nested Child',
      });
      const leafLink = await chrome.bookmarks.create({
        parentId: childFolder.id,
        title: 'Nested Leaf Link',
        url: `${origin}/nested`,
      });
      const longFolder = await chrome.bookmarks.create({
        parentId: bar.id,
        title: 'LongContinuousFolderName'.repeat(14),
      });

      return {
        barId: bar.id,
        bHttpId: bHttp.id,
        bHttpSafeId: bHttpSafe.id,
        bHttpChangeId: bHttpChange.id,
        bFlagsId: bFlags.id,
        bExtId: bExt.id,
        bScriptId: bScript.id,
        bBlockedUntitledId: bBlockedUntitled.id,
        parentFolderId: parentFolder.id,
        childFolderId: childFolder.id,
        leafLinkId: leafLink.id,
        longFolderId: longFolder.id,
      };
    }, localOrigin);

    await page.waitForSelector(`[data-bookmark-id="${seeded.bHttpId}"]`, { timeout: 5000 });
    await page.waitForSelector(`[data-bookmark-id="${seeded.bFlagsId}"]`, { timeout: 5000 });
    await page.waitForSelector(`[data-bookmark-id="${seeded.bExtId}"]`, { timeout: 5000 });

    // S3: Verify data-app-ready === '1' is set ONLY AFTER h1 & initial tiles are already committed in DOM!
    const s3Page = await context.newPage();
    await s3Page.addInitScript(() => {
      window.__appReadySnap = null;
      const mo = new window.MutationObserver(() => {
        if (!window.__appReadySnap && document.documentElement.dataset.appReady === '1') {
          window.__appReadySnap = {
            h1Text: document.querySelector('h1')?.textContent?.trim() ?? null,
            tileCount: document.querySelectorAll('.tile').length,
          };
        }
      });
      mo.observe(document, { subtree: true, attributes: true, attributeFilter: ['data-app-ready'] });
    });
    await s3Page.goto(extNewtabUrl, { waitUntil: 'domcontentloaded' });
    await s3Page.waitForFunction(() => document.documentElement.dataset.appReady === '1', undefined, {
      timeout: 10000,
    });
    const s3Snap = await s3Page.evaluate(() => window.__appReadySnap);
    assert(
      Boolean(s3Snap && s3Snap.h1Text && s3Snap.tileCount > 0),
      `S3 appReady fired before UI committed: ${JSON.stringify(s3Snap)}`,
    );
    await s3Page.close();

    // B2.1: Subscription-failure page recovers via pageshow authoritative reconcile
    const subFailPage = await context.newPage();
    await subFailPage.addInitScript(() => {
      if (window.chrome?.bookmarks?.onCreated) {
        window.chrome.bookmarks.onCreated.addListener = () => {
          throw new Error('Injected subscription failure');
        };
      }
    });
    await subFailPage.goto(extNewtabUrl, { waitUntil: 'domcontentloaded' });
    await subFailPage.waitForFunction(() => document.documentElement.dataset.appReady === '1', undefined, {
      timeout: 10000,
    });
    await subFailPage.waitForSelector('.banner.is-warn', { timeout: 5000 });
    const tempMissedId = await page.evaluate(
      async ({ barId, origin }) => {
        const n = await chrome.bookmarks.create({
          parentId: barId,
          title: 'Recovered On Pageshow',
          url: `${origin}/pageshow`,
        });
        return n.id;
      },
      { barId: seeded.barId, origin: localOrigin },
    );
    await subFailPage.evaluate(() => {
      window.dispatchEvent(new window.Event('pageshow'));
    });
    await subFailPage.waitForSelector(`[data-bookmark-id="${tempMissedId}"]`, { timeout: 5000 });
    await subFailPage.close();
    await page.evaluate(async (id) => {
      await chrome.bookmarks.remove(id);
    }, tempMissedId);

    // First read failed (no snapshot): search must say the read failed, not "no bookmarks" / "pinyin loading"
    const readFailPage = await context.newPage();
    await readFailPage.addInitScript(() => {
      if (window.chrome?.bookmarks) {
        window.chrome.bookmarks.getTree = () => Promise.reject(new Error('Injected first-read failure'));
      }
    });
    await readFailPage.goto(extNewtabUrl, { waitUntil: 'domcontentloaded' });
    await readFailPage.waitForSelector('.retry-btn', { timeout: 10000 });
    await readFailPage.click('#trigger');
    await readFailPage.waitForSelector('#searchDlg[open]', { timeout: 3000 });
    await readFailPage.fill('#q', 'abc');
    await readFailPage.keyboard.press('Enter');
    const readFailAudit = await readFailPage.evaluate(() => ({
      empty: document.querySelector('.cmd-empty')?.textContent ?? '',
      status: document.getElementById('cmdStatus')?.textContent ?? '',
      expanded: document.getElementById('q')?.getAttribute('aria-expanded'),
    }));
    assert(
      readFailAudit.empty.includes('读取书签失败') &&
        readFailAudit.status === '读取书签失败' &&
        readFailAudit.expanded === 'false',
      `First-read failure inside search: ${JSON.stringify(readFailAudit)}`,
    );
    await readFailPage.close();

    // Verify native /_favicon/ image loaded locally on HTTP card, monogram on non-HTTP, target="_blank" on HTTP card
    await page.waitForFunction(
      (id) => {
        const img = document.querySelector(`[data-bookmark-id="${id}"] .fav img`);
        return Boolean(img && img.complete && img.naturalWidth > 0);
      },
      seeded.bHttpId,
      { timeout: 5000 },
    );

    const cardAudit = await page.evaluate(
      ({ bHttpId, bFlagsId, bScriptId }) => {
        const c1 = document.querySelector(`[data-bookmark-id="${bHttpId}"]`);
        const c2 = document.querySelector(`[data-bookmark-id="${bFlagsId}"]`);
        const c3 = document.querySelector(`[data-bookmark-id="${bScriptId}"]`);
        const c1Img = c1?.querySelector('.fav img');
        return {
          c1Tag: c1?.tagName,
          c1Href: c1?.getAttribute('href'),
          c1Target: c1?.getAttribute('target'),
          c1Rel: c1?.getAttribute('rel'),
          c1Height: Math.round(c1?.getBoundingClientRect().height ?? 0),
          c1FavSrc: c1Img?.getAttribute('src') ?? '',
          c1HasCopyBtn: Boolean(c1?.parentElement?.querySelector('.copy-btn')),
          c2Tag: c2?.tagName,
          c2HasMonogram: Boolean(c2?.querySelector('.fav.is-monogram')),
          c2HasImg: Boolean(c2?.querySelector('.fav img')),
          c3Tag: c3?.tagName,
          c3Href: c3?.getAttribute('href'),
          c3Disabled: c3?.getAttribute('aria-disabled'),
          c3HasCopyBtn: Boolean(c3?.parentElement?.querySelector('.copy-btn')),
        };
      },
      seeded,
    );

    assert(
      cardAudit.c1Tag === 'A' &&
        cardAudit.c1Href === `${localOrigin}/home` &&
        cardAudit.c1Target === '_blank' &&
        cardAudit.c1Rel?.includes('noopener') &&
        cardAudit.c1Rel?.includes('noreferrer'),
      `HTTP card must open in new tab cleanly: ${JSON.stringify(cardAudit)}`,
    );
    assert(cardAudit.c1Height === 70, `Expected 70px grid card height, got ${cardAudit.c1Height}`);
    assert(
      cardAudit.c1FavSrc.startsWith(`chrome-extension://${extId}/_favicon/`),
      `Expected local /_favicon/ URL, got ${cardAudit.c1FavSrc}`,
    );
    assert(cardAudit.c1HasCopyBtn === true, 'HTTP card missing hover copy button');
    assert(cardAudit.c2Tag === 'BUTTON' && cardAudit.c2HasMonogram && !cardAudit.c2HasImg, `Unexpected internal card: ${JSON.stringify(cardAudit)}`);
    assert(
      cardAudit.c3Tag === 'DIV' && cardAudit.c3Href === null && cardAudit.c3Disabled === 'true' && !cardAudit.c3HasCopyBtn,
      `Unexpected blocked card: ${JSON.stringify(cardAudit)}`,
    );

    // 5. Live bookmark update + EXACT copy success toast AND forced clipboard rejection error toast (no false positive!)
    await page.evaluate(async (id) => {
      await chrome.bookmarks.update(id, { title: 'M3 Smoke HTTP Renamed' });
    }, seeded.bHttpId);
    await page.waitForFunction(
      (id) =>
        document
          .querySelector(`[data-bookmark-id="${id}"] .card-title`)
          ?.textContent?.trim() === 'M3 Smoke HTTP Renamed',
      seeded.bHttpId,
      { timeout: 5000 },
    );

    const httpWrap = page.locator('.card-wrap', { has: page.locator(`[data-bookmark-id="${seeded.bHttpId}"]`) });
    await page.evaluate(() => {
      window.__copiedTexts = [];
      window.__origWriteText = window.navigator.clipboard.writeText.bind(window.navigator.clipboard);
      window.navigator.clipboard.writeText = async (text) => {
        window.__copiedTexts.push(text);
        return window.__origWriteText(text);
      };
    });
    await httpWrap.hover();
    await httpWrap.locator('.copy-btn').click();
    await page.waitForFunction(
      (host) => {
        const el = document.getElementById('toast');
        return Boolean(el && el.classList.contains('show') && el.textContent?.includes(`已复制 ${host}`));
      },
      `127.0.0.1:${localPort}`,
      { timeout: 3000 },
    );
    const copiedTexts = await page.evaluate(() => window.__copiedTexts);
    assert(
      copiedTexts.length === 1 && copiedTexts[0] === `${localOrigin}/home`,
      `Expected exact copied URL "${localOrigin}/home", got ${JSON.stringify(copiedTexts)}`,
    );

    // Inject clipboard rejection and confirm exact error toast (prevents silent false positives)
    await page.evaluate(() => {
      window.navigator.clipboard.writeText = () => Promise.reject(new Error('Forced clipboard denial'));
    });
    await httpWrap.locator('.copy-btn').click();
    await page.waitForFunction(
      () => {
        const el = document.getElementById('toast');
        return Boolean(el && el.classList.contains('show') && el.textContent?.includes('剪贴板权限被拒绝'));
      },
      undefined,
      { timeout: 3000 },
    );
    await page.evaluate(() => {
      window.navigator.clipboard.writeText = window.__origWriteText;
    });

    // S9: Verify Favicon img error degrades cleanly to .fav.is-monogram without recursion
    await page.evaluate((id) => {
      const img = document.querySelector(`[data-bookmark-id="${id}"] .fav img`);
      img?.dispatchEvent(new window.Event('error'));
    }, seeded.bHttpSafeId);
    await page.waitForSelector(`[data-bookmark-id="${seeded.bHttpSafeId}"] .fav.is-monogram`, {
      timeout: 3000,
    });

    // 5b. Verify 46px compact list switch persists across a REAL page.reload()
    await page.locator('#viewList').click();
    const listHeight = await page.evaluate(
      (id) => Math.round(document.querySelector(`[data-bookmark-id="${id}"]`)?.getBoundingClientRect().height ?? 0),
      seeded.bHttpId,
    );
    assert(listHeight === 46, `Expected 46px list row height, got ${listHeight}`);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () =>
        document.documentElement.dataset.appReady === '1' &&
        document.getElementById('main')?.classList.contains('list-mode'),
      undefined,
      { timeout: 10000 },
    );
    await page.waitForSelector(`[data-bookmark-id="${seeded.bHttpId}"]`, { timeout: 5000 });
    const listHeightAfterReload = await page.evaluate(
      (id) => Math.round(document.querySelector(`[data-bookmark-id="${id}"]`)?.getBoundingClientRect().height ?? 0),
      seeded.bHttpId,
    );
    assert(listHeightAfterReload === 46, `Expected 46px list row height after reload, got ${listHeightAfterReload}`);
    await page.locator('#viewGrid').click();

    // 6. B4 & S5: 720px half-screen (>= 2 cols, S5 untitled+disabled badge clear of hover copy-btn, ultra-long empty folder zero #scrollArea overflow) + real 200% zoom toolbar bounds!
    await page.setViewportSize({ width: 720, height: 850 });
    await page.waitForTimeout(100);
    const settingsWrap = page.locator('.card-wrap', {
      has: page.locator(`[data-bookmark-id="${seeded.bBlockedUntitledId}"]`),
    });
    await settingsWrap.hover();
    await page.waitForTimeout(60);
    const halfScreenAudit = await page.evaluate((settingsId) => {
      const grid = document.querySelector('.grid');
      const cols = grid ? window.getComputedStyle(grid).gridTemplateColumns.split(' ').length : 0;
      const scrollArea = document.getElementById('scrollArea');
      const tile = document.querySelector(`[data-bookmark-id="${settingsId}"]`);
      const warnBadge = tile?.querySelector('.badge.warn');
      const copyBtn = tile?.parentElement?.querySelector('.copy-btn');
      return {
        cols,
        docOverflow: document.documentElement.scrollWidth > window.innerWidth,
        scrollAreaOverflow: Boolean(scrollArea && scrollArea.scrollWidth > scrollArea.clientWidth),
        hasBadge: Boolean(warnBadge),
        hasCopy: Boolean(copyBtn),
        badgeRight: warnBadge?.getBoundingClientRect().right ?? NaN,
        copyLeft: copyBtn?.getBoundingClientRect().left ?? NaN,
      };
    }, seeded.bBlockedUntitledId);
    assert(halfScreenAudit.cols >= 2, `Expected >= 2 columns at 720px, got ${JSON.stringify(halfScreenAudit)}`);
    assert(!halfScreenAudit.docOverflow && !halfScreenAudit.scrollAreaOverflow, `720px overflow: ${JSON.stringify(halfScreenAudit)}`);
    assert(
      halfScreenAudit.hasBadge &&
        halfScreenAudit.hasCopy &&
        halfScreenAudit.badgeRight <= halfScreenAudit.copyLeft + 1,
      `S5 badge overlaps hover copy-btn at 720px: ${JSON.stringify(halfScreenAudit)}`,
    );

    // B4.2: Enter 336-char empty folder at 720px -> confirm target empty state rendered AND zero #scrollArea horizontal overflow!
    await page.locator('.sec-link', { hasText: 'LongContinuousFolderName' }).click();
    await page.waitForFunction(
      () =>
        document.querySelector('h1')?.textContent?.includes('LongContinuousFolderName') &&
        document.querySelector('.empty-title')?.textContent?.includes('暂无书签'),
      undefined,
      { timeout: 5000 },
    );
    const longEmptyAudit = await page.evaluate(() => {
      const sa = document.getElementById('scrollArea');
      return {
        docScrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        saScrollW: sa?.scrollWidth ?? 0,
        saClientW: sa?.clientWidth ?? 0,
      };
    });
    assert(
      longEmptyAudit.docScrollW <= longEmptyAudit.innerW && longEmptyAudit.saScrollW <= longEmptyAudit.saClientW,
      `B4.2 Ultra-long empty folder caused horizontal scroll: ${JSON.stringify(longEmptyAudit)}`,
    );
    // Return to bookmarks bar
    await page.locator('#sidebar .folder-btn').first().click();
    await page.waitForSelector(`[data-bookmark-id="${seeded.bHttpId}"]`, { timeout: 5000 });

    // B4.1 + R2-B4: Real browser 200% zoom at BOTH 1024x850 AND 720x850 half-screen -> toolbar MUST NOT clip, #themeBtn inside viewport!
    await page.evaluate(async () => {
      const cur = await chrome.tabs.getCurrent();
      await chrome.tabs.setZoom(cur.id, 2);
    });
    for (const width of [1024, 720]) {
      await page.setViewportSize({ width, height: 850 });
      await page.waitForTimeout(150);
      const zoomAudit = await page.evaluate(async () => {
        const cur = await chrome.tabs.getCurrent();
        const zoom = await chrome.tabs.getZoom(cur.id);
        const toolbar = document.querySelector('.toolbar');
        const themeBtn = document.getElementById('themeBtn');
        const toggleSide = document.getElementById('toggleSide');
        return {
          zoom,
          innerWidth: window.innerWidth,
          toolbarClientW: toolbar?.clientWidth ?? 0,
          toolbarScrollW: toolbar?.scrollWidth ?? 0,
          themeRight: themeBtn?.getBoundingClientRect().right ?? 9999,
          toggleLeft: toggleSide?.getBoundingClientRect().left ?? -1,
        };
      });
      assert(
        zoomAudit.zoom === 2 &&
          zoomAudit.toolbarScrollW <= zoomAudit.toolbarClientW + 1 &&
          zoomAudit.themeRight <= zoomAudit.innerWidth + 1 &&
          zoomAudit.toggleLeft >= 0,
        `B4.1/R2-B4 ${width}px @ 200% zoom toolbar clipping detected: ${JSON.stringify(zoomAudit)}`,
      );
    }
    await page.evaluate(async () => {
      const cur = await chrome.tabs.getCurrent();
      await chrome.tabs.setZoom(cur.id, 1);
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(100);

    // 7. B3: Sidebar collapse via `[` AND cross-tab chrome.storage.local collapse both set inert & restore focus to #toggleSide
    await page.locator('#sidebar .folder-btn').first().focus();
    await page.keyboard.press('[');
    const sideCollapseAudit = await page.evaluate(() => ({
      inert: document.getElementById('sidebar')?.inert,
      activeId: document.activeElement?.id,
    }));
    assert(sideCollapseAudit.inert === true && sideCollapseAudit.activeId === 'toggleSide', `Local sidebar collapse failed: ${JSON.stringify(sideCollapseAudit)}`);
    await page.keyboard.press('[');

    // Cross-tab storage sync collapse while focus is inside #sidebar
    await page.locator('#sidebar .folder-btn').first().focus();
    await page.evaluate(async () => {
      await chrome.storage.local.set({ sidebarCollapsed: true });
    });
    await page.waitForFunction(() => document.getElementById('sidebar')?.inert === true, undefined, { timeout: 3000 });
    const crossTabCollapseAudit = await page.evaluate(() => ({
      inert: document.getElementById('sidebar')?.inert,
      activeId: document.activeElement?.id,
    }));
    assert(
      crossTabCollapseAudit.inert === true && crossTabCollapseAudit.activeId === 'toggleSide',
      `B3 cross-tab sidebar collapse lost focus: ${JSON.stringify(crossTabCollapseAudit)}`,
    );
    await page.evaluate(async () => {
      await chrome.storage.local.set({ sidebarCollapsed: false });
    });
    await page.waitForFunction(() => document.getElementById('sidebar')?.inert === false, undefined, { timeout: 3000 });

    // 8. Verify Help dialog via `?` and Esc close
    await page.locator('#toggleSide').focus();
    await page.keyboard.press('?');
    assert(await page.evaluate(() => document.getElementById('helpDlg')?.open === true), 'Pressing ? did not open #helpDlg');
    await page.keyboard.press('Escape');
    assert(await page.evaluate(() => document.getElementById('helpDlg')?.open === false), 'Pressing Esc did not close #helpDlg');

    // 9. Real HTTP & allowlisted chrome:// v1.2 foreground/background new-tab matrix + noreferrer verification
    // 9a. HTTP left-click -> NEW foreground tab + no opener + empty Referer
    const httpLeftBefore = await page.evaluate(async () => {
      const cur = await chrome.tabs.getCurrent();
      const tabs = await chrome.tabs.query({ windowId: cur.windowId });
      return { winId: cur.windowId, tabIds: tabs.map((t) => t.id) };
    });
    localHits.length = 0;
    allowUserClickedLocalNav = true;
    await page.locator(`[data-bookmark-id="${seeded.bHttpId}"]`).click();
    let httpFgPage = null;
    for (let i = 0; i < 40; i++) {
      httpFgPage = context.pages().find((p) => p.url() === `${localOrigin}/home`);
      if (httpFgPage) break;
      await page.waitForTimeout(100);
    }
    assert(Boolean(httpFgPage), 'HTTP left-click did not open new tab');
    const httpLeftState = await page.evaluate(async (winId) => {
      const tabs = await chrome.tabs.query({ windowId: winId });
      return tabs.map((t) => ({ id: t.id, active: t.active }));
    }, httpLeftBefore.winId);
    const httpAdded = httpLeftState.filter((t) => !httpLeftBefore.tabIds.includes(t.id));
    const openerCheck = await httpFgPage.evaluate(() => ({
      hasOpener: window.opener !== null,
      referrer: document.referrer,
    }));
    const homeHits = localHits.filter((h) => h.url === '/home');
    assert(
      httpAdded.length === 1 &&
        httpAdded[0].active === true &&
        page.url() === extNewtabUrl &&
        !openerCheck.hasOpener &&
        openerCheck.referrer === '' &&
        homeHits.length >= 1 &&
        homeHits.every((h) => h.referer === null),
      `HTTP foreground/noreferrer failed: ${JSON.stringify({ httpAdded, openerCheck, localHits })}`,
    );
    await httpFgPage.close();
    await page.bringToFront();

    // 9b. HTTP middle-click -> NEW background tab (active: false, source tab stays active)
    const httpMidBefore = await page.evaluate(async () => {
      const cur = await chrome.tabs.getCurrent();
      const tabs = await chrome.tabs.query({ windowId: cur.windowId });
      return { winId: cur.windowId, tabIds: tabs.map((t) => t.id) };
    });
    await page.locator(`[data-bookmark-id="${seeded.bHttpId}"]`).click({ button: 'middle' });
    let httpBgPage = null;
    for (let i = 0; i < 40; i++) {
      httpBgPage = context.pages().find((p) => p.url() === `${localOrigin}/home`);
      if (httpBgPage) break;
      await page.waitForTimeout(100);
    }
    assert(Boolean(httpBgPage), 'HTTP middle-click did not open background tab');
    const httpMidState = await page.evaluate(async (winId) => {
      const cur = await chrome.tabs.getCurrent();
      const tabs = await chrome.tabs.query({ windowId: winId });
      return { sourceActive: cur?.active, tabs: tabs.map((t) => ({ id: t.id, active: t.active })) };
    }, httpMidBefore.winId);
    const httpBgAdded = httpMidState.tabs.filter((t) => !httpMidBefore.tabIds.includes(t.id));
    assert(
      httpBgAdded.length === 1 && httpMidState.sourceActive === true && httpBgAdded[0].active === false,
      `HTTP middle-click background invariant failed: ${JSON.stringify(httpMidState)}`,
    );
    await httpBgPage.close();
    allowUserClickedLocalNav = false;

    // 9c. Allowlisted chrome://flags/ & chrome://extensions/ left-click foreground + middle-click background
    for (const [id, expectedUrl] of [
      [seeded.bFlagsId, 'chrome://flags/'],
      [seeded.bExtId, 'chrome://extensions/'],
    ]) {
      const beforeMid = await page.evaluate(async () => {
        const cur = await chrome.tabs.getCurrent();
        const tabs = await chrome.tabs.query({ windowId: cur.windowId });
        return { sourceWindowId: cur.windowId, tabIdsBefore: tabs.map((t) => t.id) };
      });
      await page.locator(`[data-bookmark-id="${id}"]`).click({ button: 'middle' });
      let bgPage = null;
      for (let i = 0; i < 40; i++) {
        bgPage = context.pages().find((p) => p.url() === expectedUrl);
        if (bgPage) break;
        await page.waitForTimeout(100);
      }
      assert(Boolean(bgPage), `Middle-click on ${expectedUrl} did not open background tab`);
      const afterMid = await page.evaluate(async (winId) => {
        const cur = await chrome.tabs.getCurrent();
        const tabs = await chrome.tabs.query({ windowId: winId });
        return { sourceActive: cur?.active, tabs: tabs.map((t) => ({ id: t.id, active: t.active })) };
      }, beforeMid.sourceWindowId);
      const midAdded = afterMid.tabs.filter((t) => !beforeMid.tabIdsBefore.includes(t.id));
      assert(midAdded.length === 1 && afterMid.sourceActive === true && midAdded[0].active === false, `Middle-click ${expectedUrl} failed: ${JSON.stringify(afterMid)}`);
      await bgPage.close();

      const beforeLeft = await page.evaluate(async () => {
        const cur = await chrome.tabs.getCurrent();
        const tabs = await chrome.tabs.query({ windowId: cur.windowId });
        return { sourceWindowId: cur.windowId, tabIdsBefore: tabs.map((t) => t.id) };
      });
      await page.locator(`[data-bookmark-id="${id}"]`).click();
      let fgPage = null;
      for (let i = 0; i < 40; i++) {
        fgPage = context.pages().find((p) => p.url() === expectedUrl);
        if (fgPage) break;
        await page.waitForTimeout(100);
      }
      assert(Boolean(fgPage), `Left-click on ${expectedUrl} did not open foreground tab`);
      const afterLeft = await page.evaluate(async (winId) => {
        const tabs = await chrome.tabs.query({ windowId: winId });
        return tabs.map((t) => ({ id: t.id, active: t.active }));
      }, beforeLeft.sourceWindowId);
      const leftAdded = afterLeft.filter((t) => !beforeLeft.tabIdsBefore.includes(t.id));
      assert(leftAdded.length === 1 && leftAdded[0].active === true && page.url() === extNewtabUrl, `Left-click ${expectedUrl} failed: ${JSON.stringify(afterLeft)}`);
      await fgPage.close();
      await page.bringToFront();
    }

    // 10. R2-B1: Refresh failure stale bookmark suspension (real Chrome title-only rename stays LIVE; move-in B+Extensions / move-out C / removeTree(folder) suspends B+Extensions while sparing C & Safe; URL change suspends)
    const r2b1Setup = await page.evaluate(
      async ({ barId, origin }) => {
        const moveFolder = await chrome.bookmarks.create({ parentId: barId, title: 'R2B1 Move Folder' });
        const movedOutLink = await chrome.bookmarks.create({
          parentId: moveFolder.id,
          title: 'Moved Out Safe',
          url: `${origin}/moved-out`,
        });
        return { moveFolderId: moveFolder.id, movedOutLinkId: movedOutLink.id };
      },
      { barId: seeded.barId, origin: localOrigin },
    );
    await page.waitForSelector(`[data-bookmark-id="${r2b1Setup.movedOutLinkId}"]`, { timeout: 5000 });

    await page.evaluate(() => {
      window.__origGetTree = chrome.bookmarks.getTree.bind(chrome.bookmarks);
      chrome.bookmarks.getTree = () => Promise.reject(new Error('Injected getTree outage'));
    });
    await page.evaluate(
      async ({ barId, bHttpId, bExtId, bHttpChangeId, bHttpSafeId, moveFolderId, movedOutLinkId, origin }) => {
        // Real Chrome title-only update (emits identical url in changeInfo) -> MUST NOT mark stale!
        await chrome.bookmarks.update(bHttpSafeId, { title: 'M3 Safe Renamed Only' });
        // Move bHttp & bExt INTO moveFolder, move movedOutLink OUT to bar, then delete moveFolder!
        await chrome.bookmarks.move(bHttpId, { parentId: moveFolderId });
        await chrome.bookmarks.move(bExtId, { parentId: moveFolderId });
        await chrome.bookmarks.move(movedOutLinkId, { parentId: barId });
        await chrome.bookmarks.removeTree(moveFolderId);
        // Real URL change -> MUST mark stale!
        await chrome.bookmarks.update(bHttpChangeId, { url: `${origin}/new` });
      },
      { ...seeded, ...r2b1Setup, origin: localOrigin },
    );
    await page.waitForSelector('.banner.is-warn', { timeout: 5000 });
    const staleAudit = await page.evaluate(
      ({ bHttpId, bExtId, bHttpChangeId, bHttpSafeId, movedOutLinkId }) => {
        const inspect = (id) => {
          const el = document.querySelector(`[data-bookmark-id="${id}"]`);
          return {
            tag: el?.tagName,
            href: el?.getAttribute('href'),
            stale: el?.getAttribute('data-stale'),
            disabled: el?.getAttribute('aria-disabled'),
            hasCopy: Boolean(el?.parentElement?.querySelector('.copy-btn')),
          };
        };
        return {
          movedInDeletedHttp: inspect(bHttpId),
          movedInDeletedExt: inspect(bExtId),
          movedOutSurviving: inspect(movedOutLinkId),
          changedUrl: inspect(bHttpChangeId),
          renamedOnlySafe: inspect(bHttpSafeId),
        };
      },
      { ...seeded, ...r2b1Setup },
    );
    assert(
      staleAudit.movedInDeletedHttp.tag === 'DIV' &&
        staleAudit.movedInDeletedHttp.href === null &&
        staleAudit.movedInDeletedHttp.stale === '1' &&
        !staleAudit.movedInDeletedHttp.hasCopy &&
        staleAudit.movedInDeletedExt.tag === 'DIV' &&
        staleAudit.movedInDeletedExt.stale === '1' &&
        staleAudit.changedUrl.tag === 'DIV' &&
        staleAudit.changedUrl.href === null &&
        staleAudit.changedUrl.stale === '1' &&
        staleAudit.movedOutSurviving.tag === 'A' &&
        staleAudit.movedOutSurviving.href === `${localOrigin}/moved-out` &&
        staleAudit.movedOutSurviving.stale === null &&
        staleAudit.renamedOnlySafe.tag === 'A' &&
        staleAudit.renamedOnlySafe.href === `${localOrigin}/safe` &&
        staleAudit.renamedOnlySafe.stale === null,
      `R2-B1 stale bookmark suspension failed: ${JSON.stringify(staleAudit)}`,
    );
    // Restore getTree and click Retry -> converges cleanly
    await page.evaluate(() => {
      chrome.bookmarks.getTree = window.__origGetTree;
    });
    await page.locator('.banner.is-warn .banner-btn').click();
    await page.waitForFunction(
      ({ bHttpId, bHttpChangeId, origin }) =>
        document.querySelector(`[data-bookmark-id="${bHttpId}"]`) === null &&
        document.querySelector(`[data-bookmark-id="${bHttpChangeId}"]`)?.getAttribute('href') === `${origin}/new`,
      { ...seeded, origin: localOrigin },
      { timeout: 5000 },
    );
    // Clean up movedOutLink
    await page.evaluate(async (id) => {
      await chrome.bookmarks.remove(id);
    }, r2b1Setup.movedOutLinkId);

    // 11. B3: Subfolder chip navigation, breadcrumb, and deleted-folder ancestor fallback WITH focus restoration to H1!
    await page.locator('.sub-chip', { hasText: 'M3 Nested Child' }).click();
    await page.waitForSelector(`[data-bookmark-id="${seeded.leafLinkId}"]`, { timeout: 5000 });
    assert((await page.locator('h1').textContent())?.includes('M3 Nested Child'), 'Did not enter M3 Nested Child');

    await page.evaluate(async (childId) => {
      await chrome.bookmarks.removeTree(childId);
    }, seeded.childFolderId);
    await page.waitForFunction(
      () =>
        document.querySelector('h1')?.textContent?.includes('M3 Parent Folder') &&
        document.activeElement?.tagName === 'H1',
      undefined,
      { timeout: 5000 },
    );

    // 11b. M4 Local Smart Search E2E: lazy pinyin-pro under prod CSP, port/folder-pinyin/alias/fuzzy, scope Enter isolation, IME guard, bg/fg keyboard open, and 50-disabled + #51 reachability!
    await page.locator('#sidebar .folder-btn').first().click();
    await page.waitForSelector(`[data-bookmark-id="${seeded.bHttpSafeId}"]`, { timeout: 5000 });

    const m4Data = await page.evaluate(
      async ({ barId, origin }) => {
        const fCompany = await chrome.bookmarks.create({ parentId: barId, title: '公司' });
        const bCrm = await chrome.bookmarks.create({
          parentId: fCompany.id,
          title: '客户管理CRM',
          url: `${origin}/m4-crm`,
        });
        const bCrm2 = await chrome.bookmarks.create({
          parentId: fCompany.id,
          title: '公司审批系统',
          url: `${origin}/m4-crm2`,
        });
        const bTxy = await chrome.bookmarks.create({
          parentId: barId,
          title: '腾讯云控制台',
          url: `${origin}/m4-txy`,
        });
        const bNs = await chrome.bookmarks.create({
          parentId: barId,
          title: 'NodeSeek',
          url: `${origin}/m4-ns`,
        });
        const bRaceRemove = await chrome.bookmarks.create({
          parentId: barId,
          title: 'RaceRemoveTarget',
          url: `${origin}/m4-race-deleted`,
        });
        const bSilentDel = await chrome.bookmarks.create({
          parentId: barId,
          title: 'SilentDelSearchItem',
          url: `${origin}/m4-silent-del`,
        });
        const bCf = await chrome.bookmarks.create({
          parentId: barId,
          title: 'Cloudflare DNS',
          url: 'https://dash.cloudflare.com/',
        });
        const bCfEvil = await chrome.bookmarks.create({
          parentId: barId,
          title: 'Evil Mirror',
          url: 'https://evil-cloudflare.com/',
        });
        const bCfPinyin = await chrome.bookmarks.create({
          parentId: barId,
          title: '除法复习资料',
          url: 'https://math.example/',
        });
        const bPort = await chrome.bookmarks.create({
          parentId: barId,
          title: 'Monitor Port',
          url: 'http://10.0.0.8:8080/status',
        });

        // 50 disabled + 1 enabled (#51) for M4 pagination reachability assertion
        const fPag = await chrome.bookmarks.create({ parentId: barId, title: 'M4 Pagination' });
        for (let i = 1; i <= 50; i++) {
          await chrome.bookmarks.create({
            parentId: fPag.id,
            title: `PagTest Disabled ${String(i).padStart(2, '0')}`,
            url: 'javascript:void(0)',
          });
        }
        const bPag51 = await chrome.bookmarks.create({
          parentId: fPag.id,
          title: 'PagTest Reachable 51',
          url: `${origin}/m4-51`,
        });

        // 57 enabled bookmarks for R2-B2 Load More selection-advancement assertion
        const fMore = await chrome.bookmarks.create({ parentId: barId, title: 'M4 More Enabled' });
        let bMore50Id = '';
        for (let i = 0; i < 57; i++) {
          const item = await chrome.bookmarks.create({
            parentId: fMore.id,
            title: `MoreTest ${String(i).padStart(2, '0')}`,
            url: `${origin}/m4-more${i}`,
          });
          if (i === 50) bMore50Id = item.id;
        }

        // 50 enabled + 4 disabled after them: Load More reveals only unopenable items
        const fTail = await chrome.bookmarks.create({ parentId: barId, title: 'M4 Tail Disabled' });
        let bTail00Id = '';
        for (let i = 0; i < 50; i++) {
          const item = await chrome.bookmarks.create({
            parentId: fTail.id,
            title: `TailTest ${String(i).padStart(2, '0')}`,
            url: `${origin}/m4-tail${i}`,
          });
          if (i === 0) bTail00Id = item.id;
        }
        for (let i = 0; i < 4; i++) {
          await chrome.bookmarks.create({ parentId: fTail.id, title: `TailTest X${i}`, url: 'javascript:void(0)' });
        }

        return {
          fCompanyId: fCompany.id,
          bCrmId: bCrm.id,
          bCrm2Id: bCrm2.id,
          bTxyId: bTxy.id,
          bNsId: bNs.id,
          bRaceRemoveId: bRaceRemove.id,
          bSilentDelId: bSilentDel.id,
          bCfId: bCf.id,
          bCfEvilId: bCfEvil.id,
          bCfPinyinId: bCfPinyin.id,
          bPortId: bPort.id,
          fPagId: fPag.id,
          bPag51Id: bPag51.id,
          fMoreId: fMore.id,
          bMore50Id,
          fTailId: fTail.id,
          bTail00Id,
        };
      },
      { barId: seeded.barId, origin: localOrigin },
    );

    await page.waitForSelector(`[data-bookmark-id="${m4Data.bTxyId}"]`, { timeout: 5000 });

    // On-demand pinyin (v0.2.0): an idle new tab never loads pinyin-pro; search intent (trigger hover /
    // focus, `/`) starts it; Enter while it is still loading never opens a pinyin-dependent guess.
    const esmChunkRe = /chunks\/esm-.*\.js/;
    const waitForFlag = async (getter, pageRef, ms = 3000) => {
      for (let waited = 0; waited < ms && !getter(); waited += 50) {
        await pageRef.waitForTimeout(50);
      }
      return getter();
    };

    // 1. Idle cold page: no request for the pinyin chunk within 5 s, then hover the trigger -> prefetch
    const idlePage = await context.newPage();
    let idleChunkRequested = false;
    idlePage.on('request', (req) => {
      if (esmChunkRe.test(req.url())) idleChunkRequested = true;
    });
    await idlePage.goto(extNewtabUrl, { waitUntil: 'domcontentloaded' });
    await idlePage.waitForFunction(
      () =>
        document.documentElement.dataset.appReady === '1' &&
        window.performance.getEntriesByName('first-contentful-paint').length > 0,
      undefined,
      { timeout: 10000 },
    );
    await idlePage.waitForTimeout(5000);
    assert(idleChunkRequested === false, 'pinyin-pro chunk loaded on an idle new tab without any search intent');
    await idlePage.hover('#trigger');
    assert(
      (await waitForFlag(() => idleChunkRequested, idlePage)) === true,
      'hovering the search trigger did not prefetch pinyin-pro',
    );
    await idlePage.close();

    // 2. Keyboard focus on the trigger prefetches too
    const focusPage = await context.newPage();
    let focusChunkRequested = false;
    focusPage.on('request', (req) => {
      if (esmChunkRe.test(req.url())) focusChunkRequested = true;
    });
    await focusPage.goto(extNewtabUrl, { waitUntil: 'domcontentloaded' });
    await focusPage.waitForFunction(() => document.documentElement.dataset.appReady === '1', undefined, {
      timeout: 10000,
    });
    assert(focusChunkRequested === false, 'pinyin-pro chunk requested before any intent on focus page');
    await focusPage.locator('#trigger').focus();
    assert(
      (await waitForFlag(() => focusChunkRequested, focusPage)) === true,
      'focusing the search trigger did not prefetch pinyin-pro',
    );
    await focusPage.close();

    // 3. Pinyin chunk held back: confident Tier0 hit opens at once; pinyin-only query waits for a second Enter
    const pendPage = await context.newPage();
    let releasePinyinChunk = () => {};
    const pinyinGate = new Promise((resolve) => {
      releasePinyinChunk = resolve;
    });
    let pendChunkRequested = false;
    await pendPage.route(esmChunkRe, async (route) => {
      pendChunkRequested = true;
      await pinyinGate;
      await route.continue();
    });
    await pendPage.goto(extNewtabUrl, { waitUntil: 'domcontentloaded' });
    await pendPage.waitForFunction(() => document.documentElement.dataset.appReady === '1', undefined, {
      timeout: 10000,
    });
    assert(pendChunkRequested === false, 'pinyin-pro chunk requested before `/` on pending page');
    await pendPage.locator('#toggleSide').focus();
    await pendPage.keyboard.press('/');
    await pendPage.waitForFunction(
      () => document.getElementById('searchDlg')?.open === true && document.activeElement?.id === 'q',
      undefined,
      { timeout: 3000 },
    );
    assert((await waitForFlag(() => pendChunkRequested, pendPage)) === true, '`/` did not start loading pinyin-pro');

    // Confident Tier0 exact title -> opens immediately although pinyin is still loading
    await pendPage.fill('#q', 'nodeseek');
    await pendPage.waitForSelector(`[data-search-id="${m4Data.bNsId}"][aria-selected="true"]`, { timeout: 3000 });
    const confidentPagePromise = context.waitForEvent('page', { timeout: 15000 });
    await pendPage.keyboard.press('Enter');
    const confidentPage = await confidentPagePromise;
    await confidentPage.waitForLoadState('domcontentloaded').catch(() => {});
    assert(
      confidentPage.url() === `${localOrigin}/m4-ns`,
      `confident Tier0 Enter while pinyin loads opened ${confidentPage.url()}`,
    );
    await confidentPage.close();
    await pendPage.bringToFront();

    // Pinyin-only query: first Enter is deferred (no tab), status explains why
    await pendPage.locator('#toggleSide').focus();
    await pendPage.keyboard.press('/');
    await pendPage.waitForFunction(() => document.getElementById('searchDlg')?.open === true, undefined, {
      timeout: 3000,
    });
    const tabsBeforePending = context.pages().length;
    await pendPage.fill('#q', 'txykzt');
    await pendPage.keyboard.press('Enter');
    await pendPage.waitForFunction(
      () => document.getElementById('cmdStatus')?.textContent === '拼音索引加载中…',
      undefined,
      { timeout: 3000 },
    );
    await pendPage.waitForTimeout(400);
    assert(
      context.pages().length === tabsBeforePending,
      `deferred Enter opened a tab before pinyin was ready: ${tabsBeforePending} -> ${context.pages().length}`,
    );

    // Release the chunk: the pinyin target becomes the selection, nothing opens until Enter again
    releasePinyinChunk();
    await pendPage.waitForSelector(`[data-search-id="${m4Data.bTxyId}"][aria-selected="true"]`, { timeout: 5000 });
    await pendPage.waitForFunction(
      () => document.getElementById('cmdStatus')?.textContent === '拼音已就绪，按 Enter 打开',
      undefined,
      { timeout: 3000 },
    );
    await pendPage.waitForTimeout(300);
    assert(
      context.pages().length === tabsBeforePending,
      'pinyin becoming ready auto-opened the new top result (must wait for user confirmation)',
    );
    const pinyinTargetPromise = context.waitForEvent('page', { timeout: 15000 });
    await pendPage.keyboard.press('Enter');
    const pinyinTargetPage = await pinyinTargetPromise;
    await pinyinTargetPage.waitForLoadState('domcontentloaded').catch(() => {});
    assert(
      pinyinTargetPage.url() === `${localOrigin}/m4-txy`,
      `second Enter after pinyin ready opened ${pinyinTargetPage.url()}`,
    );
    await pinyinTargetPage.close();
    await pendPage.close();
    await page.bringToFront();

    // Open search dialog via `/` shortcut (non-input focus)
    await page.locator('#toggleSide').focus();
    await page.keyboard.press('/');
    await page.waitForFunction(
      () => document.getElementById('searchDlg')?.open === true && document.activeElement?.id === 'q',
      undefined,
      { timeout: 3000 },
    );

    // Wait for lazy Tier 1 pinyin-pro to hydrate & verify folder pinyin `gongsi` + exact <mark>公司</mark>
    await page.fill('#q', 'gongsi');
    await page.waitForSelector(`[data-search-id="${m4Data.bCrmId}"] .opt-path mark`, { timeout: 5000 });
    const gongsiMark = await page.locator(`[data-search-id="${m4Data.bCrmId}"] .opt-path mark`).textContent();
    assert(gongsiMark === '公司', `Expected <mark>公司</mark> for gongsi, got ${gongsiMark}`);

    // B2.2: Select 2nd result under `gongsi`, mutate an UNRELATED bookmark outside scope -> selection MUST NOT jump back to item #1!
    await page.locator('#q').focus();
    await page.keyboard.press('ArrowDown');
    const selectedBeforeUnrelated = await page.evaluate(() =>
      document.querySelector('#results .opt[aria-selected="true"]')?.getAttribute('data-search-id'),
    );
    assert(Boolean(selectedBeforeUnrelated), 'B2.2 could not select 2nd gongsi item');
    await page.evaluate(async (id) => {
      await chrome.bookmarks.update(id, { title: '腾讯云控制台-无关改动' });
    }, m4Data.bTxyId);
    await page.waitForTimeout(250);
    const selectedAfterUnrelated = await page.evaluate(() =>
      document.querySelector('#results .opt[aria-selected="true"]')?.getAttribute('data-search-id'),
    );
    assert(
      selectedAfterUnrelated === selectedBeforeUnrelated,
      `B2.2 unrelated bookmark refresh reset selection: before=${selectedBeforeUnrelated}, after=${selectedAfterUnrelated}`,
    );

    // B3: Normal bookmark deletion while search is open MUST NOT flash red `.badge.warn` ("已变更")!
    await page.fill('#q', 'SilentDelSearchItem');
    await page.waitForSelector(`[data-search-id="${m4Data.bSilentDelId}"]`, { timeout: 3000 });
    await page.evaluate((id) => {
      window.__sawRedFlashInSearch = false;
      const resultsEl = document.getElementById('results');
      window.__b3Observer = new window.MutationObserver(() => {
        const row = resultsEl?.querySelector(`[data-search-id="${id}"]`);
        if (row?.querySelector('.badge.warn')) {
          window.__sawRedFlashInSearch = true;
        }
      });
      window.__b3Observer.observe(resultsEl, { childList: true, subtree: true, attributes: true });
    }, m4Data.bSilentDelId);
    await page.evaluate(async (id) => {
      await chrome.bookmarks.remove(id);
    }, m4Data.bSilentDelId);
    await page.waitForFunction(
      (id) => document.querySelector(`[data-search-id="${id}"]`) === null,
      m4Data.bSilentDelId,
      { timeout: 5000 },
    );
    const sawRedFlashInSearch = await page.evaluate(() => {
      window.__b3Observer?.disconnect();
      return window.__sawRedFlashInSearch;
    });
    assert(
      sawRedFlashInSearch === false,
      'B3 normal delete flashed red .badge.warn inside SearchDialog!',
    );

    // Title pinyin `txy` -> highlights 腾讯云
    await page.fill('#q', 'txy');
    await page.waitForSelector(`[data-search-id="${m4Data.bTxyId}"] .opt-title mark`, { timeout: 3000 });
    const txyMark = await page.locator(`[data-search-id="${m4Data.bTxyId}"] .opt-title mark`).textContent();
    assert(txyMark === '腾讯云', `Expected <mark>腾讯云</mark> for txy, got ${txyMark}`);

    // Alias `cf`: Cloudflare #1 above 除法复习资料, and evil-cloudflare.com excluded
    await page.fill('#q', 'cf');
    await page.waitForSelector(`[data-search-id="${m4Data.bCfId}"]`, { timeout: 3000 });
    const cfOrder = await page.evaluate(() =>
      Array.from(document.querySelectorAll('#results .opt')).map((el) => el.getAttribute('data-search-id')),
    );
    assert(
      cfOrder[0] === m4Data.bCfId && !cfOrder.includes(m4Data.bCfEvilId),
      `M4 cf alias ranking/boundary failed: ${JSON.stringify(cfOrder)}`,
    );

    // Independent port `8080`
    await page.fill('#q', '8080');
    await page.waitForSelector(`[data-search-id="${m4Data.bPortId}"]`, { timeout: 3000 });

    // Fuzzy fallback `nodsek` -> finds NodeSeek
    await page.fill('#q', 'nodsek');
    await page.waitForSelector(`[data-search-id="${m4Data.bNsId}"]`, { timeout: 3000 });

    // Scope button Enter isolation: pressing Enter on #scopeBtn toggles scope ONLY (never opens bookmark!)
    const tabsBeforeScope = await page.evaluate(async () => (await chrome.tabs.query({})).length);
    await page.locator('#scopeBtn').focus();
    await page.keyboard.press('Enter');
    const scopeAudit = await page.evaluate(async () => ({
      pressed: document.getElementById('scopeBtn')?.getAttribute('aria-pressed'),
      tabCount: (await chrome.tabs.query({})).length,
      dlgOpen: document.getElementById('searchDlg')?.open,
    }));
    assert(
      scopeAudit.pressed === 'true' && scopeAudit.tabCount === tabsBeforeScope && scopeAudit.dlgOpen === true,
      `Scope button Enter isolation failed: ${JSON.stringify(scopeAudit)}`,
    );
    await page.keyboard.press('Enter');

    // Hardened IME protection (fixes cancel false positive by explicitly asserting ev.defaultPrevented!)
    await page.locator('#q').focus();
    const imeBlocked = await page.evaluate(async () => {
      const q = document.getElementById('q');
      const dlg = document.getElementById('searchDlg');
      const beforeTabs = (await chrome.tabs.query({})).length;
      q.dispatchEvent(new window.CompositionEvent('compositionstart', { bubbles: true }));
      q.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }));
      const cancelEv = new window.Event('cancel', { cancelable: true });
      const cancelAccepted = dlg.dispatchEvent(cancelEv);
      q.dispatchEvent(new window.CompositionEvent('compositionend', { bubbles: true }));
      // Immediate Enter inside 35ms cooldown MUST also be suppressed
      q.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      const afterTabs = (await chrome.tabs.query({})).length;
      return {
        dlgOpen: dlg.open,
        tabsDelta: afterTabs - beforeTabs,
        cancelPrevented: !cancelAccepted && cancelEv.defaultPrevented,
      };
    });
    assert(
      imeBlocked.dlgOpen === true && imeBlocked.tabsDelta === 0 && imeBlocked.cancelPrevented === true,
      `M4 IME guard failed: ${JSON.stringify(imeBlocked)}`,
    );

    // Wait past 35ms IME cooldown, then verify Cmd/Ctrl+Enter background open KEEPS dialog, query, selection & focus!
    await page.waitForTimeout(60);
    allowUserClickedLocalNav = true;
    const modKey = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${modKey}+Enter`);
    let m4BgPage = null;
    for (let i = 0; i < 40; i++) {
      m4BgPage = context.pages().find((p) => p.url() === `${localOrigin}/m4-ns`);
      if (m4BgPage) break;
      await page.waitForTimeout(100);
    }
    assert(Boolean(m4BgPage), 'M4 Cmd/Ctrl+Enter did not open background tab');
    const bgStateAudit = await page.evaluate(() => ({
      dlgOpen: document.getElementById('searchDlg')?.open,
      qVal: document.getElementById('q')?.value,
      status: document.getElementById('cmdStatus')?.textContent ?? '',
      activeId: document.activeElement?.id,
    }));
    assert(
      bgStateAudit.dlgOpen === true &&
        bgStateAudit.qVal === 'nodsek' &&
        bgStateAudit.status.includes('后台新标签打开') &&
        bgStateAudit.activeId === 'q',
      `M4 background open did not preserve search state: ${JSON.stringify(bgStateAudit)}`,
    );
    await m4BgPage.close();

    // B4.2 & B4.3: Middle-click AND Cmd/Ctrl+Click on non-selected search option MUST keep selectedId & #q focus!
    await page.fill('#q', 'gongsi');
    await page.waitForSelector(`[data-search-id="${m4Data.bCrm2Id}"]`, { timeout: 3000 });
    const firstGongsiId = await page.evaluate(() =>
      document.querySelector('#results .opt[aria-selected="true"]')?.getAttribute('data-search-id'),
    );
    const otherGongsiId = firstGongsiId === m4Data.bCrmId ? m4Data.bCrm2Id : m4Data.bCrmId;
    const otherGongsiUrl = otherGongsiId === m4Data.bCrmId ? `${localOrigin}/m4-crm` : `${localOrigin}/m4-crm2`;

    await page.locator(`[data-search-id="${otherGongsiId}"]`).click({ button: 'middle' });
    let midSearchPage = null;
    for (let i = 0; i < 40; i++) {
      midSearchPage = context.pages().find((p) => p.url() === otherGongsiUrl);
      if (midSearchPage) break;
      await page.waitForTimeout(100);
    }
    assert(Boolean(midSearchPage), 'B4.2 middle-click on search option did not open background tab');
    const afterMidSel = await page.evaluate(() => ({
      sel: document.querySelector('#results .opt[aria-selected="true"]')?.getAttribute('data-search-id'),
      activeId: document.activeElement?.id,
    }));
    assert(
      afterMidSel.sel === firstGongsiId && afterMidSel.activeId === 'q',
      `B4.2 middle-click altered selection or lost #q focus: ${JSON.stringify(afterMidSel)}`,
    );
    await midSearchPage.close();

    await page.locator(`[data-search-id="${otherGongsiId}"]`).click({ modifiers: [modKey] });
    let modSearchPage = null;
    for (let i = 0; i < 40; i++) {
      modSearchPage = context.pages().find((p) => p.url() === otherGongsiUrl);
      if (modSearchPage) break;
      await page.waitForTimeout(100);
    }
    assert(Boolean(modSearchPage), 'B4.3 Cmd/Ctrl+Click on search option did not open background tab');
    const afterModClick = await page.evaluate(() => ({
      sel: document.querySelector('#results .opt[aria-selected="true"]')?.getAttribute('data-search-id'),
      activeId: document.activeElement?.id,
    }));
    assert(
      afterModClick.sel === firstGongsiId && afterModClick.activeId === 'q',
      `B4.3 Cmd/Ctrl+Click lost #q focus or altered selection: ${JSON.stringify(afterModClick)}`,
    );
    await modSearchPage.close();

    // B1: Async navigation race — delete bookmark WHILE chrome.tabs.getCurrent() is pending -> MUST NOT open /m4-race-deleted!
    await page.fill('#q', 'RaceRemoveTarget');
    await page.waitForSelector(`[data-search-id="${m4Data.bRaceRemoveId}"][aria-selected="true"]`, {
      timeout: 3000,
    });
    localHits.length = 0;
    const tabsBeforeRace = await page.evaluate(async () => (await chrome.tabs.query({})).length);
    await page.evaluate(() => {
      window.__origGetCurrent = chrome.tabs.getCurrent.bind(chrome.tabs);
      chrome.tabs.getCurrent = () =>
        new Promise((resolve) => {
          window.__releaseGetCurrent = () => window.__origGetCurrent().then(resolve);
        });
    });
    await page.locator('#q').focus();
    await page.keyboard.press(`${modKey}+Enter`);
    // Delete the bookmark while getCurrent() is pending and wait for sync snapshot to commit
    await page.evaluate(async (id) => {
      await chrome.bookmarks.remove(id);
    }, m4Data.bRaceRemoveId);
    await page.waitForFunction(
      (id) => document.querySelector(`[data-search-id="${id}"]`) === null,
      m4Data.bRaceRemoveId,
      { timeout: 5000 },
    );
    // Release getCurrent() -> B1 post-getCurrent re-verification MUST abort without opening tab!
    await page.evaluate(() => {
      chrome.tabs.getCurrent = window.__origGetCurrent;
      window.__releaseGetCurrent?.();
    });
    await page.waitForTimeout(250);
    const tabsAfterRace = await page.evaluate(async () => (await chrome.tabs.query({})).length);
    const raceHits = localHits.filter((h) => h.url === '/m4-race-deleted');
    assert(
      tabsAfterRace === tabsBeforeRace && raceHits.length === 0,
      `B1 async delete race still opened deleted bookmark: tabs=${tabsBeforeRace}->${tabsAfterRace}, hits=${JSON.stringify(raceHits)}`,
    );

    // B1 session bleed: delayed Enter -> close & reopen dialog with new query -> releasing old nav MUST NOT close new dialog!
    await page.fill('#q', 'NodeSeek');
    await page.waitForSelector(`[data-search-id="${m4Data.bNsId}"][aria-selected="true"]`, {
      timeout: 3000,
    });
    await page.evaluate(() => {
      window.__origGetCurrent2 = chrome.tabs.getCurrent.bind(chrome.tabs);
      chrome.tabs.getCurrent = () =>
        new Promise((resolve) => {
          window.__releaseGetCurrent2 = () => window.__origGetCurrent2().then(resolve);
        });
    });
    await page.locator('#q').focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Escape');
    await page.waitForFunction(
      () =>
        document.getElementById('searchDlg')?.open === false &&
        document.activeElement?.id === 'toggleSide',
      undefined,
      { timeout: 3000 },
    );
    await page.keyboard.press('/');
    await page.waitForFunction(() => document.getElementById('searchDlg')?.open === true, undefined, {
      timeout: 3000,
    });
    await page.fill('#q', 'outside');
    await page.evaluate(() => {
      chrome.tabs.getCurrent = window.__origGetCurrent2;
      window.__releaseGetCurrent2?.();
    });
    await page.waitForTimeout(250);
    const sessionAudit = await page.evaluate(() => ({
      open: document.getElementById('searchDlg')?.open,
      qVal: document.getElementById('q')?.value,
    }));
    assert(
      sessionAudit.open === true && sessionAudit.qVal === 'outside',
      `B1 old nav callback bled into new search session: ${JSON.stringify(sessionAudit)}`,
    );
    // Contract C: the superseded session's activation is rejected right before tabs.create -> no tab at all
    const bleedNsPage = context.pages().find((p) => p.url() === `${localOrigin}/m4-ns`);
    assert(!bleedNsPage, 'superseded search session still opened NodeSeek after getCurrent() resumed');
    await page.bringToFront();

    // B7 (v0.2.0): strict contract C. Enter on NodeSeek, suspend tabs.getCurrent() (asserted actually pending),
    // mutate the session/query/scope/index, release -> chrome.tabs.create MUST be called ZERO times.
    const ensureSearchOpen = async () => {
      const isOpen = await page.evaluate(() => document.getElementById('searchDlg')?.open === true);
      if (!isOpen) {
        await page.locator('#main').focus();
        await page.keyboard.press('/');
        await page.waitForFunction(() => document.getElementById('searchDlg')?.open === true, undefined, {
          timeout: 3000,
        });
      }
    };
    const strictContractC = async (label, mutate) => {
      await ensureSearchOpen();
      await page.fill('#q', 'NodeSeek');
      await page.waitForSelector(`[data-search-id="${m4Data.bNsId}"][aria-selected="true"]`, { timeout: 3000 });
      await page.evaluate(() => {
        window.__ccCreate = [];
        window.__ccGetCurrentCalls = 0;
        window.__ccRelease = undefined;
        if (!window.__ccOrigCreate) window.__ccOrigCreate = chrome.tabs.create.bind(chrome.tabs);
        if (!window.__ccOrigGetCurrent) window.__ccOrigGetCurrent = chrome.tabs.getCurrent.bind(chrome.tabs);
        chrome.tabs.create = (props) => {
          window.__ccCreate.push(props);
          return window.__ccOrigCreate(props);
        };
        chrome.tabs.getCurrent = () => {
          window.__ccGetCurrentCalls += 1;
          return new Promise((resolve) => {
            window.__ccRelease = () => window.__ccOrigGetCurrent().then(resolve);
          });
        };
      });
      await page.locator('#q').focus();
      await page.keyboard.press('Enter');
      // getCurrent() must really be suspended before we mutate (otherwise the test proves nothing)
      await page.waitForFunction(
        () => window.__ccGetCurrentCalls === 1 && typeof window.__ccRelease === 'function',
        undefined,
        { timeout: 3000 },
      );
      await mutate();
      await page.evaluate(() => {
        chrome.tabs.getCurrent = window.__ccOrigGetCurrent;
        const release = window.__ccRelease;
        window.__ccRelease = undefined;
        release?.();
      });
      await page.waitForTimeout(300);
      const audit = await page.evaluate(() => {
        const out = { creates: window.__ccCreate.length, getCurrentCalls: window.__ccGetCurrentCalls };
        chrome.tabs.create = window.__ccOrigCreate;
        return out;
      });
      assert(
        audit.creates === 0 && audit.getCurrentCalls === 1,
        `B7 contract C [${label}] expected 0 tabs.create with 1 suspended getCurrent, got ${JSON.stringify(audit)}`,
      );
      assert(
        !context.pages().some((p) => p.url() === `${localOrigin}/m4-ns`),
        `B7 contract C [${label}] opened NodeSeek`,
      );
      await page.bringToFront();
    };

    await strictContractC('close+reopen', async () => {
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => document.getElementById('searchDlg')?.open === false, undefined, {
        timeout: 3000,
      });
      await page.keyboard.press('/');
      await page.waitForFunction(() => document.getElementById('searchDlg')?.open === true, undefined, {
        timeout: 3000,
      });
      await page.fill('#q', 'outside');
    });
    await strictContractC('close without reopen', async () => {
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => document.getElementById('searchDlg')?.open === false, undefined, {
        timeout: 3000,
      });
    });
    await strictContractC('query change, same session', async () => {
      await page.fill('#q', 'outside');
    });
    await strictContractC('a -> ab -> a', async () => {
      await page.keyboard.type('x');
      await page.keyboard.press('Backspace');
      const q = await page.inputValue('#q');
      assert(q === 'NodeSeek', `B7 a->ab->a precondition: query text should be restored, got ${q}`);
    });
    await strictContractC('scope toggle', async () => {
      await page.locator('#scopeBtn').click();
      await page.locator('#scopeBtn').click();
    });
    let ccExtraId = null;
    await strictContractC('index revision update', async () => {
      ccExtraId = await page.evaluate(async () => {
        const [root] = await chrome.bookmarks.getTree();
        const bar = root.children.find((c) => c.folderType === 'bookmarks-bar') ?? root.children[0];
        const node = await chrome.bookmarks.create({
          parentId: bar.id,
          title: 'NodeSeek CC Revision Probe',
          url: 'http://127.0.0.1:1/cc-probe',
        });
        return node.id;
      });
      await page.waitForSelector(`[data-search-id="${ccExtraId}"]`, { timeout: 5000 });
    });
    await page.evaluate((id) => chrome.bookmarks.remove(id), ccExtraId);
    await ensureSearchOpen();

    // R2-B1 + R3-B1: Zero-wait rapid Escape -> / + immediate keyboard.type() (0ms) MUST NOT close dialog OR concatenate old query (`oldnew`)!
    await page.fill('#q', 'old');
    await page.keyboard.press('Escape');
    await page.keyboard.press('/');
    await page.keyboard.type('new');
    await page.evaluate(
      () => new Promise((r) => window.requestAnimationFrame(() => window.requestAnimationFrame(r))),
    );
    const rapidTypeAudit = await page.evaluate(() => ({
      open: document.getElementById('searchDlg')?.open,
      activeId: document.activeElement?.id,
      qVal: document.getElementById('q')?.value,
    }));
    assert(
      rapidTypeAudit.open === true &&
        rapidTypeAudit.activeId === 'q' &&
        rapidTypeAudit.qVal === 'new',
      `R3-B1 rapid Escape->/->type concatenated or closed dialog: ${JSON.stringify(rapidTypeAudit)}`,
    );

    for (let cycle = 0; cycle < 5; cycle++) {
      await page.keyboard.press('Escape');
      await page.keyboard.press('/');
      await page.waitForTimeout(60);
    }
    await page.fill('#q', 'rapid');
    await page.evaluate(
      () => new Promise((r) => window.requestAnimationFrame(() => window.requestAnimationFrame(r))),
    );
    const rapidReopenAudit = await page.evaluate(() => ({
      open: document.getElementById('searchDlg')?.open,
      activeId: document.activeElement?.id,
      qVal: document.getElementById('q')?.value,
    }));
    assert(
      rapidReopenAudit.open === true &&
        rapidReopenAudit.activeId === 'q' &&
        rapidReopenAudit.qVal === 'rapid',
      `R2-B1 rapid Escape->/ reopen failed: ${JSON.stringify(rapidReopenAudit)}`,
    );

    // R2-B2: 57 enabled bookmarks (item #1 already selected) -> clicking #loadMoreBtn advances selection to #51 (MoreTest 50), visible & focused, and Cmd/Ctrl+Enter opens /m4-more50!
    await page.fill('#q', 'MoreTest');
    await page.waitForSelector('#loadMoreBtn', { timeout: 3000 });
    await page.locator('#loadMoreBtn').click();
    await page.waitForSelector(`[data-search-id="${m4Data.bMore50Id}"][aria-selected="true"]`, {
      timeout: 3000,
    });
    const moreAudit = await page.evaluate((id50) => {
      const wrap = document.querySelector('.results-wrap');
      const opt = document.querySelector(`[data-search-id="${id50}"]`);
      const wr = wrap?.getBoundingClientRect();
      const or = opt?.getBoundingClientRect();
      return {
        activeId: document.activeElement?.id,
        selectedId: document.querySelector('#results .opt[aria-selected="true"]')?.getAttribute('data-search-id'),
        inView: Boolean(wr && or && or.top >= wr.top - 2 && or.bottom <= wr.bottom + 2),
      };
    }, m4Data.bMore50Id);
    assert(
      moreAudit.activeId === 'q' && moreAudit.selectedId === m4Data.bMore50Id && moreAudit.inView === true,
      `R2-B2 Load More did not select/scroll #51 into view: ${JSON.stringify(moreAudit)}`,
    );
    await page.keyboard.press(`${modKey}+Enter`);
    let more50Page = null;
    for (let i = 0; i < 40; i++) {
      more50Page = context.pages().find((p) => p.url() === `${localOrigin}/m4-more50`);
      if (more50Page) break;
      await page.waitForTimeout(100);
    }
    assert(Boolean(more50Page), 'R2-B2 Cmd/Ctrl+Enter after Load More did not open /m4-more50');
    await more50Page.close();

    // Load More revealing only disabled items keeps the current selection and says so (focus back in #q)
    await page.fill('#q', 'TailTest');
    await page.waitForSelector('#loadMoreBtn', { timeout: 3000 });
    const tailSelBefore = await page.evaluate(() =>
      document.querySelector('#results .opt[aria-selected="true"]')?.getAttribute('data-search-id'),
    );
    await page.locator('#loadMoreBtn').click();
    await page.waitForFunction(() => document.getElementById('cmdStatus')?.textContent?.includes('均不可打开'), undefined, {
      timeout: 3000,
    });
    const tailAudit = await page.evaluate(() => ({
      status: document.getElementById('cmdStatus')?.textContent ?? '',
      selected: document.querySelector('#results .opt[aria-selected="true"]')?.getAttribute('data-search-id'),
      activeId: document.activeElement?.id,
      loadMore: Boolean(document.getElementById('loadMoreBtn')),
    }));
    assert(
      tailSelBefore === m4Data.bTail00Id &&
        tailAudit.selected === m4Data.bTail00Id &&
        tailAudit.status.includes('新加载的 4 条结果均不可打开，仍保留原选中项') &&
        tailAudit.activeId === 'q' &&
        !tailAudit.loadMore,
      `Load More with only disabled items: ${JSON.stringify({ tailSelBefore, ...tailAudit })}`,
    );

    // B4.1: 50 disabled + #51 enabled via #loadMoreBtn Enter -> #51 selected AND focus returns to #q (NOT BODY!) -> Enter opens #51!
    await page.fill('#q', 'PagTest');
    await page.waitForSelector('#loadMoreBtn', { timeout: 3000 });
    // Default selection is limited to rendered options: before loading more nothing is selected
    // (no aria-activedescendant pointing at the unrendered #51)
    const beforeLoadMore = await page.evaluate(() => ({
      selected: document.querySelectorAll('#results [aria-selected="true"]').length,
      activeDesc: document.getElementById('q')?.getAttribute('aria-activedescendant') ?? null,
    }));
    assert(
      beforeLoadMore.selected === 0 && !beforeLoadMore.activeDesc,
      `B4.1 expected no selection before load-more: ${JSON.stringify(beforeLoadMore)}`,
    );
    await page.locator('#loadMoreBtn').focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector(`[data-search-id="${m4Data.bPag51Id}"][aria-selected="true"]`, {
      timeout: 3000,
    });
    const focusAfterLoadMore = await page.evaluate(() => document.activeElement?.id);
    assert(
      focusAfterLoadMore === 'q',
      `B4.1 Focus dropped after #loadMoreBtn unmounted; expected 'q', got '${focusAfterLoadMore}'`,
    );

    // Normal Enter on #51 pops NEW foreground tab & closes search dialog (R3-S1: event-driven page wait avoids Chrome 134 4s poll flake)
    const m4FgPagePromise = context.waitForEvent('page', { timeout: 15000 });
    await page.keyboard.press('Enter');
    const m4FgPage = await m4FgPagePromise;
    await m4FgPage.waitForURL(`${localOrigin}/m4-51`, { timeout: 10000 });
    assert(
      (await page.evaluate(() => document.getElementById('searchDlg')?.open)) === false,
      'M4 Enter did not close search dialog',
    );
    await m4FgPage.close();
    await page.bringToFront();
    allowUserClickedLocalNav = false;

    // Clean up M4 synthetic fixtures
    await page.evaluate(async (m) => {
      for (const id of [m.bTxyId, m.bNsId, m.bCfId, m.bCfEvilId, m.bCfPinyinId, m.bPortId]) {
        await chrome.bookmarks.remove(id);
      }
      await chrome.bookmarks.removeTree(m.fCompanyId);
      await chrome.bookmarks.removeTree(m.fPagId);
      await chrome.bookmarks.removeTree(m.fMoreId);
      await chrome.bookmarks.removeTree(m.fTailId);
    }, m4Data);

    // 11b. User-reported polish verification:
    //   (1) Brand SVG vs Bookmarks Bar SVG are visually distinct (no duplicate solid ribbon)
    //   (2) chrome://inspect/#devices allowlisted & opens in real Chrome without `tabs` permission
    //   (3) Shadcn light background presets (e.g. slate) apply, persist, and reload with zero FOUC
    //   (4) Pasted full URL (`https://wzyp.cn/shop/aliyun`) & `chrome://inspect/#devices` search cleanly
    const iconDistinction = await page.evaluate(() => {
      const brandSvg = document.querySelector('.brand svg')?.innerHTML ?? '';
      const barSvg = document.querySelector('#sidebar .folder-btn svg')?.innerHTML ?? '';
      return { brandSvg, barSvg, distinct: Boolean(brandSvg && barSvg && brandSvg !== barSvg) };
    });
    assert(
      iconDistinction.distinct,
      `Brand icon and Bookmarks Bar icon must be visually distinct: ${JSON.stringify(iconDistinction)}`,
    );

    const polishFixtures = await page.evaluate(async (origin) => {
      const tree = await chrome.bookmarks.getTree();
      const roots = tree[0]?.children ?? [];
      const bar = roots.find((n) => n.folderType === 'bookmarks-bar') ?? roots[0];
      const bInspect = await chrome.bookmarks.create({
        parentId: bar.id,
        title: 'Inspect with Chrome Developer Tools',
        url: 'chrome://inspect/#devices',
      });
      const bWzyp = await chrome.bookmarks.create({
        parentId: bar.id,
        title: '阿里云服务器的小店 - 链动小铺',
        url: 'https://wzyp.cn/shop/aliyun',
      });
      const bWzypOther = await chrome.bookmarks.create({
        parentId: bar.id,
        title: 'Sibling Domain',
        url: 'https://wzyp.cn.other.test/',
      });
      // B1 real HTTP pairs (wrong variant created FIRST in DFS order!)
      const bCaseUpper = await chrome.bookmarks.create({
        parentId: bar.id,
        title: 'Case Upper',
        url: `${origin}/shop/ALIYUN`,
      });
      const bCaseLower = await chrome.bookmarks.create({
        parentId: bar.id,
        title: 'Case Lower',
        url: `${origin}/shop/aliyun`,
      });
      const bDocsSlash = await chrome.bookmarks.create({
        parentId: bar.id,
        title: 'Docs Slash',
        url: `${origin}/docs/`,
      });
      const bDocsBare = await chrome.bookmarks.create({
        parentId: bar.id,
        title: 'Docs Bare',
        url: `${origin}/docs`,
      });
      // R2-B1 real HTTP pair (ASCII sibling created FIRST; fullwidth `＆` query value created SECOND)
      const bAmpAscii = await chrome.bookmarks.create({
        parentId: bar.id,
        title: 'Amp ASCII',
        url: `${origin}/p?term=1&tag=2`,
      });
      const bAmpFullwidth = await chrome.bookmarks.create({
        parentId: bar.id,
        title: 'Amp Fullwidth',
        url: `${origin}/p?term=1%EF%BC%86tag=2`,
      });
      return {
        bInspectId: bInspect.id,
        bWzypId: bWzyp.id,
        bWzypOtherId: bWzypOther.id,
        bCaseUpperId: bCaseUpper.id,
        bCaseLowerId: bCaseLower.id,
        bDocsSlashId: bDocsSlash.id,
        bDocsBareId: bDocsBare.id,
        bAmpAsciiId: bAmpAscii.id,
        bAmpFullwidthId: bAmpFullwidth.id,
      };
    }, localOrigin);

    await page.locator('#sidebar .folder-btn').first().click();
    await page.waitForSelector(`[data-bookmark-id="${polishFixtures.bInspectId}"]`, { timeout: 5000 });
    const inspectCardInfo = await page.evaluate((id) => {
      const el = document.querySelector(`[data-bookmark-id="${id}"]`);
      return {
        tag: el?.tagName,
        disabledBadge: el?.textContent?.includes('已禁用') ?? false,
        internalBadge: el?.textContent?.includes('内部页') ?? false,
      };
    }, polishFixtures.bInspectId);
    assert(
      inspectCardInfo.tag === 'BUTTON' && !inspectCardInfo.disabledBadge && inspectCardInfo.internalBadge,
      `chrome://inspect/#devices card should be allowlisted BUTTON without disabled badge: ${JSON.stringify(inspectCardInfo)}`,
    );

    // Real Chrome open test for chrome://inspect/#devices via background click (Cmd/Ctrl+Click)
    const inspectPagePromise = context.waitForEvent('page', { timeout: 10000 });
    await page
      .locator(`[data-bookmark-id="${polishFixtures.bInspectId}"]`)
      .click({ modifiers: [modKey] });
    const inspectPage = await inspectPagePromise;
    await inspectPage.waitForURL(/^chrome:\/\/inspect\/?/i, { timeout: 10000 });
    await inspectPage.close();
    await page.bringToFront();

    // Real SearchDialog verification for pasted full URL `https://wzyp.cn/shop/aliyun`, B2 `:443`, S1 host boundary, and B1 real Enter navigation
    await page.locator('#trigger').click();
    await page.waitForSelector('#searchDlg[open]', { timeout: 3000 });
    await page.fill('#q', 'https://wzyp.cn/shop/aliyun');
    await page.waitForSelector(`[data-search-id="${polishFixtures.bWzypId}"]`, { timeout: 3000 });
    const wzypSearchAudit = await page.evaluate((id) => {
      const ids = Array.from(document.querySelectorAll('#results .opt')).map((n) =>
        n.getAttribute('data-search-id'),
      );
      const mark = document.querySelector(`[data-search-id="${id}"] mark`)?.textContent ?? '';
      return { ids, mark };
    }, polishFixtures.bWzypId);
    assert(
      wzypSearchAudit.ids.length === 1 &&
        wzypSearchAudit.ids[0] === polishFixtures.bWzypId &&
        wzypSearchAudit.mark === 'wzyp.cn',
      `Full URL search failed for https://wzyp.cn/shop/aliyun: ${JSON.stringify(wzypSearchAudit)}`,
    );

    // B2: default port `:443` & S1: `https://wzyp.cn/` excludes `wzyp.cn.other.test`
    await page.fill('#q', 'https://wzyp.cn:443/shop/aliyun');
    await page.waitForSelector(`[data-search-id="${polishFixtures.bWzypId}"]`, { timeout: 3000 });
    await page.fill('#q', 'https://wzyp.cn/');
    await page.waitForSelector(`[data-search-id="${polishFixtures.bWzypId}"]`, { timeout: 3000 });
    const s1BoundaryIds = await page.evaluate(() =>
      Array.from(document.querySelectorAll('#results .opt')).map((n) => n.getAttribute('data-search-id')),
    );
    assert(
      !s1BoundaryIds.includes(polishFixtures.bWzypOtherId),
      `S1 host boundary violated: https://wzyp.cn/ matched wzyp.cn.other.test: ${JSON.stringify(s1BoundaryIds)}`,
    );

    await page.fill('#q', 'chrome://inspect/#devices');
    await page.waitForSelector(`[data-search-id="${polishFixtures.bInspectId}"]`, { timeout: 3000 });

    // B1 real browser Enter verification: pasting exact `/shop/aliyun` MUST open `/shop/aliyun` (NOT earlier `/shop/ALIYUN`), and `/docs` MUST open `/docs` (NOT `/docs/`)!
    allowUserClickedLocalNav = true;
    await page.fill('#q', `${localOrigin}/shop/aliyun`);
    await page.waitForSelector(`[data-search-id="${polishFixtures.bCaseLowerId}"][aria-selected="true"]`, {
      timeout: 3000,
    });
    const b1CasePagePromise = context.waitForEvent('page', { timeout: 15000 });
    await page.keyboard.press('Enter');
    const b1CasePage = await b1CasePagePromise;
    await b1CasePage.waitForURL(`${localOrigin}/shop/aliyun`, { timeout: 10000 });
    assert(
      b1CasePage.url() === `${localOrigin}/shop/aliyun`,
      `B1 case-sensitive URL opened wrong target: ${b1CasePage.url()}`,
    );
    await b1CasePage.close();
    await page.bringToFront();

    await page.locator('#trigger').click();
    await page.waitForSelector('#searchDlg[open]', { timeout: 3000 });
    await page.fill('#q', `${localOrigin}/docs`);
    await page.waitForSelector(`[data-search-id="${polishFixtures.bDocsBareId}"][aria-selected="true"]`, {
      timeout: 3000,
    });
    const b1DocsPagePromise = context.waitForEvent('page', { timeout: 15000 });
    await page.keyboard.press('Enter');
    const b1DocsPage = await b1DocsPagePromise;
    await b1DocsPage.waitForURL(`${localOrigin}/docs`, { timeout: 10000 });
    assert(
      b1DocsPage.url() === `${localOrigin}/docs`,
      `B1 trailing-slash URL opened wrong target: ${b1DocsPage.url()}`,
    );
    await b1DocsPage.close();
    await page.bringToFront();

    // R2-B1 real browser Enter verification: pasting fullwidth `＆` in query MUST open `%EF%BC%86` (NOT `&tag=2`)!
    await page.locator('#trigger').click();
    await page.waitForSelector('#searchDlg[open]', { timeout: 3000 });
    await page.fill('#q', `${localOrigin}/p?term=1＆tag=2`);
    await page.waitForSelector(`[data-search-id="${polishFixtures.bAmpFullwidthId}"][aria-selected="true"]`, {
      timeout: 3000,
    });
    const r2b1UrlPagePromise = context.waitForEvent('page', { timeout: 15000 });
    await page.keyboard.press('Enter');
    const r2b1UrlPage = await r2b1UrlPagePromise;
    await r2b1UrlPage.waitForURL(`${localOrigin}/p?term=1%EF%BC%86tag=2`, { timeout: 10000 });
    assert(
      r2b1UrlPage.url() === `${localOrigin}/p?term=1%EF%BC%86tag=2`,
      `R2-B1 fullwidth query URL opened wrong target: ${r2b1UrlPage.url()}`,
    );
    await r2b1UrlPage.close();
    await page.bringToFront();
    allowUserClickedLocalNav = false;

    // Light background preset switcher + anti-FOUC delayed reload + S3 dynamic dark focus recovery
    await selectThemeFromDropdown(page, '浅色');
    await page.locator('#themeBtn').click();
    await page.waitForSelector('#themeMenu:not([hidden])', { timeout: 3000 });
    await page.locator('#themeMenu [data-light-bg-option="slate"]').click();
    await page.waitForFunction(
      () =>
        document.documentElement.dataset.lightBg === 'slate' &&
        window.localStorage.getItem('bn_light_bg_cache') === 'slate',
      undefined,
      { timeout: 5000 },
    );
    const slateBgCheck = await page.evaluate(async () => ({
      bg: window.getComputedStyle(document.documentElement).backgroundColor,
      stored: (await chrome.storage.local.get('lightBg')).lightBg,
      menuStillOpen: !document.getElementById('themeMenu')?.hidden,
    }));
    assert(
      slateBgCheck.bg === 'rgb(241, 245, 249)' &&
        slateBgCheck.stored === 'slate' &&
        slateBgCheck.menuStillOpen === true,
      `Light background slate preset check failed: ${JSON.stringify(slateBgCheck)}`,
    );

    // S3: While focus is on a light-bg swatch, cross-tab switch to dark unmounts swatch row -> focus MUST stay inside #themeMenu (NOT document.body)!
    await page.locator('#themeMenu [data-light-bg-option="slate"]').focus();
    await page.evaluate(async () => {
      await chrome.storage.local.set({ theme: 'dark' });
    });
    await page.waitForFunction(() => document.documentElement.dataset.tone === 'dark', undefined, {
      timeout: 5000,
    });
    const s3FocusAudit = await page.evaluate(() => ({
      activeTag: document.activeElement?.tagName,
      insideMenu: Boolean(document.getElementById('themeMenu')?.contains(document.activeElement)),
      swatchesCount: document.querySelectorAll('#themeMenu .light-bg-swatch').length,
    }));
    assert(
      s3FocusAudit.swatchesCount === 0 && s3FocusAudit.insideMenu === true,
      `S3 focus dropped to body on dynamic switch to dark: ${JSON.stringify(s3FocusAudit)}`,
    );
    await selectThemeFromDropdown(page, '浅色');

    // Delayed authoritative read on reload -> zero flash back to 'paper'
    const lightBgPage = await context.newPage();
    await lightBgPage.emulateMedia({ colorScheme: 'light' });
    await lightBgPage.addInitScript(() => {
      window.__lightBgHistory = [];
      const rec = () => {
        const v = document.documentElement?.dataset.lightBg;
        if (v && window.__lightBgHistory[window.__lightBgHistory.length - 1] !== v) {
          window.__lightBgHistory.push(v);
        }
      };
      const mo = new window.MutationObserver(rec);
      mo.observe(document, { subtree: true, attributes: true, attributeFilter: ['data-light-bg'] });
      if (window.chrome?.storage?.local?.get) {
        const origGet = window.chrome.storage.local.get.bind(window.chrome.storage.local);
        window.chrome.storage.local.get = (...args) =>
          new Promise((resolve, reject) => {
            setTimeout(() => Promise.resolve(origGet(...args)).then(resolve, reject), 350);
          });
      }
    });
    await lightBgPage.goto(extNewtabUrl, { waitUntil: 'domcontentloaded' });
    await lightBgPage.waitForFunction(() => document.documentElement.dataset.appReady === '1', undefined, {
      timeout: 10000,
    });
    await lightBgPage.waitForTimeout(450);
    const lightBgFouc = await lightBgPage.evaluate(() => ({
      history: window.__lightBgHistory,
      lightBg: document.documentElement.dataset.lightBg,
      bg: window.getComputedStyle(document.documentElement).backgroundColor,
    }));
    assert(
      !lightBgFouc.history.includes('paper') &&
        lightBgFouc.lightBg === 'slate' &&
        lightBgFouc.bg === 'rgb(241, 245, 249)',
      `Light background anti-FOUC failed on delayed reload: ${JSON.stringify(lightBgFouc)}`,
    );
    await lightBgPage.close();

    // B3: Re-bring original page to front & reopen #themeMenu if focus loss closed it (Chrome 134 safe!)
    await page.bringToFront();
    if (await page.locator('#themeMenu').isHidden()) {
      await page.locator('#themeBtn').click();
    }
    await page.waitForSelector('#themeMenu:not([hidden])', { timeout: 3000 });
    await page.locator('#themeMenu [data-light-bg-option="paper"]').click();
    await page.keyboard.press('Escape');
    await page.evaluate(async (f) => {
      for (const id of [
        f.bInspectId,
        f.bWzypId,
        f.bWzypOtherId,
        f.bCaseUpperId,
        f.bCaseLowerId,
        f.bDocsSlashId,
        f.bDocsBareId,
        f.bAmpAsciiId,
        f.bAmpFullwidthId,
      ]) {
        await chrome.bookmarks.remove(id);
      }
    }, polishFixtures);

    // 13. v0.2.0: allowlist pages, widescreen columns, folder search, bookmark-manager entry,
    //     multi-tab home-folder memory, and deleted-folder protection during a refresh outage.
    const v2 = await page.evaluate(
      async ({ barId, origin }) => {
        const fVps = await chrome.bookmarks.create({ parentId: barId, title: 'VPS' });
        const bVpsOne = await chrome.bookmarks.create({ parentId: fVps.id, title: 'Server One', url: `${origin}/s1` });
        const fVpsSub = await chrome.bookmarks.create({ parentId: fVps.id, title: 'VPS Panels' });
        await chrome.bookmarks.create({ parentId: fVpsSub.id, title: 'Panel', url: `${origin}/s2` });
        const fAi = await chrome.bookmarks.create({ parentId: barId, title: 'AI Tools' });
        await chrome.bookmarks.create({ parentId: fAi.id, title: 'Chat', url: `${origin}/ai-chat` });
        const fInternal = await chrome.bookmarks.create({ parentId: barId, title: 'Internal Pages' });
        const internal = {};
        for (const name of ['bookmarks', 'history', 'downloads', 'settings']) {
          const b = await chrome.bookmarks.create({
            parentId: fInternal.id,
            title: `Open ${name}`,
            url: `chrome://${name}/`,
          });
          internal[name] = b.id;
        }
        const fTemp = await chrome.bookmarks.create({ parentId: barId, title: 'Temp Last' });
        return {
          fVpsId: fVps.id,
          bVpsOneId: bVpsOne.id,
          fVpsSubId: fVpsSub.id,
          fAiId: fAi.id,
          fInternalId: fInternal.id,
          fTempId: fTemp.id,
          internal,
        };
      },
      { barId: seeded.barId, origin: localOrigin },
    );

    const h1Text = (p) => p.evaluate(() => document.querySelector('h1.sec-title')?.textContent ?? '');
    const gotoFolderBySidebar = async (p, label) => {
      await p.locator(`#sidebar .folder-btn[aria-label="${label}"]`).click();
      await p.waitForFunction((l) => document.querySelector('h1.sec-title')?.textContent === l, label, {
        timeout: 5000,
      });
    };
    const waitToast = (p, text) =>
      p.waitForFunction((t) => document.getElementById('toast')?.textContent === t, text, { timeout: 4000 });
    /** New tab: records every H1 text rendered from the very first commit (detects start-folder flashes). */
    const openTrackedTab = async () => {
      const p = await context.newPage();
      await p.addInitScript(() => {
        window.__h1Log = [];
        const record = () => {
          const t = document.querySelector('h1.sec-title')?.textContent;
          if (t && window.__h1Log[window.__h1Log.length - 1] !== t) window.__h1Log.push(t);
        };
        new window.MutationObserver(record).observe(document, { childList: true, subtree: true, characterData: true });
      });
      await p.goto(extNewtabUrl, { waitUntil: 'domcontentloaded' });
      await p.waitForFunction(() => document.documentElement.dataset.appReady === '1', undefined, { timeout: 10000 });
      return p;
    };
    const assertStartFolder = async (p, expected, label) => {
      const log = await p.evaluate(() => window.__h1Log);
      assert(
        log.length >= 1 && log.every((t) => t === expected),
        `${label}: expected new tab to start at「${expected}」without flashing other folders, saw ${JSON.stringify(log)}`,
      );
    };
    const wrapTabsCreate = (p) =>
      p.evaluate(() => {
        window.__createCalls = [];
        if (!window.__origTabsCreate) window.__origTabsCreate = chrome.tabs.create.bind(chrome.tabs);
        chrome.tabs.create = (props) => {
          window.__createCalls.push(props);
          return window.__origTabsCreate(props);
        };
      });
    const waitForPageUrl = async (prefix) => {
      for (let i = 0; i < 50; i++) {
        const found = context.pages().find((p) => p.url().startsWith(prefix));
        if (found) return found;
        await page.waitForTimeout(100);
      }
      return null;
    };

    await page.locator('#sidebar .folder-btn').first().click();
    await page.waitForSelector(`[data-bookmark-id="${v2.internal.settings}"]`, { timeout: 5000 });
    const barLabel = await h1Text(page);

    // 13a. Four new allowlisted root pages: left-click foreground, middle-click background
    for (const name of ['bookmarks', 'history', 'downloads', 'settings']) {
      const id = v2.internal[name];
      const expectedUrl = `chrome://${name}/`;
      const before = await page.evaluate(async () => {
        const cur = await chrome.tabs.getCurrent();
        const tabs = await chrome.tabs.query({ windowId: cur.windowId });
        return { windowId: cur.windowId, ids: tabs.map((t) => t.id) };
      });
      await page.locator(`[data-bookmark-id="${id}"]`).click({ button: 'middle' });
      const bgPage = await waitForPageUrl(expectedUrl);
      assert(Boolean(bgPage), `Middle-click on ${expectedUrl} did not open a background tab`);
      const afterBg = await page.evaluate(async (winId) => {
        const cur = await chrome.tabs.getCurrent();
        const tabs = await chrome.tabs.query({ windowId: winId });
        return { sourceActive: cur?.active, tabs: tabs.map((t) => ({ id: t.id, active: t.active })) };
      }, before.windowId);
      const bgAdded = afterBg.tabs.filter((t) => !before.ids.includes(t.id));
      assert(
        bgAdded.length === 1 && bgAdded[0].active === false && afterBg.sourceActive === true,
        `Middle-click ${expectedUrl} background invariant failed: ${JSON.stringify(afterBg)}`,
      );
      await bgPage.close();

      await page.locator(`[data-bookmark-id="${id}"]`).click();
      const fgPage = await waitForPageUrl(expectedUrl);
      assert(Boolean(fgPage), `Left-click on ${expectedUrl} did not open a foreground tab`);
      const afterFg = await page.evaluate(async (winId) => {
        const tabs = await chrome.tabs.query({ windowId: winId });
        return tabs.map((t) => ({ id: t.id, active: t.active }));
      }, before.windowId);
      const fgAdded = afterFg.filter((t) => !before.ids.includes(t.id));
      assert(
        fgAdded.length === 1 && fgAdded[0].active === true && page.url() === extNewtabUrl,
        `Left-click ${expectedUrl} foreground invariant failed: ${JSON.stringify(afterFg)}`,
      );
      await fgPage.close();
      await page.bringToFront();
    }

    // 13b. Widescreen: 4 / 5 / 6 columns by the scroll-area container width (not the window width)
    const originalViewport = page.viewportSize() ?? { width: 1440, height: 900 };
    if ((await page.getAttribute('#viewGrid', 'aria-pressed')) !== 'true') await page.click('#viewGrid');
    const measureColumns = async (containerWidth) => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const offset = await page.evaluate(
          () => window.innerWidth - (document.getElementById('scrollArea')?.clientWidth ?? 0),
        );
        await page.setViewportSize({ width: containerWidth + offset, height: 900 });
        await page.waitForTimeout(80);
        const state = await page.evaluate(() => {
          const grid = document.querySelector('#main .grid');
          return {
            width: document.getElementById('scrollArea')?.clientWidth ?? 0,
            cols: grid ? window.getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length : 0,
            overflow: document.scrollingElement.scrollWidth > document.scrollingElement.clientWidth,
          };
        });
        if (state.width === containerWidth) return state;
      }
      throw new Error(`[test:e2e] could not size scroll-area to ${containerWidth}px`);
    };
    for (const [width, expected] of [
      [1359, 4],
      [1360, 5],
      [1639, 5],
      [1640, 6],
    ]) {
      const state = await measureColumns(width);
      assert(
        state.cols === expected && !state.overflow,
        `Widescreen columns at container ${width}px: expected ${expected}, got ${JSON.stringify(state)}`,
      );
    }
    const widescreenLog = [];
    for (const collapsed of [false, true]) {
      if ((await page.getAttribute('#toggleSide', 'aria-expanded')) === String(collapsed)) {
        await page.click('#toggleSide');
      }
      for (const width of [1600, 1920]) {
        await page.setViewportSize({ width, height: 900 });
        await page.waitForTimeout(80);
        widescreenLog.push(
          await page.evaluate(
            ({ w, c }) => ({
              window: w,
              sidebarCollapsed: c,
              container: document.getElementById('scrollArea')?.clientWidth,
              cols: window.getComputedStyle(document.querySelector('#main .grid')).gridTemplateColumns.split(' ').length,
              overflow: document.scrollingElement.scrollWidth > document.scrollingElement.clientWidth,
            }),
            { w: width, c: collapsed },
          ),
        );
      }
    }
    assert(widescreenLog.every((r) => !r.overflow), `Widescreen horizontal overflow: ${JSON.stringify(widescreenLog)}`);
    console.log(`[test:e2e] widescreen columns: ${JSON.stringify(widescreenLog)}`);
    if ((await page.getAttribute('#toggleSide', 'aria-expanded')) !== 'true') await page.click('#toggleSide');
    await page.setViewportSize(originalViewport);

    // 13c. Section-level bookmark-manager entry (hover / focus revealed) deep-links the folder
    await wrapTabsCreate(page);
    const secManager = page.locator(`.sec-manager[data-manager-folder-id="${v2.fVpsId}"]`);
    await secManager.hover();
    await secManager.click();
    const managerPage = await waitForPageUrl('chrome://bookmarks/');
    const secCalls = await page.evaluate(() => window.__createCalls);
    assert(
      Boolean(managerPage) &&
        secCalls.length === 1 &&
        secCalls[0].url === `chrome://bookmarks/?id=${v2.fVpsId}` &&
        secCalls[0].active === true &&
        page.url() === extNewtabUrl,
      `Section manager entry failed: ${JSON.stringify(secCalls)}`,
    );
    await managerPage.close();
    await page.bringToFront();
    await wrapTabsCreate(page);
    await secManager.hover();
    await secManager.click({ button: 'middle' });
    const managerBgPage = await waitForPageUrl('chrome://bookmarks/');
    const secBgCalls = await page.evaluate(() => window.__createCalls);
    assert(
      Boolean(managerBgPage) && secBgCalls.length === 1 && secBgCalls[0].active === false,
      `Section manager middle-click must open in background: ${JSON.stringify(secBgCalls)}`,
    );
    await managerBgPage.close();
    await page.bringToFront();

    // 13d. Folder search: `vps` lists the folder group first and selects the folder; Cmd/Ctrl+Enter is refused;
    //      Enter switches folder, focuses the new H1 and remembers it for new tabs
    await page.locator('#toggleSide').focus();
    await page.keyboard.press('/');
    await page.waitForFunction(() => document.getElementById('searchDlg')?.open === true, undefined, { timeout: 3000 });
    await page.fill('#q', 'vps');
    await page.waitForSelector(`[data-search-folder-id="${v2.fVpsId}"][aria-selected="true"]`, { timeout: 5000 });
    const folderGroupAudit = await page.evaluate(() => {
      const first = document.querySelector('#results [role="option"]');
      const group = document.getElementById('folderResults');
      return {
        firstIsFolder: first?.hasAttribute('data-search-folder-id') ?? false,
        groupRole: group?.getAttribute('role'),
        groupLabel: group?.getAttribute('aria-label'),
        activeDesc: document.getElementById('q')?.getAttribute('aria-activedescendant'),
      };
    });
    assert(
      folderGroupAudit.firstIsFolder &&
        folderGroupAudit.groupRole === 'group' &&
        folderGroupAudit.groupLabel === '目录' &&
        folderGroupAudit.activeDesc === `search-opt-f-${v2.fVpsId}`,
      `Folder search group audit failed: ${JSON.stringify(folderGroupAudit)}`,
    );
    const tabsBeforeFolderBg = context.pages().length;
    await page.keyboard.press(`${modKey}+Enter`);
    await page.waitForFunction(
      () => document.getElementById('cmdStatus')?.textContent === '目录不支持后台打开',
      undefined,
      { timeout: 3000 },
    );
    assert(context.pages().length === tabsBeforeFolderBg, 'Cmd/Ctrl+Enter on a folder result opened a tab');
    await page.keyboard.press('Enter');
    await page.waitForFunction(
      (label) =>
        document.getElementById('searchDlg')?.open === false &&
        document.querySelector('h1.sec-title')?.textContent === label &&
        document.activeElement === document.querySelector('h1.sec-title'),
      'VPS',
      { timeout: 5000 },
    );
    await page.waitForTimeout(200);
    const afterFolderNav = await page.evaluate(() => ({
      focusIsH1: document.activeElement === document.querySelector('h1.sec-title'),
      last: localStorage.getItem('bn_last_folder'),
    }));
    assert(
      afterFolderNav.focusIsH1 && afterFolderNav.last === v2.fVpsId,
      `Folder search navigation must keep focus on H1 and remember the folder: ${JSON.stringify(afterFolderNav)}`,
    );

    // 13e. Home memory case 1 + 5: a new tab starts directly at the last visited folder (no bookmarks-bar flash)
    const tabB = await openTrackedTab();
    await assertStartFolder(tabB, 'VPS', 'Home case 1');

    // Case 2: B navigates elsewhere -> A does not jump; the next new tab follows B
    await gotoFolderBySidebar(tabB, 'AI Tools');
    assert((await h1Text(page)) === 'VPS', 'Home case 2: tab A jumped after tab B navigated');
    const tabC = await openTrackedTab();
    await assertStartFolder(tabC, 'AI Tools', 'Home case 2');
    await tabC.close();

    // 13f. H1 bookmark-manager entry on a non-root folder: url + active asserted at the call site
    await wrapTabsCreate(tabB);
    await tabB.locator(`.head-action-btn[data-manager-folder-id="${v2.fAiId}"]`).click();
    const managerFromH1 = await waitForPageUrl('chrome://bookmarks/');
    const h1Calls = await tabB.evaluate(() => window.__createCalls);
    assert(
      Boolean(managerFromH1) &&
        h1Calls.length === 1 &&
        h1Calls[0].url === `chrome://bookmarks/?id=${v2.fAiId}` &&
        h1Calls[0].active === true &&
        !tabB.isClosed(),
      `H1 manager entry failed: ${JSON.stringify(h1Calls)}`,
    );
    await managerFromH1.close();
    await page.bringToFront();

    // Case 4: pin VPS as home (toast only after the grouped write is confirmed) -> new tabs open VPS;
    //         switching to "bookmarks bar" never moves already-open tabs
    await page.locator('#setHomeBtn').click();
    await waitToast(page, '已将「VPS」设为新标签页首页');
    assert((await page.getAttribute('#setHomeBtn', 'aria-pressed')) === 'true', 'Set-as-home button not pressed');
    const tabD = await openTrackedTab();
    await assertStartFolder(tabD, 'VPS', 'Home case 4 (fixed)');
    await tabD.close();
    await page.bringToFront();
    await page.click('#themeBtn');
    await page.click('[data-home-mode="bookmarks-bar"]');
    await page.waitForSelector('[data-home-mode="bookmarks-bar"][aria-checked="true"]', { timeout: 3000 });
    await page.keyboard.press('Escape');
    assert(
      (await h1Text(page)) === 'VPS' && (await h1Text(tabB)) === 'AI Tools',
      'Home case 4: changing the home mode moved an already-open tab',
    );
    const tabE = await openTrackedTab();
    await assertStartFolder(tabE, barLabel, 'Home case 4 (bookmarks bar)');
    await tabE.close();
    await tabB.close();
    await page.bringToFront();

    // Case 3: last-visited folder deleted -> new tab falls back to the bookmarks bar
    await page.click('#themeBtn');
    await page.click('[data-home-mode="last"]');
    await page.waitForSelector('[data-home-mode="last"][aria-checked="true"]', { timeout: 3000 });
    await page.keyboard.press('Escape');
    await gotoFolderBySidebar(page, 'Temp Last');
    await page.evaluate((id) => chrome.bookmarks.removeTree(id), v2.fTempId);
    await page.waitForFunction((l) => document.querySelector('h1.sec-title')?.textContent === l, barLabel, {
      timeout: 5000,
    });
    const tabF = await openTrackedTab();
    await assertStartFolder(tabF, barLabel, 'Home case 3');
    await tabF.close();
    await page.bringToFront();

    // 13g. Deleted-folder protection: with refresh failing, a removed subfolder chip must not navigate;
    //      Case 7: the pinned folder is deleted -> new tab shows the bookmarks bar + broken state in the menu
    await gotoFolderBySidebar(page, 'VPS');
    await page.locator('#setHomeBtn').click();
    await waitToast(page, '已将「VPS」设为新标签页首页');
    await page.locator('#sidebar .folder-btn').first().click();
    await page.waitForSelector(`.sub-chip[data-folder-id="${v2.fVpsSubId}"]`, { timeout: 5000 });
    await page.evaluate(async (fVpsId) => {
      window.__origGetTree2 = chrome.bookmarks.getTree.bind(chrome.bookmarks);
      chrome.bookmarks.getTree = () => Promise.reject(new Error('Injected getTree outage (v0.2.0)'));
      await chrome.bookmarks.removeTree(fVpsId);
    }, v2.fVpsId);
    await page.waitForSelector('.banner.is-warn .banner-btn', { timeout: 5000 });
    assert(
      (await page.locator(`.sub-chip[data-folder-id="${v2.fVpsSubId}"]`).count()) === 1,
      'Stale snapshot should still show the removed subfolder chip during the outage',
    );
    await page.locator(`.sub-chip[data-folder-id="${v2.fVpsSubId}"]`).click();
    await waitToast(page, '该目录已被删除或移动，正在刷新');
    assert((await h1Text(page)) === barLabel, 'Removed subfolder chip navigated during refresh outage');
    await page.evaluate(() => {
      chrome.bookmarks.getTree = window.__origGetTree2;
    });
    await page.locator('.banner.is-warn .banner-btn').click();
    await page.waitForFunction(
      (id) => document.querySelector(`.sub-chip[data-folder-id="${id}"]`) === null,
      v2.fVpsSubId,
      { timeout: 5000 },
    );
    const tabG = await openTrackedTab();
    await assertStartFolder(tabG, barLabel, 'Home case 7');
    await tabG.click('#themeBtn');
    const brokenText = await tabG.locator('.pref-warn').textContent();
    assert(
      brokenText?.includes('固定目录已不存在，新标签页将回退到书签栏') && brokenText.includes('改为当前目录'),
      `Home case 7: broken fixed-folder state missing: ${brokenText}`,
    );
    await tabG.click('[data-home-mode="last"]');
    await tabG.waitForSelector('[data-home-mode="last"][aria-checked="true"]', { timeout: 3000 });
    await tabG.close();
    await page.bringToFront();

    // 13h. B4 (v0.2.0 r2): while the authoritative settings read is pending and after it timed out
    //      (fallback), switching the home mode must NOT overwrite the stored pinned folder ID with the
    //      unknown default ''. When the read finally succeeds, the new tab re-resolves to the pinned folder.
    await page.evaluate((id) => chrome.storage.local.set({ homeFolderMode: 'fixed', homeFolderId: id }), v2.fAiId);
    const storedHome = () =>
      page.evaluate(() => chrome.storage.local.get(['homeFolderMode', 'homeFolderId']));
    const tabH = await context.newPage();
    await tabH.addInitScript(() => {
      const origGet = window.chrome.storage.local.get.bind(window.chrome.storage.local);
      let gated = false;
      window.chrome.storage.local.get = (...args) => {
        const keys = args[0];
        const isSettingsRead = Array.isArray(keys) && keys.includes('homeFolderMode');
        if (!isSettingsRead || gated) return origGet(...args);
        gated = true;
        return new Promise((resolve) => {
          window.__releaseSettingsGet = () => resolve(origGet(...args));
        });
      };
    });
    await tabH.goto(extNewtabUrl, { waitUntil: 'domcontentloaded' });
    await tabH.waitForFunction(() => document.documentElement.dataset.appReady === '1', undefined, { timeout: 10000 });
    const tryHomeSwitches = async (phase) => {
      // force: the radios are aria-disabled; the point is that a click still writes nothing
      await tabH.click('[data-home-mode="bookmarks-bar"]', { force: true });
      await tabH.click('[data-home-mode="last"]', { force: true });
      await tabH.locator('[data-home-mode="last"]').focus();
      await tabH.keyboard.press('ArrowDown');
      await tabH.waitForTimeout(200);
      const st = await storedHome();
      assert(
        st.homeFolderMode === 'fixed' && st.homeFolderId === v2.fAiId,
        `B4 ${phase}: home-mode switch overwrote stored settings: ${JSON.stringify(st)}`,
      );
    };
    // Phase 1: pending (store timeout is 1500ms; appReady comes ~150ms after the tree)
    await tabH.click('#themeBtn');
    const pendingNote = await tabH.locator('#homeModeLocked').textContent();
    assert(pendingNote?.includes('正在读取首页设置'), `B4 pending: locked note missing: ${pendingNote}`);
    await tryHomeSwitches('pending');
    // Phase 2: fallback after the store timeout
    await tabH.waitForFunction(
      () => document.getElementById('homeModeLocked')?.textContent?.includes('读取失败'),
      undefined,
      { timeout: 5000 },
    );
    await tryHomeSwitches('fallback');
    // Phase 3: the late authoritative read succeeds -> menu unlocks, start folder re-resolves to the pin
    await tabH.evaluate(() => window.__releaseSettingsGet?.());
    await tabH.waitForSelector('[data-home-mode="fixed"][aria-checked="true"]', { timeout: 5000 });
    assert((await tabH.locator('#homeModeLocked').count()) === 0, 'B4 ready: home mode group still locked');
    await tabH.waitForFunction(() => document.querySelector('h1.sec-title')?.textContent === 'AI Tools', undefined, {
      timeout: 5000,
    });
    await tabH.close();
    await page.bringToFront();
    await page.evaluate(() => chrome.storage.local.set({ homeFolderMode: 'last' }));

    await page.evaluate(async (ids) => {
      for (const id of ids) await chrome.bookmarks.removeTree(id);
    }, [v2.fAiId, v2.fInternalId]);

    // 14. v0.3.0 M1: persisted tree expansion / section collapse (explicit only, incremental, cross-tab),
    //     safe pruning, storage fault tolerance, sidebar scroll-in, Alt+click, count badges, card-meta tooltip
    const m1 = await page.evaluate(
      async ({ barId, origin }) => {
        const root = await chrome.bookmarks.create({ parentId: barId, title: 'P1 Root' });
        await chrome.bookmarks.create({ parentId: root.id, title: 'P1 Root Link', url: `${origin}/p1-root` });
        const x = await chrome.bookmarks.create({ parentId: root.id, title: 'P1 X' });
        await chrome.bookmarks.create({ parentId: x.id, title: 'P1 X Link 1', url: `${origin}/p1-x1` });
        await chrome.bookmarks.create({ parentId: x.id, title: 'P1 X Link 2', url: `${origin}/p1-x2` });
        const xSub = await chrome.bookmarks.create({ parentId: x.id, title: 'P1 X Sub' });
        for (let i = 0; i < 3; i++) {
          await chrome.bookmarks.create({ parentId: xSub.id, title: `P1 X Sub Link ${i}`, url: `${origin}/p1-xs${i}` });
        }
        const y = await chrome.bookmarks.create({ parentId: root.id, title: 'P1 Y' });
        const ySub = await chrome.bookmarks.create({ parentId: y.id, title: 'P1 Y Sub' });
        const deep = await chrome.bookmarks.create({ parentId: root.id, title: 'P1 Deep' });
        const l2 = await chrome.bookmarks.create({ parentId: deep.id, title: 'P1 L2' });
        const l3 = await chrome.bookmarks.create({ parentId: l2.id, title: 'P1 L3' });
        await chrome.bookmarks.create({ parentId: l3.id, title: 'P1 L3 Link', url: `${origin}/p1-l3` });
        const meta = await chrome.bookmarks.create({
          parentId: root.id,
          title: 'Meta',
          url: 'https://a-very-long-subdomain-for-tooltip-checks.another-long-label-example.example/secret?token=abc',
        });
        const pads = [];
        for (let i = 0; i < 40; i++) {
          const f = await chrome.bookmarks.create({ parentId: root.id, title: `P1 Pad ${String(i).padStart(2, '0')}` });
          pads.push(f.id);
        }
        return {
          rootId: root.id, xId: x.id, xSubId: xSub.id, yId: y.id, ySubId: ySub.id,
          deepId: deep.id, l2Id: l2.id, l3Id: l3.id, metaId: meta.id, pads,
        };
      },
      { barId: seeded.barId, origin: localOrigin },
    );
    const uiKeys = ['bn_expanded', 'bn_tree_collapsed', 'bn_collapsed'];
    const readUi = (p) =>
      p.evaluate((keys) => Object.fromEntries(keys.map((k) => [k, JSON.parse(localStorage.getItem(k) ?? '[]')])), uiKeys);
    const discExpanded = (p, id) =>
      p.evaluate((fid) => document.getElementById(`disc-${fid}`)?.getAttribute('aria-expanded') ?? 'missing', id);
    const openTabAt = async (folderId) => {
      await page.evaluate((id) => localStorage.setItem('bn_last_folder', id), folderId);
      return openTrackedTab();
    };
    await page.evaluate((keys) => keys.forEach((k) => localStorage.removeItem(k)), uiKeys);
    await page.waitForSelector(`#disc-${m1.rootId}`, { timeout: 5000 });

    // 14a. Auto-expanded parent chain is runtime only: starting at L3 expands Root/Deep/L2 but writes nothing
    const p1TabDeep = await openTabAt(m1.l3Id);
    await assertStartFolder(p1TabDeep, 'P1 L3', 'M1 deep start');
    for (const id of [m1.rootId, m1.deepId, m1.l2Id]) {
      assert((await discExpanded(p1TabDeep, id)) === 'true', `M1: ancestor ${id} not auto-expanded`);
    }
    await p1TabDeep.waitForTimeout(300);
    let ui = await readUi(p1TabDeep);
    assert(
      ui.bn_expanded.length === 0 && ui.bn_tree_collapsed.length === 0,
      `M1: auto parent chain must not be persisted: ${JSON.stringify(ui)}`,
    );
    await p1TabDeep.close();
    const p1TabBar = await openTabAt(seeded.barId);
    assert((await discExpanded(p1TabBar, m1.rootId)) === 'false', 'M1: auto-expanded chain was restored in a new tab');
    await p1TabBar.close();

    // 14b. Cross-tab incremental saves: A and B open from the same state; A expands X, B expands Y -> C has both
    await page.bringToFront();
    const p1TabA = await openTabAt(seeded.barId);
    const p1TabB = await openTabAt(seeded.barId);
    await p1TabA.click(`#disc-${m1.rootId}`);
    await p1TabA.click(`#disc-${m1.xId}`);
    await p1TabB.click(`#disc-${m1.rootId}`);
    await p1TabB.click(`#disc-${m1.yId}`);
    ui = await readUi(p1TabB);
    for (const id of [m1.rootId, m1.xId, m1.yId]) {
      assert(ui.bn_expanded.includes(id), `M1 cross-tab: ${id} missing from bn_expanded ${JSON.stringify(ui)}`);
    }
    await p1TabA.close();
    await p1TabB.close();
    const p1TabC = await openTabAt(seeded.barId);
    for (const id of [m1.rootId, m1.xId, m1.yId]) {
      assert((await discExpanded(p1TabC, id)) === 'true', `M1 cross-tab: ${id} not restored in tab C`);
    }
    await p1TabC.close();

    // 14c. The active folder's explicit collapse is respected on restore and on explicit re-navigation
    const p1TabR = await openTabAt(m1.rootId);
    assert((await discExpanded(p1TabR, m1.rootId)) === 'true', 'M1: active Root should be expanded (explicit)');
    await p1TabR.click(`#disc-${m1.rootId}`);
    ui = await readUi(p1TabR);
    assert(
      ui.bn_tree_collapsed.includes(m1.rootId) && !ui.bn_expanded.includes(m1.rootId),
      `M1: explicit collapse not stored: ${JSON.stringify(ui)}`,
    );
    await p1TabR.locator(`#sidebar .folder-btn[aria-label="P1 Root"]`).click();
    await p1TabR.waitForTimeout(150);
    assert((await discExpanded(p1TabR, m1.rootId)) === 'false', 'M1: re-navigation re-expanded an explicitly collapsed folder');
    await p1TabR.close();
    const p1TabR2 = await openTabAt(m1.rootId);
    assert((await discExpanded(p1TabR2, m1.rootId)) === 'false', 'M1: explicit collapse of the active folder not restored');
    // ...while a descendant start still auto-expands it (ancestor rule) without un-storing the collapse
    await p1TabR2.close();
    const p1TabX = await openTabAt(m1.xSubId);
    assert((await discExpanded(p1TabX, m1.rootId)) === 'true', 'M1: collapsed ancestor not auto-expanded for a deeper start');
    ui = await readUi(p1TabX);
    assert(ui.bn_tree_collapsed.includes(m1.rootId), 'M1: ancestor auto-expansion overwrote the explicit collapse');
    await p1TabX.close();
    // Same-tab round trips (r1 B1): A explicitly collapsed -> enter child B (A auto-expands) -> back to A
    // keeps A collapsed; leaving the branch folds the old auto-expansion back; stored intent untouched
    const p1TabRT = await openTabAt(m1.rootId);
    const storedBeforeRT = await readUi(p1TabRT);
    assert((await discExpanded(p1TabRT, m1.rootId)) === 'false', 'M1 RT: Root should start collapsed (explicit)');
    await p1TabRT.locator('.sec-link', { hasText: 'P1 X' }).first().click();
    await p1TabRT.waitForFunction(() => document.querySelector('h1.sec-title')?.textContent === 'P1 X', undefined, { timeout: 5000 });
    assert((await discExpanded(p1TabRT, m1.rootId)) === 'true', 'M1 RT: Root not auto-expanded as an ancestor of X');
    await p1TabRT.locator('.breadcrumb button', { hasText: 'P1 Root' }).click();
    await p1TabRT.waitForFunction(() => document.querySelector('h1.sec-title')?.textContent === 'P1 Root', undefined, { timeout: 5000 });
    assert((await discExpanded(p1TabRT, m1.rootId)) === 'false', 'M1 RT: A -> B -> A re-expanded the explicitly collapsed A');
    await p1TabRT.locator('.sec-link', { hasText: 'P1 X' }).first().click();
    await p1TabRT.waitForFunction(() => document.querySelector('h1.sec-title')?.textContent === 'P1 X', undefined, { timeout: 5000 });
    await p1TabRT.locator('#sidebar .folder-btn').first().click();
    await p1TabRT.waitForFunction((l) => document.querySelector('h1.sec-title')?.textContent === l, barLabel, { timeout: 5000 });
    assert((await discExpanded(p1TabRT, m1.rootId)) === 'false', 'M1 RT: leaving the branch left the old auto-expansion behind');
    // S1: the active folder moved under a collapsed folder -> its new ancestors expand so the row stays visible
    await p1TabRT.locator('#sidebar .folder-btn[aria-label="P1 Root"]').click();
    await p1TabRT.waitForFunction(() => document.querySelector('h1.sec-title')?.textContent === 'P1 Root', undefined, { timeout: 5000 });
    await p1TabRT.locator('.sec-link', { hasText: 'P1 X' }).first().click();
    await p1TabRT.waitForFunction(() => document.querySelector('h1.sec-title')?.textContent === 'P1 X', undefined, { timeout: 5000 });
    assert((await discExpanded(p1TabRT, m1.deepId)) === 'false', 'M1 S1: Deep should be collapsed before the move');
    await p1TabRT.evaluate(async ({ xId, deepId }) => chrome.bookmarks.move(xId, { parentId: deepId }), m1);
    await p1TabRT.waitForFunction((id) => document.getElementById(`disc-${id}`)?.getAttribute('aria-expanded') === 'true', m1.deepId, { timeout: 5000 });
    assert(
      (await p1TabRT.evaluate(() => document.querySelector('#sidebar .tree-row.active .folder-btn')?.getAttribute('aria-label'))) === 'P1 X',
      'M1 S1: active row not visible after its folder moved',
    );
    await p1TabRT.evaluate(async ({ xId, rootId }) => chrome.bookmarks.move(xId, { parentId: rootId, index: 1 }), m1);
    await p1TabRT.waitForTimeout(300);
    const storedAfterRT = await readUi(p1TabRT);
    assert(
      JSON.stringify(storedAfterRT.bn_expanded) === JSON.stringify(storedBeforeRT.bn_expanded) &&
        JSON.stringify(storedAfterRT.bn_tree_collapsed) === JSON.stringify(storedBeforeRT.bn_tree_collapsed),
      `M1 RT: navigation changed stored intent: ${JSON.stringify({ storedBeforeRT, storedAfterRT })}`,
    );
    await p1TabRT.close();
    await page.bringToFront();

    // 14d. Section collapse persists; Alt+click sets every section of the current folder in one go
    const p1TabS = await openTabAt(m1.rootId);
    const toggles = p1TabS.locator('main .sec-toggle');
    const toggleCount = await toggles.count();
    assert(toggleCount === 1 + 3 + 40, `M1: unexpected Root section count ${toggleCount}`);
    await p1TabS.click(`main .sec-toggle[aria-label="折叠 P1 X"]`);
    ui = await readUi(p1TabS);
    assert(
      JSON.stringify(ui.bn_collapsed) === JSON.stringify([`folder:${m1.rootId}:${m1.xId}`]),
      `M1: section collapse not stored: ${JSON.stringify(ui.bn_collapsed)}`,
    );
    // Alt+click an expanded toggle -> everything collapses (including the already-collapsed X, idempotent)
    await p1TabS.click(`main .sec-toggle[aria-label="折叠 P1 Root"]`, { modifiers: ['Alt'] });
    const expandedAfterAlt = await p1TabS.locator('main .sec-toggle[aria-expanded="true"]').count();
    assert(expandedAfterAlt === 0, `M1 Alt+click collapse: ${expandedAfterAlt} sections still expanded`);
    ui = await readUi(p1TabS);
    assert(ui.bn_collapsed.length === toggleCount, `M1 Alt+click: stored ${ui.bn_collapsed.length}/${toggleCount} keys`);
    await p1TabS.close();
    // All sections collapsed: a new tab must still become usable (no visible card to wait for)
    const p1TabAll = await openTabAt(m1.rootId);
    assert(
      (await p1TabAll.locator('main .sec-toggle[aria-expanded="true"]').count()) === 0 &&
        (await p1TabAll.locator('main .tile').count()) === 0,
      'M1: all-collapsed state not restored',
    );
    await p1TabAll.click(`main .sec-toggle[aria-label="展开 P1 Y"]`, { modifiers: ['Alt'] });
    assert(
      (await p1TabAll.locator('main .sec-toggle[aria-expanded="false"]').count()) === 0,
      'M1 Alt+click expand: some sections remained collapsed',
    );
    ui = await readUi(p1TabAll);
    assert(ui.bn_collapsed.length === 0, `M1 Alt+click expand: stale keys ${JSON.stringify(ui.bn_collapsed)}`);

    // 14e. Count badges: section header = direct links, chip = all descendant links
    const xBadge = await p1TabAll.locator(`main section:has(.sec-link[aria-label="进入目录 P1 X"]) h2 .count-badge`);
    assert((await xBadge.textContent()) === '2' && (await xBadge.getAttribute('title')) === '直属书签 2 个', 'M1: X direct badge');
    const chip = p1TabAll.locator(`.sub-chip[data-folder-id="${m1.xSubId}"]`);
    assert(
      (await chip.locator('.count-badge').textContent()) === '3' &&
        (await chip.getAttribute('aria-label')) === 'P1 X Sub，共含书签 3 个',
      'M1: X Sub descendant badge',
    );
    const deepChip = p1TabAll.locator(`.sub-chip[data-folder-id="${m1.l2Id}"] .count-badge`);
    assert((await deepChip.textContent()) === '1', 'M1: L2 chip should count the nested L3 link');

    // 14f. card-meta truncation tooltip shows the displayed host only (never rawUrl / query)
    await p1TabAll.hover(`[data-bookmark-id="${m1.metaId}"]`);
    await p1TabAll.waitForSelector('#tip', { timeout: 2000 });
    const tip = await p1TabAll.locator('#tip').textContent();
    assert(
      tip?.startsWith('Meta') && tip.includes('a-very-long-subdomain-for-tooltip-checks') && !tip.includes('token') && !tip.includes('secret'),
      `M1: card-meta tooltip wrong: ${tip}`,
    );

    // 14g. Sidebar scroll-in on active-folder change and on re-expanding the sidebar, not on plain refreshes
    if ((await discExpanded(p1TabAll, m1.rootId)) !== 'true') await p1TabAll.click(`#disc-${m1.rootId}`);
    const rowInView = (p, label) =>
      p.evaluate((l) => {
        const row = document.querySelector('#sidebar .tree-row.active');
        if (row?.querySelector('.folder-btn')?.getAttribute('aria-label') !== l) return false;
        const nav = document.querySelector('#sidebar .nav-scroll');
        if (!row || !nav) return false;
        const r = row.getBoundingClientRect();
        const n = nav.getBoundingClientRect();
        return r.top >= n.top - 1 && r.bottom <= n.bottom + 1;
      }, label);
    await p1TabAll.evaluate(() => { document.querySelector('#sidebar .nav-scroll').scrollTop = 0; });
    await p1TabAll.locator('.sec-link', { hasText: 'P1 Pad 39' }).click();
    await p1TabAll.waitForFunction(() => document.querySelector('h1.sec-title')?.textContent === 'P1 Pad 39', undefined, { timeout: 5000 });
    await p1TabAll.waitForTimeout(100);
    const navOverflow = await p1TabAll.evaluate(() => {
      const nav = document.querySelector('#sidebar .nav-scroll');
      return nav.scrollHeight > nav.clientHeight;
    });
    assert(navOverflow, 'M1 scroll-in: sidebar does not overflow; test data too small');
    assert(await rowInView(p1TabAll, 'P1 Pad 39'), 'M1 scroll-in: active row not scrolled into view after navigation');
    await p1TabAll.evaluate(() => { document.querySelector('#sidebar .nav-scroll').scrollTop = 0; });
    await p1TabAll.locator('main').focus();
    await p1TabAll.keyboard.press('[');
    await p1TabAll.waitForFunction(() => document.getElementById('sidebar')?.inert === true, undefined, { timeout: 3000 });
    await p1TabAll.keyboard.press('[');
    await p1TabAll.waitForFunction(() => document.getElementById('sidebar')?.inert === false, undefined, { timeout: 3000 });
    await p1TabAll.waitForTimeout(100);
    assert(await rowInView(p1TabAll, 'P1 Pad 39'), 'M1 scroll-in: active row not scrolled into view after re-expanding sidebar');
    await p1TabAll.evaluate(() => { document.querySelector('#sidebar .nav-scroll').scrollTop = 0; });
    await p1TabAll.evaluate(async (id) => {
      await chrome.bookmarks.create({ parentId: id, title: 'P1 refresh poke', url: 'https://poke.example/' });
    }, m1.ySubId);
    await p1TabAll.waitForTimeout(600);
    assert(
      (await p1TabAll.evaluate(() => document.querySelector('#sidebar .nav-scroll').scrollTop)) === 0,
      'M1 scroll-in: a plain snapshot refresh scrolled the sidebar',
    );
    await p1TabAll.close();
    await page.bringToFront();

    // 14h. Pruning: moved section key retired, deleted subtree pruned; nothing pruned during a refresh outage
    const PRUNE_WAIT = 2600;
    await page.evaluate(
      ({ rootId, xId, yId, deepId }) => {
        localStorage.setItem('bn_expanded', JSON.stringify([rootId, xId, yId, deepId]));
        localStorage.setItem('bn_collapsed', JSON.stringify([`folder:${rootId}:${xId}`, `direct:${deepId}`]));
      },
      m1,
    );
    await page.evaluate(async ({ xId, yId }) => chrome.bookmarks.move(xId, { parentId: yId }), m1);
    await page.waitForTimeout(PRUNE_WAIT);
    ui = await readUi(page);
    assert(
      !ui.bn_collapsed.includes(`folder:${m1.rootId}:${m1.xId}`) && ui.bn_collapsed.includes(`direct:${m1.deepId}`),
      `M1 prune: moved section key not retired / valid key lost: ${JSON.stringify(ui.bn_collapsed)}`,
    );
    assert(ui.bn_expanded.includes(m1.xId), 'M1 prune: a moved (still existing) folder was pruned from bn_expanded');
    // Outage: removing Deep while reads fail must not prune its entries (user-visible property; the failed read
    // commits no snapshot and Deep is invalidated. The refreshError / import gates themselves are unit-tested.)
    await page.evaluate(async (deepId) => {
      window.__origGetTree3 = chrome.bookmarks.getTree.bind(chrome.bookmarks);
      chrome.bookmarks.getTree = () => Promise.reject(new Error('Injected getTree outage (M1 prune)'));
      await chrome.bookmarks.removeTree(deepId);
    }, m1.deepId);
    await page.waitForSelector('.banner.is-warn .banner-btn', { timeout: 5000 });
    await page.waitForTimeout(PRUNE_WAIT);
    ui = await readUi(page);
    assert(
      ui.bn_expanded.includes(m1.deepId) && ui.bn_collapsed.includes(`direct:${m1.deepId}`),
      `M1 prune: entries pruned during a refresh outage: ${JSON.stringify(ui)}`,
    );
    await page.evaluate(() => {
      chrome.bookmarks.getTree = window.__origGetTree3;
    });
    await page.locator('.banner.is-warn .banner-btn').click();
    await page.waitForSelector('.banner.is-warn', { state: 'detached', timeout: 5000 });
    // Deleting Y's subtree (which now contains X) after recovery prunes Deep, Y and X
    await page.evaluate(async (yId) => chrome.bookmarks.removeTree(yId), m1.yId);
    await page.waitForTimeout(PRUNE_WAIT);
    ui = await readUi(page);
    assert(
      JSON.stringify(ui.bn_expanded) === JSON.stringify([m1.rootId]) && ui.bn_collapsed.length === 0,
      `M1 prune: deleted subtree entries not pruned: ${JSON.stringify(ui)}`,
    );

    // 14i. Storage fault tolerance: malformed / over-cap data and an unavailable store never break startup
    await page.evaluate((rootId) => {
      localStorage.setItem('bn_expanded', '{not json');
      const many = Array.from({ length: 620 }, (_, i) => `direct:junk${i}`);
      many.push(`direct:${rootId}`);
      localStorage.setItem('bn_collapsed', JSON.stringify(many));
    }, m1.rootId);
    const p1TabBad = await openTabAt(m1.rootId);
    assert(
      (await p1TabBad.locator('main .sec-toggle[aria-label="展开 P1 Root"]').count()) === 1,
      'M1 storage: most recent valid entry of an over-cap list not restored',
    );
    await p1TabBad.close();
    const p1TabNoStore = await context.newPage();
    await p1TabNoStore.addInitScript(() => {
      const blocked = new Set(['bn_expanded', 'bn_tree_collapsed', 'bn_collapsed']);
      const proto = window.Storage.prototype;
      const origGet = proto.getItem;
      const origSet = proto.setItem;
      proto.getItem = function (k) {
        if (blocked.has(k)) throw new Error('storage unavailable');
        return origGet.call(this, k);
      };
      proto.setItem = function (k, v) {
        if (blocked.has(k)) throw new Error('storage unavailable');
        return origSet.call(this, k, v);
      };
    });
    await p1TabNoStore.goto(extNewtabUrl, { waitUntil: 'domcontentloaded' });
    await p1TabNoStore.waitForFunction(() => document.documentElement.dataset.appReady === '1', undefined, { timeout: 10000 });
    await p1TabNoStore.locator('main .sec-toggle').first().click();
    await p1TabNoStore.locator('#sidebar .disclose-btn').first().click();
    await p1TabNoStore.waitForTimeout(PRUNE_WAIT);
    await p1TabNoStore.close();
    await page.bringToFront();
    await page.evaluate(async (rootId) => {
      await chrome.bookmarks.removeTree(rootId);
      for (const k of ['bn_expanded', 'bn_tree_collapsed', 'bn_collapsed']) localStorage.removeItem(k);
    }, m1.rootId);
    console.log('[test:e2e] M1 persistence / prune / Alt+click / badges / meta tooltip / sidebar scroll-in OK');

    // 15. v0.3.0 M3: host-word fuzzy (host highlight; IP / port / internal pages never enter) and mixed
    //     full-pinyin + initials (75, title highlight; folders unsupported)
    const m3 = await page.evaluate(
      async ({ barId, origin }) => {
        const f = await chrome.bookmarks.create({ parentId: barId, title: 'M3 Search' });
        const mk = async (title, url) => (await chrome.bookmarks.create({ parentId: f.id, title, url })).id;
        const duo = await mk('语言学习', 'https://www.duolingo.com/');
        const monHost = await mk('监控大屏', 'https://monitor.example/');
        const grafana = await mk('Grafana Monitor', `${origin}/grafana`);
        const ipPanel = await mk('面板', 'http://203.0.113.9:8080/');
        const settings = await mk('设置页', 'chrome://settings/');
        const xhs = await mk('小红书创作服务平台', `${origin}/xhs`);
        const folderTx = await chrome.bookmarks.create({ parentId: f.id, title: '腾讯云盘' });
        await chrome.bookmarks.create({ parentId: folderTx.id, title: 'Disk', url: `${origin}/disk` });
        return { folderId: f.id, duo, monHost, grafana, ipPanel, settings, xhs, folderTxId: folderTx.id };
      },
      { barId: seeded.barId, origin: localOrigin },
    );
    await page.locator('#toggleSide').focus();
    await page.keyboard.press('/');
    await page.waitForFunction(() => document.getElementById('searchDlg')?.open === true, undefined, { timeout: 3000 });
    const topOption = async (query) => {
      await page.fill('#q', query);
      await page.waitForTimeout(250);
      return page.evaluate(() => {
        const opt = document.querySelector('#results .opt[data-search-id]');
        if (!opt) return null;
        return {
          id: opt.getAttribute('data-search-id'),
          titleMarks: [...opt.querySelectorAll('.opt-title mark')].map((m) => m.textContent).join(''),
          subMarks: [...opt.querySelectorAll('.opt-sub mark')].map((m) => m.textContent).join(''),
          reason: [...opt.querySelectorAll('.opt-reason')].map((m) => m.textContent).join(','),
        };
      });
    };
    let top = await topOption('duoligno');
    assert(
      top?.id === m3.duo && top.subMarks === 'duolingo' && top.titleMarks === '' && top.reason.includes('近似'),
      `M3 host fuzzy: expected host-highlighted 语言学习, got ${JSON.stringify(top)}`,
    );
    top = await topOption('mointor');
    assert(
      top?.id === m3.grafana && top.titleMarks === 'Monitor',
      `M3 host fuzzy: equal distance must prefer the title word, got ${JSON.stringify(top)}`,
    );
    for (const q of ['settigns', '80800']) {
      const ids = await (async () => {
        await page.fill('#q', q);
        await page.waitForTimeout(250);
        return page.evaluate(() => [...document.querySelectorAll('#results .opt[data-search-id]')].map((o) => o.getAttribute('data-search-id')));
      })();
      assert(
        !ids.includes(m3.settings) && !ids.includes(m3.ipPanel),
        `M3 host fuzzy: internal page / IP host entered fuzzy results for ${q}: ${JSON.stringify(ids)}`,
      );
    }
    top = await topOption('xiaohs');
    assert(top?.id === m3.xhs && top.titleMarks === '小红书', `M3 mixed pinyin: ${JSON.stringify(top)}`);
    await page.fill('#q', 'txyun');
    await page.waitForTimeout(250);
    assert(
      (await page.locator(`[data-search-folder-id="${m3.folderTxId}"]`).count()) === 0,
      'M3 mixed pinyin: folder names must not support mixed input',
    );
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.getElementById('searchDlg')?.open === false, undefined, { timeout: 3000 });
    await page.evaluate(async (id) => chrome.bookmarks.removeTree(id), m3.folderId);
    console.log('[test:e2e] M3 host-word fuzzy / mixed pinyin OK');

    // 16. v0.3.0 favicon legibility plates: dark-on-transparent icons get a light plate in the dark theme only,
    //     white-on-transparent ones a dark plate in the light theme only, colorful tiles never. Proves the
    //     same-origin /_favicon/ pixels are readable (no taint) and that theme switches are pure CSS.
    allowUserClickedLocalNav = true;
    const favWarm = await context.newPage();
    for (const kind of ['dark', 'light', 'color']) {
      await favWarm.goto(`${localOrigin}/fav-${kind}`);
      await favWarm.waitForTimeout(150);
    }
    await favWarm.waitForTimeout(800);
    await favWarm.close();
    allowUserClickedLocalNav = false;
    const favIds = await page.evaluate(
      async ({ barId, origin }) => {
        const f = await chrome.bookmarks.create({ parentId: barId, title: 'Fav Plates' });
        const mk = async (title, url) => (await chrome.bookmarks.create({ parentId: f.id, title, url })).id;
        return {
          folderId: f.id,
          dark: await mk('Dark Glyph', `${origin}/fav-dark`),
          light: await mk('Light Glyph', `${origin}/fav-light`),
          color: await mk('Color Tile', `${origin}/fav-color`),
        };
      },
      { barId: seeded.barId, origin: localOrigin },
    );
    await page.locator('#sidebar .folder-btn[aria-label="Fav Plates"]').click();
    await page.waitForFunction(
      (ids) => {
        const fav = (id) => document.querySelector(`[data-bookmark-id="${id}"] .fav`);
        return fav(ids.dark)?.classList.contains('plate-on-dark') && fav(ids.light)?.classList.contains('plate-on-light');
      },
      favIds,
      { timeout: 5000 },
    );
    const favState = () =>
      page.evaluate((ids) => {
        const out = {};
        for (const [k, id] of Object.entries(ids)) {
          if (k === 'folderId') continue;
          const fav = document.querySelector(`[data-bookmark-id="${id}"] .fav`);
          out[k] = { cls: fav.className, bg: window.getComputedStyle(fav).backgroundColor, img: fav.querySelector('img')?.getBoundingClientRect().width };
        }
        return out;
      }, favIds);
    // The colorful tile's own analysis must have run before its negative assertion means anything: wait for
    // its image, then past the idle-callback timeout (800ms) so its measurement has landed.
    await page.waitForFunction(
      (id) => {
        const img = document.querySelector(`[data-bookmark-id="${id}"] .fav img`);
        return Boolean(img?.complete && img.naturalWidth > 0);
      },
      favIds.color,
      { timeout: 5000 },
    );
    await page.waitForTimeout(1000);
    const themeBefore = await page.evaluate(async () => (await chrome.storage.local.get('theme')).theme ?? null);
    const setTone = async (tone) => {
      await page.evaluate(async (t) => chrome.storage.local.set({ theme: t }), tone);
      await page.waitForFunction((t) => document.documentElement.dataset.tone === t, tone, { timeout: 5000 });
    };
    await setTone('dark');
    let fs16 = await favState();
    assert(
      fs16.dark.bg === 'rgb(233, 232, 227)' && fs16.dark.img < 24 &&
        fs16.light.bg === 'rgba(0, 0, 0, 0)' && fs16.color.bg === 'rgba(0, 0, 0, 0)' &&
        !fs16.color.cls.includes('plate-') && !fs16.dark.cls.includes('plate-on-light'),
      `Favicon plates (dark theme): ${JSON.stringify(fs16)}`,
    );
    // List mode: the plate keeps its 3px inset at the smaller 20px box (icon 14px)
    await page.locator('button[aria-label="紧凑列表视图"]').click();
    await page.waitForFunction(() => document.querySelector('main')?.classList.contains('list-mode'));
    const listImg = await page.evaluate(
      (id) => document.querySelector(`[data-bookmark-id="${id}"] .fav img`)?.getBoundingClientRect().width,
      favIds.dark,
    );
    assert(listImg === 14, `Favicon plates (list mode): expected a 14px icon inside the plate, got ${listImg}`);
    await page.locator('button[aria-label="宽松网格视图"]').click();
    await page.waitForFunction(() => !document.querySelector('main')?.classList.contains('list-mode'));
    await setTone('light');
    fs16 = await favState();
    assert(
      fs16.light.bg === 'rgb(47, 47, 44)' && fs16.dark.bg === 'rgba(0, 0, 0, 0)' && fs16.dark.img === 24 &&
        fs16.color.bg === 'rgba(0, 0, 0, 0)',
      `Favicon plates (light theme): ${JSON.stringify(fs16)}`,
    );
    await page.evaluate(async (t) => (t === null ? chrome.storage.local.remove('theme') : chrome.storage.local.set({ theme: t })), themeBefore);
    await page.evaluate(async (id) => chrome.bookmarks.removeTree(id), favIds.folderId);
    console.log('[test:e2e] favicon legibility plates OK');

    // 12. Return to bookmarks bar, prove remaining cards are visible, then delete and verify live disappearance!
    await page.locator('#sidebar .folder-btn').first().click();
    await page.waitForSelector(`[data-bookmark-id="${seeded.bHttpSafeId}"]`, { timeout: 5000 });
    await page.evaluate(async (s) => {
      for (const id of [s.bHttpSafeId, s.bHttpChangeId, s.bFlagsId, s.bScriptId, s.bBlockedUntitledId]) {
        await chrome.bookmarks.remove(id);
      }
      await chrome.bookmarks.removeTree(s.parentFolderId);
      await chrome.bookmarks.removeTree(s.longFolderId);
    }, seeded);

    for (const id of [seeded.bHttpSafeId, seeded.bHttpChangeId, seeded.bFlagsId, seeded.bScriptId, seeded.bBlockedUntitledId]) {
      await page.waitForFunction(
        (targetId) => document.querySelector(`[data-bookmark-id="${targetId}"]`) === null,
        id,
        { timeout: 5000 },
      );
    }

    assert(cspViolations.length === 0, `CSP violations detected: ${cspViolations.join('; ')}`);
    assert(pageErrors.length === 0, `Page errors detected: ${pageErrors.join('; ')}`);
    assert(consoleErrors.length === 0, `Console errors detected: ${consoleErrors.join('; ')}`);
    assert(externalRequests.length === 0, `Unexpected external HTTP(S) requests: ${externalRequests.join('; ')}`);

    console.log(
      `[test:e2e] OK — Chromium ${browserVersion} (extId=${extId}): M1+M2+M3+M4 verified (CDP pre-main, 350ms anti-FOUC, R2-B1 reload, S3 appReady, B1 stale suspension, B3 focus, B4 200% zoom, S5 badge clearance, HTTP/flags/extensions fg+bg+noreferrer, M4 on-demand pinyin-pro (idle/hover/focus/slash-key/pending Enter) + gongsi/txy/cf/8080/nodsek + IME guard + scope isolation + 50-disabled/#51 reachability; v0.2.0 allowlist x4, widescreen 4/5/6 cols, folder search, manager entry, home memory cases 1-5/7, deleted-folder guard, strict session bleed, strict contract C x6, home-mode lock while prefs pending/fallback; 0 CSP/console/network violations).`,
    );
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
    await new Promise((resolve) => localServer.close(resolve));
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

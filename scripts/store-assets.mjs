#!/usr/bin/env node
/**
 * Generates the Chrome Web Store / README images. Uses a throwaway Chromium profile — never a real one.
 *
 *   node scripts/store-assets.mjs icons     # store/icon.svg -> public/icon/{16,32,48,128}.png (commit; run before build)
 *   node scripts/store-assets.mjs favicons  # ONLINE, once: export the demo sites' real favicons into
 *                                           # store/.favicon-cache/ (gitignored: third-party marks are not
 *                                           # redistributed with this repo)
 *   node scripts/store-assets.mjs screens   # OFFLINE: 1280x800 screenshots -> store/images/ (needs a build + the cache)
 *   node scripts/store-assets.mjs promo     # 440x280 / 1400x560 promo tiles -> store/images/ (uses the screenshots)
 *   node scripts/store-assets.mjs all       # screens + promo
 *   (favicons / screens / all accept --dir <build>, default .output/chrome-mv3)
 *
 * favicons: each demo URL is visited once with real network, then the favicon Chrome cached for it is read
 * back through the extension's own /_favicon/ endpoint (exactly what users see) and saved as PNG.
 * screens: every http(s) request is answered locally — a stub page whose <link rel=icon> serves the cached
 * PNG — so Chrome's favicon cache is filled offline; production code and CSP are unchanged.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STORE_DIR = path.join(ROOT, 'store');
const IMAGES_DIR = path.join(STORE_DIR, 'images');
const ICON_SVG = path.join(STORE_DIR, 'icon.svg');
const ICON_OUT_DIR = path.join(ROOT, 'public', 'icon');
const VIEWPORT = { width: 1280, height: 800 };

function getArg(name, fallback) {
  const idx = process.argv.indexOf(name);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

function findChromeExecutable() {
  const env = process.env.CHROME_EXECUTABLE_PATH;
  if (env) {
    if (!fs.existsSync(env)) throw new Error(`CHROME_EXECUTABLE_PATH does not exist: ${env}`);
    return env;
  }
  for (const root of [path.join(os.homedir(), 'Library/Caches/ms-playwright'), path.join(os.homedir(), '.cache/ms-playwright')]) {
    if (!fs.existsSync(root)) continue;
    const dirs = fs.readdirSync(root).filter((d) => d.startsWith('chromium-')).sort().reverse();
    for (const d of dirs) {
      for (const rel of [
        'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        'chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        'chrome-linux64/chrome',
        'chrome-linux/chrome',
        'chrome-win64/chrome.exe',
      ]) {
        const p = path.join(root, d, rel);
        if (fs.existsSync(p)) return p;
      }
    }
  }
  const pw = chromium.executablePath();
  if (pw && fs.existsSync(pw)) return pw;
  throw new Error('No Chromium found. Set CHROME_EXECUTABLE_PATH or install Playwright Chromium.');
}

// ---------------------------------------------------------------------------------------------- icons

/** Small sizes crop the 16px store padding away so the artwork stays legible. */
const ICON_SIZES = [
  { size: 16, viewBox: '15 15 98 98' },
  { size: 32, viewBox: '15 15 98 98' },
  { size: 48, viewBox: '12 12 104 104' },
  { size: 128, viewBox: '0 0 128 128' },
];

async function renderIcons(browser) {
  const svg = fs.readFileSync(ICON_SVG, 'utf8');
  fs.mkdirSync(ICON_OUT_DIR, { recursive: true });
  for (const { size, viewBox } of ICON_SIZES) {
    const sized = svg
      .replace(/viewBox="[^"]*"/, `viewBox="${viewBox}"`)
      .replace(/width="128" height="128"/, `width="${size}" height="${size}"`);
    const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
    await page.setContent(
      `<!doctype html><style>html,body{margin:0;background:transparent}svg{display:block}</style>${sized}`,
    );
    const out = path.join(ICON_OUT_DIR, `${size}.png`);
    await page.screenshot({ path: out, omitBackground: true });
    await page.close();
    console.log(`[store-assets] ${path.relative(ROOT, out)}`);
  }
  fs.mkdirSync(IMAGES_DIR, { recursive: true });
  fs.copyFileSync(path.join(ICON_OUT_DIR, '128.png'), path.join(IMAGES_DIR, 'store-icon-128.png'));
  console.log('[store-assets] store/images/store-icon-128.png');
}

// ---------------------------------------------------------------------------------------- demo data

/**
 * [title, url] for links, [title, children] for folders. Public homepages only: no account, creator-backend
 * or personal paths. Titles are short names, as people actually rename their bookmarks.
 */
const DEMO_BAR = [
  ['GitHub', 'https://github.com/'],
  ['飞书', 'https://www.feishu.cn/'],
  ['V2EX', 'https://www.v2ex.com/'],
  ['哔哩哔哩', 'https://www.bilibili.com/'],
  ['小红书', 'https://www.xiaohongshu.com/explore'],
  ['YouTube', 'https://www.youtube.com/'],
  ['工作', [
    ['钉钉', 'https://www.dingtalk.com/'],
    ['禅道', 'https://www.zentao.net/'],
    ['Figma', 'https://www.figma.com/'],
    ['蓝湖', 'https://lanhuapp.com/'],
    ['语雀', 'https://www.yuque.com/'],
    ['腾讯会议', 'https://meeting.tencent.com/'],
    ['Notion', 'https://www.notion.so/'],
    ['Jira', 'https://www.atlassian.com/software/jira'],
    ['设计灵感', [
      ['花瓣', 'https://huaban.com/'],
      ['iconfont', 'https://www.iconfont.cn/'],
      ['Unsplash', 'https://unsplash.com/'],
    ]],
  ]],
  ['工具', [
    ['IT Tools', 'https://it-tools.tech/'],
    ['Can I use', 'https://caniuse.com/'],
    ['MDN', 'https://developer.mozilla.org/'],
    ['regex101', 'https://regex101.com/'],
    ['TinyPNG', 'https://tinypng.com/'],
    ['Excalidraw', 'https://excalidraw.com/'],
    ['Google 翻译', 'https://translate.google.com/'],
    ['DeepL 翻译', 'https://www.deepl.com/translator'],
    ['扩展程序', 'chrome://extensions/'],
  ]],
  ['论坛', [
    ['NodeSeek', 'https://www.nodeseek.com/'],
    ['LINUX DO', 'https://linux.do/'],
    ['Hacker News', 'https://news.ycombinator.com/'],
    ['少数派', 'https://sspai.com/'],
    ['掘金', 'https://juejin.cn/'],
    ['Stack Overflow', 'https://stackoverflow.com/'],
    ['Reddit', 'https://www.reddit.com/'],
  ]],
  ['娱乐', [
    ['X', 'https://x.com/'],
    ['网易云音乐', 'https://music.163.com/'],
    ['抖音', 'https://www.douyin.com/'],
    ['微博', 'https://weibo.com/'],
    ['豆瓣', 'https://www.douban.com/'],
    ['Netflix', 'https://www.netflix.com/'],
  ]],
];

const DEMO_OTHER = [
  ['稍后阅读', [
    ['阮一峰的网络日志', 'https://www.ruanyifeng.com/blog/'],
    ['Overreacted', 'https://overreacted.io/'],
  ]],
];

function collectHttpUrls(nodes, out = []) {
  for (const [, v] of nodes) {
    if (Array.isArray(v)) collectHttpUrls(v, out);
    else if (/^https?:/.test(v)) out.push(v);
  }
  return out;
}

const DEMO_URLS = collectHttpUrls([...DEMO_BAR, ...DEMO_OTHER]);
const DEMO_URL_SET = new Set(DEMO_URLS);
const FAVICON_MAX_BYTES = 256 * 1024;

/** Host without a leading `www.`: enough to tell same-site from cross-site for this curated list. */
function siteOf(url) {
  return new URL(url).hostname.replace(/^www\./, '');
}
const FAVICON_CACHE_DIR = path.join(STORE_DIR, '.favicon-cache');
const FAVICON_INDEX = path.join(FAVICON_CACHE_DIR, 'index.json');

async function launchWithExtension(extDir, extra = {}) {
  if (!fs.existsSync(path.join(extDir, 'manifest.json'))) throw new Error(`No build at ${extDir}; run pnpm build first.`);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nm-store-'));
  const launch = () => chromium.launchPersistentContext(userDataDir, {
    executablePath: findChromeExecutable(),
    headless: true,
    viewport: VIEWPORT,
    deviceScaleFactor: 1,
    locale: 'zh-CN',
    colorScheme: 'light',
    // The favicons step visits real sites: keep Chromium's sandbox on (Playwright defaults to --no-sandbox)
    // and fail instead of silently degrading. Service workers are blocked so context.route sees every request.
    chromiumSandbox: true,
    serviceWorkers: 'block',
    ignoreDefaultArgs: ['--disable-extensions'],
    args: [
      '--headless=new',
      `--disable-extensions-except=${extDir}`,
      `--load-extension=${extDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--lang=zh-CN',
    ],
    ...extra,
  });
  let context;
  try {
    context = await launch();
  } catch (err) {
    fs.rmSync(userDataDir, { recursive: true, force: true });
    throw new Error(`Chromium failed to start with its sandbox enabled; use an environment that supports it.\n${err}`);
  }
  const close = async () => {
    await context.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  };
  return { context, close };
}

/** PNG data URL of Chrome's cached favicon for each page URL, read on an extension page (same origin). */
async function readChromeFavicons(page, pageUrls) {
  return page.evaluate(async (urls) => {
    const read = async (u) => {
      const img = new window.Image();
      img.src = `/_favicon/?pageUrl=${encodeURIComponent(u)}&size=64`;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      c.getContext('2d').drawImage(img, 0, 0);
      return c.toDataURL('image/png');
    };
    const out = {};
    for (const u of urls) out[u] = await read(u).catch(() => null);
    return out;
  }, pageUrls);
}

// ----------------------------------------------------------------------------------------- favicons

const ICON_TYPES = new Set(['image/x-icon', 'image/vnd.microsoft.icon', 'image/png', 'image/gif', 'image/jpeg', 'image/webp', 'image/svg+xml']);

/**
 * GET an icon with every redirect hop checked (HTTPS only, same site, at most 3 hops) and the body read
 * through a stream that aborts past FAVICON_MAX_BYTES; 20s in total across all hops. Null on any failure.
 */
async function fetchIconBounded(startUrl, site) {
  const controller = new globalThis.AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    return await fetchIconHops(startUrl, site, controller);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchIconHops(startUrl, site, controller) {
  let url = startUrl;
  for (let hop = 0; hop <= 3; hop++) {
    if (new URL(url).protocol !== 'https:' || siteOf(url) !== site) return null;
    try {
      const res = await fetch(url, { redirect: 'manual', signal: controller.signal });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        await res.body?.cancel();
        if (!location) return null;
        url = new URL(location, url).href;
        continue;
      }
      const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
      const declared = Number(res.headers.get('content-length') ?? '0');
      if (!res.ok || !ICON_TYPES.has(type) || declared > FAVICON_MAX_BYTES || !res.body) {
        await res.body?.cancel();
        return null;
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of res.body) {
        size += chunk.length;
        if (size > FAVICON_MAX_BYTES) {
          controller.abort();
          return null;
        }
        chunks.push(chunk);
      }
      return { body: Buffer.concat(chunks), type, url };
    } catch {
      return null;
    }
  }
  return null;
}

async function exportFavicons(extDir) {
  const { context, close } = await launchWithExtension(extDir);
  try {
    // Final URL per demo URL, recorded only when this very navigation succeeded (a failed goto leaves the
    // previous site loaded, whose icon must never be attributed to the next URL).
    const finalUrls = {};
    const crossSite = [];
    const queue = [...DEMO_URLS];
    const worker = async () => {
      let page = await context.newPage();
      for (let u = queue.shift(); u; u = queue.shift()) {
        let ok = false;
        try {
          await page.goto(u, { waitUntil: 'load', timeout: 45_000 });
          ok = true;
        } catch (err) {
          // A slow page that timed out on `load` but did commit to the target site still has its icon.
          ok = /Timeout/.test(String(err)) && /^https?:/.test(page.url()) && siteOf(page.url()) === siteOf(u);
          if (!ok) console.warn(`[store-assets] visit ${u}: ${String(err).split('\n')[0]}`);
        }
        if (ok) {
          await page.waitForTimeout(2500);
          const final = page.url();
          finalUrls[u] = final;
          if (siteOf(final) !== siteOf(u)) crossSite.push(`${u} -> ${final}`);
        } else {
          // Start the next URL from a fresh page: nothing of the failed (or previous) site carries over.
          await page.close().catch(() => {});
          page = await context.newPage();
        }
      }
      await page.close();
    };
    await Promise.all(Array.from({ length: 4 }, worker));

    const ext = await context.newPage();
    await ext.goto('chrome://newtab/');
    await ext.waitForSelector('.topbar');
    const probe = 'https://never-visited.invalid/';
    const candidates = [probe, ...DEMO_URLS, ...Object.values(finalUrls)];
    if (crossSite.length > 0) console.warn(`[store-assets] cross-site redirects (check these icons):\n  ${crossSite.join('\n  ')}`);
    const icons = await readChromeFavicons(ext, [...new Set(candidates)]);
    const fallback = icons[probe];

    // Second chance for pages that refuse automated visits: the site's public /favicon.ico, fetched without
    // any disguise. Redirects are followed by hand so every hop is checked (HTTPS, same site), and the body is
    // streamed with a hard size cap; Chrome then rasterizes it through a locally routed stub page.
    const isMissing = (u) => ![icons[u], icons[finalUrls[u]]].some((d) => d && d !== fallback);
    const stub = await context.newPage();
    for (const u of DEMO_URLS.filter(isMissing)) {
      // The stub page always asks for /favicon.ico on the demo URL's origin, whatever redirects the fetch took.
      const icoUrl = new URL('/favicon.ico', u).href;
      const fetched = await fetchIconBounded(icoUrl, siteOf(u));
      if (!fetched) continue;
      const { body, type } = fetched;
      await stub.route(u, (route) =>
        route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><link rel="icon" href="/favicon.ico">ok' }),
      );
      await stub.route(icoUrl, (route) => route.fulfill({ status: 200, contentType: type, body }));
      await stub.goto(u).catch(() => {});
      await stub.waitForTimeout(1200);
      await stub.unrouteAll();
      Object.assign(icons, await readChromeFavicons(ext, [u]));
    }
    await stub.close();

    fs.mkdirSync(FAVICON_CACHE_DIR, { recursive: true });
    const index = {};
    const missing = [];
    DEMO_URLS.forEach((u, i) => {
      const data = [icons[u], icons[finalUrls[u]]].find((d) => d && d !== fallback);
      if (!data) {
        missing.push(u);
        return;
      }
      const file = `${String(i).padStart(2, '0')}-${new URL(u).hostname}.png`;
      fs.writeFileSync(path.join(FAVICON_CACHE_DIR, file), Buffer.from(data.split(',')[1], 'base64'));
      index[u] = { file, from: icons[u] && icons[u] !== fallback ? u : finalUrls[u] };
    });
    fs.writeFileSync(FAVICON_INDEX, JSON.stringify(index, null, 2) + '\n');
    console.log(`[store-assets] ${Object.keys(index).length}/${DEMO_URLS.length} favicons -> ${path.relative(ROOT, FAVICON_CACHE_DIR)}/`);
    if (missing.length > 0) {
      console.warn(`[store-assets] no favicon for: ${missing.join(', ')}`);
      console.warn('[store-assets] put a PNG in the cache dir and add it to index.json by hand, or rerun.');
    }
  } finally {
    await close();
  }
}

// ------------------------------------------------------------------------------------------ screens

async function waitStable(page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    const imgs = [...document.images];
    await Promise.all(imgs.map((img) => (img.complete ? null : img.decode().catch(() => null))));
  });
  await page.waitForFunction(() => [...document.querySelectorAll('.fav img')].every((img) => img.complete && img.naturalWidth > 0));
  // Layout / paint settle (plate analysis itself is awaited explicitly, see waitForPlate).
  await page.waitForTimeout(300);
}

/**
 * Favicon legibility plates are measured in idle time after load. GitHub's icon is the known dark-on-
 * transparent one in the demo set, so its plate class proves the analysis ran (the class is set for both
 * themes; CSS shows it in the dark theme only).
 */
async function waitForPlate(page, title = 'GitHub') {
  await page.waitForFunction(
    (t) =>
      [...document.querySelectorAll('[data-bookmark-id]')].some(
        (card) => card.querySelector('.card-title')?.textContent === t && card.querySelector('.fav.plate-on-dark'),
      ),
    title,
    { timeout: 10_000 },
  );
}

async function shoot(page, name) {
  await waitStable(page);
  const out = path.join(IMAGES_DIR, name);
  await page.screenshot({ path: out });
  console.log(`[store-assets] ${path.relative(ROOT, out)}`);
}

async function setTheme(page, theme) {
  await page.evaluate(async (t) => chrome.storage.local.set({ theme: t }), theme);
  await page.waitForFunction((t) => document.documentElement.dataset.tone === t, theme);
}

async function search(page, query, expectTitle) {
  await page.locator('dialog input[role="combobox"]').fill('');
  await page.keyboard.type(query, { delay: 60 });
  await page.waitForFunction(
    (t) => [...document.querySelectorAll('#results .opt-title')].some((el) => el.textContent === t && el.querySelector('mark')),
    expectTitle,
  );
}

async function renderScreens(extDir) {
  if (!fs.existsSync(FAVICON_INDEX)) throw new Error('No favicon cache; run `pnpm store:assets favicons` once (needs network).');
  const index = JSON.parse(fs.readFileSync(FAVICON_INDEX, 'utf8'));
  const missing = DEMO_URLS.filter((u) => !index[u]);
  if (missing.length > 0) console.warn(`[store-assets] screenshots will show Chrome's default icon for: ${missing.join(', ')}`);
  fs.mkdirSync(IMAGES_DIR, { recursive: true });

  const { context, close } = await launchWithExtension(extDir);
  try {
    // Demo pages and their icons are answered locally; any other http(s) request is aborted and reported.
    const unexpected = [];
    await context.route(/^https?:\/\//, (route) => {
      const url = new URL(route.request().url());
      const isIcon = url.pathname === '/__demo-favicon.png' && DEMO_URL_SET.has(url.searchParams.get('for') ?? '');
      if (!isIcon && !DEMO_URL_SET.has(url.href)) {
        unexpected.push(url.href);
        return route.abort();
      }
      if (isIcon) {
        const entry = index[url.searchParams.get('for') ?? ''];
        if (!entry) return route.fulfill({ status: 404, body: '' });
        return route.fulfill({ status: 200, contentType: 'image/png', body: fs.readFileSync(path.join(FAVICON_CACHE_DIR, entry.file)) });
      }
      const icon = `/__demo-favicon.png?for=${encodeURIComponent(url.href)}`;
      return route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html><link rel="icon" type="image/png" href="${icon}"><title>demo</title>demo`,
      });
    });
    const warm = await context.newPage();
    for (const u of DEMO_URLS) {
      await warm.goto(u);
      await warm.waitForTimeout(80);
    }
    await warm.waitForTimeout(800);
    await warm.close();

    // Seed bookmarks from an extension page (newtab has the bookmarks permission).
    const page = await context.newPage();
    await page.goto('chrome://newtab/');
    await page.waitForSelector('.topbar');
    await page.evaluate(
      async ({ bar, other }) => {
        const make = async (parentId, nodes) => {
          for (const [title, v] of nodes) {
            if (Array.isArray(v)) {
              const f = await chrome.bookmarks.create({ parentId, title });
              await make(f.id, v);
            } else {
              await chrome.bookmarks.create({ parentId, title, url: v });
            }
          }
        };
        const [root] = await chrome.bookmarks.getTree();
        const top = root.children ?? [];
        const barNode = top.find((n) => n.folderType === 'bookmarks-bar') ?? top[0];
        const otherNode = top.find((n) => n.folderType === 'other') ?? top[1];
        await make(barNode.id, bar);
        await make(otherNode.id, other);
      },
      { bar: DEMO_BAR, other: DEMO_OTHER },
    );
    await page.reload();
    await page.waitForSelector('[data-bookmark-id]');
    const rest = () => page.mouse.move(VIEWPORT.width - 2, VIEWPORT.height - 2);

    // 1. Light home: pinned links + folder sections
    await setTheme(page, 'light');
    await waitForPlate(page);
    await rest();
    await shoot(page, 'screenshot-1-home-light.png');

    // 2. Dark home (favicon legibility plates)
    await setTheme(page, 'dark');
    await rest();
    await shoot(page, 'screenshot-2-home-dark.png');

    // 3. Pinyin initials search, light
    await setTheme(page, 'light');
    await page.keyboard.press('/');
    await search(page, SEARCH_INITIALS.query, SEARCH_INITIALS.expect);
    await shoot(page, 'screenshot-3-search-initials.png');

    // 4. Mixed full pinyin + initials, dark
    await setTheme(page, 'dark');
    await search(page, 'xiaohs', '小红书');
    await shoot(page, 'screenshot-4-search-mixed-dark.png');
    await page.keyboard.press('Escape');

    // 5. Folder page with sub-folder chips + preferences menu, light
    await setTheme(page, 'light');
    await page.locator('#sidebar .folder-btn[aria-label="工作"]').click();
    await page.waitForFunction(() => document.querySelector('h1.sec-title')?.textContent === '工作');
    await page.locator('button[aria-label^="外观与偏好"]').click();
    await page.waitForSelector('.theme-menu');
    await shoot(page, 'screenshot-5-folder-preferences.png');
    await page.keyboard.press('Escape');

    // README extra: keyboard help
    await page.keyboard.press('?');
    await page.waitForSelector('#helpDlg[open]');
    await shoot(page, 'extra-help.png');

    if (unexpected.length > 0) console.warn(`[store-assets] aborted unexpected requests:\n  ${unexpected.join('\n  ')}`);
  } finally {
    await close();
  }
}

/** Initials query for screenshot 3 (several pinyin hits incl. a folder). */
const SEARCH_INITIALS = { query: process.env.NM_SHOT_QUERY ?? 'gj', expect: process.env.NM_SHOT_EXPECT ?? '工具' };

// -------------------------------------------------------------------------------------------- promo

function promoHtml({ width, height, iconB64, shotB64, large }) {
  const title = large ? 64 : 30;
  const sub = large ? 28 : 15;
  const pad = large ? 88 : 30;
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  html,body{margin:0;width:${width}px;height:${height}px;overflow:hidden}
  body{background:linear-gradient(135deg,#f9f8f5 0%,#f0ebe3 100%);font-family:-apple-system,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;color:#1f1d1a;position:relative}
  .text{position:absolute;left:${pad}px;top:50%;transform:translateY(-50%);width:${large ? 520 : 200}px}
  .icon{width:${large ? 112 : 56}px;height:${large ? 112 : 56}px;display:block;margin:0 0 ${large ? 28 : 12}px -${large ? 14 : 7}px}
  h1{margin:0;font-size:${title}px;font-weight:700;letter-spacing:-.01em;line-height:1.1}
  p{margin:${large ? 18 : 8}px 0 0;font-size:${sub}px;line-height:1.5;color:#6b6459}
  .shot{position:absolute;left:${large ? 660 : 250}px;top:${large ? 70 : 40}px;width:${large ? 1000 : 420}px;border-radius:${large ? 14 : 8}px;
    box-shadow:0 ${large ? 24 : 10}px ${large ? 60 : 28}px rgba(60,40,20,.18),0 0 0 1px rgba(60,40,20,.08)}
  </style></head><body>
  <img class="shot" src="data:image/png;base64,${shotB64}">
  <div class="text"><img class="icon" src="data:image/png;base64,${iconB64}">
  <h1>Bookmark Native</h1><p>原生书签新标签页<br>拼音搜索 · 纯本地 · 只读</p></div>
  </body></html>`;
}

async function renderPromo(browser) {
  const iconB64 = fs.readFileSync(path.join(ICON_OUT_DIR, '128.png')).toString('base64');
  const shotPath = path.join(IMAGES_DIR, 'screenshot-1-home-light.png');
  if (!fs.existsSync(shotPath)) throw new Error('Run the screens step first.');
  const shotB64 = fs.readFileSync(shotPath).toString('base64');
  for (const spec of [
    { name: 'promo-small-440x280.png', width: 440, height: 280, large: false },
    { name: 'promo-marquee-1400x560.png', width: 1400, height: 560, large: true },
  ]) {
    const page = await browser.newPage({ viewport: { width: spec.width, height: spec.height }, deviceScaleFactor: 1 });
    await page.setContent(promoHtml({ ...spec, iconB64, shotB64 }));
    await page.evaluate(() => document.fonts.ready);
    const out = path.join(IMAGES_DIR, spec.name);
    await page.screenshot({ path: out });
    await page.close();
    console.log(`[store-assets] ${path.relative(ROOT, out)}`);
  }
}

// --------------------------------------------------------------------------------------------- main

const step = process.argv[2] ?? 'all';
const extDir = path.resolve(ROOT, getArg('--dir', '.output/chrome-mv3'));
if (!['icons', 'favicons', 'screens', 'promo', 'all'].includes(step)) {
  console.error('usage: store-assets.mjs icons|favicons|screens|promo|all [--dir <build>]');
  process.exit(2);
}

if (step === 'favicons') await exportFavicons(extDir);
if (step === 'screens' || step === 'all') await renderScreens(extDir);
if (step === 'icons' || step === 'promo' || step === 'all') {
  const browser = await chromium.launch({ executablePath: findChromeExecutable(), headless: true });
  try {
    if (step === 'icons') await renderIcons(browser);
    else await renderPromo(browser);
  } finally {
    await browser.close();
  }
}

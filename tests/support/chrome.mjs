import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

/** Shared Chrome-for-Testing helpers for perf scripts (tests only; never imported by production code). */

export function resolveExtensionDir(argv = process.argv) {
  const idx = argv.indexOf('--dir');
  const rel = idx !== -1 && argv[idx + 1] ? argv[idx + 1] : '.output/chrome-mv3';
  return path.resolve(process.cwd(), rel);
}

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

export function findChromeExecutable() {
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
  throw new Error('No Chrome for Testing / Chromium binary found. Set CHROME_EXECUTABLE_PATH.');
}

export function deriveUnpackedExtensionId(extPath) {
  let realPath = fs.realpathSync(extPath);
  let inputBytes;
  if (process.platform === 'win32') {
    if (/^[a-z]:/.test(realPath)) realPath = realPath[0].toUpperCase() + realPath.slice(1);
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

export async function launchWithExtension(userDataDir, extDir, executablePath) {
  return chromium.launchPersistentContext(userDataDir, {
    executablePath,
    headless: true,
    ignoreDefaultArgs: ['--disable-extensions'],
    viewport: { width: 1440, height: 900 },
    args: [
      '--headless=new',
      `--disable-extensions-except=${extDir}`,
      `--load-extension=${extDir}`,
      '--no-first-run',
      '--no-default-browser-check',
    ],
  });
}

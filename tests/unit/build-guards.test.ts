import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { verifyManifestOutput } from '../../scripts/assert-manifest.mjs';
import { verifyBundleOutput } from '../../scripts/check-bundle.mjs';

const VALID_CSP =
  "script-src 'self'; object-src 'none'; connect-src 'none'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-src 'none'";

/** Minimal valid RGBA PNG (transparent), as the manifest guard fully decodes it. */
function pngFile(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([Buffer.from(type, 'ascii'), data])));
    return Buffer.concat([len, Buffer.from(type, 'ascii'), data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(Buffer.alloc(height * (1 + width * 4)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const ICON_SIZES = [16, 32, 48, 128] as const;

function makeValidOutDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bn-guard-test-'));
  fs.mkdirSync(path.join(dir, 'chunks'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'icon'), { recursive: true });
  for (const size of ICON_SIZES) fs.writeFileSync(path.join(dir, `icon/${size}.png`), pngFile(size, size));
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      manifest_version: 3,
      name: 'Bookmark Native',
      description: 'Native bookmarks new tab.',
      icons: Object.fromEntries(ICON_SIZES.map((size) => [size, `icon/${size}.png`])),
      minimum_chrome_version: '134',
      permissions: ['bookmarks', 'favicon', 'storage'],
      chrome_url_overrides: { newtab: 'newtab.html' },
      content_security_policy: { extension_pages: VALID_CSP },
    }),
  );
  fs.writeFileSync(
    path.join(dir, 'THIRD_PARTY_NOTICES.txt'),
    ['Header', '', 'pinyin-pro@1.0.0 (MIT)', 'react@1.0.0 (MIT)', 'react-dom@1.0.0 (MIT)', ''].join('\n'),
  );
  fs.writeFileSync(path.join(dir, 'theme-init.js'), 'document.documentElement.dataset.tone="light";');
  fs.writeFileSync(path.join(dir, 'chunks/main.js'), 'console.log("ok");');
  fs.writeFileSync(
    path.join(dir, 'newtab.html'),
    '<!doctype html><html><head><script src="/theme-init.js"></script></head><body><script type="module" src="/chunks/main.js"></script></body></html>',
  );
  return dir;
}

describe('B3 & S4: manifest, HTML (parse5), CSP, and bundle negative counterexamples', () => {
  it('passes a clean valid build output', () => {
    const dir = makeValidOutDir();
    try {
      expect(verifyManifestOutput(dir)).toEqual([]);
      expect(verifyBundleOutput(dir).errors).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects store-invalid name / description lengths and missing or mis-sized icons', () => {
    const dir = makeValidOutDir();
    const mPath = path.join(dir, 'manifest.json');
    const base = JSON.parse(fs.readFileSync(mPath, 'utf8'));
    const check = (patch: (m: typeof base) => void) => {
      const m = structuredClone(base);
      patch(m);
      fs.writeFileSync(mPath, JSON.stringify(m));
      return verifyManifestOutput(dir);
    };
    try {
      expect(check(() => {})).toEqual([]);
      expect(check((m) => { m.description = '书'.repeat(132); })).toEqual([]);
      expect(check((m) => { m.description = '书'.repeat(133); }).length).toBe(1);
      expect(check((m) => { m.name = 'n'.repeat(76); }).length).toBe(1);
      expect(check((m) => { delete m.icons[48]; }).length).toBe(1);
      expect(check((m) => { m.icons[128] = 'icon/16.png'; }).length).toBe(1);
      expect(check((m) => { m.icons[32] = '../outside.png'; }).length).toBe(1);
      fs.writeFileSync(path.join(dir, 'icon/48.png'), 'not a png');
      expect(check(() => {}).length).toBe(1);
      const good = pngFile(48, 48);
      fs.writeFileSync(path.join(dir, 'icon/48.png'), good.subarray(0, good.length - 20)); // truncated
      expect(check(() => {}).length).toBe(1);
      const corrupt = Buffer.from(good);
      corrupt[45] = corrupt[45]! ^ 0xff; // flips a byte inside the IDAT data -> CRC mismatch
      fs.writeFileSync(path.join(dir, 'icon/48.png'), corrupt);
      expect(check(() => {}).length).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects a build without third-party notices for every runtime dependency', () => {
    const dir = makeValidOutDir();
    const noticesPath = path.join(dir, 'THIRD_PARTY_NOTICES.txt');
    try {
      fs.writeFileSync(noticesPath, 'Header\n\nreact@1.0.0 (MIT)\nreact-dom@1.0.0 (MIT)\n');
      expect(verifyManifestOutput(dir).some((e) => e.includes('pinyin-pro'))).toBe(true);
      fs.rmSync(noticesPath);
      expect(verifyManifestOutput(dir).filter((e) => e.includes('THIRD_PARTY_NOTICES')).length).toBe(3);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects wildcard CSP loosening and duplicate CSP directives', () => {
    const dir = makeValidOutDir();
    try {
      const mPath = path.join(dir, 'manifest.json');
      const m = JSON.parse(fs.readFileSync(mPath, 'utf8'));
      m.content_security_policy.extension_pages = VALID_CSP.replace("img-src 'self' data:", "img-src 'self' data: *");
      fs.writeFileSync(mPath, JSON.stringify(m));
      expect(verifyManifestOutput(dir).length).toBeGreaterThan(0);

      m.content_security_policy.extension_pages = VALID_CSP + "; script-src 'self'";
      fs.writeFileSync(mPath, JSON.stringify(m));
      expect(verifyManifestOutput(dir).length).toBeGreaterThan(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects commented-out theme-init.js, nomodule, duplicate theme-init.js, and missing main module JS', () => {
    const htmlMutants = [
      '<!doctype html><html><head><!-- <script src="/theme-init.js"></script> --></head><body><script type="module" src="/chunks/main.js"></script></body></html>',
      '<!doctype html><html><head><script nomodule src="/theme-init.js"></script></head><body><script type="module" src="/chunks/main.js"></script></body></html>',
      '<!doctype html><html><head><script src="/theme-init.js"></script><script src="/theme-init.js"></script></head><body><script type="module" src="/chunks/main.js"></script></body></html>',
    ];

    for (const html of htmlMutants) {
      const dir = makeValidOutDir();
      try {
        fs.writeFileSync(path.join(dir, 'newtab.html'), html);
        expect(verifyManifestOutput(dir).length).toBeGreaterThan(0);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // Deleting main module JS MUST fail BOTH check:manifest and check:bundle
    const dir = makeValidOutDir();
    try {
      fs.unlinkSync(path.join(dir, 'chunks/main.js'));
      expect(verifyManifestOutput(dir).length).toBeGreaterThan(0);
      expect(verifyBundleOutput(dir).errors.length).toBeGreaterThan(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects manifest newtab path escaping build dir', () => {
    const dir = makeValidOutDir();
    try {
      const mPath = path.join(dir, 'manifest.json');
      const m = JSON.parse(fs.readFileSync(mPath, 'utf8'));
      m.chrome_url_overrides.newtab = '../outside.html';
      fs.writeFileSync(mPath, JSON.stringify(m));
      expect(verifyManifestOutput(dir).length).toBeGreaterThan(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('S4: counts <link rel="preload"> in FCP budget and standalone JSON dictionaries in total budget', () => {
    const dir = makeValidOutDir();
    try {
      // Preloaded JS exceeding tight custom FCP limit
      const incompressible = crypto.randomBytes(12_000).toString('base64');
      fs.writeFileSync(path.join(dir, 'chunks/preloaded.js'), `export const d = "${incompressible}";`);
      fs.writeFileSync(
        path.join(dir, 'newtab.html'),
        '<!doctype html><html><head><script src="/theme-init.js"></script><link rel="preload" as="script" href="/chunks/preloaded.js"></head><body><script type="module" src="/chunks/main.js"></script></body></html>',
      );
      const resPreload = verifyBundleOutput(dir, { fcpGzipLimit: 5_000, totalGzipLimit: 500_000 });
      expect(resPreload.errors.length).toBeGreaterThan(0);

      // Standalone JSON dictionary exceeding total limit
      fs.writeFileSync(path.join(dir, 'dict.json'), JSON.stringify({ data: incompressible }));
      const resDict = verifyBundleOutput(dir, { fcpGzipLimit: 500_000, totalGzipLimit: 5_000 });
      expect(resDict.errors.length).toBeGreaterThan(0);

      // R2-S3: Unquoted CSS @import url(./missing.css) must be detected and fail
      fs.writeFileSync(path.join(dir, 'app.css'), '@import url(./missing.css) screen;\nbody { color: #000; }');
      fs.writeFileSync(
        path.join(dir, 'newtab.html'),
        '<!doctype html><html><head><script src="/theme-init.js"></script><link rel="stylesheet" href="/app.css"></head><body><script type="module" src="/chunks/main.js"></script></body></html>',
      );
      const resCss = verifyBundleOutput(dir);
      expect(resCss.errors.some((e) => e.includes('missing.css'))).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

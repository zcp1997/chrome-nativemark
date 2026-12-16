import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { verifyManifestOutput } from '../../scripts/assert-manifest.mjs';
import { verifyBundleOutput } from '../../scripts/check-bundle.mjs';

const VALID_CSP =
  "script-src 'self'; object-src 'none'; connect-src 'none'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-src 'none'";

function makeValidOutDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bn-guard-test-'));
  fs.mkdirSync(path.join(dir, 'chunks'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      manifest_version: 3,
      name: 'Bookmark Native',
      minimum_chrome_version: '134',
      permissions: ['bookmarks', 'favicon', 'storage'],
      chrome_url_overrides: { newtab: 'newtab.html' },
      content_security_policy: { extension_pages: VALID_CSP },
    }),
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

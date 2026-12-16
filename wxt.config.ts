import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'wxt';
import { collectPackageRoots, renderNotices } from './scripts/third-party-notices.mjs';

const PROD_EXTENSION_PAGES_CSP = [
  "script-src 'self'",
  "object-src 'none'",
  "connect-src 'none'",
  "img-src 'self' data:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-src 'none'",
].join('; ');

const FORBIDDEN_PROD_PACKAGES = ['wxt/testing', 'vitest', '@testing-library/react', 'playwright-core'];

function createProdTestIsolationPlugin(projectRoot: string) {
  const realRoot = fs.existsSync(projectRoot) ? fs.realpathSync(projectRoot) : path.resolve(projectRoot);
  const realTestsDir = path.join(realRoot, 'tests');

  function assertAllowedModuleId(rawId: string, contextLabel: string) {
    const cleanId = rawId.split('?')[0] ?? '';
    if (!cleanId || cleanId.startsWith('\0')) return;

    for (const pkg of FORBIDDEN_PROD_PACKAGES) {
      if (cleanId === pkg || cleanId.startsWith(`${pkg}/`) || cleanId.includes(`/node_modules/${pkg}/`)) {
        throw new Error(
          `[prod-isolation] Forbidden test-only package "${pkg}" detected in production build (${contextLabel}: ${rawId}).`,
        );
      }
    }

    if (path.isAbsolute(cleanId)) {
      const candidate = fs.existsSync(cleanId) ? fs.realpathSync(cleanId) : path.resolve(cleanId);
      if (candidate === realTestsDir || candidate.startsWith(realTestsDir + path.sep)) {
        throw new Error(
          `[prod-isolation] Production bundle must not depend on tests/ module (${contextLabel}: ${candidate}).`,
        );
      }
    }
  }

  return {
    name: 'bookmark-native-prod-test-isolation',
    enforce: 'pre' as const,
    resolveId(source: string) {
      for (const pkg of FORBIDDEN_PROD_PACKAGES) {
        if (source === pkg || source.startsWith(`${pkg}/`)) {
          throw new Error(
            `[prod-isolation] Forbidden test-only import "${source}" in production build.`,
          );
        }
      }
      return null;
    },
    load(id: string) {
      assertAllowedModuleId(id, 'load');
      return null;
    },
    generateBundle(_options: unknown, bundle: Record<string, { type: string; fileName: string; modules?: Record<string, unknown> }>) {
      for (const output of Object.values(bundle)) {
        if (output.type !== 'chunk' || !output.modules) continue;
        for (const modId of Object.keys(output.modules)) {
          assertAllowedModuleId(modId, `chunk ${output.fileName}`);
        }
      }
    },
  };
}

/** Emits THIRD_PARTY_NOTICES.txt from the chunks' actual modules (scripts/third-party-notices.mjs). */
function createThirdPartyNoticesPlugin() {
  return {
    name: 'bookmark-native-third-party-notices',
    generateBundle(
      this: { emitFile: (f: { type: 'asset'; fileName: string; source: string }) => void },
      _options: unknown,
      bundle: Record<string, { type: string; modules?: Record<string, unknown> }>,
    ) {
      const ids = Object.values(bundle).flatMap((o) => (o.type === 'chunk' && o.modules ? Object.keys(o.modules) : []));
      this.emitFile({ type: 'asset', fileName: 'THIRD_PARTY_NOTICES.txt', source: renderNotices(collectPackageRoots(ids)) });
    },
  };
}

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  vite: (env) => ({
    plugins:
      env.mode !== 'development'
        ? [createProdTestIsolationPlugin(process.cwd()), createThirdPartyNoticesPlugin()]
        : [],
  }),
  manifest: ({ mode }) => ({
    name: 'Bookmark Native',
    // Shown in chrome://extensions and as the Chrome Web Store summary (<= 132 characters).
    description: '用 Chrome 原生书签做新标签页：分组浏览，拼音、首字母、域名搜索，深浅主题。纯本地运行，只读不改书签。',
    homepage_url: 'https://github.com/zcp1997/chrome-nativemark',
    icons: { 16: 'icon/16.png', 32: 'icon/32.png', 48: 'icon/48.png', 128: 'icon/128.png' },
    minimum_chrome_version: '134',
    permissions: ['bookmarks', 'favicon', 'storage'],
    ...(mode !== 'development'
      ? {
          content_security_policy: {
            extension_pages: PROD_EXTENSION_PAGES_CSP,
          },
        }
      : {}),
  }),
});

import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'wxt';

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

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  vite: (env) => ({
    plugins: env.mode !== 'development' ? [createProdTestIsolationPlugin(process.cwd())] : [],
  }),
  manifest: ({ mode }) => ({
    name: 'Bookmark Native',
    description: 'A calm, local-first Chrome desktop new tab powered by native bookmarks.',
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

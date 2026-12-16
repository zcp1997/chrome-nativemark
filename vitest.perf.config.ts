import { defineConfig } from 'vitest/config';

/** Synthetic domain-model benchmark (`edge` dataset); run via `pnpm bench:ci` or `pnpm bench --datasets edge`. */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/perf/**/*.perf.ts'],
  },
});

import { defineConfig } from 'vitest/config';
import { inScope } from './support/scope.js';

export default defineConfig({
  test: {
    root: import.meta.dirname,
    include: ['suite/**/*.test.ts'],
    // `skeleton` files always run; `signin` and `tools` files only when the server has them.
    exclude: (['signin', 'tools'] as const)
      .filter((scope) => !inScope(scope))
      .map((scope) => `suite/${scope}/**`),
    environment: 'node',
    globalSetup: ['support/globalSetup.ts'],
    // One fake tado for the whole run: tests change its state, so files take turns.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});

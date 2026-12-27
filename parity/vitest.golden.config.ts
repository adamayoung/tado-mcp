import { defineConfig } from 'vitest/config';

/** Checks the golden files against the TypeScript source. No Docker. */
export default defineConfig({
  test: { root: import.meta.dirname, include: ['golden/**/*.test.ts'], environment: 'node' },
});

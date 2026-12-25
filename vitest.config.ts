import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    testTimeout: 20000,
    // Each test file starts its own embedded Postgres (PGlite), which takes a few seconds.
    hookTimeout: 60000,
    pool: 'forks',
  },
});

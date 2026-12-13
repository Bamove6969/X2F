import { defineConfig } from 'vitest/config';
import { UNIT_TESTS } from './vitest.unit.config.js';

export default defineConfig({
  test: {
    name: '@x2f/escrow',
    include: ['test/**/*.test.ts'],
    exclude: UNIT_TESTS, // run without monerod by the @x2f/escrow-unit project
    globalSetup: ['../../tools/regtest/global-setup.ts'],
    testTimeout: 600_000,
    hookTimeout: 600_000,
    fileParallelism: false,
  },
});

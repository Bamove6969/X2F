import { defineConfig } from 'vitest/config';

/** The escrow tests that need no monerod: run in CI's hermetic `unit` job (the regtest project is not). */
export const UNIT_TESTS = ['test/txset.test.ts', 'test/verify.test.ts', 'test/fee-bound.test.ts'];

export default defineConfig({
  test: {
    name: '@x2f/escrow-unit',
    include: UNIT_TESTS,
    testTimeout: 60_000,
  },
});

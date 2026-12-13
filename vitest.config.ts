import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { projects: ['packages/*', 'packages/escrow/vitest.unit.config.ts', 'apps/relay', 'apps/node-proxy', 'apps/api', 'apps/api/vitest.regtest.config.ts', 'apps/moderation', 'apps/moderation/vitest.regtest.config.ts', 'apps/web', 'apps/staff-web', 'tools/vitest.config.ts','tools/regtest/vitest.config.ts', 'tools/regtest/vitest.verify.config.ts'] },
});

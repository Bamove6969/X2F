import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';
import { MOD_TEST_SIGNING_PUBLIC } from './modKey.js';

/**
 * Plan 4 Task 16: the staff app's Playwright specs. The production build is served by the staff
 * API's own serveStaffWeb with STAFF_CSP and the security headers (e2e/serve.ts), on `localhost`
 * (a WebAuthn relying party cannot be an IP address). The API is stubbed per test with page.route.
 * The build pins the e2e's own moderation signing key (modKey.ts): a production build without
 * VITE_MOD_SIGNING_PUBLIC fails (vite.config.ts).
 */
// X2F_E2E_PORT moves this run off the default port (parallel runs on one machine). It is set back
// into the env so specs that read X2F_E2E_PORT in the test workers see the same port.
const portEnv = Number(process.env.X2F_E2E_PORT);
export const PORT = Number.isInteger(portEnv) && portEnv > 0 ? portEnv : 4318;
process.env.X2F_E2E_PORT = String(PORT);
const repo = fileURLToPath(new URL('../../..', import.meta.url));
// As apps/web/e2e: a machine whose Chromium differs from Playwright's pinned build points at it.
const executablePath = process.env.X2F_CHROMIUM_PATH;

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  // The regtest dispute flows (Plan 4 Task 21) run under playwright.regtest.config.ts, against the whole stack.
  testIgnore: '*.e2e.spec.ts',
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  reporter: [['list'], ['html', { outputFolder: 'playwright-report', open: 'never' }]],
  // expectParity (apps/web/e2e/parity.ts) compares pixels itself; nothing writes a reference here.
  updateSnapshots: 'none',
  use: {
    baseURL: `http://localhost:${PORT}`,
    viewport: { width: 1280, height: 900 },
    colorScheme: 'dark',
    serviceWorkers: 'block',
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium', ...(executablePath ? { launchOptions: { executablePath } } : {}) } }],
  webServer: {
    command: 'npm run build -w @x2f/staff-web && npx tsx apps/staff-web/e2e/serve.ts',
    cwd: repo,
    url: `http://localhost:${PORT}/setup`,
    env: { X2F_E2E_PORT: String(PORT), VITE_MOD_SIGNING_PUBLIC: MOD_TEST_SIGNING_PUBLIC },
    reuseExistingServer: false,
    timeout: 180_000,
  },
});

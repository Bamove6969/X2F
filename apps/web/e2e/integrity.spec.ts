// Plan 6 Task 13: SRI, the integrity import map, the CSP hash and the noscript notice, on the
// production build served by the API's own serveWeb (playwright.config.ts). The tamper tests copy
// that build, change one file after the build, and serve the copy on its own port.
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type ConsoleMessage, type Page } from '@playwright/test';
import Fastify, { type FastifyInstance } from 'fastify';
import { fiatCents } from '@x2f/trade';
import { clientErrorHandler, frameworkErrors, serveWeb } from '../../api/src/static/serve.js';
import { BOARD_TRADE as B } from '../src/fixtures/boards.js';
import { webPortFor } from './ports.js';
import { INSIDE } from './session.js';

const DIST = fileURLToPath(new URL('../dist', import.meta.url));
const PORT = webPortFor('main');
const TAMPER_PORT = webPortFor('integrity');
const TAMPERED = `http://127.0.0.1:${TAMPER_PORT}`;
/** What Chromium logs for a CSP refusal or an SRI mismatch, and import-map trouble. */
const INTEGRITY_OR_CSP = /Content Security Policy|integrity|digest|import ?map/i;

const assets = (): string[] => readdirSync(join(DIST, 'assets'));
const escrowWorker = (): string => `/assets/${assets().find((f) => /^escrow-worker-[A-Za-z0-9_-]{8}\.js$/.test(f))!}`;
/** A chunk only an `import()` loads: in the import map, but not loaded or preloaded by index.html. */
function lazyChunk(): string {
  const html = readFileSync(join(DIST, 'index.html'), 'utf8');
  const lazy = assets().filter((f) => f.endsWith('.js') && !html.includes(`src="/assets/${f}"`) && !html.includes(`href="/assets/${f}"`) && !f.startsWith('escrow-worker-'));
  const chunk = lazy.find((f) => f.startsWith('FirstTradeStage-')) ?? lazy[0];
  expect(chunk).toBeDefined();
  return `/assets/${chunk!}`;
}

function errorsOf(page: Page): ConsoleMessage[] {
  const seen: ConsoleMessage[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && INTEGRITY_OR_CSP.test(m.text())) seen.push(m);
  });
  return seen;
}

/** The board's example trade, as the API's TradeView (fund.spec.ts's seller view, trimmed). */
function sellerView(): Record<string, unknown> {
  const now = Date.parse('2026-10-25T11:11:18.000Z');
  const fundBy = new Date(now + 28 * 60_000).toISOString();
  return {
    code: B.code, role: 'seller', poster: 'buyer', state: 'funding',
    counterparty: { displayName: B.buyer, completedTrades: 3, online: true, lastSeenAt: null, typicalMinutes: null, positivePct: null, badges: [], stage: 'graduated' },
    methodId: B.method.id, profile: { name: B.method.name, whatItIs: B.method.whatItIs },
    amountAtomic: B.amountAtomic.toString(),
    fiatCents: fiatCents(B.amountAtomic, { currency: B.currency, centsPerXmr: B.rateCentsPerXmr }).toString(),
    lockedRate: { currency: B.currency, centsPerXmr: B.rateCentsPerXmr.toString() },
    maxFiatCents: '100000', grown: null, receivedAtomic: '0', confirmations: 0, releasable: false, releasableEtaMin: null,
    funding: null, extensions: 0, cancelProposedBy: null, settling: null, dispute: null, txHash: null,
    takenAt: new Date(now - 60_000).toISOString(), setupBy: null, fundBy, fundingSeenAt: null, fundStartedAt: null,
    securedAt: null, payBy: null, paidAt: null, confirmBy: null, confirmWindowMin: 90, settleBy: null, releaseClaimedAt: null,
    pausedAt: null, closedAt: null, cancelConfirmedAt: null, cancelConfirmableAt: null, sellerNudgedAt: null,
    nextDeadline: fundBy, serverNow: new Date(now).toISOString(),
  };
}

async function tradeRoom(page: Page, base: string): Promise<void> {
  await page.route('**/v1/account/me', (r) => r.fulfill({ json: INSIDE }));
  await page.route(`**/v1/trades/${B.code}`, (r) => r.fulfill({ json: sellerView() }));
  await page.goto(`${base}/trade/${B.code}`);
}

let tampered: { server: FastifyInstance; root: string } | null = null;

/** Serves a copy of the build with `path` changed by `change`, on TAMPER_PORT. */
async function serveTampered(path: string, change: (bytes: Buffer) => Buffer): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'x2f-web-tampered-'));
  cpSync(DIST, root, { recursive: true });
  const file = join(root, path);
  writeFileSync(file, change(readFileSync(file)));
  const server = Fastify({ logger: false, frameworkErrors, clientErrorHandler });
  await serveWeb(server, { root, relayOrigin: 'wss://relay.x2f.invalid', nodeProxyOrigin: 'https://node.x2f.invalid', siteOrigins: [TAMPERED] });
  await server.listen({ host: '127.0.0.1', port: TAMPER_PORT });
  tampered = { server, root };
}

/** One byte flipped inside a template string near the end: still valid JavaScript, a different file. */
function flipOneByte(bytes: Buffer): Buffer {
  const out = Buffer.from(bytes);
  const at = out.lastIndexOf('`', out.length - 2) - 1;
  expect(at).toBeGreaterThan(0);
  out[at] = out[at] === 0x61 ? 0x62 : 0x61;
  expect(out.equals(bytes)).toBe(false);
  return out;
}

test.afterEach(async () => {
  if (!tampered) return;
  await tampered.server.close();
  rmSync(tampered.root, { recursive: true, force: true });
  tampered = null;
});

test.describe('SRI and the integrity import map (Plan 6 Task 13)', () => {
  test('the production build loads with zero CSP or SRI errors, its import map allowed by the CSP hash', async ({ page, request }) => {
    const errors = errorsOf(page);
    const violations: string[] = [];
    await page.exposeFunction('__x2fViolation', (d: string) => violations.push(d));
    await page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (e) => void (window as unknown as { __x2fViolation: (d: string) => void }).__x2fViolation(`${e.effectiveDirective} ${e.blockedURI}`));
    });
    const res = await request.get('/');
    const { scriptHashes } = JSON.parse(readFileSync(join(DIST, 'csp-hashes.json'), 'utf8')) as { scriptHashes: string[] };
    expect(res.headers()['content-security-policy']).toContain(`script-src 'self' '${scriptHashes[0]!}' 'wasm-unsafe-eval'`);
    expect(res.headers()['cross-origin-resource-policy']).toBe('same-origin');
    await page.goto('/');
    await expect(page.locator('#root > *').first()).toBeVisible();
    // A lazy chunk loads and runs when its bytes match.
    const lazy = lazyChunk();
    expect(await page.evaluate(async (u) => Object.keys(await import(u)).length > 0, lazy)).toBe(true);
    await page.waitForTimeout(300);
    expect(errors.map((m) => m.text())).toEqual([]);
    expect(violations).toEqual([]);
  });

  test('one byte flipped in a lazily loaded chunk: loading it fails with an integrity error and nothing from it runs', async ({ page }) => {
    const lazy = lazyChunk();
    // The changed chunk would set a flag if it ever ran, and differs from the build in one more byte.
    await serveTampered(lazy.slice(1), (b) => flipOneByte(Buffer.concat([Buffer.from('globalThis.__x2fRan=1;'), b])));
    const errors = errorsOf(page);
    await page.goto(`${TAMPERED}/`);
    await expect(page.locator('#root > *').first()).toBeVisible();
    const result = await page.evaluate(async (u) => {
      try {
        await import(u);
        return 'loaded';
      } catch (err) {
        return `refused: ${String(err)}`;
      }
    }, lazy);
    expect(result).toMatch(/^refused/);
    expect(await page.evaluate(() => (globalThis as { __x2fRan?: number }).__x2fRan)).toBeUndefined();
    await expect.poll(() => errors.map((m) => m.text()).join('\n')).toMatch(/integrity|digest/i);
  });

  test('the escrow worker starts only when its bytes match: matching, it starts; one byte flipped, the trade screen shows an error', async ({ page, browser }) => {
    const worker = escrowWorker();
    // The untampered build: the page checks the file, then starts it.
    const started = page.waitForEvent('worker', { predicate: (w) => new URL(w.url()).pathname === worker, timeout: 20_000 });
    await tradeRoom(page, `http://127.0.0.1:${PORT}`);
    await started;
    await expect(page.getByText("The escrow can't be set up on this device.")).toHaveCount(0);

    await serveTampered(worker.slice(1), flipOneByte);
    const other = await browser.newPage();
    const workers: string[] = [];
    other.on('worker', (w) => workers.push(new URL(w.url()).pathname));
    const errors = errorsOf(other);
    await tradeRoom(other, TAMPERED);
    await expect(other.getByText("The escrow can't be set up on this device.")).toBeVisible({ timeout: 20_000 });
    expect(workers).not.toContain(worker);
    await expect.poll(() => errors.map((m) => m.text()).join('\n')).toMatch(/integrity|digest/i);
    await other.close();
  });

});

test.describe('with JavaScript off (Review Focus 5)', () => {
  // Phone size from the config; scripts off as in Tor Browser at Safest.
  test.use({ javaScriptEnabled: false });
  test('the page says X2F needs JavaScript and how to switch Tor Browser to Safer', async ({ page }) => {
    await page.goto('/');
    // Playwright's getByText skips <noscript> content, so the notice is found by its class.
    const notice = page.locator('noscript > p.x2f-noscript');
    await expect(notice).toBeVisible();
    await expect(notice).toHaveText('X2F needs JavaScript. In Tor Browser, choose the Safer security level, not Safest.');
    await expect(page.locator('#root')).toBeEmpty();
  });
});

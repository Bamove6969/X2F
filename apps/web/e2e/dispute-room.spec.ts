// Task 27's slots in Task 22's trade room at /trade/:code (a fixtures-mode build served with the
// real CSP, e2e/fixtures-serve.ts): both traders in `disputed` see the dispute room or ruling
// (loaded from GET …/dispute; the room owns the trade view), and the buyer in `refunded` sees why
// the XMR went back to the seller, with the 72-hour "Open a dispute" (owner 2 Dec 2026; was 48 hours, before that 90 days).
// The API is stubbed per test with page.route in Task 6's shapes (e2e/refundViews.ts).
import { expect, test, type Page, type Route } from '@playwright/test';
import type { FastifyInstance } from 'fastify';
import type { TradeView } from '../src/api/trade.js';
import { startFixtures } from './fixtures-serve.js';
import { PHONE_VIEWPORTS, expectPhoneLayout, setPhone } from './phone.js';
import { webPortFor } from './ports.js';
import { BOARD, SERVER_NOW, sellerView } from './refundViews.js';
import { signedIn } from './session.js';

const PORT = webPortFor('dispute-room');
const BASE = `http://127.0.0.1:${PORT}`;
const CODE = encodeURIComponent(BOARD.code);
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const at = (ms: number) => new Date(Date.parse(SERVER_NOW) + ms).toISOString();

let server: FastifyInstance;
test.beforeAll(async () => {
  test.setTimeout(240_000);
  server = await startFixtures(PORT, 'dist-fixtures-dispute-room');
});
test.afterAll(async () => {
  await server?.close();
});
// The room is behind the front door (owner, 8 Nov 2026): a signed-in, set-up trader.
test.beforeEach(async ({ page }) => {
  await signedIn(page);
});

const json = (body: unknown, status = 200) => (r: Route) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function openRoom(page: Page, view: TradeView, dispute: unknown = null): Promise<string[]> {
  const urls: string[] = [];
  page.on('request', (r) => {
    if (r.url().includes('/v1/')) urls.push(new URL(r.url()).pathname);
  });
  await page.route(`**/v1/trades/${CODE}`, json(view));
  await page.route(`**/v1/trades/${CODE}/dispute`, dispute === null ? json({ error: 'not-found' }, 404) : json(dispute));
  await page.addInitScript(
    ({ amountAtomic, fiatCents }) => {
      window.__x2fFixtureEscrow = { phase: 'ready', amountAtomic, fiatCents };
    },
    { amountAtomic: view.amountAtomic, fiatCents: view.fiatCents },
  );
  await page.goto(`${BASE}/trade/${CODE}`);
  return urls;
}

const buyerRefunded = (over: Partial<TradeView> = {}) =>
  sellerView({ role: 'buyer', state: 'refunded', settling: 'auto-refund', closedAt: at(-10 * 60 * 60_000), txHash: 'ab'.repeat(32), ...over });

test('the buyer\'s refunded trade says the payment time ran out and offers "Open a dispute"', async ({ page }) => {
  await openRoom(page, buyerRefunded());
  await expect(page.getByRole('heading', { name: 'Payment time ran out' })).toBeVisible();
  // The time-ran-out lead: the owner's Decision 7 wording, saying "the seller", never the name (lead
  // 8 Nov, 99d80281), and while the dispute card shows, the line that points to it.
  await expect(
    page.getByText(/^Payment time ran out, the seller cancelled; everything in escrow went back to the original owner\. X2F took nothing from you\. If you already sent the payment, open a dispute below\.$/),
  ).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open dispute', exact: true })).toHaveAttribute('href', `/trade/${CODE}/dispute`);
});

test('a refund decided by a dispute says so and links to the dispute, not a new one', async ({ page }) => {
  await openRoom(page, buyerRefunded({ settling: 'mutual-cancel', dispute: { by: 'buyer', at: at(-5 * DAY) } }));
  await expect(page.getByRole('heading', { name: 'Refunded by the dispute decision' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Go to the dispute' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open dispute', exact: true })).toHaveCount(0);
});

test('a disputed trade shows the dispute room inside the trade room, from GET …/dispute', async ({ page }) => {
  const dispute = {
    openedBy: 'buyer',
    reason: 'paid',
    openedAt: at(-60 * MIN),
    afterRefund: false,
    dueAt: null,
    status: 'open',
    moderator: null,
    ruling: null,
    appeal: null,
    serverNow: SERVER_NOW,
  };
  const urls = await openRoom(page, sellerView({ state: 'disputed', dispute: { by: 'buyer', at: at(-60 * MIN) } }), dispute);
  await expect(page.getByText('In dispute').first()).toBeVisible();
  await expect(page.locator('[data-username]').first()).toHaveText(BOARD.buyer);
  expect(urls).toContain(`/v1/trades/${BOARD.code}/dispute`);
});

for (const viewport of PHONE_VIEWPORTS) {
  test(`the buyer's refunded view fits a ${viewport} phone`, async ({ page }) => {
    await openRoom(page, buyerRefunded());
    await setPhone(page, viewport);
    await expect(page.getByRole('heading', { name: 'Payment time ran out' })).toBeVisible();
    await expectPhoneLayout(page);
    const a = page.getByRole('link', { name: 'Open dispute', exact: true });
    await a.scrollIntoViewIfNeeded();
    await expect(a).toBeInViewport({ ratio: 1 });
  });
}

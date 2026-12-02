// SellerRefund and SellerCancelled (Task 25, board SellerRefund.dc.html; owner 8 Nov: no final
// alert, the seller's cancel starts the refund at once) in Task 22's trade room at
// /trade/:code, on a fixtures-mode build of the app (e2e/fixtures-serve.ts) served with the real
// CSP. The API is stubbed per test with page.route in Task 6's shapes; the escrow is the fixture
// build's recorder (src/fixtures/index.ts: window.__x2fEscrowCalls names the actions the room's
// handle was asked for, window.__x2fEscrowFail refuses them), standing in for Task 12's runtime,
// which needs a relay, a node and a moderator. The fixture records action names on a fake handle, so
// the hook's action-to-message mapping (`signal` → `{ type: 'signal', signal }`, `buildRefund` →
// `build-refund`) is covered by test/useEscrow.test.tsx, not here (landing review Minor 5).
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page, type Route } from '@playwright/test';
import type { FastifyInstance } from 'fastify';
import type { TradeView } from '../src/api/trade.js';
import { PAY_SECURED } from '../src/fixtures/payBoard.js';
import { startFixtures } from './fixtures-serve.js';
import { expectParity } from './parity.js';
import { PHONE_VIEWPORTS, expectPhoneLayout, setPhone } from './phone.js';
import { webPortFor } from './ports.js';
import { BOARD, SERVER_NOW, buyerCancelledView, sellerNudgedView, sellerRefundedView, sellerView } from './refundViews.js';
import { INSIDE, screenStatus } from './session.js';

type RefundView = TradeView;
const PORT = webPortFor('refund');
const BASE = `http://127.0.0.1:${PORT}`;
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const REF = `${ROOT}design/x2f-app/refs/SellerRefund.png`;
const MIN = 60_000;
const CODE = encodeURIComponent(BOARD.code);

let server: FastifyInstance;
test.beforeAll(async () => {
  test.setTimeout(240_000);
  server = await startFixtures(PORT, 'dist-fixtures-refund');
});
test.afterAll(async () => {
  await server?.close();
});
// The room is behind the front door (owner, 8 Nov 2026): a signed-in, set-up trader (a later route wins).
test.beforeEach(async ({ page }) => {
  await page.route('**/v1/account/me', (r) => r.fulfill({ json: INSIDE }));
});

const json = (body: unknown, status = 200) => (r: Route) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const later = (iso: string, min: number) => new Date(Date.parse(iso) + min * MIN).toISOString();

/**
 * A small stand-in for the API's trade: GET returns `trade.view`; POST events applies extend and
 * request-refund the way the machine does (the unit tests check the screens against the real
 * machine; here only the wire matters). Returns the event bodies posted.
 */
async function stubTrade(page: Page, view: RefundView): Promise<{ trade: { view: RefundView }; posted: unknown[] }> {
  const trade = { view };
  const posted: unknown[] = [];
  await page.route(`**/v1/trades/${CODE}`, (r) => json(trade.view)(r));
  await page.route(`**/v1/trades/${CODE}/events`, (r) => {
    const body = r.request().postDataJSON() as { type: string };
    posted.push(body);
    const v = trade.view;
    if (body.type === 'extend') trade.view = { ...v, extensions: v.extensions + 1, payBy: later(v.serverNow, 30), nextDeadline: later(v.serverNow, 30) };
    if (body.type === 'request-refund') trade.view = { ...v, state: 'settling', settling: 'auto-refund', settleBy: later(v.serverNow, 15), nextDeadline: null };
    return json(trade.view)(r);
  });
  await page.route('**/v1/nudges', json({}, 202));
  return { trade, posted };
}

/**
 * Opens the trade room. The device's escrow is ready and accepts the board's amount; `fail`
 * starts with every escrow action refused (a relay that is down).
 */
async function open(page: Page, o: { fail?: boolean } = {}): Promise<void> {
  const board = sellerView();
  await page.addInitScript(
    ({ amountAtomic, fiatCents, fail }) => {
      window.__x2fFixtureEscrow = { phase: 'ready', amountAtomic, fiatCents };
      window.__x2fEscrowFail = fail;
    },
    { amountAtomic: board.amountAtomic, fiatCents: board.fiatCents, fail: o.fail === true },
  );
  await page.goto(`${BASE}/trade/${CODE}`);
}
const escrowCalls = (page: Page) => page.evaluate(() => window.__x2fEscrowCalls ?? []);
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

/** The room loads the trade first: compare once its screen (with its one primary) is up. */
async function parity(page: Page, board: string, viewport?: '1280x800'): Promise<void> {
  await expect(page.locator('[data-primary]')).toHaveCount(1);
  await expectParity(page, board, viewport ? { viewport } : {});
}

test('parity with SellerRefund at 390x844', async ({ page }) => {
  // The board's header "Chat" link is rendered (it points at the room's chat anchor until Task
  // 20's chat screen lands; lead decision 2026-10-27).
  test.skip(!existsSync(REF), 'design/x2f-app/refs/SellerRefund.png is absent');
  // The board's trade: 90 min passed, no nudge (owner 8 Nov: Cancel is available at once).
  await stubTrade(page, sellerView());
  await open(page);
  await parity(page, 'SellerRefund');
});

test('parity with SellerRefund at 1280x800, in the desktop shell', async ({ page }) => {
  await stubTrade(page, sellerView());
  await open(page);
  await parity(page, 'SellerRefund', '1280x800');
});

test('parity with the Desktop board at 1280x800', async ({ page }) => {
  // The Desktop board is the buyer's paying room (TradeTimeline, counterparty card, chat): Task
  // 23's BuyerPay in this room, with the device's own figures and deal (e2e/pay.spec.ts has the rest).
  await page.route('**/v1/account/me', (r) => r.fulfill({ json: INSIDE }));
  await page.route(`**/v1/trades/${CODE}`, (r) => json(PAY_SECURED)(r));
  await page.addInitScript((e) => {
    window.__x2fFixtureEscrow = e;
  }, { phase: 'ready' as const, amountAtomic: PAY_SECURED.amountAtomic, fiatCents: PAY_SECURED.fiatCents, deal: { poster: 'seller' as const, takeAmountAtomic: PAY_SECURED.amountAtomic } });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${BASE}/trade/${CODE}`);
  await expect(page.locator('[data-layout="wide"]')).toBeVisible();
  await parity(page, 'Desktop', '1280x800');
});

test("wide (1280x800): SellerRefund's Chat opens the chat sheet (Task 20 round-2 review I2)", async ({ page }) => {
  await stubTrade(page, sellerView());
  await page.setViewportSize({ width: 1280, height: 800 });
  await open(page);
  await expect(page.locator('html')).toHaveAttribute('data-fold', 'wide');
  await page.locator('[data-chat-link]').click();
  expect(new URL(page.url()).hash).toBe('#chat');
  const sheet = page.getByRole('dialog', { name: `Chat with ${BOARD.buyer}` });
  await expect(sheet.locator('#msg')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  expect(new URL(page.url()).hash).toBe('');
});

test('the board copy, the warning before the tap, one primary and no CSP violations', async ({ page }) => {
  const csp: string[] = [];
  page.on('console', (m) => {
    if (/content security policy/i.test(m.text())) csp.push(m.text());
  });
  await stubTrade(page, sellerNudgedView());
  await open(page);
  await expect(page.getByRole('heading', { name: "mira.k didn't mark the payment in time" })).toBeVisible();
  for (const t of [
    'Payment window ended',
    "Your 1.250000 XMR is still safe in escrow. You can cancel now and get it back, or give mira.k more time. Until you cancel, mira.k can still pay and tap I've paid.",
    'If mira.k paid after all',
    "Check your bank account first. If mira.k's Zelle payment did arrive, release instead of cancelling.",
    'No word from mira.k? A nudge before you cancel often saves starting a new trade with someone else. You can nudge every 15 min, as often as you need. Cancelling starts your refund at once.',
  ]) {
    await expect(page.getByText(t, { exact: true })).toBeVisible();
  }
  // No final alert (owner 8 Nov).
  await expect(page.getByText('mira.k gets a final alert and 15 minutes to say they already paid.')).toHaveCount(0);
  const warning = page.getByText(/^Even after your refund, mira\.k can still open a dispute/);
  await expect(warning).toBeVisible();
  await expect(page.locator('[data-primary]')).toHaveCount(1);
  await expect(page.locator('[data-primary]')).toHaveText('Cancel and get refund');
  await expect(button(page, 'Give 30 more min')).toBeVisible();
  await expect(button(page, 'Nudge mira.k')).toBeVisible();
  const transforms = await page.locator('[data-username]').evaluateAll((els) => els.map((e) => getComputedStyle(e).textTransform));
  expect(transforms.length).toBeGreaterThan(0);
  for (const t of transforms) expect(t).toBe('none');
  expect(csp).toEqual([]);
});

test('owner 8 Nov: with no nudge Cancel is the one primary; a nudge is offered, sent, and changes nothing', async ({ page }) => {
  const s = await stubTrade(page, sellerView());
  await open(page);
  await expect(page.locator('[data-primary]')).toHaveCount(1);
  await expect(page.locator('[data-primary]')).toHaveText('Cancel and get refund');
  await expect(button(page, 'Cancel and get refund')).toBeEnabled();
  await button(page, 'Nudge mira.k').click();
  await expect(screenStatus(page)).toHaveText('Nudge sent.');
  await expect(page.locator('[data-primary]')).toHaveText('Cancel and get refund');
  expect(s.posted).toEqual([]);
});

test('Give 30 more min twice, then it is gone', async ({ page }) => {
  const s = await stubTrade(page, sellerNudgedView());
  await open(page);
  for (let n = 1; n <= 2; n += 1) {
    await button(page, 'Give 30 more min').click();
    // The window is open again: the room leaves SellerRefund for Task 23's waiting room (seller ×
    // secured before payBy), so nothing can be cancelled.
    await expect(page.getByRole('region', { name: 'Waiting for payment' })).toBeVisible();
    await expect(button(page, 'Give 30 more min')).toHaveCount(0);
    await expect(button(page, 'Cancel and get refund')).toHaveCount(0);
    expect(s.trade.view.extensions).toBe(n);
    // The 30 minutes pass on the server; the room re-reads the trade.
    s.trade.view = { ...s.trade.view, serverNow: later(s.trade.view.payBy!, 1) };
    await page.reload();
    await expect(button(page, 'Cancel and get refund')).toBeEnabled();
  }
  await expect(button(page, 'Give 30 more min')).toHaveCount(0);
  await expect(button(page, 'Nudge mira.k')).toBeVisible();
  expect(s.posted).toEqual([{ type: 'extend' }, { type: 'extend' }]);
});

test('each extension sends the extend signal once', async ({ page }) => {
  await stubTrade(page, sellerView());
  await open(page);
  await button(page, 'Give 30 more min').click();
  await expect(button(page, 'Give 30 more min')).toHaveCount(0);
  expect(await escrowCalls(page)).toEqual(['signal:trade.extend']);
});

test('Cancel & get refund sends exactly one event, one signal and one tx set; the refund is in progress at once, no countdown', async ({ page }) => {
  const s = await stubTrade(page, sellerView());
  await open(page);
  await button(page, 'Cancel and get refund').dblclick();
  await expect(page.getByText('Refund in progress', { exact: true })).toBeVisible();
  await expect(page.getByText('You cancelled after the time to pay.', { exact: false })).toBeVisible();
  // Gap 4: the refund is seller-built, so the page says to keep it open while this device signs.
  await expect(page.locator('[data-keep-open]')).toHaveText(/Keep this page open while this device signs the refund\. If you close it, the refund waits until you open this trade again on this device\./);
  await expect(page.locator('[data-keep-open]')).toBeInViewport();
  await expect(page.getByRole('timer')).toHaveCount(0);
  expect(s.posted).toEqual([{ type: 'request-refund' }]);
  expect(await escrowCalls(page)).toEqual(['signal:trade.refund-request', 'build-refund']);
});

test('the relay is down at the tap: the refund view resumes the run, Retry finishes the tx set once the relay is back (review I1)', async ({ page }) => {
  const s = await stubTrade(page, sellerNudgedView());
  await open(page, { fail: true });
  await button(page, 'Cancel and get refund').click();
  // The API accepted request-refund, so the seller sees the refund in progress; the signal failed
  // and the resume failed again, so the seller is told and offered Retry. No tx set was built.
  await expect(page.getByText('Refund in progress', { exact: true })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveText('That did not work. Try again.');
  await expect(button(page, 'Retry')).toBeVisible();
  expect(s.posted).toEqual([{ type: 'request-refund' }]);
  expect(await escrowCalls(page)).toEqual(['signal:trade.refund-request', 'signal:trade.refund-request']);
  // The relay is back.
  await page.evaluate(() => {
    window.__x2fEscrowFail = false;
  });
  await button(page, 'Retry').click();
  await expect(button(page, 'Retry')).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(s.posted).toEqual([{ type: 'request-refund' }]);
  expect(await escrowCalls(page)).toEqual(['signal:trade.refund-request', 'signal:trade.refund-request', 'signal:trade.refund-request', 'build-refund']);
});

test('a refused request-refund sends no signal and no tx set', async ({ page }) => {
  await stubTrade(page, sellerNudgedView());
  await page.route(`**/v1/trades/${CODE}/events`, json({ error: 'too-early' }, 409));
  await open(page);
  await button(page, 'Cancel and get refund').click();
  await expect(page.getByRole('alert')).toHaveText('That did not work. Try again.');
  expect(await escrowCalls(page)).toEqual([]);
});

test('before payBy by the server clock nothing can be cancelled, with the device clock 10 min ahead', async ({ page }) => {
  await page.clock.install({ time: new Date(Date.parse(SERVER_NOW) + 10 * MIN) });
  const s = await stubTrade(page, sellerNudgedView({ payBy: later(SERVER_NOW, 3), nextDeadline: later(SERVER_NOW, 3) }));
  await open(page);
  // Before payBy the room shows no refund screen at all (Task 23's waiting room), though the
  // device clock is already past payBy.
  await expect(page.getByRole('region', { name: 'Waiting for payment' })).toBeVisible();
  await expect(button(page, 'Cancel and get refund')).toHaveCount(0);
  await expect(button(page, 'Give 30 more min')).toHaveCount(0);
  // payBy passes on the server; the room re-reads the trade at its next deadline.
  s.trade.view = { ...s.trade.view, serverNow: later(SERVER_NOW, 4) };
  await page.clock.runFor(4 * MIN);
  await expect(button(page, 'Cancel and get refund')).toBeEnabled();
  expect(s.posted).toEqual([]);
});

test('Nudge mira.k nudges by public name with the trade as context', async ({ page }) => {
  await stubTrade(page, sellerView());
  const nudge = page.waitForRequest('**/v1/nudges');
  await open(page);
  await button(page, 'Nudge mira.k').click();
  expect((await nudge).postDataJSON()).toEqual({ to: 'mira.k', context: BOARD.code });
  await expect(screenStatus(page)).toHaveText('Nudge sent.');
});

test("the buyer sees the seller's cancel: no I've paid, no countdown, Open dispute at once (p9-2)", async ({ page }) => {
  await stubTrade(page, buyerCancelledView());
  await open(page);
  await expect(page.getByRole('heading', { name: 'satoshi_ghost cancelled the trade' })).toBeVisible();
  await expect(page.getByText('Cancelled by the seller', { exact: true })).toBeVisible();
  await expect(page.getByRole('timer')).toHaveCount(0);
  await expect(button(page, "I've paid")).toHaveCount(0);
  await expect(page.locator('[data-primary]')).toHaveCount(1);
  await expect(page.getByRole('link', { name: 'Open dispute', exact: true })).toHaveAttribute('href', `/trade/${CODE}/dispute`);
});

test('the seller sees the refund confirm; the trade is complete at 10 confirmations', async ({ page }) => {
  await stubTrade(page, sellerRefundedView());
  let n = 4;
  await page.route(`**/v1/trades/${CODE}/confirmations`, (r) => json({ confirmations: n, target: 10 })(r));
  await open(page);
  await expect(page.getByText('4 of 10 confirmations. The trade is complete at 10.', { exact: true })).toBeVisible();
  n = 10;
  await page.reload();
  await expect(page.getByText('10 of 10 confirmations. The trade is complete.', { exact: true })).toBeVisible();
  await expect(page.getByText('Trade complete', { exact: true })).toBeVisible();
});

// Phone sizes (spec "Mobile ready at launch", owner 2026-10-25): a small Android, the boards'
// 390x844 and a large phone. The actions stay on screen, nothing scrolls sideways, the board's
// main line of text is 16 px and every button is at least 44 px tall.
for (const [width, height] of [
  [360, 640],
  [390, 844],
  [430, 932],
] as const) {
  for (const which of ['seller-refund', 'seller-cancelled'] as const) {
    test(`${which} fits a ${width}x${height} phone`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await stubTrade(page, which === 'seller-refund' ? sellerView() : buyerCancelledView());
      await open(page);
      const primary = page.locator('[data-primary]');
      await expect(primary).toHaveCount(1);
      await expect(primary).toBeInViewport({ ratio: 1 });
      if (which === 'seller-refund') {
        await expect(button(page, 'Give 30 more min')).toBeInViewport({ ratio: 1 });
        await expect(button(page, 'Nudge mira.k')).toBeInViewport({ ratio: 1 });
        // The warning is reachable by scrolling the body, above the actions.
        const warning = page.getByText(/^Even after your refund/);
        await warning.scrollIntoViewIfNeeded();
        await expect(warning).toBeInViewport();
        await expect(primary).toBeInViewport({ ratio: 1 });
        const lead = await page.locator('.x2f-refund__lead').evaluate((e) => parseFloat(getComputedStyle(e).fontSize));
        expect(lead).toBeGreaterThanOrEqual(16);
      } else {
        const dispute = page.getByRole('link', { name: 'Open dispute', exact: true });
        await dispute.scrollIntoViewIfNeeded();
        await expect(dispute).toBeInViewport();
      }
      const scroll = await page.evaluate(() => ({ wide: document.documentElement.scrollWidth, view: document.documentElement.clientWidth }));
      expect(scroll.wide).toBeLessThanOrEqual(scroll.view);
      // Every button, the header's method name included (44 px since the shared fix, 2026-10-28).
      const heights = await page.locator('button:visible').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height));
      for (const h of heights) expect(h).toBeGreaterThanOrEqual(44);
    });
  }
}

// Task 9 I/O, open edge 2: once a trader's side of a settlement is claimed done, the room waits for
// the network with no countdown, even past settleBy (the settle window no longer reverts it).
for (const viewport of PHONE_VIEWPORTS) {
  test(`a claimed refund waits for the network, no timer past settleBy; unclaimed counts down (${viewport})`, async ({ page }) => {
    // A lapse refund settling (the seller's own cancel, auto-refund, has its own screen and never reverts).
    const settling = { state: 'settling' as const, settling: 'lapse-refund' as const };
    const s = await stubTrade(page, sellerView({ ...settling, settleBy: later(SERVER_NOW, -30), releaseClaimedAt: later(SERVER_NOW, -40), nextDeadline: null }));
    await open(page);
    await setPhone(page, viewport);
    const card = page.locator('.x2f-trade-status[data-trade-state="settling"]');
    await expect(card.getByText('Refund sent, waiting for the network', { exact: true })).toBeVisible();
    await expect(page.getByRole('timer')).toHaveCount(0);
    await expectPhoneLayout(page);
    s.trade.view = sellerView({ ...settling, settleBy: later(SERVER_NOW, 10), nextDeadline: later(SERVER_NOW, 10) });
    await page.reload();
    await expect(card.getByRole('timer')).toHaveText('10 min');
    await expect(card.getByText('waiting for the network')).toHaveCount(0);
    await expectPhoneLayout(page);
  });
}

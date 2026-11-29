// ModCase at 390x844 with the longest trader names (20 characters, the display-name maximum):
// nothing on the case page may push it wider than the phone (board ModCase: the Traders card's
// name line wraps, min-width 0). The staff API is stubbed with page.route in the shape of
// apps/api/src/disputes/staffRoutes.ts, as mod-polish.spec.ts does.
import { expect, test, type Route } from '@playwright/test';

const json = (body: unknown, status = 200) => (r: Route) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const H = 60 * 60_000;
const at = (ms: number) => new Date(Date.now() + ms).toISOString();
const MOD = { displayName: 'dmitri_k', role: 'mod', nav: ['disputes', 'training', 'log'], sessionEndsAt: at(8 * H) };
const CODE = '7RWD3MXEKQ84HN2T';
const BUYER = 'harbor_lin_overseas1';
const SELLER = 'WMWMWMWMWMWMWMWMWMWM';

const trader = (name: string) => ({ displayName: name, completedTrades: 1234, online: false, lastSeenAt: null, typicalMinutes: null, positivePct: 100, badges: [], stage: 'graduated', tradedOverXmr: null, imported: [] });
const CASE = {
  code: CODE, incidentId: 'D-7RWD', seq: 1, status: 'open', round: 1, openedBy: 'buyer', reason: 'paid', note: '', afterRefund: false,
  openedAt: at(-2 * H), replyDueAt: at(2 * H), rulingDueAt: at(46 * H), firstReplyAt: at(-H), usd: '1320.00', overLimit: false, limitUsd: 1000,
  assignee: 'dmitri_k', assignedToYou: true, proposedByYou: false, taken: null, mayWork: true, moderator: null,
  traders: { buyer: trader(BUYER), seller: trader(SELLER) },
  escrow: { state: 'escrow-secured', amountAtomic: '4000000000000', methodId: 'ZELLE', methodName: 'Zelle', currency: 'USD', centsPerXmr: '33000', fiatCents: '132000', confirmations: 10, takenAt: at(-3 * H) },
  ruling: { proposal: null, sentBack: null, draft: null, round1: null, publishedAt: null, appealEndsAt: null, appeal: null, complyBy: null },
  freezes: { buyer: false, seller: false },
};

test.use({ viewport: { width: 390, height: 844 } });

test('ModCase at 390px with 20-character trader names has no page-level horizontal overflow', async ({ page }) => {
  await page.route('**/staff/v1/**', async (route) => {
    const u = new URL(route.request().url());
    const key = `${route.request().method()} ${u.pathname}`;
    if (key === 'GET /staff/v1/me') return json(MOD)(route);
    if (key === `GET /staff/v1/disputes/${CODE}`) return json(CASE)(route);
    return json({ error: 'not-found' }, 404)(route);
  });
  await page.goto(`/disputes/${CODE}`);
  const traders = page.locator('[data-part="traders"]');
  await expect(traders).toContainText(BUYER);
  await expect(traders).toContainText(SELLER);
  const size = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
  expect(size.scroll).toBeLessThanOrEqual(size.inner);
  // Each name and its trades line stay inside the card, and their text wraps inside their own box.
  const card = (await traders.boundingBox())!;
  const parts = await traders
    .locator('.x2f-staff-key-row__name, .x2f-staff-key-row__note')
    .evaluateAll((els) => els.map((e) => ({ text: e.textContent, right: e.getBoundingClientRect().right, scroll: e.scrollWidth, client: e.clientWidth })));
  expect(parts).toHaveLength(4);
  for (const p of parts) {
    expect(p.right, p.text ?? '').toBeLessThanOrEqual(card.x + card.width);
    expect(p.scroll, p.text ?? '').toBeLessThanOrEqual(p.client);
  }
  // Board ModCase: the trades line sits under the name, not squeezed beside it.
  for (const row of await traders.locator('.x2f-staff-key-row').all()) {
    const name = (await row.locator('.x2f-staff-key-row__name').boundingBox())!;
    const note = (await row.locator('.x2f-staff-key-row__note').boundingBox())!;
    expect(note.y).toBeGreaterThanOrEqual(name.y + name.height);
  }
  // The buttons that carry a name keep their label inside the button box (sideways and downwards).
  const named = page.locator('[data-part="proof"] button, [data-part="freeze"] button').filter({ hasText: new RegExp(`${BUYER}|${SELLER}`) });
  await expect(named).toHaveCount(4);
  for (const b of await named.all()) {
    const fit = await b.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const text = range.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      return {
        label: el.textContent,
        inside: text.left >= box.left - 0.5 && text.right <= box.right + 0.5 && text.top >= box.top - 0.5 && text.bottom <= box.bottom + 0.5,
        noScroll: el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight,
      };
    });
    expect(fit, fit.label ?? '').toEqual({ label: fit.label, inside: true, noScroll: true });
  }
  if (process.env.X2F_SHOT) await page.screenshot({ path: process.env.X2F_SHOT, fullPage: true });
});

// Plan 7 Task 14: the owner's daily aggregate statistics page (/overview/stats) in a real browser.
// No board in design/x2f-app/ draws StatsPanel yet (StatsPanel.tsx: "DESIGN: needs drawing",
// reusing board StaffPerformance's chart classes and StaffLog's table), so expectParity cannot run
// against a board file yet; the non-board parity invariants (zero [data-primary] on a read-only
// report, no text-transform on [data-username], no horizontal overflow, and nothing inside the
// screen sticking past the 390px viewport outside its scroll wrapper) still apply at 390x844.
// The staff API is stubbed with page.route in the shape of apps/api/src/stats/routes.ts;
// apps/api/test/stats.test.ts covers the server side.
import { expect, test, type Page, type Route } from '@playwright/test';

const json = (body: unknown, status = 200) => (r: Route) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const H = 3_600_000;
const NAV = ['overview', 'disputes', 'staff', 'performance', 'prices', 'training', 'log', 'feedback', 'settings'];
const OWNER = { displayName: 'lumen.k', role: 'owner', nav: NAV, sessionEndsAt: new Date(Date.now() + 8 * H).toISOString() };

const REPORT = {
  from: '2026-11-08',
  to: '2026-11-10',
  rows: [
    { day: '2026-11-09', metric: 'accounts_new', currency: null, method: null, value: '3' },
    { day: '2026-11-09', metric: 'trades_completed', currency: 'USD', method: 'zelle', value: '1' },
    { day: '2026-11-10', metric: 'accounts_new', currency: null, method: null, value: '0' },
    { day: '2026-11-10', metric: 'offers_live', currency: 'EUR', method: 'sepa', value: '4' },
    { day: '2026-11-10', metric: 'trades_completed', currency: 'EUR', method: 'sepa', value: '1' },
    { day: '2026-11-10', metric: 'trades_completed', currency: 'USD', method: 'zelle', value: '5' },
    { day: '2026-11-10', metric: 'xmr_volume_atomic', currency: 'USD', method: 'zelle', value: '6250000000000' },
  ],
};

test.use({ viewport: { width: 390, height: 844 } });

function noErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error' && /Content Security Policy|Refused to/.test(m.text())) errors.push(m.text());
  });
  return errors;
}

async function stub(page: Page, statsReply: (r: Route) => Promise<void> = json(REPORT)): Promise<string[]> {
  const calls: string[] = [];
  const bucket = (period: string) => ({ period, trades: 0, feeAtomic: '0', owedCollectedAtomic: '0', owedCollections: 0, totalAtomic: '0', usdEstimateCents: '0' });
  await page.route('**/staff/v1/**', async (route) => {
    const u = new URL(route.request().url());
    calls.push(`${route.request().method()} ${u.pathname}${u.search}`);
    if (u.pathname === '/staff/v1/me') return json(OWNER)(route);
    if (u.pathname === '/staff/v1/stats') return statsReply(route);
    if (u.pathname === '/staff/v1/owner/alerts') return json({ items: [], unread: 0, next: null })(route);
    if (u.pathname === '/staff/v1/site') return json({ tradingPaused: false, stoppedAt: null, banner: null, maintenance: null, planned: null, logAlarm: null })(route);
    if (u.pathname === '/staff/v1/revenue') return json({ by: 'month', from: '2026-01-01', to: '2026-11-10', buckets: [], total: bucket('all'), byCurrency: [], owedOutstandingAtomic: '0' })(route);
    return json({ error: 'not-found' }, 404)(route);
  });
  return calls;
}

/** Non-board parity invariants (same blocking checks as expectParity with primary: false) at 390x844. */
async function expectStatsParity(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  const primaries = await page.evaluate(
    () => [...document.querySelectorAll('[data-primary]')].filter((e) => e.checkVisibility({ visibilityProperty: true, opacityProperty: true })).length,
  );
  expect(primaries).toBe(0);

  const scroll = await page.evaluate(() => ({ wide: document.documentElement.scrollWidth, view: document.documentElement.clientWidth }));
  expect(scroll.wide).toBeLessThanOrEqual(scroll.view);

  const transformed = await page
    .locator('[data-username]')
    .evaluateAll((els) => els.map((e) => ({ name: e.textContent ?? '', t: getComputedStyle(e).textTransform })).filter((x) => x.t !== 'none'));
  expect(transformed).toEqual([]);

  // Nothing inside StatsPanel sticks out past the viewport sides unless inside an overflow-x scroll strip.
  const overflow = await page.evaluate(() => {
    const screen = document.querySelector('[data-screen="stats"]');
    if (!screen) return ['missing [data-screen="stats"]'];
    const view = document.documentElement.clientWidth;
    const out: string[] = [];
    for (const el of [screen, ...Array.from(screen.querySelectorAll('*'))]) {
      if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.left < -0.5 || r.right > view + 0.5) {
        let p = el.parentElement;
        let scrolls = false;
        while (p) {
          const ox = getComputedStyle(p).overflowX;
          if (ox === 'auto' || ox === 'scroll') {
            scrolls = true;
            break;
          }
          p = p.parentElement;
        }
        if (!scrolls) out.push(`${el.tagName.toLowerCase()} (${Math.round(r.left)}..${Math.round(r.right)} of ${view})`);
      }
    }
    return out;
  });
  expect(overflow).toEqual([]);
}

test('StatsPanel at 390x844: parity invariants, no overflow, chart readout, table order, and no CSP violation', async ({ page }) => {
  const errors = noErrors(page);
  const calls = await stub(page);
  await page.goto('/overview');
  await page.locator('[data-part="earnings"] a[href="/overview/stats"]').click();
  await expect(page).toHaveURL(/\/overview\/stats$/);
  await expect(page.locator('[data-screen="stats"]')).toBeVisible();
  await expect(page.locator('[data-part="stats-range"]')).toHaveText('2026-11-08 to 2026-11-10 (UTC)');

  // Read once on opening, with the API's default range.
  expect(calls.filter((c) => c.includes('/staff/v1/stats'))).toEqual(['GET /staff/v1/stats']);

  // Table headers and rows: newest day first, METRIC_ORDER within a day, All for null currency/method, 12-decimal XMR.
  await expect(page.locator('table[aria-label="Daily statistics"] thead th')).toHaveText(['Day (UTC)', 'Figure', 'Currency', 'Payment method', 'Value']);
  const rows = page.locator('table[aria-label="Daily statistics"] tbody tr');
  await expect(rows).toHaveCount(7);
  await expect(rows.nth(0).locator('td')).toHaveText(['2026-11-10', 'Trades completed', 'EUR', 'sepa', '1']);
  await expect(rows.nth(1).locator('td')).toHaveText(['2026-11-10', 'Trades completed', 'USD', 'zelle', '5']);
  await expect(rows.nth(2).locator('td')).toHaveText(['2026-11-10', 'XMR completed', 'USD', 'zelle', '6.250000000000 XMR']);
  await expect(rows.nth(4).locator('td')).toHaveText(['2026-11-10', 'New accounts', 'All', 'All', '0']);
  await expect(rows.nth(5).locator('td')).toHaveText(['2026-11-09', 'Trades completed', 'USD', 'zelle', '1']);

  // Hand-written SVG bar chart: one slot per day of the range, bar only where trades > 0, hover readout works.
  const chart = page.locator('[data-part="completed-chart"] svg');
  await expect(chart).toHaveAttribute('aria-label', 'Trades completed per day from 2026-11-08 to 2026-11-10: 0, 1, 6');
  await expect(page.locator('[data-part="day-bar"]')).toHaveCount(3);
  await expect(page.locator('[data-part="completed-chart"] .x2f-perf-chart__bar')).toHaveCount(2);
  await expect(page.locator('[data-part="completed-readout"]')).toHaveText('Point at a bar to see that day.');
  await page.locator('[data-part="day-bar"]').nth(1).hover();
  await expect(page.locator('[data-part="completed-readout"]')).toHaveText('2026-11-09: 1 trade completed');
  await page.locator('[data-part="day-bar"]').nth(2).hover();
  await expect(page.locator('[data-part="completed-readout"]')).toHaveText('2026-11-10: 6 trades completed');

  // Chart box fits inside the 390px viewport.
  const chartBox = (await page.locator('[data-part="completed-chart"]').boundingBox())!;
  expect(chartBox.x).toBeGreaterThanOrEqual(0);
  expect(chartBox.x + chartBox.width).toBeLessThanOrEqual(390);

  await expectStatsParity(page);

  // Staff CSP allows no inline style.
  await expect(page.locator('[data-screen="stats"] [style]')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('StatsPanel empty state and 403 refusal at 390x844', async ({ page }) => {
  const errors = noErrors(page);
  await stub(page, json({ from: '2026-11-08', to: '2026-11-10', rows: [] }));
  await page.goto('/overview/stats');
  await expect(page.locator('table[aria-label="Daily statistics"] tbody tr')).toHaveText(['No statistics for these days yet.']);
  await expect(page.locator('[data-part="completed-chart"] .x2f-perf-chart__bar')).toHaveCount(0);
  await expectStatsParity(page);

  await page.unroute('**/staff/v1/**');
  await stub(page, json({ error: 'forbidden' }, 403));
  await page.goto('/overview/stats');
  await expect(page.locator('[data-part="stats-fault"]')).toBeVisible();
  await expect(page.locator('table[aria-label="Daily statistics"]')).toHaveCount(0);
  await expectStatsParity(page);
  expect(errors).toEqual([]);
});

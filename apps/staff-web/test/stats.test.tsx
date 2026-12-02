// @vitest-environment happy-dom
// Plan 7 Task 14 (owner: "collect now, publish later"): the owner's statistics panel, under
// Overview, from GET /staff/v1/stats (stats.read, the owner's alone). A table of the stored daily
// aggregates and a hand-written SVG bar chart of trades completed per day. No board draws it yet.
import { NAV } from '@x2f/staff';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.js';
import { click, fakeApi, refused, render, settle } from './helpers.js';

const webauthn = vi.hoisted(() => ({ startAuthentication: vi.fn(), startRegistration: vi.fn() }));
vi.mock('@simplewebauthn/browser', () => webauthn);

const ends = () => new Date(Date.now() + 3600_000).toISOString();
const OWNER = { displayName: 'lumen.k', role: 'owner', nav: NAV.owner, sessionEndsAt: ends() };

async function open(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  );
  await settle();
}

const headers = (label: string) => [...document.querySelectorAll(`table[aria-label="${label}"] thead th`)].map((th) => th.textContent);
const rows = (label: string) =>
  [...document.querySelectorAll(`table[aria-label="${label}"] tbody tr`)].map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent));

const REPORT = {
  from: '2026-11-08',
  to: '2026-11-10',
  rows: [
    { day: '2026-11-09', metric: 'accounts_new', currency: null, method: null, value: '3' },
    { day: '2026-11-09', metric: 'trades_completed', currency: 'USD', method: 'zelle', value: '2' },
    { day: '2026-11-10', metric: 'accounts_new', currency: null, method: null, value: '0' },
    { day: '2026-11-10', metric: 'offers_live', currency: 'EUR', method: 'sepa', value: '4' },
    { day: '2026-11-10', metric: 'trades_completed', currency: 'EUR', method: 'sepa', value: '1' },
    { day: '2026-11-10', metric: 'trades_completed', currency: 'USD', method: 'zelle', value: '5' },
    { day: '2026-11-10', metric: 'xmr_volume_atomic', currency: 'USD', method: 'zelle', value: '6250000000000' },
  ],
};

describe('StatsPanel (owner; daily aggregate statistics)', () => {
  it('the owner reaches it from Overview; it reads the default range once and shows the table and the chart', async () => {
    const api = fakeApi({ 'GET /staff/v1/me': { body: OWNER }, 'GET /staff/v1/stats': { body: REPORT } });
    await open('/overview');
    await click(document.querySelector('[data-part="earnings"] a[href="/overview/stats"]'));
    expect(document.querySelector('[data-screen="stats"]')).not.toBeNull();
    expect(api.calls.filter((c) => c.path.startsWith('/staff/v1/stats')).map((c) => c.path)).toEqual(['/staff/v1/stats']);
    expect(document.querySelector('[data-part="stats-range"]')?.textContent).toBe('2026-11-08 to 2026-11-10 (UTC)');

    expect(headers('Daily statistics')).toEqual(['Day (UTC)', 'Figure', 'Currency', 'Payment method', 'Value']);
    // Newest day first; a day's figures in the panel's order; the site-wide figure reads "All".
    expect(rows('Daily statistics')).toEqual([
      ['2026-11-10', 'Trades completed', 'EUR', 'sepa', '1'],
      ['2026-11-10', 'Trades completed', 'USD', 'zelle', '5'],
      ['2026-11-10', 'XMR completed', 'USD', 'zelle', '6.250000000000 XMR'],
      ['2026-11-10', 'Offers live at midnight', 'EUR', 'sepa', '4'],
      ['2026-11-10', 'New accounts', 'All', 'All', '0'],
      ['2026-11-09', 'Trades completed', 'USD', 'zelle', '2'],
      ['2026-11-09', 'New accounts', 'All', 'All', '3'],
    ]);

    // One bar slot per day of the range; a bar only where trades completed (every market summed).
    const chart = document.querySelector('[data-part="completed-chart"] svg');
    expect(chart?.getAttribute('aria-label')).toBe('Trades completed per day from 2026-11-08 to 2026-11-10: 0, 2, 6');
    const slots = [...document.querySelectorAll('[data-part="day-bar"]')];
    expect(slots).toHaveLength(3);
    expect(slots.map((g) => g.querySelector('.x2f-perf-chart__bar') !== null)).toEqual([false, true, true]);
    // The staff CSP allows no inline style: the chart is classes only.
    expect(document.querySelector('[data-screen="stats"] [style]')).toBeNull();
  });

  it('no figures yet reads as such; a refusal shows the fault and no table', async () => {
    fakeApi({ 'GET /staff/v1/me': { body: OWNER }, 'GET /staff/v1/stats': { body: { ...REPORT, rows: [] } } });
    await open('/overview/stats');
    expect(rows('Daily statistics')).toEqual([['No statistics for these days yet.']]);
    expect(document.querySelectorAll('[data-part="completed-chart"] .x2f-perf-chart__bar')).toHaveLength(0);
    document.body.innerHTML = '';
    fakeApi({ 'GET /staff/v1/me': { body: OWNER }, 'GET /staff/v1/stats': refused(403, 'forbidden') });
    await open('/overview/stats');
    expect(document.querySelector('[data-part="stats-fault"]')).not.toBeNull();
    expect(document.querySelector('table[aria-label="Daily statistics"]')).toBeNull();
  });
});

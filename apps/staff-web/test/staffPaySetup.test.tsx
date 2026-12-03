// @vitest-environment happy-dom
// Board StaffPaySetup (docs/design-12nov/backlog.md section 4; D-041..D-045, Plan 4 Task 33, the
// share of the 1% fee of owner 26 Nov 2026): the owner's Staff pay page at /settings/pay, opened from
// Settings, against a fake staff API in the shapes of apps/api/src/staff/pay.ts. Saving the pay
// rates is one `pay-settings` security-key tap of all eight values after the change, as the API
// re-derives it; who is owed is StaffPaySection (test/settingsSections.test.tsx).
import { NAV } from '@x2f/staff';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.js';
import { payOf, ratesUnset, shareExample } from '../src/screens/StaffPaySetup.js';
import { button, click, fakeApi, field, honestTapStart, refused, render, settle, typeInto } from './helpers.js';

const webauthn = vi.hoisted(() => ({ startAuthentication: vi.fn(), startRegistration: vi.fn() }));
vi.mock('@simplewebauthn/browser', () => webauthn);

const H = 3_600_000;
const OWNER = { tradeTag: 'lumen.k', role: 'owner', nav: NAV.owner, sessionEndsAt: new Date(Date.now() + H).toISOString() };
const UNSET = { modDisputeUsdCents: null, seniorDisputeUsdCents: null, seniorLargeTradeBp: null, largeTradeThresholdUsd: null, modFeeBp: null, seniorFeeBp: null, modFlatUsdCents: null, seniorFlatUsdCents: null };
const SET = { ...UNSET, modFeeBp: 4000, seniorDisputeUsdCents: 2500 };

function api(pay: object = SET, extra: Record<string, Parameters<typeof fakeApi>[0][string]> = {}) {
  return fakeApi({
    'GET /staff/v1/me': { body: OWNER },
    'GET /staff/v1/settings': { body: { largeTradeLimitUsd: 1000, firstResponseH: 4, appealWindowH: 48, moderatorContactUrl: null, communityMatrixUrl: null, communityTelegramUrl: null } },
    'GET /staff/v1/pay/settings': { body: pay },
    'GET /staff/v1/pay/staff': { body: { members: [] } },
    'GET /staff/v1/starter-limits': { status: 503, body: { error: 'busy' } },
    'GET /staff/v1/fee-owed-rates': { body: { firstRateBps: 5000, laterRateBps: 7500, stepDays: 7, updatedAt: null } },
    'GET /staff/v1/fee-sweep': { status: 503, body: { error: 'busy' } },
    'GET /staff/v1/auto-assign': { status: 503, body: { error: 'busy' } },
    'POST /staff/v1/taps/start': honestTapStart('tap-1'),
    'POST /staff/v1/taps/:id/finish': { body: { tapId: 'tap-1' } },
    'PUT /staff/v1/pay/settings': (b) => {
      const { tapId: _t, ...rest } = b as Record<string, unknown>;
      return { body: rest };
    },
    ...extra,
  });
}

async function open(path = '/settings/pay') {
  render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  );
  await settle();
}
const page = () => document.querySelector('[data-screen="staff-pay-setup"]')!;
const part = (p: string) => document.querySelector(`[data-part="${p}"]`);
const taps = (calls: { path: string; body: unknown }[]) => calls.filter((c) => c.path === '/staff/v1/taps/start').map((c) => c.body);
const puts = (calls: { method: string; path: string; body: unknown }[]) => calls.filter((c) => c.method === 'PUT' && c.path === '/staff/v1/pay/settings');

beforeEach(() => {
  webauthn.startAuthentication.mockReset().mockResolvedValue({ id: 'cred', response: {} });
});

describe('Staff pay (board StaffPaySetup)', () => {
  it('is opened from Settings; the rail keeps Settings selected; the page links back', async () => {
    api();
    await open('/settings');
    await click(document.querySelector('section[aria-label="Staff pay"] a') as HTMLElement);
    expect(page()).not.toBeNull();
    expect(page().querySelector('h1')?.textContent).toBe('Staff pay');
    expect(page().textContent).toContain('What staff earn for each case. Paid in XMR when they clock out.');
    expect(document.querySelector('[aria-current="page"]')?.textContent).toContain('Settings');
    expect(part('pay-setup-back')?.getAttribute('href')).toBe('/settings');
    expect(document.querySelector('section[aria-label="Who is owed"]')).not.toBeNull();
  });

  it('shows the saved rates in the fields, "Not set" when empty, the worked example, and one primary: Tap key and save', async () => {
    api();
    await open();
    expect((field('Moderator, share of the fee', page()) as HTMLInputElement).value).toBe('40');
    expect((field('Senior moderator, per case (minimum)', page()) as HTMLInputElement).value).toBe('25.00');
    const empty = field('Moderator, per case (minimum)', page()) as HTMLInputElement;
    expect(empty.value).toBe('');
    expect(empty.placeholder).toBe('Not set');
    expect(document.querySelector('[data-field="modFeeBp"] [data-part="share-example"]')?.textContent).toBe('Example: 40% of the fee on a $1,000 trade is $4.00.');
    expect(part('rates-unset')).toBeNull();
    expect([...page().querySelectorAll('[data-primary]')].map((b) => b.textContent)).toEqual(['Tap key and save']);
    expect(button('Tap key and save')!.disabled).toBe(true);
  });

  it('rates not set: the caution box above the fields', async () => {
    api(UNSET);
    await open();
    expect(part('rates-unset')?.textContent).toContain('No pay rates yet');
    expect(part('rates-unset')?.textContent).toContain("Staff can't be paid for their cases until you set these.");
  });

  it('a change is saved with one pay-settings tap of all eight values, then the PUT with it; the board example follows the threshold', async () => {
    const c = api();
    await open();
    typeInto(field('Moderator, per case (minimum)'), '1.50');
    typeInto(field('Senior moderator, per case (minimum)'), '');
    typeInto(field('Large trade from'), '4,000');
    typeInto(field("Senior moderator's share of a large trade's fee"), '10');
    typeInto(field('Senior moderator, share of the fee'), '62.5');
    await settle();
    expect(document.querySelector('[data-field="seniorLargeTradeBp"] [data-part="share-example"]')?.textContent).toBe('Example: 10% of the fee on a $4,000 trade is $4.00.');
    await click(button('Tap key and save'));
    expect(puts(c.calls)).toEqual([]);
    await click(button('Tap security key'));
    const next = { modDisputeUsdCents: 150, seniorDisputeUsdCents: null, seniorLargeTradeBp: 1000, largeTradeThresholdUsd: 4000, modFeeBp: 4000, seniorFeeBp: 6250, modFlatUsdCents: null, seniorFlatUsdCents: null };
    expect(taps(c.calls)).toEqual([{ kind: 'pay-settings', ...next }]);
    expect(puts(c.calls).map((p) => p.body)).toEqual([{ ...next, tapId: 'tap-1' }]);
    expect(part('pay-setup-saved')?.textContent).toBe('Saved. New rates count from the next case completed.');
    expect(button('Tap key and save')!.disabled).toBe(true);
  });

  it('Save stays disabled while the PUT is in flight: one tap, one PUT', async () => {
    api();
    // Hold the PUT until the test lets it answer.
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const inner = globalThis.fetch;
    let sent = 0;
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      if (init.method === 'PUT' && path.endsWith('/staff/v1/pay/settings')) {
        sent += 1;
        await gate;
      }
      return inner(path, init);
    });
    await open();
    typeInto(field('Moderator, per case (minimum)'), '2');
    await settle();
    await click(button('Tap key and save'));
    await click(button('Tap security key'));
    expect(sent).toBe(1);
    expect(button('Tap key and save')!.disabled).toBe(true);
    release();
    await settle();
    expect(part('pay-setup-saved')).not.toBeNull();
    expect(sent).toBe(1);
  });

  it('a value out of bounds is not sent: the fields to fix are named', async () => {
    const c = api();
    await open();
    typeInto(field('Moderator, share of the fee'), '100.01');
    typeInto(field('Large trade from'), '0');
    await settle();
    expect(part('pay-setup-invalid')?.textContent).toBe('Check these: Moderator, share of the fee; Large trade from.');
    expect(button('Tap key and save')!.disabled).toBe(true);
    expect(taps(c.calls)).toEqual([]);
  });

  it('a refused save goes through CantDoThat; any other failure is a fault line; nothing reads as saved', async () => {
    api(SET, { 'PUT /staff/v1/pay/settings': refused(403, 'both-owner-keys-required') });
    await open();
    typeInto(field('Moderator, per case (minimum)'), '2');
    await settle();
    await click(button('Tap key and save'));
    await click(button('Tap security key'));
    expect(part('pay-setup-saved')).toBeNull();
    expect(part('cant-do-that')?.getAttribute('data-from')).toBe('both-owner-keys-required');
  });

  it('a save that fails for another reason says so in the fault line', async () => {
    api(SET, { 'PUT /staff/v1/pay/settings': refused(403, 'tap-invalid') });
    await open();
    typeInto(field('Moderator, per case (minimum)'), '2');
    await settle();
    await click(button('Tap key and save'));
    await click(button('Tap security key'));
    expect(part('pay-setup-saved')).toBeNull();
    expect(part('pay-setup-fault')?.textContent).toContain('The pay rates were not saved. Try again.');
  });

  it('a page that cannot load its rates says so', async () => {
    api(SET, { 'GET /staff/v1/pay/settings': { status: 503, body: { error: 'busy' } } });
    await open();
    expect(part('pay-setup-fault')?.textContent).toContain('X2F could not load staff pay just now.');
    expect(part('pay-rates')).toBeNull();
  });

  it('reads and words values as the API takes them', () => {
    expect(payOf('12.5', 'bp')).toBe(1250);
    expect(payOf('1,234.56', 'cents')).toBe(123_456);
    expect(payOf('', 'usd')).toBeNull();
    expect(payOf('1.5', 'usd')).toBeUndefined();
    expect(payOf('1.234', 'cents')).toBeUndefined();
    expect(shareExample(1000, 4000)).toBe('Example: 10% of the fee on a $4,000 trade is $4.00.');
    expect(shareExample(3333, 1000)).toBe('Example: 33.33% of the fee on a $1,000 trade is $3.33.');
    expect(ratesUnset(UNSET)).toBe(true);
    // A role with only a flat amount, or only a minimum, is paid.
    expect(ratesUnset({ ...UNSET, modFlatUsdCents: 100, seniorDisputeUsdCents: 200 })).toBe(false);
    expect(ratesUnset({ ...UNSET, modFeeBp: 4000 })).toBe(true);
  });
});

// @vitest-environment happy-dom
// Owner decision (Jess, 2 Dec 2026): the owner sets the minimum trade size in Settings, in XMR, with
// no tap; it is sent in atomic units. Only the owner's nav has Settings.
import { NAV } from '@x2f/staff';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.js';
import { describeLog } from '../src/screens/logModel.js';
import { minTradeAtomicOf, minTradeText } from '../src/screens/settings/MinTradeSection.js';
import { button, click, fakeApi, field, render, settle, typeInto } from './helpers.js';

const webauthn = vi.hoisted(() => ({ startAuthentication: vi.fn(), startRegistration: vi.fn() }));
vi.mock('@simplewebauthn/browser', () => webauthn);

const ends = () => new Date(Date.now() + 3_600_000).toISOString();
const OWNER = { tradeTag: 'lumen.k', role: 'owner', nav: NAV.owner, sessionEndsAt: ends() };
const MOD = { tradeTag: 'dmitri_k', role: 'mod', nav: NAV.mod, sessionEndsAt: ends() };

async function open(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  );
  await settle();
}

describe('minTradeAtomicOf', () => {
  it('reads XMR as the API takes it: 1 atomic unit to 1 XMR, up to 12 decimals', () => {
    expect(minTradeAtomicOf('0.004')).toBe('4000000000');
    expect(minTradeAtomicOf(' 0.01 ')).toBe('10000000000');
    expect(minTradeAtomicOf('1')).toBe('1000000000000');
    expect(minTradeAtomicOf('0.000000000001')).toBe('1');
    for (const bad of ['0', '0.0', '1.000000000001', '2', '', 'abc', '-0.004', '0.0000000000001', '.004']) expect(minTradeAtomicOf(bad), bad).toBeNull();
  });
  it('shows atomic units without trailing zeros', () => {
    expect(minTradeText('4000000000')).toBe('0.004');
    expect(minTradeText('1000000000000')).toBe('1');
  });
});

describe('Settings: Minimum trade size', () => {
  const SETTINGS = {
    largeTradeLimitUsd: 1000, firstResponseH: 4, appealWindowH: 48, moderatorContactUrl: null, communityMatrixUrl: null, communityTelegramUrl: null,
    autoAssignMin: 15, autoAssignOn: true, minTradeAtomic: '4000000000',
  };
  const api = (me: unknown, put: (b: unknown) => { body: unknown } | { status: number; body: unknown }) => fakeApi({
    'GET /staff/v1/me': { body: me },
    'GET /staff/v1/settings': { body: SETTINGS },
    'GET /staff/v1/pay/settings': { body: { modDisputeUsdCents: null, seniorDisputeUsdCents: null, seniorLargeTradeBp: null, largeTradeThresholdUsd: null, modFeeBp: null, seniorFeeBp: null, modFlatUsdCents: null, seniorFlatUsdCents: null } },
    'GET /staff/v1/starter-limits': { body: { starterCapUsd: 200, buildingCapUsd: 1000, buildingMinTrades: 5, buildingMinDays: 7, graduatedMinTrades: 20, graduatedMinDays: 30, starterMaxOpenTrades: 3, updatedAt: null } },
    'GET /staff/v1/fee-sweep': { body: { thresholdAtomic: null, floatAtomic: null, coldAddress: null, on: false, walletWired: false, lastSweep: null } },
    'GET /staff/v1/pay/staff': { body: { members: [] } },
    'PUT /staff/v1/settings': put,
  });

  it('the owner sees the saved minimum in XMR; a change is sent alone in atomic units with no tap; a bad amount keeps Save disabled', async () => {
    const c = api(OWNER, (b) => ({ body: { ...SETTINGS, ...(b as object) } }));
    await open('/settings');
    const s = document.querySelector('section[aria-label="Minimum trade size"]')!;
    expect(s).not.toBeNull();
    expect((field('Smallest trade', s) as HTMLInputElement).value).toBe('0.004');
    expect(button('Save minimum trade size')!.disabled).toBe(true);
    typeInto(field('Smallest trade', s), '2');
    await settle();
    expect(button('Save minimum trade size')!.disabled).toBe(true);
    expect(s.querySelector('[data-part="min-trade-invalid"]')?.textContent).toContain('Smallest trade (an XMR amount from 0.000000000001 to 1');
    typeInto(field('Smallest trade', s), '0.01');
    await settle();
    expect(button('Save minimum trade size')!.disabled).toBe(false);
    await click(button('Save minimum trade size'));
    const puts = c.calls.filter((x) => x.method === 'PUT' && x.path === '/staff/v1/settings').map((x) => x.body);
    expect(puts).toEqual([{ minTradeAtomic: '10000000000' }]);
    expect(c.calls.some((x) => x.path === '/staff/v1/taps/start')).toBe(false);
    expect(s.querySelector('[data-part="min-trade-saved"]')).not.toBeNull();
    expect((field('Smallest trade', s) as HTMLInputElement).value).toBe('0.01');
  });

  it('a refused save (not the owner) opens CantDoThat and keeps the box as typed', async () => {
    api(OWNER, () => ({ status: 403, body: { error: 'forbidden' } }));
    await open('/settings');
    const s = document.querySelector('section[aria-label="Minimum trade size"]')!;
    typeInto(field('Smallest trade', s), '0.005');
    await settle();
    await click(button('Save minimum trade size'));
    expect(s.querySelector('[data-part="min-trade-saved"]')).toBeNull();
    expect((field('Smallest trade', s) as HTMLInputElement).value).toBe('0.005');
    expect(document.querySelector('[role="dialog"], [role="alertdialog"]')).not.toBeNull();
  });

  it('a moderator has no Settings page, so no minimum trade size field', async () => {
    api(MOD, () => ({ body: SETTINGS }));
    await open('/settings');
    expect(NAV.mod).not.toContain('settings');
    expect(document.querySelector('section[aria-label="Minimum trade size"]')).toBeNull();
  });

  it('the activity log says the change in XMR', () => {
    const text = describeLog({ action: 'settings.changed', detail: { field: 'minTradeAtomic', from: '4000000000', to: '10000000000' }, actor: { kind: 'staff', role: 'owner' }, withheld: false } as never);
    expect(text).toBe('Changed the minimum trade size from 0.004 XMR to 0.01 XMR');
  });
});

// @vitest-environment happy-dom
// Board StaffMyPay (docs/design-12nov/backlog.md section 4): every paid role's own pay page at /pay
// (`GET /staff/v1/pay`, perm self), its rail item and the rail foot's shift start. Removing an
// address is `DELETE /staff/v1/pay/addresses/:id`; adding one is the `payout-address` security-key
// tap the API requires (lead call on the board's question 1: no passkey path).
import { NAV } from '@x2f/staff';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.js';
import { dayTime, itemAmount, paidThisMonth, rateTile, shiftHow, unpaidTile } from '../src/screens/MyPay.js';
import { shiftStart } from '../src/ui/StaffShell.js';
import { button, click, fakeApi, honestTapStart, render, settle, typeInto } from './helpers.js';

const webauthn = vi.hoisted(() => ({ startAuthentication: vi.fn(), startRegistration: vi.fn() }));
vi.mock('@simplewebauthn/browser', () => webauthn);

const me = (role: 'owner' | 'senior' | 'mod' | 'helper') => ({
  displayName: 'dmitri_k',
  role,
  nav: NAV[role],
  sessionEndsAt: new Date(Date.now() + 120 * 60_000).toISOString(),
});
const A1 = `84Fq${'a'.repeat(87)}7hQa`;
const A2 = `49Lb${'b'.repeat(87)}c2Ue`;
const A3 = `83bH${'c'.repeat(87)}mVq1`;

const now = new Date();
/** An ISO time in this UTC month (day 1, so it is never in the future of "now"'s month). */
const thisMonth = (hh: string) => `${now.toISOString().slice(0, 8)}01T${hh}:00:00.000Z`;
const lastYear = `${now.getUTCFullYear() - 1}-06-10T17:01:00.000Z`;

const pay = (o: Record<string, unknown> = {}) => ({
  unpaid: {
    items: [
      { kind: 'dispute', code: 'K7M2-9QXA', seq: 1, usdCents: '400', atomic: null, earnedAt: '2026-11-12T10:41:00.000Z' },
      { kind: 'dispute', code: 'P3XD-71KQ', seq: 1, usdCents: '400', atomic: null, earnedAt: '2026-11-12T11:58:00.000Z' },
      { kind: 'dispute', code: 'H8RT-2MVN', seq: 1, usdCents: '400', atomic: null, earnedAt: '2026-11-12T13:20:00.000Z' },
      { kind: 'clawback', code: 'Z4QW-0PLE', seq: 1, usdCents: '-400', atomic: null, earnedAt: '2026-11-12T13:47:00.000Z' },
      // The same overturned case's fee share taken back too: still one case taken back.
      { kind: 'clawback', code: 'Z4QW-0PLE', seq: 1, usdCents: null, atomic: '-1000000000', earnedAt: '2026-11-12T13:47:00.000Z' },
    ],
    usdCents: '800',
    atomic: '0',
  },
  payouts: [
    // The newest payout is not sent yet (to a2): "Used last time" stays on the last SENT one's address (a1).
    { id: 'p3', at: thisMonth('17'), amountAtomic: '48200000000', usdCents: '1600', atomic: '0', usdCentsPerXmr: '33195', status: 'waiting-send', addressId: 'a2' },
    { id: 'p2', at: thisMonth('16'), amountAtomic: '36300000000', usdCents: '1200', atomic: '0', usdCentsPerXmr: '33057', status: 'sent', addressId: 'a1' },
    { id: 'p1', at: lastYear, amountAtomic: '60100000000', usdCents: '2000', atomic: '0', usdCentsPerXmr: '33277', status: 'sent', addressId: 'gone' },
  ],
  shifts: [
    { clockedInAt: '2026-11-12T09:02:00.000Z', endedAt: null, ended: null },
    { clockedInAt: thisMonth('09'), endedAt: thisMonth('17'), ended: 'clock-out' },
    { clockedInAt: '2026-11-10T09:05:00.000Z', endedAt: '2026-11-10T13:30:00.000Z', ended: 'auto-logout' },
    { clockedInAt: '2026-11-09T09:00:00.000Z', endedAt: '2026-11-09T12:00:00.000Z', ended: 'clock-out' },
    { clockedInAt: '2026-11-08T09:00:00.000Z', endedAt: '2026-11-08T12:00:00.000Z', ended: 'ended' },
  ],
  addresses: [
    { id: 'a2', address: A2, addedAt: '2026-10-02T08:00:00.000Z' },
    { id: 'a1', address: A1, addedAt: '2026-10-28T08:00:00.000Z' },
  ],
  ...o,
});

async function open(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  );
  await settle();
}
const page = () => document.querySelector('[data-screen="my-pay"]')!;
const part = (p: string, within: ParentNode = document) => within.querySelector(`[data-part="${p}"]`);
const rows = (p: string) => [...part(p)!.querySelectorAll('tbody tr')].map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent));

beforeEach(() => {
  webauthn.startAuthentication.mockReset();
});

describe('the rail (board StaffMyPay)', () => {
  it('paid staff have My pay and the shift start over Clock out and its reminder; the owner has neither', async () => {
    fakeApi({ 'GET /staff/v1/me': { body: me('mod') }, 'GET /staff/v1/pay': { body: pay() } });
    await open('/disputes');
    const link = document.querySelector<HTMLAnchorElement>('[data-nav="my-pay"]');
    expect(link?.textContent).toBe('My pay');
    expect(link?.getAttribute('href')).toBe('/pay');
    expect(part('on-shift-since')?.textContent).toBe('On shift since 09:02 UTC');
    expect(part('clock-out-reminder')?.textContent).toBe("Clock out at the end of your shift to be paid. Logging out or closing the app doesn't pay.");
    // The rail still carries no primary (one per screen, the page's own).
    expect(document.querySelectorAll('.x2f-staff__rail [data-primary]')).toHaveLength(0);

    document.body.innerHTML = '';
    const api = fakeApi({ 'GET /staff/v1/me': { body: me('owner') } });
    await open('/pay');
    expect(document.querySelector('[data-nav="my-pay"]')).toBeNull();
    expect(part('on-shift-since')).toBeNull();
    expect(page()).toBeNull();
    expect(part('nothing-for-role')).not.toBeNull();
    expect(api.calls.some((c) => c.path === '/staff/v1/pay')).toBe(false);
  });

  it('no running shift, or a pay page that cannot be read: no shift line, the rest of the rail stays', async () => {
    fakeApi({ 'GET /staff/v1/me': { body: me('helper') }, 'GET /staff/v1/pay': { status: 503, body: { error: 'busy' } } });
    await open('/');
    expect(part('on-shift-since')).toBeNull();
    expect(button('Clock out')).toBeDefined();
    expect(shiftStart([{ clockedInAt: '2026-11-12T09:02:00.000Z', ended: 'clock-out' }])).toBeNull();
    // Two devices: the newest running shift.
    expect(shiftStart([{ clockedInAt: '2026-11-12T07:00:00.000Z', ended: null }, { clockedInAt: '2026-11-12T09:02:00.000Z', ended: null }])).toBe('2026-11-12T09:02:00.000Z');
  });
});

describe('My pay', () => {
  it('shows what is unpaid, paid this month, payouts, shifts and addresses as the API answers them', async () => {
    fakeApi({ 'GET /staff/v1/me': { body: me('mod') }, 'GET /staff/v1/pay': { body: pay() } });
    await open('/pay');
    expect(page().querySelector('h1')?.textContent).toBe('My pay');
    expect(page().textContent).toContain("You're paid in XMR when you clock out. Closing the app doesn't clock you out.");

    // Tiles: no "Your rate" when the answer carries no rate (an older API; see the rate tests below).
    expect(part('tile-unpaid')?.textContent).toBe('Not paid yet$8.003 cases, less 1 taken back');
    const month = now.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
    // Only what was sent, and only this month: 0.036300 (p2), not the waiting p3 or last year's p1.
    expect(part('tile-paid')?.textContent).toBe(`Paid in ${month}0.036300XMR, about $12.00`);
    expect(page().textContent).not.toContain('Your rate');

    expect(rows('unpaid')).toEqual([
      ['K7M2-9QXA', 'Dispute completed', '12 Nov, 10:41 UTC', '$4.00'],
      ['P3XD-71KQ', 'Dispute completed', '12 Nov, 11:58 UTC', '$4.00'],
      ['H8RT-2MVN', 'Dispute completed', '12 Nov, 13:20 UTC', '$4.00'],
      ['Z4QW-0PLE', 'Taken back: your ruling was overturned on appeal', '12 Nov, 13:47 UTC', '−$4.00'],
      ['Z4QW-0PLE', 'Taken back: your ruling was overturned on appeal', '12 Nov, 13:47 UTC', '−0.001000 XMR'],
    ]);
    const amounts = [...part('unpaid')!.querySelectorAll('[data-part="item-amount"]')];
    expect(amounts.map((a) => a.getAttribute('data-tone'))).toEqual([null, null, null, 'danger', 'danger']);
    expect(part('clawback-note')?.textContent).toContain('A ruling overturned on appeal earns nothing');

    expect(rows('payouts').map((r) => r.slice(1))).toEqual([
      ['0.048200 XMR ($16.00)', '49Lb…c2Ue', 'Waiting to send'],
      ['0.036300 XMR ($12.00)', '84Fq…7hQa', 'Sent'],
      ['0.060100 XMR ($20.00)', 'A removed address', 'Sent'],
    ]);
    expect([...part('payouts')!.querySelectorAll('[data-part="payout-status"]')].map((s) => s.getAttribute('data-status'))).toEqual(['waiting-send', 'sent', 'sent']);

    expect(rows('shifts').map((r) => r.slice(1))).toEqual([
      ['Still on shift', 'Now'],
      [dayTime(thisMonth('17')), 'Clocked out, paid'],
      ['10 Nov, 13:30 UTC', 'Logged out automatically. Not a clock-out: that pay waited.'],
      // A clock-out with no payout (nothing due, owed or no price) is not "paid".
      ['9 Nov, 12:00 UTC', 'Clocked out'],
      ['8 Nov, 12:00 UTC', 'Logged out, not paid'],
    ]);

    // Newest first, the last payout's address marked; the words name the security key (no passkey path).
    const addresses = [...part('addresses')!.querySelectorAll('[data-part="address"]')].map((li) => li.textContent);
    expect(addresses).toEqual(['84Fq…7hQaAdded 28 Oct 2026 · Used last timeRemove', '49Lb…c2UeAdded 2 Oct 2026Remove']);
    expect(part('addresses')?.textContent).toContain('Adding one needs your security key.');
    expect(page().textContent).not.toMatch(/passkey/i);
    // Clock out in the "Not paid yet" card head is the page's one primary.
    expect([...document.querySelectorAll('[data-primary]')].map((b) => b.textContent)).toEqual(['Clock out']);
  });

  it('Clock out in the card opens the clock-out sheet', async () => {
    const api = fakeApi({
      'GET /staff/v1/me': { body: me('senior') },
      'GET /staff/v1/pay': { body: pay() },
      'GET /staff/v1/pay/clock-out': { body: { quote: 'q.sig', expiresAt: '2026-11-12T10:05:00.000Z', due: 'nothing-due', disputes: 0, largeTrades: 0, clawbacks: 0, usdCents: '0', atomic: '0', usdCentsPerXmr: '33000', amountAtomic: '0', addresses: [] } },
    });
    await open('/pay');
    await click(part('my-pay-clock-out'));
    expect(api.calls.some((c) => c.method === 'GET' && c.path === '/staff/v1/pay/clock-out')).toBe(true);
    expect(part('clock-out')).not.toBeNull();
  });

  it.each([
    ['49Lb…c2Ue', 'a2', '84Fq'],
    ['84Fq…7hQa', 'a1', '49Lb'],
  ])('Remove %s asks once, then deletes that address by its id (%s) and shows the list again', async (shown, id, kept) => {
    let removed = false;
    const api = fakeApi({
      'GET /staff/v1/me': { body: me('mod') },
      'GET /staff/v1/pay': () => ({ body: pay(removed ? { addresses: pay().addresses.filter((x) => x.id !== id) } : {}) }),
      'DELETE /staff/v1/pay/addresses/:id': () => {
        removed = true;
        return { body: { ok: true } };
      },
    });
    await open('/pay');
    await click(document.querySelector(`button[aria-label="Remove ${shown}"]`));
    // One plain confirm, nothing sent yet.
    expect(part('confirm-remove')?.textContent).toContain('Remove this address?');
    expect(api.calls.some((c) => c.method === 'DELETE')).toBe(false);
    // The confirm names the address like Remove does, so a screen reader hears which one goes.
    const yes = part('confirm-remove')!.querySelector('button')!;
    expect(yes.textContent).toBe('Yes, remove');
    expect(yes.getAttribute('aria-label')).toBe(`Yes, remove ${shown}`);
    await click(document.querySelector(`button[aria-label="Yes, remove ${shown}"]`));
    expect(api.calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([`/staff/v1/pay/addresses/${id}`]);
    const left = [...part('addresses')!.querySelectorAll('[data-part="address"]')].map((li) => li.textContent);
    expect(left).toHaveLength(1);
    expect(left[0]).toContain(kept);
  });

  it('Keep it closes the confirm and removes nothing', async () => {
    const api = fakeApi({ 'GET /staff/v1/me': { body: me('mod') }, 'GET /staff/v1/pay': { body: pay() } });
    await open('/pay');
    await click(document.querySelector('button[aria-label="Remove 84Fq…7hQa"]'));
    await click(button('Keep it'));
    expect(part('confirm-remove')).toBeNull();
    expect(api.calls.some((c) => c.method === 'DELETE')).toBe(false);
    expect(part('addresses')!.querySelectorAll('[data-part="address"]')).toHaveLength(2);
  });

  it('a failed removal says so and keeps the list', async () => {
    fakeApi({
      'GET /staff/v1/me': { body: me('mod') },
      'GET /staff/v1/pay': { body: pay() },
      'DELETE /staff/v1/pay/addresses/:id': { status: 503, body: { error: 'busy' } },
    });
    await open('/pay');
    await click(document.querySelector('button[aria-label="Remove 49Lb…c2Ue"]'));
    await click(button('Yes, remove'));
    expect(part('my-pay-fault')?.textContent).toContain('The address was not removed. Try again.');
    expect(part('addresses')!.querySelectorAll('[data-part="address"]')).toHaveLength(2);
  });

  it('Add an address: paste, approve with a security-key tap bound to exactly that address, then it is listed', async () => {
    webauthn.startAuthentication.mockResolvedValue({ id: 'cred' });
    let added = false;
    const api = fakeApi({
      'GET /staff/v1/me': { body: me('mod') },
      'GET /staff/v1/pay': () => ({ body: pay(added ? { addresses: [...pay().addresses, { id: 'a3', address: A3, addedAt: '2026-11-12T12:00:00.000Z' }] } : {}) }),
      'POST /staff/v1/taps/start': honestTapStart('t1'),
      'POST /staff/v1/taps/:id/finish': { body: { tapId: 't1' } },
      'POST /staff/v1/pay/addresses': () => {
        added = true;
        return { body: { id: 'a3', address: A3, addedAt: '2026-11-12T12:00:00.000Z' } };
      },
    });
    await open('/pay');
    await click(part('add-address'));
    const sheet = part('add-address-sheet')!;
    expect(button('Approve and add', sheet)?.disabled).toBe(true);
    typeInto(sheet.querySelector('input'), ` ${A3} `);
    await settle();
    expect(part('approve-line')?.textContent).toBe('Approve 83bHcc…ccmVq1 with your security key.');
    await click(button('Approve and add', sheet));
    // X3: the dialog shows the whole address the key signs.
    const shown = [...document.querySelectorAll('[data-part="key-tap-intent"] dt')].map((dt) => [dt.textContent, dt.nextElementSibling?.textContent]);
    expect(shown).toEqual([['kind', 'payout-address'], ['address', A3]]);
    await click(button('Tap security key'));
    expect(api.calls.find((c) => c.path === '/staff/v1/taps/start')?.body).toEqual({ kind: 'payout-address', address: A3 });
    expect(api.calls.find((c) => c.path === '/staff/v1/pay/addresses')?.body).toEqual({ address: A3, tapId: 't1' });
    expect(part('add-address-sheet')).toBeNull();
    expect(part('addresses')!.querySelectorAll('[data-part="address"]')).toHaveLength(3);
  });

  it('an address already listed is said so in the sheet', async () => {
    webauthn.startAuthentication.mockResolvedValue({ id: 'cred' });
    fakeApi({
      'GET /staff/v1/me': { body: me('mod') },
      'GET /staff/v1/pay': { body: pay() },
      'POST /staff/v1/taps/start': honestTapStart('t1'),
      'POST /staff/v1/taps/:id/finish': { body: { tapId: 't1' } },
      'POST /staff/v1/pay/addresses': { status: 409, body: { error: 'address-exists' } },
    });
    await open('/pay');
    await click(part('add-address'));
    typeInto(part('add-address-sheet')!.querySelector('input'), A1);
    await settle();
    await click(button('Approve and add'));
    await click(button('Tap security key'));
    expect(part('add-address-fault')?.textContent).toBe('That address is already one of yours.');
  });

  it('five addresses: no Add an address (the API keeps at most 5)', async () => {
    const five = ['a', 'b', 'c', 'd', 'e'].map((x, i) => ({ id: `id${i}`, address: `4${x.repeat(94)}`, addedAt: `2026-10-0${i + 1}T00:00:00.000Z` }));
    fakeApi({ 'GET /staff/v1/me': { body: me('mod') }, 'GET /staff/v1/pay': { body: pay({ addresses: five }) } });
    await open('/pay');
    expect(part('add-address')).toBeNull();
  });

  it('"Your rate": the member\'s own share of the fee from the API, with the flat amount, the minimum and a senior\'s large-trade share', async () => {
    const rate = { feeBp: 4000, ownFeeBp: false, flatUsdCents: 150, minUsdCents: 100, largeTradeBp: null, largeTradeThresholdUsd: null };
    fakeApi({ 'GET /staff/v1/me': { body: me('mod') }, 'GET /staff/v1/pay': { body: pay({ rate }) } });
    await open('/pay');
    expect(part('tile-rate')?.textContent).toBe("Your rate40%of X2F's 1% fee on each case you rule, plus $1.50At least $1.00 a case.");
    // The tiles list keeps its one primary elsewhere: the rate tile has no action.
    expect(part('tile-rate')?.querySelector('button')).toBeNull();

    expect(rateTile({ feeBp: 7500, ownFeeBp: true, flatUsdCents: null, minUsdCents: null, largeTradeBp: 1000, largeTradeThresholdUsd: 4000 })).toEqual({
      figure: '75%', note: "of X2F's 1% fee on each case you rule", more: ['Plus 10% of the fee on trades from $4,000.'],
    });
    // No share: what a case pays in dollars, in the board's words (the minimum when it is more than the flat amount).
    expect(rateTile({ feeBp: null, ownFeeBp: false, flatUsdCents: 150, minUsdCents: 400, largeTradeBp: null, largeTradeThresholdUsd: null })).toEqual({
      figure: '$4.00', note: 'in XMR for each case you complete', more: [],
    });
    expect(rateTile({ feeBp: null, ownFeeBp: false, flatUsdCents: null, minUsdCents: null, largeTradeBp: null, largeTradeThresholdUsd: null })).toEqual({
      figure: 'Not set', note: "The owner hasn't set your rate yet.", more: [],
    });
    expect(rateTile({ feeBp: 1250, ownFeeBp: false, flatUsdCents: 0, minUsdCents: 0, largeTradeBp: null, largeTradeThresholdUsd: null })?.figure).toBe('12.5%');
    // A large-trade share of 0 pays nothing: no line for it.
    expect(rateTile({ feeBp: null, ownFeeBp: false, flatUsdCents: null, minUsdCents: 100, largeTradeBp: 0, largeTradeThresholdUsd: 4000 })?.more).toEqual([]);
    expect(rateTile(null)).toBeNull();
    expect(rateTile(undefined)).toBeNull();
  });

  it('a role with no dispute pay (rate null) shows no rate tile', async () => {
    fakeApi({ 'GET /staff/v1/me': { body: me('helper') }, 'GET /staff/v1/pay': { body: pay({ rate: null }) } });
    await open('/pay');
    expect(part('tile-unpaid')).not.toBeNull();
    expect(part('tile-rate')).toBeNull();
  });

  it('a page that cannot load says so with its reload', async () => {
    fakeApi({ 'GET /staff/v1/me': { body: me('mod') }, 'GET /staff/v1/pay': { status: 503, body: { error: 'busy' } } });
    await open('/pay');
    expect(part('my-pay-fault')?.textContent).toContain('X2F could not load your pay just now.');
    expect(part('fault-reload')).not.toBeNull();
  });

  it('formats: board times in UTC, this month\'s sent payouts only, and a paid clock-out by its payout', () => {
    expect(dayTime('2026-11-02T09:05:00.000Z')).toBe('2 Nov, 09:05 UTC');
    expect(itemAmount({ kind: 'dispute', code: 'K7M2-9QXA', seq: 1, usdCents: null, atomic: null, earnedAt: '2026-11-02T09:05:00.000Z' })).toBe('—');
    // A case's dispute pay and its fee share are one case.
    const two = pay();
    two.unpaid.items.push({ kind: 'dispute', code: 'K7M2-9QXA', seq: 1, usdCents: '0', atomic: null, earnedAt: '2026-11-12T10:41:00.000Z' });
    expect(unpaidTile(two as never).note).toBe('3 cases, less 1 taken back');
    const p = (at: string, status: string, amountAtomic: string, usdCents = '0') => ({ id: at, at, amountAtomic, usdCents, atomic: '0', usdCentsPerXmr: null, status, addressId: 'a' });
    expect(paidThisMonth([p('2026-11-30T23:59:00.000Z', 'sent', '5', '100'), p('2026-12-01T00:00:00.000Z', 'sent', '7', '200'), p('2026-11-03T00:00:00.000Z', 'failed', '9')], new Date('2026-11-15T00:00:00.000Z'))).toEqual({ month: 'November', atomic: '5', usdCents: '100' });
    const end = '2026-11-09T12:00:00.000Z';
    expect(shiftHow({ clockedInAt: '2026-11-09T09:00:00.000Z', endedAt: end, ended: 'clock-out' }, new Set([Date.parse(end)]))).toBe('Clocked out, paid');
    expect(shiftHow({ clockedInAt: '2026-11-09T09:00:00.000Z', endedAt: end, ended: 'clock-out' }, new Set())).toBe('Clocked out');
  });
});

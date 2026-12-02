// Settled-without-device proof, phase 2: the device verifies the moderation service's signed settled
// statement and proves its tx with check_tx_key before it calls a trade settled without it.
import type { Payout } from '@x2f/escrow';
import { escrowPlan, SETTLED_STATEMENT_REQUIRED_FROM } from '@x2f/trade';
import { afterEach, describe, expect, it } from 'vitest';
import { settledPayouts, type PolicyContext } from '../src/escrow/policy.js';
import { checkSettled, escrowTotal, settledKindsFor, settledVerdict, statementExpected, type SettledKind } from '../src/escrow/settled.js';
import { ADDR, AMOUNT, CODE, ESCROW_ADDRESS, FEE_WALLET, PAYROLL_WALLET, Hub, Parties, device, funded, makeApi, modKey, settledFor, tradeView, until, type ApiState, type Device } from './escrow-helpers.js';

const running: Device[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((d) => d.runtime.stopAll()));
});

const TX = 'd'.repeat(64);
const KEY = 'e'.repeat(64);
const TOTAL = escrowPlan({ amountAtomic: AMOUNT, poster: 'seller' }).sellerFundsAtomic;
const deposit = (amountAtomic: bigint, confirmations = 12, txHash = 'aa') => ({ txHash, amountAtomic, confirmations });

/** A tx that pays `outputs` (address -> received) with network fee `fee`; the proof's rule as the party's keyPays (payout 0 bears the fee here). */
function txPaying(outputs: Record<string, bigint>, fee = 30_000_000n) {
  return (_h: string, _k: string, to: Payout[]): boolean => to.every((p, i) => (outputs[p.address] ?? 0n) > 0n && (outputs[p.address] ?? 0n) + (i === 0 ? fee : 0n) >= p.amountAtomic);
}

describe('checkSettled (pure): the statement, then the tx on this device\'s own daemon', () => {
  const refundTo = (_k: SettledKind, total: bigint): Payout[] | null => [{ address: ADDR.seller, amountAtomic: total }];
  async function check(o: { got?: { statement: unknown; sig: unknown } | null; kinds?: SettledKind[]; incoming?: ReturnType<typeof deposit>[]; pays?: (h: string, k: string, to: Payout[]) => boolean | 'unavailable'; payouts?: typeof refundTo; key?: string } = {}) {
    const mod = await modKey();
    const calls: Payout[][] = [];
    const got = o.got === undefined ? await settledFor(mod.secret) : o.got;
    const r = await checkSettled({
      got,
      modSigningPublic: o.key ?? mod.publicHex,
      trade: CODE,
      escrowAddress: ESCROW_ADDRESS,
      kinds: o.kinds ?? ['buyer-cancel'],
      incoming: o.incoming ?? [deposit(TOTAL)],
      payouts: o.payouts ?? refundTo,
      keyPays: async (h, k, to) => {
        calls.push(to);
        expect([h, k]).toEqual([TX, KEY]);
        return (o.pays ?? txPaying({ [ADDR.seller]: TOTAL - 30_000_000n }))(h, k, to);
      },
    });
    return { r, calls, mod };
  }

  it('a good statement whose tx pays this device\'s own expected set over the whole escrow: ok', async () => {
    const { r, calls } = await check();
    expect(r).toEqual({ ok: true, kind: 'buyer-cancel', txHash: TX });
    expect(calls).toEqual([[{ address: ADDR.seller, amountAtomic: TOTAL }]]);
  });

  it('no statement: missing (the tx is never asked about)', async () => {
    const { r, calls } = await check({ got: null });
    expect(r).toEqual({ ok: false, reason: 'missing' });
    expect(calls).toEqual([]);
  });

  it('a bad signature, another trade, another escrow, a kind this device does not allow: refused before any proof', async () => {
    const other = await modKey();
    const mod = await modKey();
    const cases: [Parameters<typeof check>[0], string][] = [
      [{ got: await settledFor(other.secret), key: mod.publicHex }, 'bad-signature'],
      [{ got: { ...(await settledFor(mod.secret)), sig: '0'.repeat(128) }, key: mod.publicHex }, 'bad-signature'],
      [{ got: await settledFor(mod.secret, { trade: 'ABCD-EFGH-JKMN-PQRS' }), key: mod.publicHex }, 'wrong-trade'],
      [{ got: await settledFor(mod.secret, { escrowAddress: '5AnotherEscrow' }), key: mod.publicHex }, 'wrong-escrow'],
      [{ got: await settledFor(mod.secret, { kind: 'auto-refund' }), key: mod.publicHex }, 'wrong-kind'],
      [{ got: await settledFor(mod.secret, { kind: 'release' }), key: mod.publicHex, kinds: ['auto-refund', 'lapse-refund'] }, 'wrong-kind'],
    ];
    for (const [o, reason] of cases) {
      const { r, calls } = await check(o);
      expect(r, reason).toEqual({ ok: false, reason });
      expect(calls).toEqual([]);
    }
  });

  it('a tx that pays this device less than its expected amount (or another address): not-paid', async () => {
    expect((await check({ pays: txPaying({ [ADDR.seller]: TOTAL - 30_000_001n - 30_000_000n }) })).r).toEqual({ ok: false, reason: 'not-paid' });
    expect((await check({ pays: txPaying({ [ADDR.buyer]: TOTAL }) })).r).toEqual({ ok: false, reason: 'not-paid' });
  });

  it('the escrow not emptied by that tx: a deposit it did not sweep is not-paid; one still in the pool leaves the total unknown', async () => {
    // The tx swept the first deposit only; a second one (in a block) is part of what this device read.
    const late = await check({ incoming: [deposit(TOTAL), deposit(5_000_000_000n, 12, 'bb')] });
    expect(late.r).toEqual({ ok: false, reason: 'not-paid' });
    expect(late.calls).toEqual([[{ address: ADDR.seller, amountAtomic: TOTAL + 5_000_000_000n }]]);
    const pool = await check({ incoming: [deposit(TOTAL), deposit(5_000_000_000n, 0, 'bb')] });
    expect(pool.r).toEqual({ ok: false, reason: 'escrow-unknown' });
    expect(pool.calls).toEqual([]);
    // The sweep's own output back to the escrow (wallet2's change) is never counted as a deposit.
    expect((await check({ incoming: [deposit(TOTAL), deposit(0n, 0, TX)] })).r).toMatchObject({ ok: true });
  });

  it('the buyer in an auto or lapse refund (no payout of its own): ok only when the whole escrow went to the seller\'s signed refund', async () => {
    const mod = await modKey();
    for (const kind of ['auto-refund', 'lapse-refund'] as const) {
      const ok = await check({ got: await settledFor(mod.secret, { kind }), key: mod.publicHex, kinds: ['auto-refund', 'lapse-refund'] });
      expect(ok.r).toEqual({ ok: true, kind, txHash: TX });
      expect(ok.calls).toEqual([[{ address: ADDR.seller, amountAtomic: TOTAL }]]);
    }
    const half = await check({ got: await settledFor(mod.secret, { kind: 'auto-refund' }), key: mod.publicHex, kinds: ['auto-refund', 'lapse-refund'], pays: txPaying({ [ADDR.seller]: TOTAL / 2n }) });
    expect(half.r).toEqual({ ok: false, reason: 'not-paid' });
  });

  it('no expected set, or one that does not sweep exactly the total: no-payouts; a daemon that cannot answer: unavailable', async () => {
    expect((await check({ payouts: () => null })).r).toEqual({ ok: false, reason: 'no-payouts' });
    expect((await check({ payouts: (_k, total) => [{ address: ADDR.seller, amountAtomic: total - 1n }] })).r).toEqual({ ok: false, reason: 'no-payouts' });
    expect((await check({ pays: () => 'unavailable' })).r).toEqual({ ok: false, reason: 'unavailable' });
    expect((await check({ pays: () => { throw new Error('daemon-unavailable'); } })).r).toEqual({ ok: false, reason: 'unavailable' });
  });
});

describe('the other pure parts', () => {
  it('statementExpected: the API can only add; a trade attested at or after the cutoff expects one whatever the API says', () => {
    const at = Date.parse(SETTLED_STATEMENT_REQUIRED_FROM);
    expect(statementExpected({ apiSays: false, attestedAt: new Date(at).toISOString() })).toBe(true);
    expect(statementExpected({ apiSays: false, attestedAt: new Date(at - 1).toISOString() })).toBe(false); // legacy
    expect(statementExpected({ apiSays: true, attestedAt: new Date(at - 1).toISOString() })).toBe(true);
    expect(statementExpected({ apiSays: true, attestedAt: null })).toBe(true);
    expect(statementExpected({ apiSays: false, attestedAt: null })).toBe(false);
    expect(statementExpected({ apiSays: false, attestedAt: 'not a time' })).toBe(false);
  });

  it('settledVerdict: settled once checked; otherwise wait until the grace ran out, then failed', () => {
    const no = { ok: false, reason: 'missing' } as const;
    expect(settledVerdict({ check: { ok: true, kind: 'buyer-cancel', txHash: TX }, since: 0, now: 10_000_000, graceMs: 60_000 })).toBe('settled');
    expect(settledVerdict({ check: no, since: 1000, now: 60_999, graceMs: 60_000 })).toBe('wait');
    expect(settledVerdict({ check: null, since: 1000, now: 61_000, graceMs: 60_000 })).toBe('failed');
    expect(settledVerdict({ check: no, since: 1000, now: 61_000, graceMs: 60_000 })).toBe('failed');
  });

  it('settledKindsFor: only the device\'s own state names the kinds', () => {
    const base = { rulingWinner: null, acceptedAtomic: null } as const;
    expect(settledKindsFor({ ...base, role: 'seller', state: 'refunded', settling: 'buyer-cancel' })).toEqual(['buyer-cancel']);
    expect(settledKindsFor({ ...base, role: 'buyer', state: 'refunded', settling: 'buyer-cancel' })).toBeNull();
    expect(settledKindsFor({ ...base, role: 'buyer', state: 'refunded', settling: 'auto-refund' })).toEqual(['auto-refund', 'lapse-refund']);
    expect(settledKindsFor({ ...base, role: 'buyer', state: 'refunded', settling: 'auto-refund', acceptedAtomic: AMOUNT })).toBeNull(); // it tapped paid
    expect(settledKindsFor({ ...base, role: 'seller', state: 'refunded', settling: 'auto-refund' })).toBeNull();
    expect(settledKindsFor({ ...base, role: 'seller', state: 'released', settling: null, rulingWinner: 'buyer' })).toEqual(['dispute-buyer']);
    expect(settledKindsFor({ ...base, role: 'buyer', state: 'refunded', settling: null, rulingWinner: 'seller' })).toEqual(['dispute-seller']);
    expect(settledKindsFor({ ...base, role: 'buyer', state: 'released', settling: null, rulingWinner: 'seller' })).toBeNull();
    expect(settledKindsFor({ ...base, role: 'buyer', state: 'released', settling: null })).toBeNull(); // no verified ruling
  });

  it('escrowTotal: every deposit in a block, the sweep\'s own outputs left out', () => {
    expect(escrowTotal([deposit(5n), deposit(7n, 3, 'bb')], TX)).toBe(12n);
    expect(escrowTotal([deposit(5n), deposit(7n, 0, 'bb')], TX)).toBeNull();
    expect(escrowTotal([deposit(5n), deposit(9n, 0, TX)], TX)).toBe(5n);
    expect(escrowTotal([], TX)).toBeNull();
  });

  it('settledPayouts: this device\'s own set over the whole escrow, and none when its own address is not the signed one', () => {
    const ctx = (role: 'buyer' | 'seller', own: string = ADDR[role]): PolicyContext => ({
      role,
      own: role === 'buyer' ? { payout: own } : { refund: own },
      balance: TOTAL,
      trade: { state: 'released', poster: 'seller', amountAtomic: AMOUNT, feeWallet: FEE_WALLET, payrollWallet: PAYROLL_WALLET, paidAt: null, settling: null },
      deal: { poster: 'seller', amountAtomic: AMOUNT },
      signedTerms: { payout: ADDR.buyer, refund: ADDR.seller },
    });
    expect(settledPayouts('buyer-cancel', ctx('seller'))).toEqual([{ address: ADDR.seller, amountAtomic: TOTAL }]);
    const win = settledPayouts('dispute-buyer', ctx('buyer'))!;
    expect(win[0]).toMatchObject({ address: ADDR.buyer, amountAtomic: AMOUNT, bearsNetworkFee: true });
    expect(win.reduce((a, p) => a + p.amountAtomic, 0n)).toBe(TOTAL);
    expect(settledPayouts('buyer-cancel', ctx('seller', '4SomeoneElse'))).toBeNull();
    expect(settledPayouts('buyer-cancel', { ...ctx('seller'), balance: 0n })).toBeNull();
  });
});

describe('the runtime: a trade closed by the other two parties', () => {
  const GRACE = 60_000;
  const LEGACY_CLOCK = Date.parse('2026-10-24T12:00:00.000Z');
  const NEW_CLOCK = Date.parse(SETTLED_STATEMENT_REQUIRED_FROM) + 24 * 60 * 60 * 1000;

  /**
   * Two devices on a secured, funded trade; then the API shows it closed as `close` and the wallet of
   * `role` reads `after` (default: still the whole deposit, as a wallet that took no part in the sweep
   * reads it: it holds no key images, so it never sees the spend).
   */
  async function closed(o: { role: 'buyer' | 'seller'; close: Record<string, unknown>; clock?: number; over?: Partial<ApiState>; after?: ReturnType<typeof funded>; keyPays?: Parties['keyPaysFn'] }) {
    let clock = o.clock ?? NEW_CLOCK;
    const mod = await modKey();
    const state: ApiState = { identities: {}, view: tradeView(), ...o.over };
    const api = await makeApi(mod, state);
    const hub = new Hub();
    const parties = new Parties();
    parties.keyPaysFn = o.keyPays === undefined ? (_r, h, k, to) => txPaying({ [ADDR.seller]: TOTAL - 30_000_000n })(h, k, to) : o.keyPays;
    const mk = async (role: 'buyer' | 'seller', now?: () => number) => {
      const d = await device(role, { api: api.forRole(role), hub, parties, modPublic: mod.publicHex, settledElsewhereMs: GRACE, ...(now ? { now } : {}) });
      running.push(d);
      return d;
    };
    const me = await mk(o.role, () => clock);
    const other = await mk(o.role === 'buyer' ? 'seller' : 'buyer', () => clock);
    await me.runtime.start(CODE);
    await other.runtime.start(CODE);
    await until(async () => (await me.store.load(CODE))?.theirDeal != null);
    state.view = tradeView({ state: 'secured' });
    parties.funds = funded();
    await parties.ticks(o.role, 2);
    await other.runtime.stopAll();
    parties.fundsFor[o.role] = o.after ?? funded();
    state.view = tradeView(o.close);
    return { me, state, parties, mod, advance: (ms: number) => void (clock += ms) };
  }
  const buyerCancel = { state: 'refunded', settling: 'buyer-cancel', settledStatementExpected: true };

  it('expected (the API says so): a statement that verifies and whose tx pays this seller the whole escrow is settled without the device; its wallet never saw the spend', async () => {
    const t = await closed({ role: 'seller', close: buyerCancel, clock: LEGACY_CLOCK });
    t.state.settledStatement = await settledFor(t.mod.secret);
    expect(await t.me.status((s) => s.phase === 'settled-without-device' || s.phase === 'error')).toMatchObject({ phase: 'settled-without-device', error: null });
    expect(t.parties.keyPaysCalls.at(-1)).toEqual({ role: 'seller', txHash: TX, txKey: KEY, to: [{ address: ADDR.seller, amountAtomic: TOTAL }] });
    expect((await t.me.store.load(CODE))?.settledWithoutDevice).toBe(true);
  });

  it('expected: no statement within the grace is escrow-failed (integrity, kept), never settled on the API\'s word', async () => {
    const t = await closed({ role: 'seller', close: buyerCancel, after: { balance: 0n, unlocked: 0n, incoming: [{ txHash: 'aa', amountAtomic: TOTAL, confirmations: 12, unlocked: true }] } });
    await t.parties.ticks('seller', 3);
    expect(t.me.last()?.phase).not.toBe('error'); // the grace runs
    expect(t.me.statuses.some((s) => s.phase === 'settled-without-device')).toBe(false);
    expect(t.state.settledReads?.seller).toBeGreaterThan(0);
    t.advance(GRACE);
    expect(await t.me.status((s) => s.phase === 'error')).toMatchObject({ error: 'escrow-failed', retryable: false });
    await until(async () => (await t.me.store.load(CODE))?.failed === 'escrow-failed'); // kept: a reload stops again
    expect(t.me.statuses.some((s) => s.phase === 'settled-without-device')).toBe(false);
  });

  it('expected: a statement that arrives within the grace (the API was slow) still settles it', async () => {
    const t = await closed({ role: 'seller', close: buyerCancel });
    await t.parties.ticks('seller', 3);
    t.advance(GRACE - 1);
    t.state.settledStatement = await settledFor(t.mod.secret);
    expect(await t.me.status((s) => s.phase === 'settled-without-device' || s.phase === 'error')).toMatchObject({ phase: 'settled-without-device' });
  });

  it('expected: a tx that pays this seller less than the whole escrow, a bad signature, or a kind its state does not allow: escrow-failed after the grace', async () => {
    const other = await modKey();
    const cases: [string, (mod: { secret: Uint8Array }) => Promise<{ statement: unknown; sig: unknown }>, Parties['keyPaysFn']?][] = [
      ['wrong amount', (m) => settledFor(m.secret), (_r, h, k, to) => txPaying({ [ADDR.seller]: TOTAL / 2n })(h, k, to)],
      ['bad signature', () => settledFor(other.secret)],
      ['wrong kind', (m) => settledFor(m.secret, { kind: 'auto-refund' })],
      ['wrong escrow', (m) => settledFor(m.secret, { escrowAddress: '5AnotherEscrow' })],
    ];
    for (const [name, make, pays] of cases) {
      const t = await closed({ role: 'seller', close: buyerCancel, ...(pays ? { keyPays: pays } : {}) });
      t.state.settledStatement = await make(t.mod);
      await t.parties.ticks('seller', 3);
      expect(t.me.last()?.phase, name).not.toBe('settled-without-device');
      t.advance(GRACE);
      expect(await t.me.status((s) => s.phase === 'error' || s.phase === 'settled-without-device'), name).toMatchObject({ phase: 'error', error: 'escrow-failed', retryable: false });
      await t.me.runtime.stopAll();
    }
  });

  it('a daemon that cannot read the tx yet is asked again, not failed, within the grace', async () => {
    let answer: boolean | 'unavailable' = 'unavailable';
    const t = await closed({ role: 'seller', close: buyerCancel, keyPays: () => answer });
    t.state.settledStatement = await settledFor(t.mod.secret);
    await t.parties.ticks('seller', 3);
    expect(t.me.last()?.phase).not.toBe('error');
    answer = true;
    expect(await t.me.status((s) => s.phase === 'settled-without-device' || s.phase === 'error')).toMatchObject({ phase: 'settled-without-device' });
  });

  it('the API cannot make a new trade legacy: attested after the cutoff, the API saying no statement is due and the wallet showing it empty, it still waits for one and fails without it', async () => {
    const t = await closed({ role: 'seller', close: { state: 'refunded', settling: 'buyer-cancel', settledStatementExpected: false }, after: { balance: 0n, unlocked: 0n, incoming: [{ txHash: 'aa', amountAtomic: TOTAL, confirmations: 12, unlocked: true }] } });
    await t.parties.ticks('seller', 3);
    expect(t.me.statuses.some((s) => s.phase === 'settled-without-device')).toBe(false);
    t.advance(GRACE);
    expect(await t.me.status((s) => s.phase === 'error' || s.phase === 'settled-without-device')).toMatchObject({ phase: 'error', error: 'escrow-failed' });
  });

  it('legacy (attested before the cutoff, the API names no statement): today\'s rule, the empty wallet and the API\'s kind; the statement is never asked for', async () => {
    const t = await closed({ role: 'seller', close: { state: 'refunded', settling: 'buyer-cancel' }, clock: LEGACY_CLOCK, after: { balance: 0n, unlocked: 0n, incoming: [{ txHash: 'aa', amountAtomic: TOTAL, confirmations: 12, unlocked: true }] } });
    expect(await t.me.status((s) => s.phase === 'settled-without-device' || s.phase === 'error')).toMatchObject({ phase: 'settled-without-device', error: null });
    expect(t.state.settledReads?.seller).toBeUndefined();
    expect(t.parties.keyPaysCalls).toEqual([]);
  });

  it('the buyer that never tapped paid, in an auto-refund: settled once the statement verifies and the whole escrow went to the seller\'s signed refund address', async () => {
    const t = await closed({ role: 'buyer', close: { state: 'refunded', settling: 'auto-refund' } });
    t.state.settledStatement = await settledFor(t.mod.secret, { kind: 'auto-refund' });
    expect(await t.me.status((s) => s.phase === 'settled-without-device' || s.phase === 'error')).toMatchObject({ phase: 'settled-without-device', error: null });
    expect(t.parties.keyPaysCalls.at(-1)).toMatchObject({ role: 'buyer', to: [{ address: ADDR.seller, amountAtomic: TOTAL }] });
  });

  it('the same buyer, the whole escrow not paid to the seller: escrow-failed after the grace', async () => {
    const t = await closed({ role: 'buyer', close: { state: 'refunded', settling: 'auto-refund' }, keyPays: (_r, h, k, to) => txPaying({ [ADDR.seller]: TOTAL - 10_000_000_000n })(h, k, to) });
    t.state.settledStatement = await settledFor(t.mod.secret, { kind: 'auto-refund' });
    await t.parties.ticks('buyer', 3);
    t.advance(GRACE);
    expect(await t.me.status((s) => s.phase === 'error' || s.phase === 'settled-without-device')).toMatchObject({ phase: 'error', error: 'escrow-failed' });
  });
});

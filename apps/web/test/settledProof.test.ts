// Settled-without-device proof, phase 2: the device verifies the moderation service's signed settled
// statement and proves its tx with check_tx_key before it calls a trade settled without it.
import type { Payout } from '@x2f/escrow';
import { escrowPlan, SETTLED_STATEMENT_REQUIRED_FROM } from '@x2f/trade';
import { afterEach, describe, expect, it } from 'vitest';
import { settledPayouts, type PolicyContext } from '../src/escrow/policy.js';
import type { EscrowRecord } from '../src/escrow/store.js';
import { boundedPaid, checkSettled, escrowTotal, rechecking, SETTLED_RECHECK_EVERY_MS, SETTLED_RECHECK_WINDOW_MS, settledKindsFor, settledVerdict, statementExpected, type SettledExpected, type SettledKind } from '../src/escrow/settled.js';
import { ADDR, AMOUNT, CODE, ESCROW_ADDRESS, FEE_WALLET, PAYROLL_WALLET, Hub, Parties, device, funded, makeApi, modKey, settledFor, tradeView, until, type ApiState, type Device } from './escrow-helpers.js';

const running: Device[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((d) => d.runtime.stopAll()));
});

const TX = 'd'.repeat(64);
const KEY = 'e'.repeat(64);
const TOTAL = escrowPlan({ amountAtomic: AMOUNT, poster: 'seller' }).sellerFundsAtomic;
/** The sweep's block in these tests; a deposit's block is below it unless a test says otherwise. */
const SWEEP_HEIGHT = 200;
const deposit = (amountAtomic: bigint, height: number | null = 100, txHash = 'aa') => ({ txHash, amountAtomic, confirmations: height === null ? 0 : 12, height });

/** A tx that pays `outputs` (address -> received) with network fee `fee`; the proof's rule as the party's keyPays (payout 0 bears the fee here). */
function txPaying(outputs: Record<string, bigint>, fee = 30_000_000n) {
  return (_h: string, _k: string, to: Payout[]): boolean => to.every((p, i) => (outputs[p.address] ?? 0n) > 0n && (outputs[p.address] ?? 0n) + (i === 0 ? fee : 0n) >= p.amountAtomic);
}

describe('checkSettled (pure): the statement, then the tx on this device\'s own daemon', () => {
  const refundTo = (_k: SettledKind, total: bigint): SettledExpected | null => ({ exact: [{ address: ADDR.seller, amountAtomic: total }] });
  async function check(o: { got?: { statement: unknown; sig: unknown } | null; kinds?: SettledKind[]; incoming?: ReturnType<typeof deposit>[]; pays?: (h: string, k: string, to: Payout[]) => boolean | 'unavailable'; payouts?: typeof refundTo; key?: string; height?: () => number | null; walletHeight?: number | undefined } = {}) {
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
      walletHeight: 'walletHeight' in o ? o.walletHeight : SWEEP_HEIGHT + 10,
      payouts: o.payouts ?? refundTo,
      txHeight: async () => (o.height ?? (() => SWEEP_HEIGHT))(),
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

  it('the escrow not emptied by that tx: a deposit from before its block that it did not sweep is not-paid', async () => {
    const short = await check({ incoming: [deposit(TOTAL), deposit(5_000_000_000n, SWEEP_HEIGHT - 1, 'bb')] });
    expect(short.r).toEqual({ ok: false, reason: 'not-paid' });
    expect(short.calls).toEqual([[{ address: ADDR.seller, amountAtomic: TOTAL + 5_000_000_000n }]]);
    // The sweep's own output back to the escrow (wallet2's change) is never counted as a deposit.
    expect((await check({ incoming: [deposit(TOTAL), deposit(0n, SWEEP_HEIGHT, TX)] })).r).toMatchObject({ ok: true });
  });

  it('Q4: late coins (in the sweep\'s block or later, or still in the pool) are not part of that sweep: it is still proven over what came before', async () => {
    for (const late of [deposit(5_000_000_000n, SWEEP_HEIGHT, 'bb'), deposit(5_000_000_000n, SWEEP_HEIGHT + 40, 'bb'), deposit(5_000_000_000n, null, 'bb')]) {
      const r = await check({ incoming: [deposit(TOTAL), late] });
      expect(r.r, String(late.height)).toEqual({ ok: true, kind: 'buyer-cancel', txHash: TX });
      expect(r.calls).toEqual([[{ address: ADDR.seller, amountAtomic: TOTAL }]]);
    }
  });

  it('a sweep not in a block on this device\'s daemon, or a deposit whose block the wallet does not give: nothing proven', async () => {
    expect((await check({ height: () => null })).r).toEqual({ ok: false, reason: 'not-in-block' });
    expect((await check({ incoming: [{ txHash: 'aa', amountAtomic: TOTAL, confirmations: 12 }] as ReturnType<typeof deposit>[] })).r).toEqual({ ok: false, reason: 'escrow-unknown' });
    expect((await check({ height: () => { throw new Error('daemon-unavailable'); } })).r).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('review (b): a wallet that has not scanned the sweep\'s block (or gives no height) proves nothing yet: not-synced, the tx never asked about', async () => {
    for (const walletHeight of [undefined, SWEEP_HEIGHT - 5, SWEEP_HEIGHT]) {
      const { r, calls } = await check({ walletHeight });
      expect(r, String(walletHeight)).toEqual({ ok: false, reason: 'not-synced' });
      expect(calls).toEqual([]);
    }
    // One block past the sweep's: every deposit below it was scanned.
    expect((await check({ walletHeight: SWEEP_HEIGHT + 1 })).r).toMatchObject({ ok: true });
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
    expect((await check({ payouts: (_k, total) => ({ exact: [{ address: ADDR.seller, amountAtomic: total - 1n }] }) })).r).toEqual({ ok: false, reason: 'no-payouts' });
    // A bounded set with no keyReceived on the party: nothing proven.
    expect((await check({ payouts: () => ({ bounded: { minSet: [], maxSet: [], buyer: ADDR.buyer, seller: ADDR.seller } }) })).r).toEqual({ ok: false, reason: 'no-payouts' });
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

  it('escrowTotal: every deposit in a block below the sweep\'s, the sweep\'s own outputs and late coins left out', () => {
    expect(escrowTotal([deposit(5n), deposit(7n, 150, 'bb')], TX, SWEEP_HEIGHT)).toBe(12n);
    expect(escrowTotal([deposit(5n), deposit(7n, null, 'bb')], TX, SWEEP_HEIGHT)).toBe(5n);
    expect(escrowTotal([deposit(5n), deposit(7n, SWEEP_HEIGHT, 'bb')], TX, SWEEP_HEIGHT)).toBe(5n);
    expect(escrowTotal([deposit(5n), deposit(9n, 150, TX)], TX, SWEEP_HEIGHT)).toBe(5n);
    expect(escrowTotal([deposit(5n), { txHash: 'bb', amountAtomic: 7n, confirmations: 3 }], TX, SWEEP_HEIGHT)).toBeNull(); // block unknown
    expect(escrowTotal([deposit(5n, SWEEP_HEIGHT + 1)], TX, SWEEP_HEIGHT)).toBeNull();
    expect(escrowTotal([], TX, SWEEP_HEIGHT)).toBeNull();
  });

  it('Q6 / review (a) boundedPaid: the whole escrow to the trade\'s own addresses, each side between its shares at the take amount and at the largest size', () => {
    const maxSet: Payout[] = [{ address: ADDR.buyer, amountAtomic: 900n, bearsNetworkFee: true }, { address: FEE_WALLET, amountAtomic: 50n }, { address: ADDR.seller, amountAtomic: 50n }];
    const minSet: Payout[] = [{ address: ADDR.buyer, amountAtomic: 700n, bearsNetworkFee: true }, { address: FEE_WALLET, amountAtomic: 40n }, { address: ADDR.seller, amountAtomic: 260n }];
    const b = { minSet, maxSet, buyer: ADDR.buyer, seller: ADDR.seller };
    const addrs = [ADDR.buyer, FEE_WALLET, ADDR.seller];
    // A smaller trade amount: less to the buyer and the fee, more surplus to the seller.
    expect(boundedPaid(b, 1000n, addrs, { received: [790n, 40n, 160n], feeAtomic: 10n })).toBe(true);
    expect(boundedPaid(b, 1000n, addrs, { received: [890n, 50n, 50n], feeAtomic: 10n })).toBe(true); // exactly the largest
    expect(boundedPaid(b, 1000n, addrs, { received: [901n, 40n, 50n], feeAtomic: 9n })).toBe(false); // buyer above its largest share
    expect(boundedPaid(b, 1000n, addrs, { received: [880n, 50n, 49n], feeAtomic: 21n })).toBe(false); // seller short of its surplus
    expect(boundedPaid(b, 1000n, addrs, { received: [700n, 40n, 160n], feeAtomic: 10n })).toBe(false); // part of the escrow went elsewhere
    expect(boundedPaid(b, 1000n, addrs, { received: [790n, 40n, 160n], feeAtomic: 20_000_000_000n })).toBe(false); // a fee above the cap
    expect(boundedPaid(b, 1000n, addrs, { received: [790n, 40n], feeAtomic: 10n })).toBe(false);
    expect(boundedPaid(b, 1000n, addrs, { received: [690n, 50n, 250n], feeAtomic: 10n })).toBe(true); // the take amount's share, less the fee it bears
    expect(boundedPaid(b, 1000n, addrs, { received: [680n, 60n, 250n], feeAtomic: 10n })).toBe(false); // buyer below its share at the take amount
    expect(boundedPaid(b, 1000n, addrs, { received: [700n, 30n, 261n], feeAtomic: 9n })).toBe(false); // seller above its surplus at the take amount
    // p3 follow-up 1: every other output is capped at what the largest size owes it (the slack the two
    // ranges leave may not go to the fee wallet, the payroll wallet or a lien creditor).
    expect(boundedPaid(b, 1000n, addrs, { received: [800n, 100n, 90n], feeAtomic: 10n })).toBe(false); // fee wallet above its largest share
    expect(boundedPaid(b, 1000n, addrs, { received: [800n, 50n, 140n], feeAtomic: 10n })).toBe(true);
    const withPayroll = [...addrs, PAYROLL_WALLET];
    expect(boundedPaid(b, 1000n, withPayroll, { received: [800n, 50n, 130n, 10n], feeAtomic: 10n })).toBe(false); // owed nothing in the set
    expect(boundedPaid(b, 1000n, withPayroll, { received: [800n, 50n, 140n, 0n], feeAtomic: 10n })).toBe(true);
  });

  it('Q3 rechecking: only for an alarm that names its time, for the window from it', () => {
    expect(SETTLED_RECHECK_EVERY_MS).toBe(60 * 60_000);
    expect(rechecking(1000, 1000 + SETTLED_RECHECK_WINDOW_MS - 1)).toBe(true);
    expect(rechecking(1000, 1000 + SETTLED_RECHECK_WINDOW_MS)).toBe(false);
    expect(rechecking(null, 0)).toBe(false);
    expect(rechecking(undefined, 0)).toBe(false);
  });

  it('settledPayouts: this device\'s own set over the whole escrow, and none without an own address to pay', () => {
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
    expect(settledPayouts('buyer-cancel', { ...ctx('seller'), signedTerms: { payout: ADDR.buyer, refund: '' } })).toBeNull();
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
  async function closed(o: { role: 'buyer' | 'seller'; close: Record<string, unknown>; clock?: number; over?: Partial<ApiState>; after?: ReturnType<typeof funded>; keyPays?: Parties['keyPaysFn']; record?: (rec: EscrowRecord) => void }) {
    let clock = o.clock ?? NEW_CLOCK;
    const mod = await modKey();
    const state: ApiState = { identities: {}, view: tradeView(), ...o.over };
    const api = await makeApi(mod, state);
    const hub = new Hub();
    const parties = new Parties();
    parties.keyPaysFn = o.keyPays === undefined ? (_r, h, k, to) => txPaying({ [ADDR.seller]: TOTAL - 30_000_000n })(h, k, to) : o.keyPays;
    const mk = async (role: 'buyer' | 'seller', now?: () => number, idb?: Device['idb']) => {
      const d = await device(role, { api: api.forRole(role), hub, parties, modPublic: mod.publicHex, settledElsewhereMs: GRACE, ...(now ? { now } : {}), ...(idb ? { idb } : {}) });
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
    // The deposit's block is below the sweep's (the double's txHeight answers 200) unless a test sets one.
    const after = o.after ?? funded();
    parties.fundsFor[o.role] = { chainHeight: 300, ...after, incoming: after.incoming.map((x) => ({ height: 100, ...x })) };
    let current = me;
    /** Stops this device and starts it again from its stored record (a reload), after `edit` if given. */
    const reload = async (edit?: (rec: EscrowRecord) => void): Promise<Device> => {
      await current.runtime.stopAll();
      if (edit) {
        const rec = (await current.store.load(CODE))!;
        edit(rec);
        await current.store.save(rec);
      }
      current = await mk(o.role, () => clock, current.idb);
      await current.runtime.resumeAll();
      return current;
    };
    if (o.record) await reload(o.record);
    state.view = tradeView(o.close);
    return { me, state, parties, mod, mk, advance: (ms: number) => void (clock += ms), now: () => clock, reload, current: () => current };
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

  it('Q4: late coins after the sweep (a deposit in a later block, another in the pool) never fail it: settled over what came before', async () => {
    const after = { ...funded(), incoming: [
      { txHash: 'aa', amountAtomic: TOTAL, confirmations: 120, unlocked: true, height: 100 },
      { txHash: 'bb', amountAtomic: 4_000_000_000n, confirmations: 20, unlocked: true, height: 260 },
      { txHash: 'cc', amountAtomic: 1_000_000_000n, confirmations: 0, unlocked: false, height: null },
    ] };
    const t = await closed({ role: 'seller', close: buyerCancel, after });
    t.state.settledStatement = await settledFor(t.mod.secret);
    expect(await t.me.status((s) => s.phase === 'settled-without-device' || s.phase === 'error')).toMatchObject({ phase: 'settled-without-device', error: null });
    expect(t.parties.keyPaysCalls.at(-1)?.to).toEqual([{ address: ADDR.seller, amountAtomic: TOTAL }]);
  });

  it('Q3: the alarm is rechecked hourly; a proof that passes later clears it (kept in the record), also across a reload', async () => {
    const t = await closed({ role: 'seller', close: buyerCancel });
    await t.parties.ticks('seller', 3);
    t.advance(GRACE);
    expect(await t.me.status((s) => s.phase === 'error')).toMatchObject({ error: 'escrow-failed', retryable: false });
    await until(async () => (await t.me.store.load(CODE))?.failed === 'escrow-failed');
    const failedAt = t.now();
    expect((await t.me.store.load(CODE))?.settledRecheckFrom).toBe(failedAt);
    // A reload keeps the alarm shown and keeps rechecking (not stopped for good yet).
    const again = await t.reload();
    expect(await again.status((s) => s.phase === 'error')).toMatchObject({ error: 'escrow-failed' });
    await t.parties.ticks('seller', 2);
    const reads = t.state.settledReads?.seller ?? 0;
    t.state.settledStatement = await settledFor(t.mod.secret);
    // Not before the hour is up.
    await t.parties.ticks('seller', 3);
    expect(again.last()?.phase).toBe('error');
    expect(t.state.settledReads?.seller ?? 0).toBeLessThanOrEqual(reads + 1);
    t.advance(SETTLED_RECHECK_EVERY_MS);
    expect(await again.status((s) => s.phase === 'settled-without-device')).toMatchObject({ error: null, retryable: false });
    await until(async () => (await again.store.load(CODE))?.settledWithoutDevice === true);
    expect(await again.store.load(CODE)).toMatchObject({ failed: null, settledRecheckFrom: null, settledRecoveredAt: t.now() });
    expect(t.parties.settles.filter((x) => x.role === 'seller')).toEqual([]); // nothing handed over meanwhile
  });

  it('p3 follow-up 3: during the recheck a view that shows the trade open again is not acted on: no growth, no paid, no settle, no proof', async () => {
    const t = await closed({ role: 'seller', close: buyerCancel });
    await t.parties.ticks('seller', 3);
    t.advance(GRACE);
    expect(await t.me.status((s) => s.phase === 'error')).toMatchObject({ error: 'escrow-failed' });
    await until(async () => (await t.me.store.load(CODE))?.settledRecheckFrom != null);
    const before = (await t.me.store.load(CODE))!;
    const reads = t.state.settledReads?.seller ?? 0;
    // The API shows it secured again, the wallet shows more coins: growth would follow on a live trade.
    t.state.view = tradeView({ state: 'secured' });
    t.parties.fundsFor.seller = { ...funded('seller', 50_000_000_000n), chainHeight: 300 };
    const fundsReads = t.parties.reads.seller ?? 0;
    t.advance(SETTLED_RECHECK_EVERY_MS);
    await new Promise((r) => setTimeout(r, 300));
    const after = (await t.me.store.load(CODE))!;
    expect(after.sizeAtomic).toBe(before.sizeAtomic);
    expect(after.paidSeen ?? false).toBe(before.paidSeen ?? false);
    expect(after.failed).toBe('escrow-failed');
    expect(t.me.last()).toMatchObject({ phase: 'error', error: 'escrow-failed' });
    expect(t.parties.settles.filter((x) => x.role === 'seller')).toEqual([]);
    expect(t.state.settledReads?.seller ?? 0).toBe(reads);
    expect(t.parties.reads.seller ?? 0).toBe(fundsReads); // not even the wallet is read
  });

  it('p3 follow-up 3: on the closed trade too, the recheck re-proves and does nothing else (a paid the API now shows is not taken in)', async () => {
    const t = await closed({ role: 'seller', close: buyerCancel });
    await t.parties.ticks('seller', 3);
    t.advance(GRACE);
    expect(await t.me.status((s) => s.phase === 'error')).toMatchObject({ error: 'escrow-failed' });
    await until(async () => (await t.me.store.load(CODE))?.settledRecheckFrom != null);
    expect((await t.me.store.load(CODE))!.paidSeen ?? false).toBe(false);
    const reads = t.state.settledReads?.seller ?? 0;
    t.state.view = tradeView({ ...buyerCancel, paidAt: '2026-10-25T13:00:00.000Z' });
    t.advance(SETTLED_RECHECK_EVERY_MS);
    await until(() => (t.state.settledReads?.seller ?? 0) > reads); // the proof is asked again
    await t.parties.ticks('seller', 3);
    expect((await t.me.store.load(CODE))!.paidSeen ?? false).toBe(false);
    expect(t.me.last()).toMatchObject({ phase: 'error', error: 'escrow-failed' });
    expect(t.parties.settles.filter((x) => x.role === 'seller')).toEqual([]);
  });

  it('Q3: after the 7-day window the alarm is final: a reload stops it, the statement is never asked for again', async () => {
    const t = await closed({ role: 'seller', close: buyerCancel });
    await t.parties.ticks('seller', 3);
    t.advance(GRACE);
    await t.me.status((s) => s.phase === 'error');
    await until(async () => (await t.me.store.load(CODE))?.settledRecheckFrom != null);
    t.advance(SETTLED_RECHECK_WINDOW_MS);
    t.state.settledStatement = await settledFor(t.mod.secret); // too late
    const again = await t.reload();
    expect(await again.status((s) => s.phase === 'error')).toMatchObject({ error: 'escrow-failed', retryable: false });
    const reads = t.state.settledReads?.seller ?? 0;
    await new Promise((r) => setTimeout(r, 60));
    expect(t.state.settledReads?.seller ?? 0).toBe(reads);
    expect(again.statuses.some((s) => s.phase === 'settled-without-device')).toBe(false);
    expect((await again.store.load(CODE))?.failed).toBe('escrow-failed');
  });

  it('review (b): a wallet still behind the sweep\'s block is asked again, not proven; once it scanned past it, settled', async () => {
    const t = await closed({ role: 'seller', close: buyerCancel });
    const synced = t.parties.fundsFor.seller!;
    t.parties.fundsFor.seller = { ...synced, chainHeight: 150 };
    t.state.settledStatement = await settledFor(t.mod.secret);
    await t.parties.ticks('seller', 3);
    expect(t.me.last()?.phase).not.toBe('settled-without-device');
    expect(t.parties.keyPaysCalls).toEqual([]);
    t.parties.fundsFor.seller = synced;
    t.advance(60_000 / 2); // the next ask, inside the grace
    expect(await t.me.status((s) => s.phase === 'settled-without-device' || s.phase === 'error')).toMatchObject({ phase: 'settled-without-device', error: null });
  });

  describe('review (a): a buyer that won a ruling and fixed no amount; the API\'s amount is never taken', () => {
    const GROWN = AMOUNT * 2n;
    const TOTAL2 = escrowPlan({ amountAtomic: GROWN, poster: 'seller' }).sellerFundsAtomic;
    const after = { balance: TOTAL2, unlocked: TOTAL2, incoming: [{ txHash: 'aa', amountAtomic: TOTAL2, confirmations: 12, unlocked: true }] };
    const won = (rec: EscrowRecord): void => {
      rec.rulingWinner = 'buyer';
      rec.sizeAtomic = GROWN;
      rec.acceptedAtomic = null;
      rec.paidSeen = false;
    };
    /** The honest buyer ruling at `amount` over TOTAL2, as each address receives it (the buyer's payout, the first, pays the network fee). */
    const sweepAt = (amount: bigint, fee = 30_000_000n) => {
      const set = settledPayouts('dispute-buyer', {
        role: 'buyer', own: { payout: ADDR.buyer }, balance: TOTAL2,
        trade: { state: 'released', poster: 'seller', amountAtomic: amount, feeWallet: FEE_WALLET, payrollWallet: PAYROLL_WALLET, paidAt: null, settling: null },
        deal: { poster: 'seller', amountAtomic: amount }, signedTerms: { payout: ADDR.buyer, refund: ADDR.seller },
      })!;
      return (_r: unknown, _h: string, _k: string, addresses: string[]) => ({
        received: addresses.map((a) => set.filter((p) => p.address === a).reduce((x, p) => x + p.amountAtomic, 0n) - (a === ADDR.buyer ? fee : 0n)),
        feeAtomic: fee,
      });
    };
    const released = { state: 'released', settling: null, settledStatementExpected: true, amountAtomic: AMOUNT.toString() };

    it('the API lowers the amount to the take amount: the sweep the ruling paid at the grown amount still settles, and no exact set at the API\'s amount is asked', async () => {
      const t = await closed({ role: 'buyer', close: released, after, record: won });
      t.parties.keyReceivedFn = sweepAt(GROWN);
      t.state.settledStatement = await settledFor(t.mod.secret, { kind: 'dispute-buyer' });
      const me = t.current();
      expect(await me.status((s) => s.phase === 'settled-without-device' || s.phase === 'error')).toMatchObject({ phase: 'settled-without-device', error: null });
      expect(t.parties.keyPaysCalls).toEqual([]);
      expect(t.parties.keyReceivedCalls.at(-1)?.role).toBe('buyer');
    });

    it('the ruling paid at the take amount (this device\'s size grew, the trade amount did not): settled, within the range', async () => {
      const t = await closed({ role: 'buyer', close: released, after, record: won });
      t.parties.keyReceivedFn = sweepAt(AMOUNT);
      t.state.settledStatement = await settledFor(t.mod.secret, { kind: 'dispute-buyer' });
      expect(await t.current().status((s) => s.phase === 'settled-without-device' || s.phase === 'error')).toMatchObject({ phase: 'settled-without-device', error: null });
    });

    it('an amount this buyer fixed itself (its paid tap) gives the exact set at that amount, whatever amount the API now shows', async () => {
      const t = await closed({ role: 'buyer', close: { ...released, amountAtomic: (AMOUNT + 1n).toString() }, after, record: (rec) => { won(rec); rec.acceptedAtomic = GROWN; rec.paidSeen = true; } });
      t.parties.keyPaysFn = () => true;
      t.state.settledStatement = await settledFor(t.mod.secret, { kind: 'dispute-buyer' });
      expect(await t.current().status((s) => s.phase === 'settled-without-device' || s.phase === 'error')).toMatchObject({ phase: 'settled-without-device', error: null });
      expect(t.parties.keyPaysCalls.at(-1)?.to[0]).toMatchObject({ address: ADDR.buyer, amountAtomic: GROWN, bearsNetworkFee: true });
      expect(t.parties.keyReceivedCalls).toEqual([]);
    });

    it('a sweep that paid the buyer less than its share at the take amount: escrow-failed after the grace, whatever the API says', async () => {
      const t = await closed({ role: 'buyer', close: { ...released, amountAtomic: (AMOUNT / 2n).toString() }, after, record: won });
      const honest = sweepAt(AMOUNT);
      // 1 XMR moved from the buyer to the seller's refund address.
      t.parties.keyReceivedFn = (r, h, k, addresses) => {
        const g = honest(r, h, k, addresses);
        return { ...g, received: g.received.map((x, i) => (addresses[i] === ADDR.buyer ? x - 1_000_000_000_000n : addresses[i] === ADDR.seller ? x + 1_000_000_000_000n : x)) };
      };
      t.state.settledStatement = await settledFor(t.mod.secret, { kind: 'dispute-buyer' });
      const me = t.current();
      await t.parties.ticks('buyer', 3);
      expect(me.last()?.phase).not.toBe('settled-without-device');
      t.advance(GRACE);
      expect(await me.status((s) => s.phase === 'error' || s.phase === 'settled-without-device')).toMatchObject({ phase: 'error', error: 'escrow-failed' });
    });
  });

  describe('Q6: the seller that lost a ruling for the buyer with no trade amount fixed (rulingAmount null)', () => {
    const lost = (rec: EscrowRecord): void => {
      rec.rulingWinner = 'buyer';
      rec.rulingLost = true;
    };
    const released = { state: 'released', settling: null, settledStatementExpected: true };
    /** The buyer ruling's set at this seller's own size (no growth here: the take amount). */
    const fee = TOTAL - AMOUNT;

    it('settled once the statement verifies and the tx pays the trade\'s own addresses the whole escrow, the buyer no more than its share', async () => {
      const t = await closed({ role: 'seller', close: released, record: lost });
      t.parties.keyReceivedFn = (_r, _h, _k, addresses) => ({ received: addresses.map((a) => (a === ADDR.buyer ? AMOUNT - 20_000_000n : a === ADDR.seller ? 0n : fee / 2n - 5_000_000n)), feeAtomic: 30_000_000n });
      t.state.settledStatement = await settledFor(t.mod.secret, { kind: 'dispute-buyer' });
      const me = t.current();
      expect(await me.status((s) => s.phase === 'settled-without-device' || s.phase === 'error')).toMatchObject({ phase: 'settled-without-device', error: null });
      expect(t.parties.keyReceivedCalls.at(-1)).toEqual({ role: 'seller', addresses: [ADDR.buyer, FEE_WALLET, PAYROLL_WALLET, ADDR.seller] });
      expect(t.parties.keyPaysCalls).toEqual([]); // no exact set: the amount is not this device's to know
    });

    it('escrow-failed after the grace when the buyer got more than its share at this seller\'s largest size', async () => {
      const t = await closed({ role: 'seller', close: released, record: lost });
      t.parties.keyReceivedFn = (_r, _h, _k, addresses) => ({ received: addresses.map((a) => (a === ADDR.buyer ? AMOUNT + 1n : a === ADDR.seller ? 0n : fee / 2n - 20_000_000n)), feeAtomic: 30_000_000n });
      t.state.settledStatement = await settledFor(t.mod.secret, { kind: 'dispute-buyer' });
      const me = t.current();
      await t.parties.ticks('seller', 3);
      expect(me.last()?.phase).not.toBe('settled-without-device');
      t.advance(GRACE);
      expect(await me.status((s) => s.phase === 'error' || s.phase === 'settled-without-device')).toMatchObject({ phase: 'error', error: 'escrow-failed' });
    });
  });
});

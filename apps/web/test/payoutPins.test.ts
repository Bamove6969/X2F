// Plan 6 Task 17: the buyer's own payout addresses, pinned on this device (escrow/payoutPins.ts),
// and the escrow runtime's `payout-not-confirmed`: an API that swaps the buyer's payout (in the
// wallet list and the attestation alike) gets no co-signature for a release to it.
import { fiatCents, signRulingStatement, type RulingStatement } from '@x2f/trade';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it } from 'vitest';
import { openPayoutPins, PINS, PINS_DB_NAME, type PayoutPins } from '../src/escrow/payoutPins.js';
import { ADDR, AMOUNT, CODE, ESCROW_ADDRESS, Hub, Parties, device, funded, makeApi, modKey, tradeView, until, type ApiState, type Device } from './escrow-helpers.js';

const running: Device[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((d) => d.runtime.stopAll()));
});

describe('payoutPins: the IndexedDB store', () => {
  it('pins an address, keeps the first record, and knows nothing else', async () => {
    const idb = new IDBFactory();
    let t = 1000;
    const pins = openPayoutPins({ indexedDB: idb, now: () => t });
    expect(await pins.isPinned(ADDR.buyer)).toBe(false);
    await pins.pin(ADDR.buyer, 'Cake');
    t = 2000;
    await pins.pin(ADDR.buyer, 'Renamed');
    expect(await pins.isPinned(ADDR.buyer)).toBe(true);
    expect(await pins.isPinned('4SomeoneElse')).toBe(false);
    expect(await pins.list()).toEqual([{ address: ADDR.buyer, label: 'Cake', pinnedAt: 1000 }]);
    // Another open of the same database (the worker, another tab) sees the same pin.
    expect(await openPayoutPins({ indexedDB: idb }).isPinned(ADDR.buyer)).toBe(true);
  });

  it('a new device (another database) starts with no pins', async () => {
    await openPayoutPins({ indexedDB: new IDBFactory() }).pin(ADDR.buyer);
    const fresh = openPayoutPins({ indexedDB: new IDBFactory() });
    expect(await fresh.isPinned(ADDR.buyer)).toBe(false);
    expect(await fresh.list()).toEqual([]);
  });

  it('refuses an empty, padded or overlong address, and never reports one as pinned', async () => {
    const pins = openPayoutPins({ indexedDB: new IDBFactory() });
    for (const bad of ['', ' 4Padded', '4Padded ', '4'.repeat(257)]) {
      await expect(pins.pin(bad)).rejects.toThrow('bad-address');
      expect(await pins.isPinned(bad)).toBe(false);
    }
  });

  it('a record copied under another address does not open, so it is no pin (the address is bound in)', async () => {
    const idb = new IDBFactory();
    const pins = openPayoutPins({ indexedDB: idb });
    await pins.pin(ADDR.buyer);
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const r = idb.open(PINS_DB_NAME);
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const raw = await new Promise<unknown>((res) => {
      const g = db.transaction(PINS).objectStore(PINS).get(ADDR.buyer);
      g.onsuccess = () => res(g.result);
    });
    await new Promise<void>((res) => {
      const tx = db.transaction(PINS, 'readwrite');
      tx.objectStore(PINS).put(raw, '4Attacker');
      tx.oncomplete = () => res();
    });
    db.close();
    expect(await pins.isPinned('4Attacker')).toBe(false);
    expect(await pins.isPinned(ADDR.buyer)).toBe(true);
  });

  it('without IndexedDB nothing is pinned (fail closed) and a pin throws', async () => {
    const pins = openPayoutPins({ indexedDB: undefined as unknown as IDBFactory, crypto: {} as Crypto });
    expect(await pins.isPinned(ADDR.buyer)).toBe(false);
    await expect(pins.pin(ADDR.buyer)).rejects.toThrow('unavailable');
  });
});

describe('the escrow runtime pays the buyer only at a pinned address', () => {
  async function ready(o: { pinBuyer?: boolean; buyerIdb?: IDBFactory; over?: Partial<ApiState>; buyer?: Partial<Parameters<typeof device>[1]> } = {}) {
    const mod = await modKey();
    const state: ApiState = { identities: {}, view: tradeView(), ...o.over };
    const api = await makeApi(mod, state);
    const hub = new Hub();
    const parties = new Parties();
    const mk = async (role: 'buyer' | 'seller', extra: Partial<Parameters<typeof device>[1]> = {}) => {
      const d = await device(role, { api: api.forRole(role), hub, parties, modPublic: mod.publicHex, ...extra });
      running.push(d);
      return d;
    };
    const buyer = await mk('buyer', { pinBuyer: o.pinBuyer ?? true, ...(o.buyerIdb ? { idb: o.buyerIdb } : {}), ...o.buyer });
    const seller = await mk('seller');
    await buyer.runtime.start(CODE);
    await seller.runtime.start(CODE);
    await until(() => buyer.last()?.phase === 'ready' && seller.last()?.phase === 'ready');
    await until(async () => (await buyer.store.load(CODE))?.theirDeal != null && (await seller.store.load(CODE))?.theirDeal != null);
    return { state, parties, buyer, seller, mk, mod };
  }
  const buyerSettles = (p: Parties) => p.settles.filter((x) => x.role === 'buyer');

  it('the API listed and attested an address this device never pinned: no settle, payout-not-confirmed with the address to confirm', async () => {
    // The user's own wallet is pinned here; the API swapped in ADDR.buyer, which the take used.
    const idb = new IDBFactory();
    await openPayoutPins({ indexedDB: idb }).pin('4TheBuyersRealWallet');
    const t = await ready({ pinBuyer: false, buyerIdb: idb });
    t.parties.funds = funded();
    t.state.view = tradeView({ state: 'secured' });
    const s = await t.buyer.status((x) => x.refusal === 'payout-not-confirmed');
    expect(s).toMatchObject({ error: null, payoutToConfirm: ADDR.buyer });
    await t.parties.ticks('buyer', 3);
    expect(buyerSettles(t.parties)).toEqual([]);
    // Nor after "I've paid" on the server, nor when the seller releases.
    t.state.view = tradeView({ state: 'settling', settling: 'release', paidAt: '2026-10-23T12:30:00.000Z' });
    await t.parties.ticks('buyer', 3);
    expect(buyerSettles(t.parties)).toEqual([]);
    expect(t.buyer.last()?.payoutToConfirm).toBe(ADDR.buyer);
    // The seller's device shows no such prompt.
    expect(t.seller.last()?.payoutToConfirm ?? null).toBeNull();
  });

  it('after the user confirms the address on the device, the release is co-signed', async () => {
    const t = await ready({ pinBuyer: false });
    t.parties.funds = funded();
    t.state.view = tradeView({ state: 'secured' });
    await t.buyer.status((x) => x.refusal === 'payout-not-confirmed');
    // Only this trade's own payout address can be confirmed, and only by the buyer.
    await expect(t.buyer.runtime.act(CODE, { type: 'confirm-payout', address: '4SomethingElse' })).rejects.toThrow();
    await expect(t.seller.runtime.act(CODE, { type: 'confirm-payout', address: ADDR.buyer })).rejects.toThrow();
    await expect(t.seller.runtime.act(CODE, { type: 'confirm-payout', address: ADDR.seller })).rejects.toThrow();
    expect(await t.seller.pins.isPinned(ADDR.seller)).toBe(false);
    expect(await t.buyer.pins.isPinned(ADDR.buyer)).toBe(false);
    expect(await t.buyer.pins.isPinned('4SomethingElse')).toBe(false);
    await t.parties.ticks('buyer', 2);
    expect(buyerSettles(t.parties)).toEqual([]);

    await t.buyer.runtime.act(CODE, { type: 'confirm-payout', address: ADDR.buyer });
    expect(await t.buyer.pins.isPinned(ADDR.buyer)).toBe(true);
    await until(() => buyerSettles(t.parties).length > 0);
    expect(buyerSettles(t.parties)[0]!.o).toMatchObject({ builder: 'seller', cosigner: 'buyer' });
    expect(buyerSettles(t.parties)[0]!.o.to[0]!.address).toBe(ADDR.buyer);
    expect(await t.buyer.status((x) => x.refusal === null)).toMatchObject({ payoutToConfirm: null });
  });

  it.each([
    ['throws', async () => {
      throw new Error('quota');
    }],
    ['resolves without storing it', async () => undefined],
  ])('a pin that %s is not taken as a confirmation (fail closed)', async (_n, failing) => {
    const t = await ready({ pinBuyer: false });
    t.buyer.pins.pin = failing;
    t.parties.funds = funded();
    t.state.view = tradeView({ state: 'secured' });
    await t.buyer.status((x) => x.refusal === 'payout-not-confirmed');
    await expect(t.buyer.runtime.act(CODE, { type: 'confirm-payout', address: ADDR.buyer })).rejects.toThrow();
    await t.parties.ticks('buyer', 3);
    expect(buyerSettles(t.parties)).toEqual([]);
    expect(t.buyer.last()?.payoutToConfirm).toBe(ADDR.buyer);
  });

  it('a pinned address settles a trade already started with it, after a reload, with no prompt (the pin is local)', async () => {
    const t = await ready();
    expect(t.buyer.statuses.every((s) => (s.payoutToConfirm ?? null) === null)).toBe(true);
    await t.buyer.runtime.stopAll();
    // The wallet is gone from the API's list; nothing on this device depends on that list.
    const again = await t.mk('buyer', { idb: t.buyer.idb, pinBuyer: false });
    await again.runtime.resumeAll();
    t.parties.funds = funded();
    t.state.view = tradeView({ state: 'secured' });
    await until(() => buyerSettles(t.parties).length > 0);
    expect(again.statuses.every((s) => (s.payoutToConfirm ?? null) === null && s.refusal !== 'payout-not-confirmed')).toBe(true);
  });

  it('a new device asks once: confirmed, a reload of it does not ask again', async () => {
    const t = await ready({ pinBuyer: false });
    t.state.view = tradeView({ state: 'funding' });
    await t.buyer.status((x) => x.payoutToConfirm === ADDR.buyer && x.refusal === 'payout-not-confirmed');
    await t.buyer.runtime.act(CODE, { type: 'confirm-payout', address: ADDR.buyer });
    await t.buyer.runtime.stopAll();
    const again = await t.mk('buyer', { idb: t.buyer.idb, pinBuyer: false });
    await again.runtime.resumeAll();
    await again.status((s) => s.phase === 'ready');
    await t.parties.ticks('buyer', 3);
    expect(again.statuses.every((s) => (s.payoutToConfirm ?? null) === null)).toBe(true);
  });

  it('never blocks a refund: an unpinned buyer still builds its cancel refund to the seller', async () => {
    const t = await ready({ pinBuyer: false });
    t.parties.funds = funded();
    t.state.view = tradeView({ state: 'secured' });
    await t.buyer.status((x) => x.refusal === 'payout-not-confirmed');
    // A tick has acted on the secured view (the standing release co-sign is chosen, and refused).
    await until(async () => (await t.buyer.store.load(CODE))?.intent?.kind === 'release');
    await t.buyer.runtime.act(CODE, { type: 'buyer-cancel' });
    await until(() => buyerSettles(t.parties).some((x) => x.o.cosigner === 'mod'));
    const refund = buyerSettles(t.parties).find((x) => x.o.cosigner === 'mod')!.o;
    expect(refund.to.map((p) => p.address)).toEqual([ADDR.seller]);
  });

  it('a closed trade shows no prompt', async () => {
    const t = await ready({ pinBuyer: false });
    t.state.view = tradeView({ state: 'funding' });
    await t.buyer.status((x) => x.payoutToConfirm === ADDR.buyer);
    t.state.view = tradeView({ state: 'cancelled' });
    await t.buyer.status((x) => (x.payoutToConfirm ?? null) === null);
    expect(t.buyer.last()?.refusal).not.toBe('payout-not-confirmed');
  });

  // Nothing pays the buyer while a cancel or refund to the seller settles, so the room never asks
  // for the payout wallet then ("Don't send any money until you have" during a mutual cancel).
  for (const settling of ['mutual-cancel', 'buyer-cancel', 'auto-refund'] as const) {
    it(`no prompt and no payout-not-confirmed while settling ${settling}`, async () => {
      const t = await ready({ pinBuyer: false });
      t.parties.funds = funded();
      t.state.view = tradeView({ state: 'secured' });
      await t.buyer.status((x) => x.refusal === 'payout-not-confirmed' && x.payoutToConfirm === ADDR.buyer);
      t.state.view = tradeView({ state: 'settling', settling });
      await t.buyer.status((x) => (x.payoutToConfirm ?? null) === null);
      await t.parties.ticks('buyer', 3);
      expect(t.buyer.last()?.refusal).not.toBe('payout-not-confirmed');
      expect(t.buyer.last()?.payoutToConfirm ?? null).toBeNull();
    });
  }

  // A disputed trade with a verified ruling for the seller pays the buyer nothing, so it stops
  // asking (both round 1 and round 2: round 1 takes effect at once, and loadRuling never switches
  // to another winner); only the statement this device verified counts (the pinned moderation key,
  // this trade and escrow), never the API view.
  describe('disputed: a ruling for the seller', () => {
    const disputedView = (over: Record<string, unknown> = {}) => tradeView({ state: 'disputed', dispute: { by: 'seller', at: '2026-10-23T13:00:00.000Z' }, ...over });
    async function rulingStatement(secret: Uint8Array, winner: 'buyer' | 'seller', round: 1 | 2, payouts?: RulingStatement['payouts']) {
      const pays = payouts ?? (winner === 'seller' ? [{ address: ADDR.seller, amountAtomic: funded().balance.toString() }] : [{ address: ADDR.buyer, amountAtomic: AMOUNT.toString() }]);
      const s: RulingStatement = { v: 1, trade: CODE, escrowAddress: ESCROW_ADDRESS, round, rulingId: `r-${round}`, outcome: winner === 'buyer' ? 'release-to-buyer' : 'refund-to-seller', winner, payouts: pays, issuedAt: '2026-10-23T14:00:00.000Z' };
      return { statement: s, sig: await signRulingStatement(s, secret) };
    }
    async function disputedAsking() {
      const t = await ready({ pinBuyer: false });
      t.parties.funds = funded();
      t.state.view = tradeView({ state: 'secured' });
      await t.buyer.status((x) => x.refusal === 'payout-not-confirmed' && x.payoutToConfirm === ADDR.buyer);
      return t;
    }
    const stillAsks = (t: Awaited<ReturnType<typeof disputedAsking>>) => {
      expect(t.buyer.last()?.payoutToConfirm).toBe(ADDR.buyer);
      expect(t.buyer.last()?.refusal).toBe('payout-not-confirmed');
    };

    it.each([1, 2] as const)('a round-%i verified seller ruling: no prompt and no payout-not-confirmed', async (round) => {
      const t = await disputedAsking();
      t.state.rulingStatement = await rulingStatement(t.mod.secret, 'seller', round);
      t.state.view = disputedView();
      // Verified: the buyer co-signs the seller's mod-built set (cosignPolicy needs no pin for it).
      await until(() => t.parties.settles.some((x) => x.role === 'buyer' && x.o.builder === 'mod'));
      await t.buyer.status((x) => (x.payoutToConfirm ?? null) === null);
      await t.parties.ticks('buyer', 3);
      expect(t.buyer.last()?.payoutToConfirm ?? null).toBeNull();
      expect(t.buyer.last()?.refusal).not.toBe('payout-not-confirmed');
    });

    it('API-only: a seller ruling the device cannot verify (another key) still asks', async () => {
      const t = await disputedAsking();
      t.state.rulingStatement = await rulingStatement((await modKey()).secret, 'seller', 1);
      t.state.view = disputedView({ ruling: { winner: 'seller', round: 1, outcome: 'refund-to-seller' } });
      await until(() => (t.state.rulingReads?.buyer ?? 0) >= 1);
      await t.parties.ticks('buyer', 4);
      stillAsks(t);
    });

    it('API-only: a disputed view with no statement at all still asks', async () => {
      const t = await disputedAsking();
      t.state.view = disputedView({ ruling: { winner: 'seller', round: 2, outcome: 'refund-to-seller' } });
      await until(() => (t.state.rulingReads?.buyer ?? 0) >= 1);
      await t.parties.ticks('buyer', 4);
      stillAsks(t);
    });

    it('a verified seller ruling whose payouts include the buyer address still asks', async () => {
      const t = await disputedAsking();
      t.state.rulingStatement = await rulingStatement(t.mod.secret, 'seller', 1, [{ address: ADDR.buyer, amountAtomic: funded().balance.toString() }]);
      t.state.view = disputedView();
      await until(async () => (await t.buyer.store.load(CODE))?.rulingWinner === 'seller');
      await t.parties.ticks('buyer', 4);
      stillAsks(t);
      expect(buyerSettles(t.parties)).toEqual([]);
    });

    it.each([1, 2] as const)('a round-%i verified ruling for the buyer still asks, and co-signs nothing unconfirmed', async (round) => {
      const t = await disputedAsking();
      t.state.rulingStatement = await rulingStatement(t.mod.secret, 'buyer', round);
      t.state.view = disputedView();
      await until(() => (t.state.rulingReads?.buyer ?? 0) >= 1);
      await t.parties.ticks('buyer', 4);
      stillAsks(t);
      expect(buyerSettles(t.parties)).toEqual([]);
    });

    it('a verified ruling naming the buyer as winner still asks even when its payouts omit the buyer address', async () => {
      const t = await disputedAsking();
      t.state.rulingStatement = await rulingStatement(t.mod.secret, 'buyer', 2, [{ address: ADDR.seller, amountAtomic: funded().balance.toString() }]);
      t.state.view = disputedView();
      await until(async () => (await t.buyer.store.load(CODE))?.rulingWinner === 'buyer');
      await t.parties.ticks('buyer', 4);
      stillAsks(t);
      expect(buyerSettles(t.parties)).toEqual([]);
    });
  });

  it('still asks while the release settles, and co-signs nothing unconfirmed', async () => {
    const t = await ready({ pinBuyer: false });
    t.parties.funds = funded();
    t.state.view = tradeView({ state: 'settling', settling: 'release', paidAt: '2026-10-23T12:30:00.000Z' });
    await t.parties.ticks('buyer', 3);
    expect(t.buyer.last()?.payoutToConfirm).toBe(ADDR.buyer);
    expect(buyerSettles(t.parties)).toEqual([]);
  });

  // Security review: the worker refuses "I've paid" itself while the payout is unconfirmed, beside
  // the screen's payBlock, so a page that skips the gate still fixes no amount and sends no trade.paid.
  it('refuses "I\'ve paid" while the payout address is not confirmed; takes it once confirmed', async () => {
    const t = await ready({ pinBuyer: false });
    t.parties.funds = funded();
    t.state.view = tradeView({ state: 'secured' });
    await t.buyer.status((x) => x.refusal === 'payout-not-confirmed');
    const total = fiatCents(AMOUNT, { currency: 'USD', centsPerXmr: 33_000n });
    await expect(t.buyer.runtime.act(CODE, { type: 'paid', fiatCents: total })).rejects.toThrow(/payout wallet/);
    const rec = (await t.buyer.store.load(CODE))!;
    expect(rec.paidSeen).toBe(false);
    expect(rec.acceptedAtomic ?? null).toBeNull();
    await t.buyer.runtime.act(CODE, { type: 'confirm-payout', address: ADDR.buyer });
    await t.buyer.runtime.act(CODE, { type: 'paid', fiatCents: total });
    expect((await t.buyer.store.load(CODE))?.paidSeen).toBe(true);
  });

  it('a pinned buyer marks paid as before', async () => {
    const t = await ready();
    t.parties.funds = funded();
    t.state.view = tradeView({ state: 'secured' });
    await t.buyer.status((x) => x.phase === 'ready' && x.refusal === null);
    await t.buyer.runtime.act(CODE, { type: 'paid', fiatCents: fiatCents(AMOUNT, { currency: 'USD', centsPerXmr: 33_000n }) });
    expect((await t.buyer.store.load(CODE))?.paidSeen).toBe(true);
  });

  it('a "not pinned" answer is reused for one poll interval, not re-read every tick; confirm-payout reads past it', async () => {
    let clock = Date.now();
    const real = openPayoutPins({ indexedDB: new IDBFactory() });
    let reads = 0;
    const pins: PayoutPins = { ...real, isPinned: async (a) => (reads++, real.isPinned(a)) };
    const t = await ready({ pinBuyer: false, buyer: { pins, now: () => clock } });
    t.state.view = tradeView({ state: 'funding' });
    await t.buyer.status((x) => x.payoutToConfirm === ADDR.buyer);
    const before = reads;
    await t.parties.ticks('buyer', 4);
    expect(reads).toBe(before); // the clock stood still: no database opens
    clock += 5; // one pollMs (the helper's)
    await t.parties.ticks('buyer', 2);
    expect(reads).toBeGreaterThan(before);
    // A pin stored elsewhere is not seen while cached, but confirm-payout reads past the cache.
    const cached = reads;
    await t.buyer.runtime.act(CODE, { type: 'confirm-payout', address: ADDR.buyer });
    expect(reads).toBeGreaterThan(cached);
    await t.buyer.status((x) => (x.payoutToConfirm ?? null) === null);
  });

  it('"I\'ve paid" reads past a cached "not pinned": a pin stored directly is honoured at once', async () => {
    const clock = Date.now();
    const t = await ready({ pinBuyer: false, buyer: { now: () => clock } });
    t.parties.funds = funded();
    t.state.view = tradeView({ state: 'secured' });
    await t.buyer.status((x) => x.refusal === 'payout-not-confirmed');
    // Pinned elsewhere (another tab's add-a-wallet): the frozen clock keeps the "not pinned" cached.
    await t.buyer.pins.pin(ADDR.buyer);
    await t.parties.ticks('buyer', 2);
    expect(t.buyer.last()?.payoutToConfirm).toBe(ADDR.buyer);
    await t.buyer.runtime.act(CODE, { type: 'paid', fiatCents: fiatCents(AMOUNT, { currency: 'USD', centsPerXmr: 33_000n }) });
    expect((await t.buyer.store.load(CODE))?.paidSeen).toBe(true);
  });

  it('a clock that moved back does not keep a "not pinned" cached', async () => {
    let clock = Date.now();
    const real = openPayoutPins({ indexedDB: new IDBFactory() });
    let reads = 0;
    const pins: PayoutPins = { ...real, isPinned: async (a) => (reads++, real.isPinned(a)) };
    const t = await ready({ pinBuyer: false, buyer: { pins, now: () => clock } });
    t.state.view = tradeView({ state: 'funding' });
    await t.buyer.status((x) => x.payoutToConfirm === ADDR.buyer);
    await t.parties.ticks('buyer', 2);
    const before = reads;
    clock -= 60_000;
    await t.parties.ticks('buyer', 2);
    expect(reads).toBeGreaterThan(before);
  });
});

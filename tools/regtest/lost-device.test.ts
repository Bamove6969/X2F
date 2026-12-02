// Plan 6 Task 18 (spec 6.4): the lost-device test, on regtest with the real escrow engine and relay.
//
// A trader's device backs its escrow record up, encrypted to the trader's own PGP key
// (apps/web/src/escrow/backup.ts). The device is then lost: its store is wiped and its party never
// runs again. A new device gets the backup, the trader decrypts it with their own key (here the test
// key), the record is read back and made safe to resume (`restoredForRun`: a fresh export/import
// round before any build or co-sign, R26), and the release completes with the right payouts. The
// backup carries the wallet's keys only, never its cache: the restored wallet scans the chain again.
//
// - The seller funds, then the seller's device is lost; the new seller device builds the release.
// - The buyer taps "I've paid" (its party starts the co-sign and exports), then its device is lost;
//   the new buyer device exports afresh before it co-signs, and the release completes.
import { ROLES, feeFor, newTradeCode, type Role } from '@x2f/core';
import { MoneroMultisigEngine, runParty, wsTransport, type EscrowEngine, type EscrowSession, type Outcome, type PartyHandle, type PartyState, type PartyStore } from '@x2f/escrow';
import { generateIdentity, type Identity, type Participants } from '@x2f/protocol';
import { buildRelay, type Relay } from '@x2f/relay';
import type { MoneroWalletFull } from 'monero-ts';
import * as openpgp from 'openpgp';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { makeBackup, readBackup, restoredForRun } from '../../apps/web/src/escrow/backup.js';
import type { EscrowRecord } from '../../apps/web/src/escrow/store.js';
import { fundedWallet, mine, newTestWallet, startRegtest, type Regtest } from './regtest.js';

const engine = new MoneroMultisigEngine({ network: 'regtest' });
const XMR = 1_000_000_000_000n;
const MAX_NET_FEE = XMR / 100n;
/** R27: each trade wallet's password is 32 random bytes as hex. */
const PASSWORD: Record<Role, string> = { buyer: '1b'.repeat(32), seller: '5e'.repeat(32), mod: '3d'.repeat(32) };

type Store = PartyStore & { current(): PartyState | null; onSave?: (s: PartyState) => void };

function memoryStore(initial: PartyState | null = null): Store {
  let s = initial === null ? null : structuredClone(initial);
  const store: Store = {
    load: async () => (s ? structuredClone(s) : null),
    save: async (x) => {
      s = structuredClone(x);
      store.onSave?.(x);
    },
    current: () => s,
  };
  return store;
}

/** Records the order of every session call a party makes (the restored device's). */
function spyEngine(inner: EscrowEngine): EscrowEngine & { calls: string[] } {
  const calls: string[] = [];
  const wrap = (s: EscrowSession): EscrowSession =>
    new Proxy(s, {
      get(target, key, receiver) {
        const v = Reflect.get(target, key, receiver) as unknown;
        if (typeof v !== 'function' || typeof key !== 'string') return v;
        return (...args: unknown[]) => {
          calls.push(key);
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
  return {
    calls,
    create: async (a) => wrap(await inner.create(a)),
    resume: async (saved, a) => wrap(await inner.resume(saved, a)),
  };
}

interface Trade {
  code: string;
  ids: Record<Role, Identity>;
  participants: Participants;
  stores: Record<Role, Store>;
  parties: Record<Role, PartyHandle>;
}

describe('lost device: restore from the PGP-encrypted backup on regtest', () => {
  let node: Regtest;
  let relay: Relay;
  let relayUrl: string;
  let funder: MoneroWalletFull;
  let pgpKey: { publicKey: string; privateKey: string; fingerprint: string };
  const running: PartyHandle[] = [];

  beforeAll(async () => {
    node = await startRegtest();
    funder = await fundedWallet(node.rpcUri);
    relay = await buildRelay();
    await relay.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = relay.app.server.address();
    relayUrl = `ws://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
    const k = await openpgp.generateKey({ type: 'curve25519', userIDs: [{ name: 'Lost Device Test' }], format: 'armored' });
    pgpKey = { publicKey: k.publicKey, privateKey: k.privateKey, fingerprint: (await openpgp.readKey({ armoredKey: k.publicKey })).getFingerprint() };
  });

  afterEach(async () => {
    for (const p of running.splice(0)) await p.stop();
  });

  afterAll(async () => {
    await funder?.close();
    await relay?.app.close();
    await node?.stop();
  });

  const mining = async <T,>(p: Promise<T>): Promise<T> => {
    let done = false;
    const address = await funder.getPrimaryAddress();
    const miner = (async () => {
      while (!done) {
        await new Promise((r) => setTimeout(r, 1000));
        if (!done) await mine(node.rpcUri, 1, address).catch(() => undefined);
      }
    })();
    try {
      return await p;
    } finally {
      done = true;
      await miner;
    }
  };

  function startParty(t: Pick<Trade, 'code' | 'ids' | 'participants' | 'stores'>, role: Role, eng: EscrowEngine = engine, password = PASSWORD[role]): PartyHandle {
    const party = runParty({
      role,
      trade: t.code,
      me: t.ids[role],
      participants: t.participants,
      transport: wsTransport({ url: relayUrl, code: t.code, role, me: t.ids[role] }),
      engine: eng,
      daemonUri: node.rpcUri,
      password,
      store: t.stores[role],
      resendMs: 500,
      resendMaxMs: 2000,
    });
    running.push(party);
    return party;
  }

  async function newTrade(): Promise<Trade> {
    const code = newTradeCode();
    const ids = { buyer: await generateIdentity(), seller: await generateIdentity(), mod: await generateIdentity() };
    const participants = Object.fromEntries(ROLES.map((r) => [r, { signPublic: ids[r].signPublic, boxPublic: ids[r].boxPublic }])) as Participants;
    relay.registerTrade(code, { buyer: ids.buyer.signPublic, seller: ids.seller.signPublic, mod: ids.mod.signPublic });
    const stores = { buyer: memoryStore(), seller: memoryStore(), mod: memoryStore() };
    const base = { code, ids, participants, stores };
    const parties = Object.fromEntries(ROLES.map((r) => [r, startParty(base, r)])) as Record<Role, PartyHandle>;
    return { ...base, parties };
  }

  async function readyAndFund(t: Trade, amount: bigint): Promise<string> {
    const addresses = await Promise.all(ROLES.map((r) => t.parties[r].ready()));
    expect(new Set(addresses).size).toBe(1);
    await funder.setDaemonConnection({ uri: node.rpcUri });
    await funder.sync();
    await funder.createTx({ accountIndex: 0, address: addresses[0]!, amount, relay: true });
    await mine(node.rpcUri, 12, await funder.getPrimaryAddress());
    return addresses[0]!;
  }

  async function balanceOf(w: MoneroWalletFull): Promise<bigint> {
    await w.setDaemonConnection({ uri: node.rpcUri });
    await w.sync();
    return w.getBalance();
  }

  /** The device's escrow record around its party state, as the web runtime stores it. */
  function recordOf(t: Trade, role: 'buyer' | 'seller', state: PartyState, amount: bigint): EscrowRecord {
    return {
      v: 1,
      code: t.code,
      role,
      identity: { ...t.ids[role] },
      registered: true,
      attestation: null,
      partyState: state,
      signalGuard: null,
      signalSeq: 3,
      ownAddress: null,
      theirAddress: null,
      deal: { poster: 'seller', takeAmountAtomic: amount, currency: 'USD', centsPerXmr: 33_000n, maxFiatCents: 50_000n },
      theirDeal: null,
      sizeAtomic: amount,
      paidSeen: role === 'buyer',
      termsAcked: true,
      intent: null,
    };
  }

  /**
   * The lost device's last backup goes up encrypted; the device is gone (its party stopped, its
   * store wiped); the new device decrypts with the trader's key, restores and starts its party.
   */
  async function loseAndRestore(t: Trade, role: 'buyer' | 'seller', amount: bigint): Promise<{ party: PartyHandle; spy: ReturnType<typeof spyEngine>; restored: PartyState }> {
    const last = t.stores[role].current()!;
    const armored = await makeBackup({ record: recordOf(t, role, last, amount), password: PASSWORD[role] }, pgpKey.publicKey, pgpKey.fingerprint);
    expect(armored).not.toContain(last.session.keys.slice(0, 64));
    expect(new TextEncoder().encode(armored).length).toBeLessThanOrEqual(64 * 1024);
    await t.parties[role].stop();
    t.stores[role] = memoryStore(); // the device's store is gone

    const message = await openpgp.readMessage({ armoredMessage: armored });
    const decryptionKeys = await openpgp.readPrivateKey({ armoredKey: pgpKey.privateKey });
    const text = (await openpgp.decrypt({ message, decryptionKeys })).data as string;
    const back = readBackup(text);
    expect(back.record.restored).toBe(true);
    const rec = restoredForRun(back.record);
    t.stores[role] = memoryStore(rec.partyState);
    const spy = spyEngine(engine);
    const party = startParty(t, role, spy, back.password);
    t.parties[role] = party;
    return { party, spy, restored: rec.partyState! };
  }

  it('the seller funds, its device is lost, a new device restores from the backup and the release pays out right', async () => {
    const t = await newTrade();
    const amount = XMR;
    await readyAndFund(t, amount);
    const [buyerW, feeW] = [await newTestWallet(node.rpcUri), await newTestWallet(node.rpcUri)];
    try {
      const { party: seller, spy } = await loseAndRestore(t, 'seller', amount);
      expect(await seller.ready()).toBe(await t.parties.buyer.ready());
      const fee = feeFor(amount);
      const o: Outcome = {
        kind: 'release',
        to: [
          { address: await buyerW.getPrimaryAddress(), amountAtomic: amount - fee },
          { address: await feeW.getPrimaryAddress(), amountAtomic: fee },
        ],
        builder: 'seller',
        cosigner: 'buyer',
      };
      const [b, s] = await mining(Promise.all([t.parties.buyer.settle(o), seller.settle(o)]));
      expect(b).toMatch(/^[0-9a-f]{64}$/);
      expect(s).toBeNull();
      // The restored builder exported and imported afresh before it built.
      expect(spy.calls.indexOf('exportState')).toBeGreaterThanOrEqual(0);
      expect(spy.calls.indexOf('exportState')).toBeLessThan(spy.calls.indexOf('buildRelease'));
      expect(spy.calls.indexOf('importState')).toBeLessThan(spy.calls.indexOf('buildRelease'));
      await mine(node.rpcUri, 12, await funder.getPrimaryAddress());
      expect(await balanceOf(feeW)).toBe(fee);
      const got = await balanceOf(buyerW);
      expect(got).toBeLessThan(amount - fee);
      expect(got).toBeGreaterThan(amount - fee - MAX_NET_FEE);
    } finally {
      await buyerW.close();
      await feeW.close();
    }
  }, 900_000);

  it('the buyer\'s device is lost after "I\'ve paid" (its co-sign under way): the new device exports afresh before it co-signs', async () => {
    const t = await newTrade();
    const amount = XMR;
    await readyAndFund(t, amount);
    const [buyerW, feeW] = [await newTestWallet(node.rpcUri), await newTestWallet(node.rpcUri)];
    try {
      const fee = feeFor(amount);
      const o: Outcome = {
        kind: 'release',
        to: [
          { address: await buyerW.getPrimaryAddress(), amountAtomic: amount - fee },
          { address: await feeW.getPrimaryAddress(), amountAtomic: fee },
        ],
        builder: 'seller',
        cosigner: 'buyer',
      };
      // "I've paid": the buyer's party takes the release and exports its multisig info for attempt 1.
      const first = t.parties.buyer.settle(o).catch(() => 'stopped');
      await expect.poll(() => t.stores.buyer.current()?.release?.phase, { timeout: 120_000, interval: 50 }).toBe('export');
      const { party: buyer, spy, restored } = await loseAndRestore(t, 'buyer', amount);
      expect(await first).toBe('stopped');
      // The restored state starts attempt 2 from waiting-funds: nothing exported for it yet.
      expect(restored.release).toMatchObject({ attempt: 2, phase: 'waiting-funds', committed: false });
      const [b, s] = await mining(Promise.all([buyer.settle(o), t.parties.seller.settle(o)]));
      expect(b).toMatch(/^[0-9a-f]{64}$/);
      expect(s).toBeNull();
      // R26: a fresh export (attempt 2) and import before the co-sign, and one co-sign only.
      const exp = spy.calls.indexOf('exportState');
      expect(exp).toBeGreaterThanOrEqual(0);
      expect(exp).toBeLessThan(spy.calls.indexOf('signRelease'));
      expect(spy.calls.indexOf('importState')).toBeLessThan(spy.calls.indexOf('signRelease'));
      expect(spy.calls.filter((c) => c === 'signRelease')).toHaveLength(1);
      expect(Object.keys(t.stores.buyer.current()!.sent).some((k) => k.startsWith('state.export:') && k.endsWith('.2'))).toBe(true);
      await mine(node.rpcUri, 12, await funder.getPrimaryAddress());
      expect(await balanceOf(feeW)).toBe(fee);
      const got = await balanceOf(buyerW);
      expect(got).toBeLessThan(amount - fee);
      expect(got).toBeGreaterThan(amount - fee - MAX_NET_FEE);
    } finally {
      await buyerW.close();
      await feeW.close();
    }
  }, 900_000);
});

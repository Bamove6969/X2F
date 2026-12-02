// Item 29 (UNBUILDABLE): party.ts gives an unbuildable release set ("destination amount is zero")
// its own PartyError('unbuildable') and ReleasePhase ('unbuildable'), distinct from
// attempts-exhausted (PartyError('bad-outcome', '...used up') / phase 'exhausted').
// No regtest: a fake engine, a saved state past setup, and frames sealed by real trade identities.
import { ROLES, type Role } from '@x2f/core';
import { generateIdentity, seal, type Identity, type Participants } from '@x2f/protocol';
import { describe, expect, it } from 'vitest';
import {
  EscrowError,
  PartyError,
  releaseTag,
  runParty,
  type EscrowEngine,
  type EscrowSession,
  type Outcome,
  type PartyState,
} from '../src/index.js';
import { memoryStore } from './harness.js';

const TRADE = 'T-UNBUILDABLE';
const AMOUNT = 20_000_000_000n;
const FEE = 200_000_000n;
const RELEASE: Outcome = {
  kind: 'release',
  to: [
    { address: 'BUYER-ADDR', amountAtomic: AMOUNT - FEE, bearsNetworkFee: true },
    { address: 'FEE-ADDR', amountAtomic: FEE, bearsNetworkFee: true },
  ],
  builder: 'seller',
  cosigner: 'buyer',
};
const REFUND: Outcome = {
  kind: 'release',
  to: [{ address: 'SELLER-ADDR', amountAtomic: AMOUNT }],
  builder: 'seller',
  cosigner: 'buyer',
};

function feed() {
  const queue: unknown[] = [];
  const waiters: Array<(v: unknown) => void> = [];
  return {
    transport: {
      send: () => {},
      next: () => new Promise<unknown>((resolve) => (queue.length > 0 ? resolve(queue.shift()) : waiters.push(resolve))),
      onReconnect: () => {},
      close: () => {},
    },
    push(f: unknown) {
      const w = waiters.shift();
      if (w) w(f);
      else queue.push(f);
    },
  };
}

function baseSavedState(ids: Record<Role, Identity>): PartyState {
  void ids;
  return {
    v: 1,
    session: { v: 1, keys: 'k', cache: 'c' },
    guard: { trade: TRADE, seen: {} },
    seq: 0,
    step: 'msig.addr:0',
    address: 'ESCROW',
    sent: { 'msig.ready:0': { address: 'ESCROW' } },
    received: {
      'msig.ready:0': {
        buyer: { payload: { address: 'ESCROW' }, digest: 'd-buyer' },
        mod: { payload: { address: 'ESCROW' }, digest: 'd-mod' },
      },
    },
    release: null,
  };
}

function makeFakeSession(buildRelease: EscrowSession['buildRelease']): EscrowSession {
  return {
    prepare: async () => 'prepare-hex',
    save: async () => ({ v: 1 as const, keys: 'k', cache: 'c' }),
    sync: async () => ({ balance: AMOUNT, unlocked: AMOUNT }),
    incoming: async () => [],
    exportState: async () => 'seller-export-hex',
    importState: async () => {},
    buildRelease,
    spentBy: async () => true,
    txSeen: async () => true,
    close: async () => {},
  } as unknown as EscrowSession;
}

describe('party.ts UNBUILDABLE vs attempts-exhausted', () => {
  it('rejects with PartyError(unbuildable), saves phase=unbuildable, rejects again on resume, and keeps the party alive for a refund', async () => {
    const ids = Object.fromEntries(await Promise.all(ROLES.map(async (r) => [r, await generateIdentity()] as const))) as Record<Role, Identity>;
    const participants = Object.fromEntries(ROLES.map((r) => [r, { signPublic: ids[r].signPublic, boxPublic: ids[r].boxPublic }])) as Participants;
    const store = memoryStore();
    store.set(baseSavedState(ids));

    let buildCalls = 0;
    const session = makeFakeSession(async (to) => {
      buildCalls += 1;
      if (to.length === 2) {
        throw new EscrowError('build-failed', 'could not build: destination amount is zero');
      }
      return { txSet: 'refund-txset', payouts: to, txKey: 'aa'.repeat(32), feeAtomic: 1_000_000n };
    });
    const engine: EscrowEngine = { create: async () => session, resume: async () => session };
    const f = feed();
    const ignored: string[] = [];
    const seller = runParty({
      role: 'seller',
      trade: TRADE,
      me: ids.seller,
      participants,
      transport: f.transport,
      engine,
      daemonUri: 'http://node.test',
      password: 'pw',
      store,
      resendMs: 60_000,
      onIgnored: (r) => ignored.push(r),
    });

    const releaseP = seller.settle(RELEASE).then(() => null, (e: unknown) => e);
    const tag = releaseTag(RELEASE);
    await expect.poll(() => store.current()?.release?.phase).toBe('export');
    let seq = 1;
    f.push(
      await seal({
        trade: TRADE,
        from: 'buyer',
        seq: seq++,
        type: 'state.export',
        payload: { key: `state.export:${tag}.1`, hex: 'buyer-export-1' },
        to: ['seller'],
        me: ids.buyer,
        participants,
      }),
    );

    const err = await releaseP;
    expect(err).toBeInstanceOf(PartyError);
    expect((err as PartyError).code).toBe('unbuildable');
    expect((err as PartyError).message).toMatch(/destination amount is zero/);
    expect((err as PartyError).message).not.toMatch(/used up/);
    expect(ignored).toContain('release-unbuildable');
    expect(ignored.filter((r) => r.startsWith('build-'))).toEqual([]);
    expect(buildCalls).toBe(1);
    expect(store.current()?.release).toMatchObject({ phase: 'unbuildable', attempt: 1, committed: false });
    await seller.stop();

    // Resuming from saved state and settling the same unbuildable outcome rejects immediately without rebuilding.
    const f2 = feed();
    const resumed = runParty({
      role: 'seller',
      trade: TRADE,
      me: ids.seller,
      participants,
      transport: f2.transport,
      engine,
      daemonUri: 'http://node.test',
      password: 'pw',
      store,
      resendMs: 60_000,
    });
    const again = await resumed.settle(RELEASE).then(() => null, (e: unknown) => e);
    expect(again).toBeInstanceOf(PartyError);
    expect((again as PartyError).code).toBe('unbuildable');
    expect(buildCalls).toBe(1);

    // Still alive: switching to the one-output refund builds and completes.
    const refundP = resumed.settle(REFUND);
    const refundTag = releaseTag(REFUND);
    await expect.poll(() => store.current()?.release?.phase).toBe('export');
    f2.push(
      await seal({
        trade: TRADE,
        from: 'buyer',
        seq: seq++,
        type: 'state.export',
        payload: { key: `state.export:${refundTag}.1`, hex: 'buyer-refund-export' },
        to: ['seller'],
        me: ids.buyer,
        participants,
      }),
    );
    await expect.poll(() => store.current()?.release?.phase).toBe('built');
    f2.push(
      await seal({
        trade: TRADE,
        from: 'buyer',
        seq: seq++,
        type: 'release.done',
        payload: { key: `release.done:${refundTag}.0`, txHash: '11'.repeat(32) },
        to: ['seller'],
        me: ids.buyer,
        participants,
      }),
    );
    expect(await refundP).toBeNull();
    expect(store.current()?.release).toMatchObject({ phase: 'done' });
    await resumed.stop();
  });

  it('genuine retryable build failures still exhaust attempts with bad-outcome / used up', async () => {
    const ids = Object.fromEntries(await Promise.all(ROLES.map(async (r) => [r, await generateIdentity()] as const))) as Record<Role, Identity>;
    const participants = Object.fromEntries(ROLES.map((r) => [r, { signPublic: ids[r].signPublic, boxPublic: ids[r].boxPublic }])) as Participants;
    const store = memoryStore();
    store.set(baseSavedState(ids));

    const f = feed();
    const tag = releaseTag(RELEASE);
    const pushExport = async (attempt: number) => {
      f.push(
        await seal({
          trade: TRADE,
          from: 'buyer',
          seq: attempt,
          type: 'state.export',
          payload: { key: `state.export:${tag}.${attempt}`, hex: `buyer-export-${attempt}` },
          to: ['seller'],
          me: ids.buyer,
          participants,
        }),
      );
    };

    let attempt = 1;
    const session = makeFakeSession(async () => {
      attempt += 1;
      if (attempt <= 20) void pushExport(attempt);
      throw new EscrowError('not-ready', 'outputs not yet imported');
    });
    const engine: EscrowEngine = { create: async () => session, resume: async () => session };
    const seller = runParty({
      role: 'seller',
      trade: TRADE,
      me: ids.seller,
      participants,
      transport: f.transport,
      engine,
      daemonUri: 'http://node.test',
      password: 'pw',
      store,
      resendMs: 10,
    });

    const releaseP = seller.settle(RELEASE).then(() => null, (e: unknown) => e);
    await pushExport(1);

    const err = await releaseP;
    expect(err).toBeInstanceOf(PartyError);
    expect((err as PartyError).code).toBe('bad-outcome');
    expect((err as PartyError).message).toMatch(/used up/);
    expect(store.current()?.release).toMatchObject({ phase: 'exhausted' });
    await seller.stop();
  });
});

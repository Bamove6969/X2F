// Plan 3 Task 9: the moderation watcher's reports on the internal listener (setup-done, chain,
// settled, late-funds) and the watch list it reads trade states from.
import { createHash, randomBytes } from 'node:crypto';
import { newTradeCode } from '@x2f/core';
import { INTERNAL_AT_HEADER, INTERNAL_SIG_HEADER, internalSignedBytes, signRulingStatement, signSettledStatement, type RulingStatement, type SettledStatement, type Trade } from '@x2f/trade';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import sodium from 'libsodium-wrappers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Deps } from '../src/app.js';
import { buildInternalListener } from '../src/internal/routes.js';
import { loadDispute, startDispute } from '../src/disputes/store.js';
import { runDisputeTimers } from '../src/disputes/timers.js';
import { applyEvent, loadTrade } from '../src/trades/store.js';
import { appealDirect, publishRuling } from './helpers/disputes.js';
import { seedAccount } from './helpers/accounts.js';
import { testApp } from './helpers/app.js';
import { insertSession, SESSION_COOKIE } from './helpers/staffApp.js';
import { driveTo, fakeAddress, seedTrade } from './helpers/trades.js';

let app: FastifyInstance;
let deps: Deps;
let internal: FastifyInstance;
let modSecret: Uint8Array;
let reqSeq = 0;
let n = 0;
const published: Array<{ code: string; type: string }> = [];
const NOW = new Date('2026-10-28T12:00:00Z');

const sha256Hex = (s: string): string => createHash('sha256').update(s).digest('hex');

async function signed(method: 'GET' | 'POST', path: string, body?: unknown): Promise<LightMyRequestResponse> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const at = NOW.getTime() + ++reqSeq;
  const sig = sodium.crypto_sign_detached(internalSignedBytes({ method, path, at, bodyHash: sha256Hex(payload ?? '') }), modSecret);
  const headers: Record<string, string> = {
    [INTERNAL_AT_HEADER]: String(at),
    [INTERNAL_SIG_HEADER]: sodium.to_base64(sig, sodium.base64_variants.ORIGINAL),
  };
  if (payload !== undefined) headers['content-type'] = 'application/json';
  return internal.inject({ method, url: path, headers, ...(payload === undefined ? {} : { payload }) });
}

const report = (body: unknown) => signed('POST', '/internal/v1/reports', body);

/** A seeded trade; `attested` also stores an attestation row (as Task 8's report would). */
async function trade(attested = true): Promise<Trade> {
  const sellerId = await seedAccount(deps, { loginName: `wr${String(++n).padStart(4, '0')}s` });
  const buyerId = await seedAccount(deps, { loginName: `wr${String(n).padStart(4, '0')}b` });
  const { trade: t } = await seedTrade(deps, { sellerId, buyerId, poster: 'seller' });
  if (attested) {
    await deps.db.query(`insert into trade_attestations (code, attestation, sig, created_at) values ($1, '{}'::jsonb, 'x', now())`, [t.code]);
  }
  return t;
}

beforeAll(async () => {
  await sodium.ready;
  ({ app, deps } = await testApp());
  const kp = sodium.crypto_sign_keypair();
  modSecret = kp.privateKey;
  internal = await buildInternalListener({
    db: deps.db,
    modSigningPublic: sodium.to_hex(kp.publicKey),
    now: () => NOW.getTime(),
    clock: () => NOW,
    publish: (t, e) => {
      published.push({ code: t.code, type: e.type });
    },
  });
});

afterAll(async () => {
  await internal.close();
  await app.close();
});

describe('GET /internal/v1/watch', () => {
  it('lists every attested trade that is open or closed within the last 31 days, with its state', async () => {
    const open = await trade();
    const unattested = await trade(false);
    const old = await trade();
    await deps.db.query(`update trades set state = 'cancelled', closed_at = $2 where code = $1`, [old.code, new Date(NOW.getTime() - 32 * 86_400_000)]);
    const recent = await trade();
    await deps.db.query(`update trades set state = 'cancelled', closed_at = $2 where code = $1`, [recent.code, new Date(NOW.getTime() - 2 * 86_400_000)]);
    const res = await signed('GET', '/internal/v1/watch');
    expect(res.statusCode).toBe(200);
    const trades = (res.json() as { trades: Array<{ trade: string; state: string }> }).trades;
    expect(trades).toContainEqual({ trade: open.code, chat: null, state: 'setup', settleKind: null, paused: false, closed: false });
    expect(trades).toContainEqual({ trade: recent.code, chat: null, state: 'cancelled', settleKind: null, paused: false, closed: true });
    expect(trades.map((t) => t.trade)).not.toContain(unattested.code);
    expect(trades.map((t) => t.trade)).not.toContain(old.code);
  });

  it("shows the seller's cancel as settling/auto-refund, with no final-alert fields (owner 8 Nov; Task 10)", async () => {
    const t = await trade();
    await driveTo(deps, t, 'secured');
    // An old row's retired final-alert columns are never shown.
    await deps.db.query(
      `update trades set state = 'settling', settling = 'auto-refund', settle_from = 'secured', final_alert_at = $2, final_alert_seen_at = $2, final_alert_delivered = true where code = $1`,
      [t.code, NOW],
    );
    const item = async () =>
      ((await signed('GET', '/internal/v1/watch')).json() as { trades: Array<Record<string, unknown>> }).trades.find((x) => x.trade === t.code);
    expect(await item()).toEqual({ trade: t.code, chat: null, state: 'settling', settleKind: 'auto-refund', paused: false, closed: false });
  });

  it('names the kind a sweep would settle (settleKindFor) and whether the trade is paused (review I1, M3)', async () => {
    const settling = await trade();
    await deps.db.query(`update trades set state = 'settling', settling = 'release', settle_from = 'paid', paused_at = $2 where code = $1`, [settling.code, NOW]);
    const lapsed = await trade();
    await deps.db.query(`update trades set state = 'lapsed' where code = $1`, [lapsed.code]);
    const res = await signed('GET', '/internal/v1/watch');
    const trades = (res.json() as { trades: unknown[] }).trades;
    expect(trades).toContainEqual({ trade: settling.code, chat: null, state: 'settling', settleKind: 'release', paused: true, closed: false });
    expect(trades).toContainEqual({ trade: lapsed.code, chat: null, state: 'lapsed', settleKind: 'lapse-refund', paused: false, closed: false });
  });

  it('finding F1: says whether the trade record is closed, so a lapse with no coin reads closed and one with coins open', async () => {
    const lapseAt = (f: Trade) => ({ db: deps.db, clock: () => new Date(f.fundBy!.getTime() + 60_000) });
    // Funding past fundBy with nothing received: the machine lapses it with closedAt set.
    const coinless = await trade();
    const f1 = await driveTo(deps, coinless, 'funding');
    const l1 = await applyEvent(lapseAt(f1), coinless.code, { type: 'tick' }, 'system');
    expect(l1.state).toBe('lapsed');
    expect(l1.closedAt).not.toBeNull();
    // Part of the funds received: lapsed, its lapse refund still to settle, the record open.
    const funded = await trade();
    const f2 = await driveTo(deps, funded, 'funding');
    await applyEvent(deps, funded.code, { type: 'chain', receivedAtomic: 1_000_000n, unlockedAtomic: 0n, confirmations: 0 }, 'system');
    const l2 = await applyEvent(lapseAt(f2), funded.code, { type: 'tick' }, 'system');
    expect(l2.state).toBe('lapsed');
    expect(l2.closedAt).toBeNull();
    const open = await trade();
    const trades = ((await signed('GET', '/internal/v1/watch')).json() as { trades: Array<Record<string, unknown>> }).trades;
    const item = (code: string) => trades.find((x) => x.trade === code);
    expect(item(coinless.code)).toMatchObject({ state: 'lapsed', settleKind: 'lapse-refund', closed: true });
    expect(item(funded.code)).toMatchObject({ state: 'lapsed', settleKind: 'lapse-refund', closed: false });
    expect(item(open.code)).toMatchObject({ state: 'setup', closed: false });
    for (const t of trades) expect(typeof t.closed).toBe('boolean');
  });

  it('an open trade shows paused as soon as site maintenance is on, before the timer loop pauses it (owner rule g62)', async () => {
    const open = await trade();
    const closed = await trade();
    await deps.db.query(`update trades set state = 'cancelled', closed_at = $2 where code = $1`, [closed.code, new Date(NOW.getTime() - 86_400_000)]);
    const item = async (code: string) =>
      ((await signed('GET', '/internal/v1/watch')).json() as { trades: Array<Record<string, unknown>> }).trades.find((x) => x.trade === code);
    expect((await item(open.code))?.paused).toBe(false);
    await deps.db.query("update site_flags set maintenance_since = $1, maintenance_kind = 'unplanned'", [NOW]);
    try {
      expect((await item(open.code))?.paused).toBe(true);
      // a closed trade has no timer to stop (and the timer loop never pauses it)
      expect((await item(closed.code))?.paused).toBe(false);
    } finally {
      await deps.db.query('update site_flags set maintenance_since = null, maintenance_kind = null');
    }
    expect((await item(open.code))?.paused).toBe(false);
  });

  it('names the chat linked to each trade, or null (chat shred review I1)', async () => {
    const linked = await trade();
    const alone = await trade();
    const chat = newTradeCode();
    await deps.db.query(
      'insert into chats (code, offer_id, buyer_account_id, seller_account_id, trade_code, created_at) values ($1, $2, $3, $4, $5, $6)',
      [chat, linked.offerId, linked.buyerId, linked.sellerId, linked.code, NOW],
    );
    const trades = ((await signed('GET', '/internal/v1/watch')).json() as { trades: Array<{ trade: string; chat: string | null }> }).trades;
    expect(trades.find((x) => x.trade === linked.code)?.chat).toBe(chat);
    expect(trades.find((x) => x.trade === alone.code)?.chat).toBeNull();
  });

  it('lead review 8 Nov C2: a trade with an open held_trades row shows paused (G7: the moderator decides), its release shows it again', async () => {
    const t = await trade();
    const { rows } = await deps.db.query<{ seller_account_id: string }>('select seller_account_id from trades where code = $1', [t.code]);
    const item = async () =>
      ((await signed('GET', '/internal/v1/watch')).json() as { trades: Array<Record<string, unknown>> }).trades.find((x) => x.trade === t.code);
    expect((await item())?.paused).toBe(false);
    await deps.db.query(`insert into held_trades (code, account_id, action, held_at) values ($1, $2, 'pause', $3)`, [t.code, rows[0]!.seller_account_id, NOW]);
    expect((await item())?.paused).toBe(true);
    await deps.db.query('update held_trades set released_at = $2 where code = $1', [t.code, NOW]);
    expect((await item())?.paused).toBe(false);
  });

  it('refuses an unsigned request', async () => {
    const res = await internal.inject({ method: 'GET', url: '/internal/v1/watch' });
    expect(res.statusCode).toBe(401);
  });
});

describe('POST /internal/v1/reports: watcher reports', () => {
  it('setup-done moves an attested trade to funding with the escrow address, and publishes it', async () => {
    const t = await trade();
    const escrowAddress = fakeAddress();
    const res = await report({ kind: 'setup-done', trade: t.code, escrowAddress });
    expect(res.statusCode).toBe(201);
    const after = await loadTrade(deps.db, t.code);
    expect(after).toMatchObject({ state: 'funding', escrowAddress });
    expect(published).toContainEqual({ code: t.code, type: 'setup-done' });
    // Repeating it is refused by the state machine (safe to repeat).
    const again = await report({ kind: 'setup-done', trade: t.code, escrowAddress });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({ error: 'wrong-state' });
  });

  it('refuses any report for a trade that has no attestation (409 not-attested) and an unknown trade (404)', async () => {
    const t = await trade(false);
    const res = await report({ kind: 'setup-done', trade: t.code, escrowAddress: fakeAddress() });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'not-attested' });
    expect((await loadTrade(deps.db, t.code))!.state).toBe('setup');
    const unknown = await report({ kind: 'late-funds', trade: 'ABCD2345EFGH6789' });
    expect([404, 409]).toContain(unknown.statusCode);
  });

  it('chain takes bigints as decimal strings and moves funding to securing', async () => {
    const t = await trade();
    await applyEvent(deps, t.code, { type: 'setup-done', escrowAddress: fakeAddress() }, 'system');
    const res = await report({ kind: 'chain', trade: t.code, receivedAtomic: t.sellerFundsAtomic.toString(), unlockedAtomic: '0', confirmations: 1 });
    expect(res.statusCode).toBe(201);
    expect(await loadTrade(deps.db, t.code)).toMatchObject({ state: 'securing', receivedAtomic: t.sellerFundsAtomic, confirmations: 1 });
  });

  it('refuses malformed reports with 400 and changes nothing', async () => {
    const t = await trade();
    await applyEvent(deps, t.code, { type: 'setup-done', escrowAddress: fakeAddress() }, 'system');
    const bad: unknown[] = [
      { kind: 'chain', trade: t.code, receivedAtomic: 5, unlockedAtomic: '0', confirmations: 1 },
      { kind: 'chain', trade: t.code, receivedAtomic: '05', unlockedAtomic: '0', confirmations: 1 },
      { kind: 'chain', trade: t.code, receivedAtomic: '5', unlockedAtomic: '6', confirmations: 1 },
      { kind: 'chain', trade: t.code, receivedAtomic: '5', unlockedAtomic: '0', confirmations: -1 },
      { kind: 'chain', trade: t.code, receivedAtomic: '5', unlockedAtomic: '0', confirmations: 1, extra: 1 },
      { kind: 'settled', trade: t.code, txHash: 'nothex', settleKind: 'release' },
      // Security review 7 Nov, finding 3: the watcher names the kind it counted the sweep for.
      { kind: 'settled', trade: t.code, txHash: 'a'.repeat(64) },
      { kind: 'settled', trade: t.code, txHash: 'a'.repeat(64), settleKind: 'nope' },
      // The sweep's network fee (owner 16 Nov books) is a strict decimal string when sent.
      { kind: 'settled', trade: t.code, txHash: 'a'.repeat(64), settleKind: 'release', networkFeeAtomic: 30720000 },
      { kind: 'settled', trade: t.code, txHash: 'a'.repeat(64), settleKind: 'release', networkFeeAtomic: '030720000' },
      { kind: 'settled', trade: t.code, txHash: 'a'.repeat(64), settleKind: 'release', networkFeeAtomic: '-1' },
      { kind: 'settled', trade: t.code, txHash: 'a'.repeat(64), settleKind: 'release', networkFeeAtomic: null },
      { kind: 'setup-done', trade: t.code, escrowAddress: '' },
      { kind: 'late-funds', trade: t.code, kindOf: 'x' },
      { kind: 'spend-unshown', trade: t.code, txHash: 'a'.repeat(64) },
      { kind: 'release-claimed', trade: t.code, from: 'buyer' },
      { kind: 'nope', trade: t.code },
    ];
    for (const b of bad) {
      const res = await report(b);
      expect(res.statusCode, JSON.stringify(b)).toBe(400);
    }
    expect((await loadTrade(deps.db, t.code))!.state).toBe('funding');
  });

  it('settled takes the kind from the trade (settling: release) and records the tx', async () => {
    const t = await trade();
    await driveTo(deps, t, 'settling');
    const txHash = randomBytes(32).toString('hex');
    const res = await report({ kind: 'settled', trade: t.code, txHash, settleKind: 'release' });
    expect(res.statusCode).toBe(201);
    expect(await loadTrade(deps.db, t.code)).toMatchObject({ state: 'released', txHash });
  });

  it('settled with the sweep\'s network fee books X2F\'s share of it with the trade\'s 1% (owner 16 Nov)', async () => {
    const t = await trade();
    await driveTo(deps, t, 'settling');
    const txHash = randomBytes(32).toString('hex');
    const res = await report({ kind: 'settled', trade: t.code, txHash, settleKind: 'release', networkFeeAtomic: '30720001' });
    expect(res.statusCode).toBe(201);
    expect(await loadTrade(deps.db, t.code)).toMatchObject({ state: 'released', txHash });
    const { rows } = await deps.db.query<{ network_fee_atomic: string | null }>("select network_fee_atomic::text from revenue_booked where trade_code = $1 and kind = 'fee'", [t.code]);
    expect(rows).toEqual([{ network_fee_atomic: '20480000' }]);
  });

  it('review item 5 (27 Nov 2026): a release whose signed terms pay lien recoveries books X2F\'s share among the creditor outputs too', async () => {
    const t = await trade();
    await driveTo(deps, t, 'settling');
    // The signed terms carry both recoveries (only their presence counts here).
    await deps.db.query(
      `update trade_attestations set attestation = $2::jsonb where code = $1`,
      [t.code, JSON.stringify({ terms: { lienRecovery: { address: 'a', amountAtomic: '10000000000' }, sellerLienRecovery: { address: 'b', amountAtomic: '10000000000' } } })],
    );
    const txHash = randomBytes(32).toString('hex');
    const res = await report({ kind: 'settled', trade: t.code, txHash, settleKind: 'release', networkFeeAtomic: '30720001' });
    expect(res.statusCode).toBe(201);
    const { rows } = await deps.db.query<{ network_fee_atomic: string | null }>("select network_fee_atomic::text from revenue_booked where trade_code = $1 and kind = 'fee'", [t.code]);
    // Five bearers (buyer, fee wallet, payroll, two creditors): X2F's two shares of 30720001.
    expect(rows).toEqual([{ network_fee_atomic: '12288000' }]);
  });

  it('settled with a network fee over the 0.01 XMR bound books X2F\'s share of the bound only (review M2, 16 Nov)', async () => {
    const t = await trade();
    await driveTo(deps, t, 'settling');
    const txHash = randomBytes(32).toString('hex');
    const res = await report({ kind: 'settled', trade: t.code, txHash, settleKind: 'release', networkFeeAtomic: '500000000000' });
    expect(res.statusCode).toBe(201);
    expect(await loadTrade(deps.db, t.code)).toMatchObject({ state: 'released', txHash });
    const { rows } = await deps.db.query<{ network_fee_atomic: string | null }>("select network_fee_atomic::text from revenue_booked where trade_code = $1 and kind = 'fee'", [t.code]);
    expect(rows).toEqual([{ network_fee_atomic: '6666666666' }]);
  });

  it('settled naming another kind than the trade\'s is refused 409 settle-kind-changed (security review 7 Nov, finding 3)', async () => {
    const t = await trade();
    await driveTo(deps, t, 'settling');
    const res = await report({ kind: 'settled', trade: t.code, txHash: randomBytes(32).toString('hex'), settleKind: 'buyer-cancel' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'settle-kind-changed' });
    expect((await loadTrade(deps.db, t.code))!.state).toBe('settling');
  });

  it('a kind that changes while the report waits for the trade\'s lock is refused inside the transaction (finding 3)', async () => {
    const t = await trade();
    await driveTo(deps, t, 'settling');
    const c = await deps.db.connect();
    try {
      await c.query('begin');
      await c.query('select 1 from trades where code = $1 for update', [t.code]);
      const pending = report({ kind: 'settled', trade: t.code, txHash: randomBytes(32).toString('hex'), settleKind: 'release' });
      // The report passed the check before the lock and now waits for the row.
      await expect.poll(async () => (await deps.db.query(`select count(*)::int as n from pg_locks where not granted and locktype in ('transactionid', 'tuple')`)).rows[0].n).toBeGreaterThan(0);
      // Meanwhile the signing window reverted and the buyer cancelled: the trade now settles as buyer-cancel.
      await c.query(`update trades set settling = 'buyer-cancel' where code = $1`, [t.code]);
      await c.query('commit');
      const res = await pending;
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: 'settle-kind-changed' });
    } finally {
      c.release();
    }
    expect(await loadTrade(deps.db, t.code)).toMatchObject({ state: 'settling', settling: 'buyer-cancel', txHash: null });
  });

  it('settled with no kind named (null) is refused 409 settle-kind-unknown (the watcher retries)', async () => {
    const t = await trade();
    await driveTo(deps, t, 'settling');
    const res = await report({ kind: 'settled', trade: t.code, txHash: randomBytes(32).toString('hex'), settleKind: null });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'settle-kind-unknown' });
  });

  it("a buyer's dispute on the seller's cancel: the refund that lands anyway is recorded and the dispute becomes after-refund (review I1, 8 Nov)", async () => {
    const t = await trade();
    const secured = await driveTo(deps, t, 'secured');
    const later = (ms: number) => ({ db: deps.db, clock: () => new Date(secured.payBy!.getTime() + ms) });
    await applyEvent(later(60_000), t.code, { type: 'request-refund' }, 'seller');
    // The buyer disputes at once (p9-2), as the dispute route does: the trade and the row together.
    await applyEvent(later(90_000), t.code, { type: 'open-dispute' }, 'buyer', async (client, prev, _next, now) => {
      await startDispute(client, prev, { openedBy: 'buyer', reason: 'paid', note: '', afterRefund: prev.state === 'refunded', now, prices: null });
    });
    expect(await loadDispute(deps.db, t.code)).toMatchObject({ afterRefund: false });
    // The moderator had already handed the refund out: it lands, and the watcher reports it.
    const watch = await signed('GET', '/internal/v1/watch');
    expect((watch.json() as { trades: { trade: string; settleKind: string | null }[] }).trades.find((x) => x.trade === t.code)?.settleKind).toBe('auto-refund');
    const txHash = randomBytes(32).toString('hex');
    const res = await report({ kind: 'settled', trade: t.code, txHash, settleKind: 'auto-refund' });
    expect(res.statusCode).toBe(201);
    expect(await loadTrade(deps.db, t.code)).toMatchObject({ state: 'disputed', settling: 'auto-refund', txHash, closedAt: null, dispute: { by: 'buyer' } });
    const d = await loadDispute(deps.db, t.code);
    expect(d).toMatchObject({ afterRefund: true, status: 'open' });
    // The after-refund remedy is now on offer: the seller is asked to send the XMR as agreed.
    expect((await publishRuling(deps, t.code, { outcome: 'seller-sends-xmr' })).ruling?.outcome).toBe('seller-sends-xmr');
    // The same report again is a no-op the watcher counts as done; the dispute stays as it is.
    expect((await report({ kind: 'settled', trade: t.code, txHash, settleKind: 'auto-refund' })).statusCode).toBe(201);
    expect(await loadTrade(deps.db, t.code)).toMatchObject({ state: 'disputed', txHash, closedAt: null });
  });

  it("a refund held back until an escrow ruling is published: the case goes to staff, never closes with nothing owed (re-verify 43fbbb2f, R-I1)", async () => {
    const owner = (await deps.db.query<{ id: string }>("select id from accounts where kind = 'owner' and disabled_at is null")).rows[0]?.id
      ?? (await seedAccount(deps, { loginName: 'wrowner1', kind: 'owner' }));
    const t = await trade();
    const secured = await driveTo(deps, t, 'secured');
    const later = (ms: number) => ({ db: deps.db, clock: () => new Date(secured.payBy!.getTime() + ms) });
    await applyEvent(later(60_000), t.code, { type: 'request-refund' }, 'seller');
    await applyEvent(later(90_000), t.code, { type: 'open-dispute' }, 'buyer', async (client, prev, _next, now) => {
      await startDispute(client, prev, { openedBy: 'buyer', reason: 'paid', note: '', afterRefund: prev.state === 'refunded', now, prices: null });
    });
    // The seller's device stalls the refund build; the moderator rules from the escrow first.
    const ruled = await publishRuling(deps, t.code, { outcome: 'release-to-buyer' });
    expect(ruled).toMatchObject({ status: 'published', afterRefund: false });
    // Then the seller sends the set: the refund lands and the watcher reports it.
    const txHash = randomBytes(32).toString('hex');
    const res = await report({ kind: 'settled', trade: t.code, txHash, settleKind: 'auto-refund' });
    expect(res.statusCode).toBe(201);
    expect(await loadTrade(deps.db, t.code)).toMatchObject({ state: 'disputed', settling: 'auto-refund', txHash, closedAt: null });
    // The ruling is not quietly turned into an after-refund one...
    expect(await loadDispute(deps.db, t.code)).toMatchObject({ afterRefund: false, status: 'published' });
    // ...the case is raised for staff to re-rule (the seller sends the XMR): logged and the owner alerted.
    const logged = await deps.db.query<{ detail: string }>(
      `select detail from activity_log where trade_code = $1 and action = 'dispute.refund-after-ruling'`,
      [t.code],
    );
    expect(logged.rows.map((r) => JSON.parse(r.detail))).toEqual([{ seq: ruled.seq, status: 'published' }]);
    const alerts = await deps.db.query<{ detail: Record<string, unknown> }>(
      `select detail from alerts where account_id = $1 and kind = 'dispute-refund-after-ruling'`,
      [owner],
    );
    expect(alerts.rows.map((r) => r.detail)).toEqual([{ trade: t.code, seq: ruled.seq }]);
    // The appeal window ends: the case is final and waits for a person, it does not close.
    const afterWindow = new Date(ruled.appealEndsAt!.getTime() + 1);
    await runDisputeTimers({ db: deps.db, clock: () => afterWindow });
    expect(await loadDispute(deps.db, t.code)).toMatchObject({ status: 'final', afterRefund: false });
    expect((await deps.db.query('select closed_at from disputes where code = $1', [t.code])).rows).toEqual([{ closed_at: null }]);
    // The same report again raises nothing new.
    expect((await report({ kind: 'settled', trade: t.code, txHash, settleKind: 'auto-refund' })).statusCode).toBe(201);
    expect((await deps.db.query(`select 1 from activity_log where trade_code = $1 and action = 'dispute.refund-after-ruling'`, [t.code])).rows).toHaveLength(1);
  });

  it("a dispute on any other settlement is not touched by a refund that lands (only the seller's cancel)", async () => {
    // A release whose spend the moderator never saw: escalated from settling, `settling` stays 'release'.
    const t = await trade();
    await driveTo(deps, t, 'settling');
    expect((await report({ kind: 'spend-unshown', trade: t.code })).statusCode).toBe(201);
    expect(await loadTrade(deps.db, t.code)).toMatchObject({ state: 'disputed', settling: 'release' });
    for (const settleKind of ['auto-refund', 'release'] as const) {
      const res = await report({ kind: 'settled', trade: t.code, txHash: randomBytes(32).toString('hex'), settleKind });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: 'settle-kind-unknown' });
    }
    expect(await loadTrade(deps.db, t.code)).toMatchObject({ state: 'disputed', settling: 'release', txHash: null });
    expect(await loadDispute(deps.db, t.code)).toMatchObject({ afterRefund: false });
  });

  it('settled where the trade alone does not name the kind is refused 409 settle-kind-unknown (the watcher retries)', async () => {
    const t = await trade();
    await driveTo(deps, t, 'secured');
    const res = await report({ kind: 'settled', trade: t.code, txHash: randomBytes(32).toString('hex'), settleKind: 'release' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'settle-kind-unknown' });
    expect((await loadTrade(deps.db, t.code))!.state).toBe('secured');
  });

  it('late-funds after the close escalates the trade to disputed', async () => {
    const t = await trade();
    await driveTo(deps, t, 'released');
    const res = await report({ kind: 'late-funds', trade: t.code });
    expect(res.statusCode).toBe(201);
    expect(await loadTrade(deps.db, t.code)).toMatchObject({ state: 'disputed', closedAt: null });
  });

  it('spend-unshown escalates a settling trade to disputed (Task 9 I/O fallback); outside settling it is wrong-state', async () => {
    const t = await trade();
    await driveTo(deps, t, 'settling');
    const res = await report({ kind: 'spend-unshown', trade: t.code });
    expect(res.statusCode).toBe(201);
    expect(await loadTrade(deps.db, t.code)).toMatchObject({ state: 'disputed', dispute: { by: 'system' }, closedAt: null });
    // repeated: the trade is disputed now, refused wrong-state (the watcher counts that as done)
    const again = await report({ kind: 'spend-unshown', trade: t.code });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({ error: 'wrong-state' });
    const u = await trade();
    await driveTo(deps, u, 'secured');
    const refused = await report({ kind: 'spend-unshown', trade: u.code });
    expect(refused.statusCode).toBe(409);
    expect((await loadTrade(deps.db, u.code))!.state).toBe('secured');
  });

  it('release-claimed records the claim on a settling trade (Task 9 I/O, lead decision b); once; outside settling wrong-state', async () => {
    const t = await trade();
    await driveTo(deps, t, 'settling');
    const res = await report({ kind: 'release-claimed', trade: t.code });
    expect(res.statusCode).toBe(201);
    expect(await loadTrade(deps.db, t.code)).toMatchObject({ state: 'settling', releaseClaimedAt: NOW });
    const again = await report({ kind: 'release-claimed', trade: t.code });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({ error: 'wrong-state' });
    const u = await trade();
    await driveTo(deps, u, 'paid');
    const refused = await report({ kind: 'release-claimed', trade: u.code });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toEqual({ error: 'wrong-state' });
    expect(await loadTrade(deps.db, u.code)).toMatchObject({ state: 'paid', releaseClaimedAt: null });
    const v = await trade(false);
    expect((await report({ kind: 'release-claimed', trade: v.code })).json()).toEqual({ error: 'not-attested' });
  });

  it("refund-unverified escalates the seller's cancel (settling/auto-refund, Task 10); elsewhere wrong-state", async () => {
    const t = await trade();
    await driveTo(deps, t, 'secured');
    await deps.db.query(`update trades set state = 'settling', settling = 'auto-refund', settle_from = 'secured' where code = $1`, [t.code]);
    const res = await report({ kind: 'refund-unverified', trade: t.code });
    expect(res.statusCode).toBe(201);
    expect(await loadTrade(deps.db, t.code)).toMatchObject({ state: 'disputed', dispute: { by: 'system' }, closedAt: null });
    expect((await report({ kind: 'refund-unverified', trade: t.code })).json()).toEqual({ error: 'wrong-state' });
    const u = await trade();
    await driveTo(deps, u, 'paid');
    expect((await report({ kind: 'refund-unverified', trade: u.code })).json()).toEqual({ error: 'wrong-state' });
    expect((await report({ kind: 'refund-unverified', trade: u.code, reason: 'x' })).statusCode).toBe(400);
  });

  it('the retired final-alert reports are refused (400): the moderator no longer sends them (owner 8 Nov)', async () => {
    const t = await trade();
    await driveTo(deps, t, 'secured');
    await deps.db.query(`update trades set state = 'settling', settling = 'auto-refund', settle_from = 'secured' where code = $1`, [t.code]);
    for (const kind of ['alert-unseen', 'alert-late']) expect((await report({ kind, trade: t.code })).statusCode).toBe(400);
    expect((await loadTrade(deps.db, t.code))!.state).toBe('settling');
  });
});

// Plan 4 Task 14, R-M2: the moderation process executed a round-1
// escrow ruling (mod-built, the winner co-signed) and its watcher reports the sweep with the ruling's
// own kind. The API applies it in one transaction: the trade released (dispute-buyer) or refunded
// (dispute-seller), the dispute's `executed` (it closes once final: the appeal window still runs,
// A1 dropped), `ruling.executed` in the log, the fee booked for a release only.
describe('a ruling\'s payout reported by the watcher (Plan 4 Task 14, R-M2)', () => {
  /** An attested trade disputed from settling (the system escalation opens the dispute row), with a round-1 ruling published. */
  async function ruled(outcome: 'release-to-buyer' | 'refund-to-seller' | 'seller-sends-xmr') {
    const t = await trade();
    await driveTo(deps, t, 'settling');
    expect((await report({ kind: 'spend-unshown', trade: t.code })).statusCode).toBe(201);
    // An after-refund ruling needs an after-refund dispute (the API marks one when a refund lands first).
    if (outcome === 'seller-sends-xmr') await deps.db.query('update disputes set after_refund = true where code = $1', [t.code]);
    const d = await publishRuling(deps, t.code, { outcome });
    return { t, d };
  }
  const executedLog = async (code: string) =>
    (await deps.db.query<{ detail: string }>(`select detail from activity_log where trade_code = $1 and action = 'ruling.executed' order by id`, [code])).rows.map((r) => JSON.parse(r.detail));
  const booked = async (code: string) => (await deps.db.query("select 1 from revenue_booked where trade_code = $1 and kind = 'fee'", [code])).rows.length;

  it('release to the buyer: the trade is released, the dispute executed (closed once final), ruling.executed logged, the fee booked', async () => {
    const { t, d } = await ruled('release-to-buyer');
    const txHash = randomBytes(32).toString('hex');
    const res = await report({ kind: 'settled', trade: t.code, txHash, settleKind: 'dispute-buyer' });
    expect([res.statusCode, res.json()]).toEqual([201, { ok: true }]);
    expect(await loadTrade(deps.db, t.code)).toMatchObject({ state: 'released', settling: null, txHash, closedAt: NOW });
    expect(await loadDispute(deps.db, t.code)).toMatchObject({ status: 'published', executedAt: NOW });
    expect(await executedLog(t.code)).toEqual([{ rulingId: d.ruling!.id, txHash }]);
    expect(await booked(t.code)).toBe(1);
    // The appeal window ends: the case is final and, the payout seen, closed.
    await runDisputeTimers({ db: deps.db, clock: () => new Date(d.appealEndsAt!.getTime() + 1) });
    expect(await loadDispute(deps.db, t.code)).toMatchObject({ status: 'closed' });
  });

  it('refund to the seller: the trade is refunded and no fee is booked (a full reversal, owner g63)', async () => {
    const { t, d } = await ruled('refund-to-seller');
    expect((await loadTrade(deps.db, t.code))!.settledStatementExpected).toBeUndefined();
    const txHash = randomBytes(32).toString('hex');
    expect((await report({ kind: 'settled', trade: t.code, txHash, settleKind: 'dispute-seller' })).statusCode).toBe(201);
    expect(await loadTrade(deps.db, t.code)).toMatchObject({ state: 'refunded', settling: null, txHash, closedAt: NOW });
    // Phase 2: a ruling's payout owes a settled statement too (the losing side's device needs it).
    expect((await loadTrade(deps.db, t.code))!.settledStatementExpected).toBe(true);
    expect(await loadDispute(deps.db, t.code)).toMatchObject({ executedAt: NOW });
    expect(await executedLog(t.code)).toEqual([{ rulingId: d.ruling!.id, txHash }]);
    expect(await booked(t.code)).toBe(0);
  });

  it('the same report again changes nothing; another tx for the paid-out escrow is refused', async () => {
    const { t } = await ruled('release-to-buyer');
    const txHash = randomBytes(32).toString('hex');
    expect((await report({ kind: 'settled', trade: t.code, txHash, settleKind: 'dispute-buyer' })).statusCode).toBe(201);
    const again = await report({ kind: 'settled', trade: t.code, txHash, settleKind: 'dispute-buyer' });
    expect(again.statusCode).toBe(201);
    expect((await executedLog(t.code))).toHaveLength(1);
    expect(await booked(t.code)).toBe(1);
    const other = await report({ kind: 'settled', trade: t.code, txHash: randomBytes(32).toString('hex'), settleKind: 'dispute-buyer' });
    expect([other.statusCode, other.json()]).toEqual([409, { error: 'wrong-state' }]);
    expect(await loadTrade(deps.db, t.code)).toMatchObject({ state: 'released', txHash });
  });

  // C1 / NF-1 (lead 18 Nov): a buyer ruling's payout has a fee output like a release (owner 16 Nov
  // books), so the watcher's networkFeeAtomic books X2F's share exactly as the release path does.
  const bookedFee = async (code: string) =>
    (await deps.db.query<{ network_fee_atomic: string | null }>("select network_fee_atomic::text from revenue_booked where trade_code = $1 and kind = 'fee'", [code])).rows;
  const ledgerFee = async (code: string): Promise<bigint> => {
    const { rows } = await deps.db.query<{ n: string }>(
      `select coalesce(sum(l.network_fee_atomic), 0)::text as n from revenue_ledger l, trades t
        where t.code = $1 and l.currency = t.locked_currency and l.kind = 'fee' and l.day = ($2::timestamptz at time zone 'UTC')::date`,
      [code, NOW],
    );
    return BigInt(rows[0]!.n);
  };

  it('release to the buyer with the sweep\'s network fee books X2F\'s share once; a replay books nothing more (C1 / NF-1)', async () => {
    const { t } = await ruled('release-to-buyer');
    const txHash = randomBytes(32).toString('hex');
    const before = await ledgerFee(t.code);
    const res = await report({ kind: 'settled', trade: t.code, txHash, settleKind: 'dispute-buyer', networkFeeAtomic: '30720001' });
    expect([res.statusCode, res.json()]).toEqual([201, { ok: true }]);
    expect(await loadTrade(deps.db, t.code)).toMatchObject({ state: 'released', txHash });
    expect(await bookedFee(t.code)).toEqual([{ network_fee_atomic: '20480000' }]);
    expect((await ledgerFee(t.code)) - before).toBe(20_480_000n);
    // The watcher retries until a pass is saved: the same report, even with another fee, books nothing more.
    for (const fee of ['30720001', '99000000']) {
      const again = await report({ kind: 'settled', trade: t.code, txHash, settleKind: 'dispute-buyer', networkFeeAtomic: fee });
      expect(again.statusCode).toBe(201);
    }
    expect(await bookedFee(t.code)).toEqual([{ network_fee_atomic: '20480000' }]);
    expect((await ledgerFee(t.code)) - before).toBe(20_480_000n);
    expect(await executedLog(t.code)).toHaveLength(1);
  });

  it('release to the buyer with a network fee over the 0.01 XMR bound books the share of the bound only (review M2, C1)', async () => {
    const { t } = await ruled('release-to-buyer');
    const res = await report({ kind: 'settled', trade: t.code, txHash: randomBytes(32).toString('hex'), settleKind: 'dispute-buyer', networkFeeAtomic: '500000000000' });
    expect(res.statusCode).toBe(201);
    expect(await bookedFee(t.code)).toEqual([{ network_fee_atomic: '6666666666' }]);
  });

  // Owner 26 Nov: both traders are alerted when a ruling is published: a side with an open stream
  // re-reads the trade, a side without one gets the phone push (it names no trade).
  it('a published ruling alerts both traders: the stream, else the phone push', async () => {
    const t = await trade();
    await driveTo(deps, t, 'settling');
    expect((await report({ kind: 'spend-unshown', trade: t.code })).statusCode).toBe(201);
    const row = (await deps.db.query<{ seller: string; buyer: string }>('select seller_account_id::text as seller, buyer_account_id::text as buyer from trades where code = $1', [t.code])).rows[0]!;
    const pushed: Array<[string, string]> = [];
    const streamed: string[] = [];
    // The seller has a stream open; the buyer has none.
    const events = { publish: (id: string) => (streamed.push(id), id === row.seller ? 1 : 0) };
    const push = { send: async (id: string, kind: 'trade') => (pushed.push([id, kind]), true) };
    await publishRuling({ db: deps.db, clock: deps.clock, events, push }, t.code, { outcome: 'release-to-buyer' });
    expect(new Set(streamed)).toEqual(new Set([row.seller, row.buyer]));
    expect(pushed).toEqual([[row.buyer, 'trade']]);
  });

  it('refund to the seller with a network fee books nothing (no fee output, owner g63; C1)', async () => {
    const { t } = await ruled('refund-to-seller');
    const before = await ledgerFee(t.code);
    const res = await report({ kind: 'settled', trade: t.code, txHash: randomBytes(32).toString('hex'), settleKind: 'dispute-seller', networkFeeAtomic: '30720001' });
    expect(res.statusCode).toBe(201);
    expect(await loadTrade(deps.db, t.code)).toMatchObject({ state: 'refunded' });
    expect(await bookedFee(t.code)).toEqual([]);
    expect((await ledgerFee(t.code)) - before).toBe(0n);
  });

  it('a ruling\'s report with a malformed network fee is refused 400 as a release\'s is, and nothing changes (C1)', async () => {
    const { t } = await ruled('release-to-buyer');
    for (const networkFeeAtomic of [30720000, '030720000', '-1', null, '1.5', '']) {
      const res = await report({ kind: 'settled', trade: t.code, txHash: randomBytes(32).toString('hex'), settleKind: 'dispute-buyer', networkFeeAtomic });
      expect(res.statusCode, String(networkFeeAtomic)).toBe(400);
    }
    expect(await loadTrade(deps.db, t.code)).toMatchObject({ state: 'disputed', txHash: null });
    expect(await bookedFee(t.code)).toEqual([]);
  });

  it('a kind that does not match the published ruling\'s payouts is refused, and nothing changes', async () => {
    const { t } = await ruled('release-to-buyer');
    const res = await report({ kind: 'settled', trade: t.code, txHash: randomBytes(32).toString('hex'), settleKind: 'dispute-seller' });
    expect([res.statusCode, res.json()]).toEqual([409, { error: 'settle-kind-changed' }]);
    expect(await loadTrade(deps.db, t.code)).toMatchObject({ state: 'disputed', txHash: null });
    expect(await loadDispute(deps.db, t.code)).toMatchObject({ executedAt: null });
    expect(await executedLog(t.code)).toEqual([]);
  });

  it('no escrow payout to record: no ruling yet, an after-refund ruling, or a trade not disputed (settle-kind-unknown)', async () => {
    const open = await trade();
    await driveTo(deps, open, 'settling');
    expect((await report({ kind: 'spend-unshown', trade: open.code })).statusCode).toBe(201);
    const afterRefund = await ruled('seller-sends-xmr');
    const settling = await trade();
    await driveTo(deps, settling, 'settling');
    for (const [code, kind] of [[open.code, 'dispute-buyer'], [afterRefund.t.code, 'dispute-buyer'], [settling.code, 'dispute-buyer']] as const) {
      const res = await report({ kind: 'settled', trade: code, txHash: randomBytes(32).toString('hex'), settleKind: kind });
      expect([res.statusCode, res.json()], code).toEqual([409, { error: 'settle-kind-unknown' }]);
    }
    expect(await loadTrade(deps.db, settling.code)).toMatchObject({ state: 'settling', txHash: null });
  });

  it('review I7: a payout reported for a dispute already closed is refused as dispute-closed and raised to the owner once, not a silent stall', async () => {
    const owner = (await deps.db.query<{ id: string }>("select id from accounts where kind = 'owner' and disabled_at is null")).rows[0]?.id
      ?? (await seedAccount(deps, { loginName: 'wrowner7', kind: 'owner' }));
    const { t, d } = await ruled('release-to-buyer');
    // A senior closed the case meanwhile (the coins moved anyway).
    await deps.db.query("update disputes set status = 'closed', closed_at = $2 where code = $1 and seq = $3", [t.code, NOW, d.seq]);
    const txHash = randomBytes(32).toString('hex');
    for (let i = 0; i < 2; i++) {
      const res = await report({ kind: 'settled', trade: t.code, txHash, settleKind: 'dispute-buyer' });
      expect([res.statusCode, res.json()]).toEqual([409, { error: 'dispute-closed' }]);
    }
    expect(await loadTrade(deps.db, t.code)).toMatchObject({ state: 'disputed', txHash: null });
    const alerts = await deps.db.query<{ detail: Record<string, unknown> }>(
      `select detail from alerts where account_id = $1 and kind = 'ruling-payout-dispute-closed'`,
      [owner],
    );
    expect(alerts.rows.map((r) => r.detail)).toEqual([{ trade: t.code, seq: d.seq, txHash }]);
  });

  it('after an appeal, round 1\'s payout is still recorded against round 1 (Note 2026-10-30 M3); the appeal goes on', async () => {
    const { t, d } = await ruled('release-to-buyer');
    await appealDirect(deps, t.code, 'seller');
    const txHash = randomBytes(32).toString('hex');
    expect((await report({ kind: 'settled', trade: t.code, txHash, settleKind: 'dispute-buyer' })).statusCode).toBe(201);
    expect(await loadTrade(deps.db, t.code)).toMatchObject({ state: 'released', txHash });
    expect(await loadDispute(deps.db, t.code)).toMatchObject({ status: 'appealed', executedAt: NOW });
    expect(await executedLog(t.code)).toEqual([{ rulingId: d.ruling!.id, txHash }]);
  });
});

// Review p4t22 m1 (lead default, owner question OQ2): an appeal decided before round 1's payout ran.
describe("an overturn before round 1 paid: round 2's payout, and no lien on who received nothing", () => {
  // Liens switched on (review L2/R2: while off nothing is placed), so a lien that is due shows.
  beforeAll(async () => {
    await deps.db.query('update site_flags set liens_enabled = true');
  });
  afterAll(async () => {
    await deps.db.query('update site_flags set liens_enabled = false');
  });
  async function overturned() {
    const t = await trade();
    await driveTo(deps, t, 'settling');
    expect((await report({ kind: 'spend-unshown', trade: t.code })).statusCode).toBe(201);
    const d1 = await publishRuling(deps, t.code, { outcome: 'release-to-buyer' });
    await appealDirect(deps, t.code, 'seller');
    const d2 = await publishRuling(deps, t.code, { outcome: 'refund-to-seller' });
    return { t, r1: d1.ruling!.id, r2: d2.ruling!.id, d2 };
  }
  const liens = async (code: string) =>
    (await deps.db.query<{ cause: string; debtor_account_id: string }>('select cause, debtor_account_id::text from liens where from_code = $1', [code])).rows;
  const executedLog = async (code: string) =>
    (await deps.db.query<{ detail: string }>(`select detail from activity_log where trade_code = $1 and action = 'ruling.executed' order by id`, [code])).rows.map((r) => JSON.parse(r.detail));

  it('the decided overturn places no lien; round 2 is final, waiting for its own payout', async () => {
    const { t, d2 } = await overturned();
    expect(d2).toMatchObject({ status: 'final', overturned: true, executedAt: null, executedRound: null });
    expect(await liens(t.code)).toEqual([]);
  });

  it("round 2's payout (refund to the seller) is recorded as round 2's: refunded, closed, no lien", async () => {
    const { t, r2 } = await overturned();
    const txHash = randomBytes(32).toString('hex');
    const res = await report({ kind: 'settled', trade: t.code, txHash, settleKind: 'dispute-seller' });
    expect([res.statusCode, res.json()]).toEqual([201, { ok: true }]);
    expect(await loadTrade(deps.db, t.code)).toMatchObject({ state: 'refunded', txHash });
    expect(await loadDispute(deps.db, t.code)).toMatchObject({ status: 'closed', executedRound: 2, executedAt: NOW });
    expect(await executedLog(t.code)).toEqual([{ rulingId: r2, txHash }]);
    expect(await liens(t.code)).toEqual([]);
  });

  it("round 1's payout that still ran (handed before the appeal was decided) liens its receiver then (D-006)", async () => {
    const { t, r1 } = await overturned();
    const buyer = (await deps.db.query<{ id: string }>('select buyer_account_id::text as id from trades where code = $1', [t.code])).rows[0]!.id;
    const txHash = randomBytes(32).toString('hex');
    expect((await report({ kind: 'settled', trade: t.code, txHash, settleKind: 'dispute-buyer' })).statusCode).toBe(201);
    expect(await loadDispute(deps.db, t.code)).toMatchObject({ status: 'closed', executedRound: 1 });
    expect(await executedLog(t.code)).toEqual([{ rulingId: r1, txHash }]);
    expect(await liens(t.code)).toEqual([{ cause: 'overturned', debtor_account_id: buyer }]);
  });

  it("the moderation process's round-2 statement is kept for the decided round 2", async () => {
    const t = await trade();
    const ESCROW = fakeAddress();
    await driveTo(deps, t, 'settling', ESCROW);
    expect((await report({ kind: 'spend-unshown', trade: t.code })).statusCode).toBe(201);
    await publishRuling(deps, t.code, { outcome: 'release-to-buyer' });
    await appealDirect(deps, t.code, 'seller');
    const d2 = await publishRuling(deps, t.code, { outcome: 'refund-to-seller' });
    const s: RulingStatement = {
      v: 1, trade: t.code, escrowAddress: ESCROW, round: 2, rulingId: d2.ruling!.id, outcome: 'refund-to-seller', winner: 'seller',
      payouts: [{ address: fakeAddress(), amountAtomic: '1000' }], issuedAt: NOW.toISOString(),
    };
    const res = await report({ kind: 'ruling-statement', trade: t.code, statement: s, sig: await signRulingStatement(s, modSecret) });
    expect([res.statusCode, res.json()]).toEqual([201, { ok: true }]);
  });
});

// Plan 4 Task 14: the moderation process checkpoints the activity log's head (its id and hash, kept
// in its own sealed gate store) and reports it; the API logs the checkpoint only for the row that
// still has that hash. A failed daily verification is reported as an alarm (site_flags.log_alarm).
describe('log checkpoints and the log alarm (Plan 4 Task 14)', () => {
  const head = async () => (await deps.db.query<{ id: string; hash: Buffer }>('select id::text as id, hash from activity_log order by id desc limit 1')).rows[0]!;

  it('log-checkpoint appends log.checkpoint for the row it names, only with that row\'s hash', async () => {
    const t = await trade();
    await driveTo(deps, t, 'funding'); // at least one entry in the log
    const h = await head();
    const hex = h.hash.toString('hex');
    for (const [id, hash] of [[h.id, 'f'.repeat(64)], ['999999999', hex]] as const) {
      const res = await report({ kind: 'log-checkpoint', id, hash });
      expect([res.statusCode, res.json()], id).toEqual([409, { error: 'checkpoint-mismatch' }]);
    }
    expect((await head()).id).toBe(h.id);
    for (const bad of [{ kind: 'log-checkpoint', id: 'x', hash: hex }, { kind: 'log-checkpoint', id: h.id, hash: 'nothex' }, { kind: 'log-checkpoint', id: h.id }]) {
      expect((await report(bad)).statusCode).toBe(400);
    }
    const ok = await report({ kind: 'log-checkpoint', id: h.id, hash: hex });
    expect([ok.statusCode, ok.json()]).toEqual([201, { ok: true }]);
    const last = (await deps.db.query<{ action: string; detail: string; actor_kind: string }>('select action, detail, actor_kind from activity_log order by id desc limit 1')).rows[0]!;
    expect({ ...last, detail: JSON.parse(last.detail) }).toEqual({ action: 'log.checkpoint', detail: { id: h.id, hash: hex }, actor_kind: 'system' });
  });

  it('log-alarm sets site_flags.log_alarm, and a later alarm keeps the first time', async () => {
    await deps.db.query('update site_flags set log_alarm = null');
    const res = await report({ kind: 'log-alarm' });
    expect([res.statusCode, res.json()]).toEqual([201, { ok: true }]);
    expect((await deps.db.query('select log_alarm from site_flags')).rows).toEqual([{ log_alarm: NOW }]);
    await deps.db.query("update site_flags set log_alarm = '2026-01-01T00:00:00Z'");
    expect((await report({ kind: 'log-alarm' })).statusCode).toBe(201);
    expect((await deps.db.query('select log_alarm from site_flags')).rows).toEqual([{ log_alarm: new Date('2026-01-01T00:00:00Z') }]);
    expect((await report({ kind: 'log-alarm', extra: 1 })).statusCode).toBe(400);
  });
});

// RetoSwap/Haveno review 2026-11-12, finding 2 (lead call): the moderation service's own signed
// ruling statement (the payout it worked out from its attested terms, bound to the trade, the
// escrow address and round 1). The API only checks and keeps it for the two traders, whose devices
// verify it themselves against the pinned key before they co-sign; it is never the API's word.
describe('the ruling statement (Haveno review finding 2)', () => {
  const ESCROW = fakeAddress();
  async function disputed(outcome: 'release-to-buyer' | 'refund-to-seller' = 'release-to-buyer') {
    const t = await trade();
    await driveTo(deps, t, 'settling', ESCROW);
    expect((await report({ kind: 'spend-unshown', trade: t.code })).statusCode).toBe(201);
    const d = await publishRuling(deps, t.code, { outcome });
    return { t, d };
  }
  const statementFor = (code: string, rulingId: string, o: Partial<RulingStatement> = {}): RulingStatement => ({
    v: 1, trade: code, escrowAddress: ESCROW, round: 1, rulingId, outcome: 'release-to-buyer', winner: 'buyer',
    payouts: [{ address: fakeAddress(), amountAtomic: '1000' }], issuedAt: NOW.toISOString(), ...o,
  });
  const post = async (code: string, statement: RulingStatement, key = modSecret) =>
    report({ kind: 'ruling-statement', trade: code, statement, sig: await signRulingStatement(statement, key) });
  const traderGet = async (code: string, side: 'buyer' | 'seller') => {
    const { rows } = await deps.db.query<{ id: string }>(`select ${side}_account_id as id from trades where code = $1`, [code]);
    const { token } = await insertSession(deps, rows[0]!.id, 'trader');
    return app.inject({ method: 'GET', url: `/v1/trades/${code}/ruling-statement`, cookies: { [SESSION_COOKIE]: token } });
  };

  it('a statement signed by the moderation key for this disputed trade, its escrow and its round-1 ruling is kept and served to both traders', async () => {
    const { t, d } = await disputed();
    expect((await traderGet(t.code, 'buyer')).statusCode).toBe(204);
    const s = statementFor(t.code, d.ruling!.id);
    const res = await post(t.code, s);
    expect([res.statusCode, res.json()]).toEqual([201, { ok: true }]);
    // The same statement again is fine (the executor announces before every hand-over).
    expect((await post(t.code, s)).statusCode).toBe(201);
    for (const side of ['buyer', 'seller'] as const) {
      const got = await traderGet(t.code, side);
      expect(got.statusCode).toBe(200);
      expect(got.json()).toEqual({ statement: s, sig: await signRulingStatement(s, modSecret) });
    }
  });

  it('a forged statement (another key) is refused, and nothing is kept', async () => {
    const { t, d } = await disputed();
    const forger = sodium.crypto_sign_keypair();
    const res = await post(t.code, statementFor(t.code, d.ruling!.id), forger.privateKey);
    expect([res.statusCode, res.json()]).toEqual([400, { error: 'bad-statement' }]);
    expect((await traderGet(t.code, 'buyer')).statusCode).toBe(204);
  });

  it('a statement replayed from another trade, or for another escrow, is refused', async () => {
    const a = await disputed();
    const b = await disputed();
    const res = await post(b.t.code, statementFor(a.t.code, a.d.ruling!.id));
    expect([res.statusCode, res.json()]).toEqual([400, { error: 'wrong-trade' }]);
    const other = await post(a.t.code, statementFor(a.t.code, a.d.ruling!.id, { escrowAddress: fakeAddress() }));
    expect([other.statusCode, other.json()]).toEqual([409, { error: 'wrong-escrow' }]);
  });

  it('a stale ruling (not the trade\'s published round-1 ruling, or round 2) is refused; a trade not disputed is wrong-state', async () => {
    const { t, d } = await disputed();
    expect((await post(t.code, statementFor(t.code, randomBytes(16).toString('hex')))).json()).toEqual({ error: 'stale-ruling' });
    expect((await post(t.code, statementFor(t.code, d.ruling!.id, { outcome: 'refund-to-seller', winner: 'seller' }))).json()).toEqual({ error: 'stale-ruling' });
    // Review p4t22 m1: a round-2 statement is kept only for a decided round 2 (this one has none).
    expect((await post(t.code, statementFor(t.code, d.ruling!.id, { round: 2 as 1 }))).json()).toEqual({ error: 'stale-ruling' });
    const open = await trade();
    await driveTo(deps, open, 'secured', ESCROW);
    expect((await post(open.code, statementFor(open.code, d.ruling!.id))).json()).toEqual({ error: 'wrong-state' });
  });

  it('an altered payout after the first statement is refused (409 statement-conflict); the first one stays', async () => {
    const { t, d } = await disputed();
    const first = statementFor(t.code, d.ruling!.id);
    expect((await post(t.code, first)).statusCode).toBe(201);
    const altered = { ...first, payouts: [{ address: fakeAddress(), amountAtomic: '1000' }] };
    expect((await post(t.code, altered)).json()).toEqual({ error: 'statement-conflict' });
    expect(((await traderGet(t.code, 'seller')).json() as { statement: RulingStatement }).statement).toEqual(first);
  });
});

describe('the settled statement (settled-without-device proof, phase 1)', () => {
  const ESCROW = fakeAddress();
  const KEY = '0'.repeat(62) + '07';
  /** A trade driven to settling and closed by the watcher's `settled` report for `txHash`. */
  async function settled() {
    const t = await trade();
    await driveTo(deps, t, 'settling', ESCROW);
    const txHash = randomBytes(32).toString('hex');
    expect((await report({ kind: 'settled', trade: t.code, txHash, settleKind: 'release' })).statusCode).toBe(201);
    return { t, txHash };
  }
  const statementFor = (code: string, txHash: string, o: Partial<SettledStatement> = {}): SettledStatement => ({
    v: 1, trade: code, escrowAddress: ESCROW, kind: 'release', txHash, txKey: KEY, ...o,
  });
  const post = async (code: string, statement: SettledStatement, key = modSecret) =>
    report({ kind: 'settled-statement', trade: code, statement, sig: await signSettledStatement(statement, key) });
  const get = async (code: string, accountId: string) => {
    const { token } = await insertSession(deps, accountId, 'trader');
    return app.inject({ method: 'GET', url: `/v1/trades/${code}/settled-statement`, cookies: { [SESSION_COOKIE]: token } });
  };
  const party = async (code: string, side: 'buyer' | 'seller') =>
    (await deps.db.query<{ id: string }>(`select ${side}_account_id as id from trades where code = $1`, [code])).rows[0]!.id;

  it('kept for the closed trade and served to both traders (party yes), the same again is fine', async () => {
    const { t, txHash } = await settled();
    const s = statementFor(t.code, txHash);
    const res = await post(t.code, s);
    expect([res.statusCode, res.json()]).toEqual([201, { ok: true }]);
    expect((await post(t.code, s)).statusCode).toBe(201);
    for (const side of ['buyer', 'seller'] as const) {
      const got = await get(t.code, await party(t.code, side));
      expect(got.statusCode).toBe(200);
      expect(got.json()).toEqual({ statement: s, sig: await signSettledStatement(s, modSecret) });
    }
  });

  it('never served to anyone else (non-party no): a stranger is 404, as for every trade part', async () => {
    const { t, txHash } = await settled();
    expect((await post(t.code, statementFor(t.code, txHash))).statusCode).toBe(201);
    const stranger = await seedAccount(deps, { loginName: `wr${String(++n).padStart(4, '0')}x` });
    const got = await get(t.code, stranger);
    expect([got.statusCode, got.json()]).toEqual([404, { error: 'not-found' }]);
  });

  it('never served before the close (before close no): 204 while settling, and 204 again once late coins reopen the trade', async () => {
    const t = await trade();
    await driveTo(deps, t, 'settling', ESCROW);
    expect((await get(t.code, await party(t.code, 'buyer'))).statusCode).toBe(204);
    // A statement cannot be kept before the sweep is recorded (`settled` comes first).
    const early = await post(t.code, statementFor(t.code, randomBytes(32).toString('hex')));
    expect([early.statusCode, early.json()]).toEqual([409, { error: 'wrong-tx' }]);
    const txHash = randomBytes(32).toString('hex');
    expect((await report({ kind: 'settled', trade: t.code, txHash, settleKind: 'release' })).statusCode).toBe(201);
    expect((await post(t.code, statementFor(t.code, txHash))).statusCode).toBe(201);
    expect((await get(t.code, await party(t.code, 'seller'))).statusCode).toBe(200);
    // Late coins after the close: the trade is disputed and open again, so nothing is served.
    expect((await report({ kind: 'late-funds', trade: t.code })).statusCode).toBe(201);
    expect((await loadTrade(deps.db, t.code))!.closedAt).toBeNull();
    for (const side of ['buyer', 'seller'] as const) {
      const got = await get(t.code, await party(t.code, side));
      expect([got.statusCode, got.body]).toEqual([204, '']);
    }
  });

  it('refused: a forged signature, another trade, another escrow, another tx, a kind the trade did not settle as; nothing is kept', async () => {
    const { t, txHash } = await settled();
    const b = await settled();
    const forger = sodium.crypto_sign_keypair();
    const cases: Array<[Promise<LightMyRequestResponse>, number, string]> = [
      [post(t.code, statementFor(t.code, txHash), forger.privateKey), 400, 'bad-statement'],
      [post(t.code, statementFor(b.t.code, b.txHash)), 400, 'wrong-trade'],
      [post(t.code, statementFor(t.code, txHash, { escrowAddress: fakeAddress() })), 409, 'wrong-escrow'],
      [post(t.code, statementFor(t.code, b.txHash)), 409, 'wrong-tx'],
      [post(t.code, statementFor(t.code, txHash, { kind: 'mutual-cancel' })), 409, 'wrong-kind'],
      [post(t.code, statementFor(t.code, txHash, { kind: 'dispute-buyer' })), 409, 'wrong-kind'],
      [post(t.code, statementFor(t.code, txHash, { kind: 'dispute-seller' })), 409, 'wrong-kind'],
      [report({ kind: 'settled-statement', trade: t.code, statement: { ...statementFor(t.code, txHash), txKey: '' }, sig: 'a'.repeat(128) }), 400, 'bad-statement'],
      [report({ kind: 'settled-statement', trade: t.code, statement: statementFor(t.code, txHash) }), 400, 'bad-body'],
    ];
    for (const [res, status, error] of cases) {
      const r = await res;
      expect([r.statusCode, r.json()]).toEqual([status, { error }]);
    }
    expect((await get(t.code, await party(t.code, 'buyer'))).statusCode).toBe(204);
    const kept = await deps.db.query('select 1 from settled_statements where code = $1', [t.code]);
    expect(kept.rows).toEqual([]);
  });

  it('another key for the same tx after the first is refused (409 statement-conflict); the first stays', async () => {
    const { t, txHash } = await settled();
    const first = statementFor(t.code, txHash);
    expect((await post(t.code, first)).statusCode).toBe(201);
    const res = await post(t.code, { ...first, txKey: '0'.repeat(62) + '09' });
    expect([res.statusCode, res.json()]).toEqual([409, { error: 'statement-conflict' }]);
    expect(((await get(t.code, await party(t.code, 'buyer'))).json() as { statement: SettledStatement }).statement).toEqual(first);
  });

  it('a stale statement is never served: with two kept for one trade (re-closed with a new tx), only the one for the tx the trade records', async () => {
    const { t, txHash: first } = await settled();
    const a = statementFor(t.code, first);
    expect((await post(t.code, a)).statusCode).toBe(201);
    // The trade's recorded sweep changes (as a re-close would record): a statement for the new tx is kept too.
    const second = randomBytes(32).toString('hex');
    await deps.db.query('update trades set tx_hash = $2 where code = $1', [t.code, second]);
    const b = statementFor(t.code, second, { txKey: '0'.repeat(62) + '0b' });
    expect((await post(t.code, b)).statusCode).toBe(201);
    expect((await deps.db.query('select 1 from settled_statements where code = $1', [t.code])).rows).toHaveLength(2);
    const buyer = await party(t.code, 'buyer');
    expect(((await get(t.code, buyer)).json() as { statement: SettledStatement }).statement).toEqual(b);
    await deps.db.query('update trades set tx_hash = $2 where code = $1', [t.code, first]);
    expect(((await get(t.code, buyer)).json() as { statement: SettledStatement }).statement).toEqual(a);
    // A recorded tx with no statement kept: nothing is served (never the other one).
    await deps.db.query('update trades set tx_hash = $2 where code = $1', [t.code, randomBytes(32).toString('hex')]);
    expect((await get(t.code, buyer)).statusCode).toBe(204);
  });

  it('phase 2: the trade view says a statement is owed (settledStatementExpected) from the accepted settled report on, to both traders, before any statement arrives; never before, never for a refused report', async () => {
    const view = async (code: string, side: 'buyer' | 'seller') => {
      const { token } = await insertSession(deps, await party(code, side), 'trader');
      const res = await app.inject({ method: 'GET', url: `/v1/trades/${code}`, cookies: { [SESSION_COOKIE]: token } });
      expect(res.statusCode).toBe(200);
      return res.json() as { state: string; settledStatementExpected: unknown };
    };
    const t = await trade();
    await driveTo(deps, t, 'settling', ESCROW);
    expect((await view(t.code, 'buyer')).settledStatementExpected).toBe(false);
    // A refused report (the kind the trade no longer names) records nothing, the flag included.
    const refused = await report({ kind: 'settled', trade: t.code, txHash: randomBytes(32).toString('hex'), settleKind: 'mutual-cancel' });
    expect(refused.statusCode).toBe(409);
    expect((await view(t.code, 'seller')).settledStatementExpected).toBe(false);
    const txHash = randomBytes(32).toString('hex');
    expect((await report({ kind: 'settled', trade: t.code, txHash, settleKind: 'release' })).statusCode).toBe(201);
    // Owed at once, with no statement kept yet (a slow statement never reads as "none will come").
    expect((await deps.db.query('select 1 from settled_statements where code = $1', [t.code])).rows).toEqual([]);
    for (const side of ['buyer', 'seller'] as const) expect(await view(t.code, side)).toMatchObject({ state: 'released', settledStatementExpected: true });
    expect((await loadTrade(deps.db, t.code))!.settledStatementExpected).toBe(true);
    // A trade closed before migration 970 (the column's default) says nothing is owed.
    await deps.db.query('update trades set settled_statement_expected = false where code = $1', [t.code]);
    expect((await view(t.code, 'buyer')).settledStatementExpected).toBe(false);
  });

  it('goes with its trade (on delete cascade)', async () => {
    const { rows } = await deps.db.query<{ confdeltype: string }>(
      `select confdeltype from pg_constraint where conrelid = 'settled_statements'::regclass and contype = 'f'`,
    );
    expect(rows).toEqual([{ confdeltype: 'c' }]);
  });
});

describe('refund_reason (migration 990): every refund path records why, and the trade view says so', () => {
  const view = async (code: string, side: 'buyer' | 'seller') => {
    const { rows } = await deps.db.query<{ id: string }>(`select ${side}_account_id as id from trades where code = $1`, [code]);
    const { token } = await insertSession(deps, rows[0]!.id, 'trader');
    const res = await app.inject({ method: 'GET', url: `/v1/trades/${code}`, cookies: { [SESSION_COOKIE]: token } });
    expect(res.statusCode).toBe(200);
    return res.json() as { state: string; refundReason: unknown };
  };
  const column = async (code: string) => (await deps.db.query<{ r: string | null }>('select refund_reason as r from trades where code = $1', [code])).rows[0]!.r;
  /** The watcher reports the settlement the trade names; both traders then see `reason`, as does the column. */
  const settles = async (t: Trade, settleKind: string, state: 'refunded' | 'released', reason: string | null) => {
    expect((await view(t.code, 'buyer')).refundReason).toBeNull();
    expect((await report({ kind: 'settled', trade: t.code, txHash: randomBytes(32).toString('hex'), settleKind })).statusCode).toBe(201);
    for (const side of ['buyer', 'seller'] as const) expect(await view(t.code, side)).toMatchObject({ state, refundReason: reason });
    expect(await column(t.code)).toBe(reason);
  };

  it("the seller's cancel after the time to pay (auto-refund) records no-show", async () => {
    const t = await trade();
    const secured = await driveTo(deps, t, 'secured');
    await applyEvent({ db: deps.db, clock: () => new Date(secured.payBy!.getTime() + 60_000) }, t.code, { type: 'request-refund' }, 'seller');
    await settles(t, 'auto-refund', 'refunded', 'no-show');
  });

  it("the buyer's cancel records buyer-cancel, and the seller's Confirm cancel keeps it", async () => {
    const t = await trade();
    await driveTo(deps, t, 'secured');
    await applyEvent(deps, t.code, { type: 'buyer-cancel' }, 'buyer');
    await settles(t, 'buyer-cancel', 'refunded', 'buyer-cancel');
    await applyEvent(deps, t.code, { type: 'confirm-cancel', returnConfirmations: 10 }, 'seller');
    expect(await column(t.code)).toBe('buyer-cancel');
  });

  it('a cancel both sides agreed to records mutual-cancel', async () => {
    const t = await trade();
    await driveTo(deps, t, 'secured');
    await applyEvent(deps, t.code, { type: 'propose-cancel' }, 'seller');
    await applyEvent(deps, t.code, { type: 'accept-cancel' }, 'buyer');
    await settles(t, 'mutual-cancel', 'refunded', 'mutual-cancel');
  });

  it('the funding time running out (lapse-refund) records lapse', async () => {
    const t = await trade();
    const f = await driveTo(deps, t, 'funding');
    await applyEvent(deps, t.code, { type: 'chain', receivedAtomic: 1_000_000n, unlockedAtomic: 1_000_000n, confirmations: 10 }, 'system');
    await applyEvent({ db: deps.db, clock: () => new Date(f.fundBy!.getTime() + 60_000) }, t.code, { type: 'tick' }, 'system');
    await settles(t, 'lapse-refund', 'refunded', 'lapse');
  });

  it("a dispute decision's refund to the seller records ruling; a ruling for the buyer and a release record none", async () => {
    for (const [outcome, kind, state, reason] of [
      ['refund-to-seller', 'dispute-seller', 'refunded', 'ruling'],
      ['release-to-buyer', 'dispute-buyer', 'released', null],
    ] as const) {
      const t = await trade();
      await driveTo(deps, t, 'settling');
      expect((await report({ kind: 'spend-unshown', trade: t.code })).statusCode).toBe(201);
      await publishRuling(deps, t.code, { outcome });
      await settles(t, kind, state, reason);
    }
    const t = await trade();
    await driveTo(deps, t, 'settling');
    await settles(t, 'release', 'released', null);
  });

  it('a trade refunded before 990 (null) says null, and the apps keep inferring', async () => {
    const t = await trade();
    await driveTo(deps, t, 'secured');
    await applyEvent(deps, t.code, { type: 'buyer-cancel' }, 'buyer');
    expect((await report({ kind: 'settled', trade: t.code, txHash: randomBytes(32).toString('hex'), settleKind: 'buyer-cancel' })).statusCode).toBe(201);
    await deps.db.query('update trades set refund_reason = null where code = $1', [t.code]);
    expect(await view(t.code, 'buyer')).toMatchObject({ state: 'refunded', refundReason: null });
    // The column takes only the five reasons.
    await expect(deps.db.query(`update trades set refund_reason = 'other' where code = $1`, [t.code])).rejects.toThrow(/check/);
  });
});

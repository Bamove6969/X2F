// Lien recovery (owner 16 Nov 2026, docs/lien-recovery.md), rule 3: the rate defaults to 50%; a
// moderator may propose another with a required reason; a senior moderator (or the owner) approves
// it with a key tap, or rejects it; never the proposer; until approved the current rate applies.
// Also the trader's own view (`GET /v1/account/liens`). Real Postgres.
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Deps } from '../../src/app.js';
import { withTx } from '../../src/auth/liveSession.js';
import { applyLienVoid, expirePendingRateRequests, hasActiveLien } from '../../src/disputes/lien.js';
import { verifyLogChain } from '../../src/log/verify.js';
import { applyEvent } from '../../src/trades/store.js';
import { seedAccount } from '../helpers/accounts.js';
import { SESSION_COOKIE, StaffBrowser, TRADER_ORIGIN, errorOf, insertSession, logEntries, seedStaff, seedTap, staffApps } from '../helpers/staffApp.js';
import { XMR, driveTo, seedTrade } from '../helpers/trades.js';

const T0 = new Date('2026-11-16T12:00:00Z');

let app: FastifyInstance;
let trader: FastifyInstance;
let deps: Deps;
let close: () => Promise<void>;
let mod: StaffBrowser;
let modId: string;
let senior: StaffBrowser;
let seniorId: string;

beforeAll(async () => {
  let setNow: (d: Date) => void;
  ({ app, trader, deps, setNow, close } = await staffApps());
  setNow(T0);
  modId = (await seedStaff(deps, { role: 'mod' })).id;
  mod = new StaffBrowser(app).withSession((await insertSession(deps, modId, 'staff')).token);
  seniorId = (await seedStaff(deps, { role: 'senior' })).id;
  senior = new StaffBrowser(app).withSession((await insertSession(deps, seniorId, 'staff')).token);
});
afterAll(async () => close());

async function lien(amount = 2n * XMR, realTrade = false, feeAtomic = 0n): Promise<{ id: string; debtor: string; creditor: string }> {
  const debtor = await seedAccount(deps, { loginName: `d${Math.random().toString(36).slice(2, 10)}` });
  const creditor = await seedAccount(deps, { loginName: `c${Math.random().toString(36).slice(2, 10)}` });
  const code = realTrade ? (await seedTrade(deps, { sellerId: debtor, buyerId: creditor, poster: 'seller' })).trade.code : null;
  const { rows } = await deps.db.query<{ id: string }>(
    `insert into liens (debtor_account_id, creditor_account_id, amount_atomic, fee_atomic, from_code, dispute_seq, round, cause, created_at, changed_at)
     values ($1, $2, $3, $6, coalesce($5, gen_random_uuid()::text), 1, 1, 'restitution', $4, $4) returning id::text`,
    [debtor, creditor, amount.toString(), T0, code, feeAtomic.toString()],
  );
  return { id: rows[0]!.id, debtor, creditor };
}
const rate = async (id: string) => (await deps.db.query<{ r: number }>('select recovery_rate_bps as r from liens where id = $1', [id])).rows[0]!.r;

describe('rate change requests', () => {
  it('owner 26 Nov 2026: defaults to 100%; a change needs a reason; it waits for a senior and the default applies meanwhile', async () => {
    const l = await lien();
    expect(await rate(l.id)).toBe(10_000);
    expect(errorOf(await mod.post(`/staff/v1/liens/${l.id}/rate`, { rateBps: 2500, reason: '' }))).toBe('bad-request');
    expect(errorOf(await mod.post(`/staff/v1/liens/${l.id}/rate`, { rateBps: 2500 }))).toBe('bad-request');
    expect(errorOf(await mod.post(`/staff/v1/liens/${l.id}/rate`, { rateBps: 0, reason: 'x' }))).toBe('bad-request');
    // Q1 (owner, 26 Nov 2026): at most 100%.
    expect(errorOf(await mod.post(`/staff/v1/liens/${l.id}/rate`, { rateBps: 10_001, reason: 'x' }))).toBe('bad-request');
    const res = await mod.post(`/staff/v1/liens/${l.id}/rate`, { rateBps: 2500, reason: 'Proceeds are their only income' });
    expect(res.statusCode, res.body).toBe(201);
    const req = (res.json() as { id: string }).id;
    expect(await rate(l.id)).toBe(10_000);
    // One pending request per lien.
    expect(errorOf(await mod.post(`/staff/v1/liens/${l.id}/rate`, { rateBps: 3000, reason: 'Another' }))).toBe('request-pending');
    const view = (await mod.get(`/staff/v1/liens/${l.id}`)).json() as { lien: { rateBps: number; remainingAtomic: string }; rateRequests: { status: string; reason: string }[] };
    expect(view.lien).toMatchObject({ rateBps: 10_000, remainingAtomic: (2n * XMR).toString() });
    expect(view.rateRequests).toMatchObject([{ status: 'pending', reason: 'Proceeds are their only income' }]);

    // Owner change 26 Nov 2026 5:53 PM: the senior approves without a key tap (a body with one is refused).
    const tap = await seedTap(deps, seniorId, { kind: 'lien-rate', lienId: l.id, requestId: req, rateBps: 2500 });
    expect(errorOf(await senior.post(`/staff/v1/liens/${l.id}/rate/${req}/approve`, { tapId: tap }))).toBe('bad-request');
    const ok = await senior.post(`/staff/v1/liens/${l.id}/rate/${req}/approve`, {});
    expect(ok.statusCode, ok.body).toBe(200);
    expect(await rate(l.id)).toBe(2500);
    // Decided once.
    expect(errorOf(await senior.post(`/staff/v1/liens/${l.id}/rate/${req}/reject`, {}))).toBe('wrong-state');

    const logged = (await logEntries(deps, 'lien.rate-approved')).map((e) => JSON.parse(e.detail) as Record<string, unknown>);
    expect(logged).toContainEqual({ lienId: l.id, requestId: req, rateBps: 2500 });
    // The reason never goes into the log.
    for (const e of await logEntries(deps, 'lien.rate-proposed')) expect(e.detail).not.toContain('income');
  });

  it('the proposer never decides their own request, even as a senior; a rejection keeps the rate', async () => {
    const l = await lien();
    const own = (await senior.post(`/staff/v1/liens/${l.id}/rate`, { rateBps: 4000, reason: 'Large debt' })).json() as { id: string };
    expect(errorOf(await senior.post(`/staff/v1/liens/${l.id}/rate/${own.id}/approve`, {}))).toBe('forbidden');
    expect(errorOf(await senior.post(`/staff/v1/liens/${l.id}/rate/${own.id}/reject`, {}))).toBe('forbidden');
    const owner = await seedStaff(deps, { role: 'owner' });
    const ob = new StaffBrowser(app).withSession((await insertSession(deps, owner.id, 'staff')).token);
    expect((await ob.post(`/staff/v1/liens/${l.id}/rate/${own.id}/reject`, {})).statusCode).toBe(200);
    expect(await rate(l.id)).toBe(10_000);
  });

  it('a lower rate can be raised back to the 100% default only by a request with a reason and a senior\'s tap', async () => {
    const l = await lien();
    await deps.db.query('update liens set recovery_rate_bps = 2500 where id = $1', [l.id]);
    expect(errorOf(await mod.post(`/staff/v1/liens/${l.id}/rate`, { rateBps: 10_000, reason: '' }))).toBe('bad-request');
    const res = await mod.post(`/staff/v1/liens/${l.id}/rate`, { rateBps: 10_000, reason: 'Hardship over' });
    expect(res.statusCode, res.body).toBe(201);
    const req = (res.json() as { id: string }).id;
    expect((await senior.post(`/staff/v1/liens/${l.id}/rate/${req}/approve`, {})).statusCode).toBe(200);
    expect(await rate(l.id)).toBe(10_000);
  });

  it('a lien that is over takes no request', async () => {
    const l = await lien();
    await deps.db.query(`update liens set status = 'void', changed_at = $2, lifted_at = $2 where id = $1`, [l.id, T0]);
    expect(errorOf(await mod.post(`/staff/v1/liens/${l.id}/rate`, { rateBps: 2500, reason: 'x' }))).toBe('wrong-state');
  });
});

describe('GET /v1/account/liens (rules 1-3: what the debtor owes and the creditor receives)', () => {
  it('the debtor sees owed, recovered, remaining and the rate; the creditor sees totals only (review M4, Q4); no ids or addresses', async () => {
    const l = await lien(2n * XMR);
    await deps.db.query(`insert into lien_recoveries (lien_id, trade_code, amount_atomic, at) values ($1, 'AAAA-BBBB-CCCC-DDDD', $2, $3)`, [l.id, (XMR / 2n).toString(), T0]);
    const as = async (id: string) => {
      const token = (await insertSession(deps, id, 'trader')).token;
      const res = await trader.inject({ method: 'GET', url: '/v1/account/liens', headers: { cookie: `${SESSION_COOKIE}=${token}`, origin: TRADER_ORIGIN } });
      expect(res.statusCode, res.body).toBe(200);
      return res.json() as { owes: Record<string, unknown>[]; owedTo: Record<string, unknown>[] };
    };
    const d = await as(l.debtor);
    expect(d.owedTo).toEqual([]);
    expect(d.owes).toEqual([
      expect.objectContaining({ id: l.id, amountAtomic: (2n * XMR).toString(), recoveredAtomic: (XMR / 2n).toString(), remainingAtomic: ((3n * XMR) / 2n).toString(), rateBps: 10_000, defaultRateBps: 10_000, status: 'active' }),
    ]);
    expect(JSON.stringify(d)).not.toContain(l.creditor);
    const c = await as(l.creditor);
    expect(c.owes).toEqual([]);
    expect(c.owedTo).toEqual([
      { id: l.id, status: 'active', amountAtomic: (2n * XMR).toString(), recoveredAtomic: (XMR / 2n).toString(), remainingAtomic: ((3n * XMR) / 2n).toString(), fromCode: expect.any(String), recoveryAddressSet: false },
    ]);
    // Review M4: never the debtor's individual purchases (no per-trade rows, no times, no rate).
    expect(JSON.stringify(c)).not.toContain(T0.toISOString());
    expect(JSON.stringify(c)).not.toContain('rateBps');
    expect(JSON.stringify(c)).not.toContain(l.debtor);
  });

  it('written-off (uncollectible) liens are visible to both debtor and creditor with remainingAtomic 0 and no active grace or actions; unrelated traders still cannot see them', async () => {
    const l = await lien(2n * XMR, true);
    // Partial recovery plus an active grace window before the owner writes it off.
    await deps.db.query(`insert into lien_recoveries (lien_id, trade_code, amount_atomic, at) values ($1, 'EEEE-FFFF-1111-2222', $2, $3)`, [l.id, (XMR / 2n).toString(), T0]);
    await deps.db.query(
      `update liens set grace_method = 'Bank transfer', grace_until = $2 where id = $1`,
      [l.id, new Date(T0.getTime() + 7 * 86_400_000)],
    );
    const asTrader = async (id: string) => {
      const token = (await insertSession(deps, id, 'trader')).token;
      const headers = { cookie: `${SESSION_COOKIE}=${token}`, origin: TRADER_ORIGIN };
      return {
        get: async (url: string) => trader.inject({ method: 'GET', url, headers }),
        post: async (url: string, payload: Record<string, unknown>) => trader.inject({ method: 'POST', url, headers, payload }),
      };
    };

    const debtorClient = await asTrader(l.debtor);
    const before = (await debtorClient.get('/v1/account/liens')).json() as { owes: Array<{ grace?: { mode?: string } }> };
    expect(before.owes[0]?.grace?.mode).toBe('grace');

    const ownerId = (await deps.db.query<{ id: string }>("select id::text from accounts where kind = 'owner'")).rows[0]?.id ?? (await seedStaff(deps, { role: 'owner' })).id;
    const ob = new StaffBrowser(app).withSession((await insertSession(deps, ownerId, 'staff')).token);
    const tapId = await seedTap(deps, ownerId, { kind: 'lien-uncollectible', lienId: l.id });
    const wo = await ob.post(`/staff/v1/liens/${l.id}/uncollectible`, { tapId });
    expect(wo.statusCode, wo.body).toBe(200);

    const dRes = await debtorClient.get('/v1/account/liens');
    expect(dRes.statusCode, dRes.body).toBe(200);
    const d = dRes.json() as { owes: Record<string, unknown>[]; owedTo: Record<string, unknown>[] };
    expect(d.owedTo).toEqual([]);
    expect(d.owes).toEqual([
      expect.objectContaining({
        id: l.id,
        status: 'uncollectible',
        amountAtomic: (2n * XMR).toString(),
        recoveredAtomic: (XMR / 2n).toString(),
        remainingAtomic: '0',
      }),
    ]);
    expect(d.owes[0]).not.toHaveProperty('grace');
    expect(JSON.stringify(d)).not.toContain(l.creditor);

    const creditorClient = await asTrader(l.creditor);
    const cRes = await creditorClient.get('/v1/account/liens');
    expect(cRes.statusCode, cRes.body).toBe(200);
    const c = cRes.json() as { owes: Record<string, unknown>[]; owedTo: Record<string, unknown>[] };
    expect(c.owes).toEqual([]);
    expect(c.owedTo).toEqual([
      {
        id: l.id,
        status: 'uncollectible',
        amountAtomic: (2n * XMR).toString(),
        recoveredAtomic: (XMR / 2n).toString(),
        remainingAtomic: '0',
        fromCode: expect.any(String),
        recoveryAddressSet: false,
      },
    ]);
    expect(c.owedTo[0]).not.toHaveProperty('grace');
    expect(JSON.stringify(c)).not.toContain(l.debtor);
    expect(JSON.stringify(c)).not.toContain('rateBps');

    // Unrelated trader sees nothing.
    const stranger = await seedAccount(deps, { loginName: `s${Math.random().toString(36).slice(2, 10)}` });
    const sRes = await (await asTrader(stranger)).get('/v1/account/liens');
    expect(sRes.statusCode, sRes.body).toBe(200);
    expect(sRes.json()).toEqual({ owes: [], owedTo: [] });

    // Excluded from active debt and active repayment/recovery actions.
    expect(await hasActiveLien(deps.db, l.debtor)).toBe(false);
    expect(errorOf(await creditorClient.post(`/v1/account/liens/${l.id}/paid`, {}))).toBe('wrong-state');
    expect(errorOf(await creditorClient.post(`/v1/account/liens/${l.id}/recovery-address`, { statement: {}, sig: '00' }))).toBe('wrong-state');
  });
});

describe('coordinator follow-up 26 Nov 2026: the people who may decide a request are told', () => {
  it('a new request alerts every senior and the owner, never the proposer nor a switched-off senior, in-app once and pushed once', async () => {
    const owner = (await deps.db.query<{ id: string }>("select id::text from accounts where kind = 'owner'")).rows[0]?.id ?? (await seedStaff(deps, { role: 'owner' })).id;
    const off = (await seedStaff(deps, { role: 'senior', switchedOff: true })).id;
    const sent: string[] = [];
    const spy = vi.spyOn(app.push, 'send').mockImplementation(async (who: string) => (sent.push(who), true));
    try {
      const l = await lien();
      const res = await mod.post(`/staff/v1/liens/${l.id}/rate`, { rateBps: 2500, reason: 'Can afford a quarter' });
      expect(res.statusCode, res.body).toBe(201);
      const req = (res.json() as { id: string }).id;
      const { rows } = await deps.db.query<{ account_id: string; detail: Record<string, unknown> }>(
        `select account_id::text, detail from alerts where kind = 'lien-rate-requested' and detail->>'requestId' = $1`, [req],
      );
      const who = rows.map((r) => r.account_id);
      expect(who).toEqual(expect.arrayContaining([seniorId, owner]));
      expect(who).not.toContain(modId);
      expect(who).not.toContain(off);
      expect(new Set(who).size).toBe(who.length);
      const from = (await deps.db.query<{ c: string }>('select from_code as c from liens where id = $1', [l.id])).rows[0]!.c;
      expect(rows[0]!.detail).toEqual({ trade: from, lienId: l.id, requestId: req });
      // Pushed after the commit, once per person and once per request.
      expect(sent).toEqual(expect.arrayContaining([seniorId, owner]));
      expect(sent).not.toContain(modId);
      expect(new Set(sent).size).toBe(sent.length);
      expect((await deps.db.query('select 1 from lien_rate_requests where id = $1 and deciders_pushed_at is not null', [req])).rowCount).toBe(1);
      // A senior's own request never alerts that senior.
      const l2 = await lien();
      const res2 = await senior.post(`/staff/v1/liens/${l2.id}/rate`, { rateBps: 5000, reason: 'Half' });
      const req2 = (res2.json() as { id: string }).id;
      const mine = await deps.db.query(`select 1 from alerts where account_id = $1 and kind = 'lien-rate-requested' and detail->>'requestId' = $2`, [seniorId, req2]);
      expect(mine.rowCount).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('review of feat/lien-grace item 4: opening a request to review it', () => {
  it('is logged once per request and person, on the source trade, even when opened several times at once', async () => {
    // A real source trade, as a ruling's lien has.
    const l = await lien(2n * XMR, true);
    const req = ((await mod.post(`/staff/v1/liens/${l.id}/rate`, { rateBps: 2500, reason: 'A quarter' })).json() as { id: string }).id;
    await Promise.all([1, 2, 3, 4].map(() => senior.get(`/staff/v1/liens/${l.id}`)));
    const from = (await deps.db.query<{ c: string }>('select from_code as c from liens where id = $1', [l.id])).rows[0]!.c;
    const rows = (await deps.db.query<{ trade_code: string | null; detail: string }>(`select trade_code, detail from activity_log where action = 'lien.rate-review-opened'`)).rows
      .filter((e) => (JSON.parse(e.detail) as { requestId: string }).requestId === req);
    expect(rows.map((e) => e.trade_code)).toEqual([from]);
    // The proposer opening it logs nothing (they cannot decide it).
    await mod.get(`/staff/v1/liens/${l.id}`);
    expect((await deps.db.query(`select 1 from activity_log where action = 'lien.rate-review-opened' and actor_id = $1`, [modId])).rowCount).toBe(0);
  });
});

describe('review of feat/lien-grace items 5 and 7', () => {
  it('a lien in its 7 days to pay the agreed way takes no rate request (409 lien-in-grace); after the switch it does', async () => {
    const l = await lien();
    await deps.db.query(`update liens set grace_method = 'PayPal again', grace_until = $2 where id = $1`, [l.id, new Date(T0.getTime() + 7 * 86_400_000)]);
    expect(errorOf(await mod.post(`/staff/v1/liens/${l.id}/rate`, { rateBps: 2500, reason: 'A quarter' }))).toBe('lien-in-grace');
    await deps.db.query('update liens set collect_started_at = $2 where id = $1', [l.id, T0]);
    expect((await mod.post(`/staff/v1/liens/${l.id}/rate`, { rateBps: 2500, reason: 'A quarter' })).statusCode).toBe(201);
  });

  it('a pending request expires when its lien ends, and the deciders\' alerts for it are marked seen', async () => {
    for (const end of [
      `update liens set status = 'void', changed_at = $2, lifted_at = $2 where id = $1`,
      `update liens set status = 'repaid', changed_at = $2, lifted_at = $2 where id = $1`,
      `update liens set repaid_off_platform_at = $2 where id = $1`,
    ]) {
      const l = await lien();
      const req = ((await mod.post(`/staff/v1/liens/${l.id}/rate`, { rateBps: 2500, reason: 'A quarter' })).json() as { id: string }).id;
      expect((await deps.db.query(`select 1 from alerts where kind = 'lien-rate-requested' and detail->>'requestId' = $1 and seen_at is null`, [req])).rowCount).toBeGreaterThan(0);
      await deps.db.query(end, [l.id, T0]);
      const r = (await deps.db.query<{ status: string; decided_by: string | null; decided_at: Date | null }>('select status, decided_by::text, decided_at from lien_rate_requests where id = $1', [req])).rows[0]!;
      expect(r).toMatchObject({ status: 'expired', decided_by: null });
      expect(r.decided_at).not.toBeNull();
      expect((await deps.db.query(`select 1 from alerts where kind = 'lien-rate-requested' and detail->>'requestId' = $1 and seen_at is null`, [req])).rowCount).toBe(0);
      // Nothing left to decide.
      expect(errorOf(await senior.post(`/staff/v1/liens/${l.id}/rate/${req}/approve`, {}))).toBe('wrong-state');
    }
  });
});

describe('lien.rate-expired activity log', () => {
  const fromCodeOf = async (lienId: string) =>
    (await deps.db.query<{ from_code: string }>('select from_code from liens where id = $1', [lienId])).rows[0]!.from_code;

  const expiredLogsFor = async (lienId: string) =>
    (await deps.db.query<{ actor_kind: string; trade_code: string | null; detail: string }>(
      `select actor_kind, trade_code, detail from activity_log where action = 'lien.rate-expired' and detail::jsonb ->> 'lienId' = $1 order by id`,
      [lienId],
    )).rows.map((r) => ({ actorKind: r.actor_kind, tradeCode: r.trade_code, detail: JSON.parse(r.detail) as Record<string, unknown> }));

  const existingOwner = async () => {
    const id = (await deps.db.query<{ id: string }>(`select id::text from accounts where kind = 'owner' limit 1`)).rows[0]!.id;
    return { id, b: new StaffBrowser(app).withSession((await insertSession(deps, id, 'staff')).token) };
  };

  it('logs lien.rate-expired when a lien is written off as uncollectible, and is idempotent', async () => {
    const owner = await existingOwner();
    const l = await lien(2n * XMR, true);
    const code = await fromCodeOf(l.id);
    const req = ((await mod.post(`/staff/v1/liens/${l.id}/rate`, { rateBps: 2500, reason: 'Hardship' })).json() as { id: string }).id;
    const tapId = await seedTap(deps, owner.id, { kind: 'lien-uncollectible', lienId: l.id });
    const res = await owner.b.post(`/staff/v1/liens/${l.id}/uncollectible`, { tapId });
    expect(res.statusCode, res.body).toBe(200);
    expect(await expiredLogsFor(l.id)).toEqual([{ actorKind: 'system', tradeCode: code, detail: { lienId: l.id, requestId: req } }]);
    expect((await deps.db.query(`select 1 from alerts where kind = 'lien-rate-requested' and detail->>'requestId' = $1 and seen_at is null`, [req])).rowCount).toBe(0);
    // Re-running is refused and writes no duplicate log entry.
    const tap2 = await seedTap(deps, owner.id, { kind: 'lien-uncollectible', lienId: l.id });
    expect(errorOf(await owner.b.post(`/staff/v1/liens/${l.id}/uncollectible`, { tapId: tap2 }))).toBe('wrong-state');
    expect(await expiredLogsFor(l.id)).toHaveLength(1);
    expect((await verifyLogChain(deps.db)).ok).toBe(true);
  });

  it('logs lien.rate-expired when a lien is ended as paid off the platform, and is idempotent', async () => {
    const l = await lien(2n * XMR, true);
    const code = await fromCodeOf(l.id);
    const req = ((await mod.post(`/staff/v1/liens/${l.id}/rate`, { rateBps: 3000, reason: 'Lower share' })).json() as { id: string }).id;
    const tapId = await seedTap(deps, seniorId, { kind: 'lien-paid-off-platform', lienId: l.id });
    const res = await senior.post(`/staff/v1/liens/${l.id}/paid-off-platform`, { tapId });
    expect(res.statusCode, res.body).toBe(200);
    expect(await expiredLogsFor(l.id)).toEqual([{ actorKind: 'system', tradeCode: code, detail: { lienId: l.id, requestId: req } }]);
    expect((await deps.db.query(`select 1 from alerts where kind = 'lien-rate-requested' and detail->>'requestId' = $1 and seen_at is null`, [req])).rowCount).toBe(0);
    // Re-running is refused and writes no duplicate log entry.
    const tap2 = await seedTap(deps, seniorId, { kind: 'lien-paid-off-platform', lienId: l.id });
    expect(errorOf(await senior.post(`/staff/v1/liens/${l.id}/paid-off-platform`, { tapId: tap2 }))).toBe('wrong-state');
    expect(await expiredLogsFor(l.id)).toHaveLength(1);
    expect((await verifyLogChain(deps.db)).ok).toBe(true);
  });

  it('logs lien.rate-expired when a lien is voided, and re-running is idempotent', async () => {
    const l = await lien(2n * XMR, true);
    const code = await fromCodeOf(l.id);
    const req = ((await mod.post(`/staff/v1/liens/${l.id}/rate`, { rateBps: 4000, reason: 'Appeal pending' })).json() as { id: string }).id;
    const changed = await withTx(deps.db, (c) => applyLienVoid(c, l.id, new Set(), T0));
    expect(changed).toBe(true);
    expect(await expiredLogsFor(l.id)).toEqual([{ actorKind: 'system', tradeCode: code, detail: { lienId: l.id, requestId: req } }]);
    // Re-running applyLienVoid and expirePendingRateRequests is a no-op with no duplicate log entry.
    const again = await withTx(deps.db, async (c) => {
      const c2 = await applyLienVoid(c, l.id, new Set(), T0);
      const e2 = await expirePendingRateRequests(c, l.id, T0);
      return { c2, e2 };
    });
    expect(again).toEqual({ c2: false, e2: [] });
    expect(await expiredLogsFor(l.id)).toHaveLength(1);
    expect((await verifyLogChain(deps.db)).ok).toBe(true);
  });

  it('logs lien.rate-expired under the lien source trade when repaid through applyEvent settled', async () => {
    const l = await lien(XMR, true);
    const code = await fromCodeOf(l.id);
    const req = ((await mod.post(`/staff/v1/liens/${l.id}/rate`, { rateBps: 5000, reason: 'Half share' })).json() as { id: string }).id;
    const other = await seedAccount(deps, { loginName: `s${Math.random().toString(36).slice(2, 10)}` });
    const payTrade = (await seedTrade(deps, { sellerId: other, buyerId: l.debtor, poster: 'seller' })).trade;
    await driveTo(deps, payTrade, 'paid');
    await deps.db.query(
      `insert into lien_recovery_holds (lien_id, trade_code, debtor_side, amount_atomic, rate_bps, address, address_statement, address_sig, status, created_at)
       values ($1, $2, 'buyer', $3, 10000, '44AFFq5kSiGBoZ4NMDwYtN18obc8AemS33DBLWs3H7otXft3XjrpDtQGv7SqSsaBYBb98uNbr2VBBEt7f2wfn3RVGQBEP3A', '{}'::jsonb, repeat('0', 128), 'open', $4)`,
      [l.id, payTrade.code, XMR.toString(), T0],
    );
    await applyEvent(deps, payTrade.code, { type: 'settled', kind: 'release', txHash: 'ab'.repeat(32) }, 'system');
    expect(payTrade.code).not.toBe(code);
    // Recorded under the lien's from_code (trades/store.ts `l.tradeCode ?? code`), not the settling trade's code.
    expect(await expiredLogsFor(l.id)).toEqual([{ actorKind: 'system', tradeCode: code, detail: { lienId: l.id, requestId: req } }]);
    const repaid = (await deps.db.query<{ trade_code: string | null }>(
      `select trade_code from activity_log where action = 'lien.repaid' and detail::jsonb ->> 'lienId' = $1`,
      [l.id],
    )).rows;
    expect(repaid).toEqual([{ trade_code: payTrade.code }]);
    expect((await deps.db.query<{ status: string }>('select status from lien_rate_requests where id = $1', [req])).rows[0]!.status).toBe('expired');
    expect((await verifyLogChain(deps.db)).ok).toBe(true);
  });

  it('paid-off-platform with fee_atomic > 0 keeps status active, expires the pending rate request once, and a later write-off logs no duplicate', async () => {
    const owner = await existingOwner();
    const l = await lien(2n * XMR, true, XMR / 100n);
    const code = await fromCodeOf(l.id);
    const req = ((await mod.post(`/staff/v1/liens/${l.id}/rate`, { rateBps: 4000, reason: 'Fee-bearing lien' })).json() as { id: string }).id;
    const tap1 = await seedTap(deps, seniorId, { kind: 'lien-paid-off-platform', lienId: l.id });
    const res = await senior.post(`/staff/v1/liens/${l.id}/paid-off-platform`, { tapId: tap1 });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ status: 'active' });
    expect((await deps.db.query<{ status: string; repaid_off_platform_at: Date | null }>('select status, repaid_off_platform_at from liens where id = $1', [l.id])).rows[0]).toMatchObject({ status: 'active' });
    expect((await deps.db.query<{ status: string }>('select status from lien_rate_requests where id = $1', [req])).rows[0]!.status).toBe('expired');
    expect(await expiredLogsFor(l.id)).toEqual([{ actorKind: 'system', tradeCode: code, detail: { lienId: l.id, requestId: req } }]);
    // Later ending the still-active fee-bearing lien writes no duplicate lien.rate-expired entry.
    const tap2 = await seedTap(deps, owner.id, { kind: 'lien-uncollectible', lienId: l.id });
    expect((await owner.b.post(`/staff/v1/liens/${l.id}/uncollectible`, { tapId: tap2 })).statusCode).toBe(200);
    expect(await expiredLogsFor(l.id)).toHaveLength(1);
    expect((await verifyLogChain(deps.db)).ok).toBe(true);
  });

  it('writes no lien.rate-expired entry when a lien ends with no pending rate request', async () => {
    const owner = await existingOwner();
    const l1 = await lien(2n * XMR, true);
    const tap1 = await seedTap(deps, owner.id, { kind: 'lien-uncollectible', lienId: l1.id });
    expect((await owner.b.post(`/staff/v1/liens/${l1.id}/uncollectible`, { tapId: tap1 })).statusCode).toBe(200);
    expect(await expiredLogsFor(l1.id)).toEqual([]);

    const l2 = await lien(2n * XMR, true);
    const tap2 = await seedTap(deps, seniorId, { kind: 'lien-paid-off-platform', lienId: l2.id });
    expect((await senior.post(`/staff/v1/liens/${l2.id}/paid-off-platform`, { tapId: tap2 })).statusCode).toBe(200);
    expect(await expiredLogsFor(l2.id)).toEqual([]);

    const l3 = await lien(2n * XMR, true);
    expect(await withTx(deps.db, (c) => applyLienVoid(c, l3.id, new Set(), T0))).toBe(true);
    expect(await expiredLogsFor(l3.id)).toEqual([]);
  });
});

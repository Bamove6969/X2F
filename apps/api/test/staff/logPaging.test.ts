// Review m7 and re-review m3 (mod polish): the Activity log's active-disputes list and the training
// curator's list are paged with a cursor, newest first; the log's page load no longer re-hashes the
// chain, and the owner's on-demand check is the whole check from the first row, so it still catches
// a tampered row, including one a check from a checkpoint would miss.
import { chainHash } from '@x2f/logchain';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Deps } from '../../src/app.js';
import { appendLog } from '../../src/log/append.js';
import { verifyLogChain } from '../../src/log/verify.js';
import { ACTIVE_PAGE } from '../../src/staff/activityLog.js';
import { GRANTABLE_PERMS } from '@x2f/staff';
import { REVIEW_PAGE, TRAINING_PAGE, TRAINING_SCAN_CAP, trainingId } from '../../src/staff/training.js';
import { seedAccount } from '../helpers/accounts.js';
import { StaffBrowser, insertSession, seedStaff, staffApps } from '../helpers/staffApp.js';
import { seedTrade, type SeededTrade } from '../helpers/trades.js';

const T0 = new Date('2026-11-20T09:00:00.000Z');
const MIN = 60_000;

let app: FastifyInstance;
let deps: Deps;
let setNow: (d: Date) => void;
let close: () => Promise<void>;
let owner: StaffBrowser;
let mod: StaffBrowser;
let ownerId: string;
/** Five open disputes: two share an opening time, so the cursor's tie-break is tested. */
let open: SeededTrade[];
/** One trade with many closed dispute rounds (seq), for the curator's list. */
let closed: SeededTrade;
const CLOSED_ROUNDS = REVIEW_PAGE + 3;

async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await deps.db.connect();
  try {
    await c.query('begin');
    const out = await fn(c);
    await c.query('commit');
    return out;
  } catch (e) {
    await c.query('rollback');
    throw e;
  } finally {
    c.release();
  }
}

async function dispute(code: string, seq: number, openedAt: Date, closedAt: Date | null) {
  await deps.db.query(
    `insert into disputes (code, seq, opened_by, reason, note, opened_at, reply_due_at, ruling_due_at, usd_cents, limit_usd_cents, status, closed_at)
     values ($1, $2, 'buyer', 'paid', '', $3, $3, $3, 41250, 100000, $4, $5)`,
    [code, seq, openedAt, closedAt === null ? 'open' : 'closed', closedAt],
  );
}

beforeAll(async () => {
  ({ app, deps, setNow, close } = await staffApps());
  setNow(T0);
  const o = await seedStaff(deps, { role: 'owner' });
  const m = await seedStaff(deps, { role: 'mod' });
  ownerId = o.id;
  owner = new StaffBrowser(app).withSession((await insertSession(deps, o.id, 'staff')).token);
  mod = new StaffBrowser(app).withSession((await insertSession(deps, m.id, 'staff')).token);
  const buyer = await seedAccount(deps, { loginName: 'pg_buyer_one' });
  const seller = await seedAccount(deps, { loginName: 'pg_seller_one' });
  open = [];
  for (let i = 0; i < 5; i++) open.push(await seedTrade(deps, { sellerId: seller, buyerId: buyer, poster: 'seller' }));
  // Opened at T0+1, +2, +3, +3 (a tie), +4 minutes.
  const at = [1, 2, 3, 3, 4].map((n) => new Date(T0.getTime() + n * MIN));
  for (let i = 0; i < 5; i++) await dispute(open[i]!.code, 1, at[i]!, null);
  closed = await seedTrade(deps, { sellerId: seller, buyerId: buyer, poster: 'seller' });
  // Rounds 1..N closed; rounds 1 and 2 close at the same moment (a tie broken by seq).
  for (let seq = 1; seq <= CLOSED_ROUNDS; seq++) {
    const closedAt = new Date(T0.getTime() + Math.max(2, seq) * MIN);
    await dispute(closed.code, seq, new Date(T0.getTime()), closedAt);
  }
  for (let i = 0; i < 12; i++) {
    await tx((c) => appendLog(c, { at: deps.clock(), actor: { kind: 'staff', id: ownerId, role: 'owner' }, tradeCode: null, action: 'settings.changed', detail: { field: 'large_trade_limit_usd', from: i, to: i + 1 } }));
  }
});
afterAll(async () => close());

type Active = { items: Array<{ code: string; status: string }>; next: string | null };

/** Every active dispute's code, read page by page. */
async function allActive(b: StaffBrowser, limit: number): Promise<{ codes: string[]; pages: number }> {
  const codes: string[] = [];
  let before: string | null = null;
  let pages = 0;
  do {
    const res = await b.get(`/staff/v1/log/active-disputes?limit=${limit}${before ? `&before=${before}` : ''}`);
    expect(res.statusCode, res.body).toBe(200);
    const p = res.json() as Active;
    pages++;
    expect(p.items.length).toBeLessThanOrEqual(limit);
    codes.push(...p.items.map((i) => i.code));
    before = p.next;
  } while (before !== null);
  return { codes, pages };
}

describe('the active disputes, paged newest first (review m7)', () => {
  const expected = () => {
    // Newest opened first; the two opened at +3 min in code order.
    const tie = [open[2]!.code, open[3]!.code].sort();
    return [open[4]!.code, ...tie, open[1]!.code, open[0]!.code];
  };

  it('one page holds them all by default, newest opened first, with no next', async () => {
    const p = (await mod.get('/staff/v1/log/active-disputes')).json() as Active;
    expect(p.items.map((i) => i.code)).toEqual(expected());
    expect(p.next).toBeNull();
    expect(ACTIVE_PAGE).toBe(100);
  });

  it('pages of every size read each dispute once, in order, across the tie', async () => {
    for (const limit of [1, 2, 3, 4, 5, 6]) {
      const { codes, pages } = await allActive(mod, limit);
      expect(codes, `limit ${limit}`).toEqual(expected());
      // A page that ends exactly on the last dispute has no next: never an empty page after it.
      expect(pages, `limit ${limit}`).toBe(Math.ceil(5 / limit));
    }
  });

  it('a cursor typed without dashes or in lower case is the same cursor', async () => {
    const first = (await mod.get('/staff/v1/log/active-disputes?limit=2')).json() as Active;
    const raw = first.next!.replace(/-/g, '').toLowerCase();
    const a = (await mod.get(`/staff/v1/log/active-disputes?limit=2&before=${first.next}`)).json() as Active;
    const b = (await mod.get(`/staff/v1/log/active-disputes?limit=2&before=${raw}`)).json() as Active;
    expect(b).toEqual(a);
  });

  it('a cursor whose dispute closed after its page was read still marks the place', async () => {
    const first = (await mod.get('/staff/v1/log/active-disputes?limit=2')).json() as Active;
    const cursor = first.next!;
    await deps.db.query(`update disputes set status = 'closed', closed_at = $2 where code = $1`, [cursor, deps.clock()]);
    try {
      const rest = (await mod.get(`/staff/v1/log/active-disputes?limit=10&before=${cursor}`)).json() as Active;
      expect(rest.items.map((i) => i.code)).toEqual(expected().slice(2));
    } finally {
      await deps.db.query(`update disputes set status = 'open', closed_at = null where code = $1`, [cursor]);
    }
  });

  it('openings within one millisecond: the cursor compares Postgres microseconds, so the older one is not skipped', async () => {
    // A JS Date keeps milliseconds only: a cursor time read back and sent again would drop the
    // microseconds and skip open[0], opened 300 µs before open[1] in the same millisecond.
    const base = new Date(T0.getTime() + 90 * 1000);
    await deps.db.query(`update disputes set opened_at = $2::timestamptz + interval '400 microseconds' where code = $1`, [open[1]!.code, base]);
    await deps.db.query(`update disputes set opened_at = $2::timestamptz + interval '100 microseconds' where code = $1`, [open[0]!.code, base]);
    try {
      const first = (await mod.get('/staff/v1/log/active-disputes?limit=4')).json() as Active;
      expect(first.next).toBe(open[1]!.code);
      const rest = (await mod.get(`/staff/v1/log/active-disputes?limit=4&before=${first.next}`)).json() as Active;
      expect(rest.items.map((i) => i.code)).toEqual([open[0]!.code]);
    } finally {
      for (const [i, n] of [[0, 1], [1, 2]] as const) await deps.db.query('update disputes set opened_at = $2 where code = $1', [open[i]!.code, new Date(T0.getTime() + n * MIN)]);
    }
  });

  it('an unknown cursor is a 404; a malformed cursor, limit or extra key is a 400', async () => {
    expect((await mod.get('/staff/v1/log/active-disputes?before=ZZZZ-ZZZZ-ZZZZ-ZZZZ')).statusCode).toBe(404);
    for (const qs of ['before=nope', 'before=', 'limit=0', 'limit=101', 'limit=1e2', 'limit=-1', 'page=2', 'before=A&before=B']) {
      expect((await mod.get(`/staff/v1/log/active-disputes?${qs}`)).statusCode, qs).toBe(400);
    }
  });
});

describe('the chain check: on demand only, and as strong as ever (review m7)', () => {
  type Status = { entries: number; headId: string | null; alarm: string | null };
  type Check = { checkedAt: string; chain: { ok: boolean; headId?: string; brokenAt?: string }; entries: number; alarm: string | null };

  it('the page load reads the count, the newest entry and the alarm, and no verdict', async () => {
    const res = await owner.get('/staff/v1/log/integrity');
    expect(res.statusCode, res.body).toBe(200);
    const s = res.json() as Status & Record<string, unknown>;
    const { entries, head } = (
      await deps.db.query<{ entries: number; head: string }>('select count(*)::int as entries, max(id)::text as head from activity_log')
    ).rows[0]!;
    expect(entries).toBeGreaterThanOrEqual(12);
    expect(s).toEqual({ entries, headId: head, alarm: null });
    expect(s).not.toHaveProperty('chain');
  });

  it('the check passes an intact chain; a moderator may run neither; a body is refused', async () => {
    const { entries } = (await deps.db.query<{ entries: number }>('select count(*)::int as entries from activity_log')).rows[0]!;
    const c = (await owner.post('/staff/v1/log/integrity/check', {})).json() as Check;
    expect(c.chain.ok).toBe(true);
    expect(c.entries).toBe(entries);
    expect(c.entries).toBeGreaterThanOrEqual(12);
    expect((await mod.post('/staff/v1/log/integrity/check', {})).statusCode).toBe(403);
    expect((await mod.get('/staff/v1/log/integrity')).statusCode).toBe(403);
    expect((await owner.post('/staff/v1/log/integrity/check', { from: '1' })).statusCode).toBe(400);
  });

  /** Edits rows as the superuser with the triggers off, then puts them back. */
  async function tampered(fn: () => Promise<void>, check: () => Promise<void>) {
    const saved = (await deps.db.query('select id, detail, prev_hash, hash from activity_log order by id')).rows as Array<{ id: string; detail: string; prev_hash: Buffer | null; hash: Buffer }>;
    await deps.db.query('alter table activity_log disable trigger user');
    try {
      await fn();
      await check();
    } finally {
      for (const r of saved) await deps.db.query('update activity_log set detail = $2, prev_hash = $3, hash = $4 where id = $1', [r.id, r.detail, r.prev_hash, r.hash]);
      await deps.db.query('alter table activity_log enable trigger user');
    }
    expect((await verifyLogChain(deps.db)).ok).toBe(true);
  }

  it('catches an old row whose text changed: brokenAt is that row, while the page load still reads no verdict', async () => {
    const ids = (await deps.db.query<{ id: string }>('select id::text as id from activity_log l order by l.id')).rows.map((r) => r.id);
    await tampered(
      async () => {
        await deps.db.query(`update activity_log set detail = $2 where id = $1`, [ids[1], JSON.stringify({ field: 'large_trade_limit_usd', from: 1, to: 99 })]);
      },
      async () => {
        expect((await owner.get('/staff/v1/log/integrity')).json()).not.toHaveProperty('chain');
        const c = (await owner.post('/staff/v1/log/integrity/check', {})).json() as Check;
        expect(c.chain).toEqual({ ok: false, brokenAt: ids[1] });
      },
    );
  });

  it('catches an old row rewritten and re-chained up to a checkpoint, which a check from that checkpoint would pass', async () => {
    const rows = (
      await deps.db.query<{ id: string; at: Date; actor_kind: 'staff'; actor_id: string; actor_role: string; trade_code: string | null; action: string; detail: string; hash: Buffer }>(
        'select id::text as id, at, actor_kind, actor_id::text as actor_id, actor_role, trade_code, action, detail, hash from activity_log l order by l.id',
      )
    ).rows;
    const head = rows[rows.length - 1]!;
    const checkpoint = { id: head.id, hash: head.hash.toString('hex') };
    await tampered(
      async () => {
        // Row 2 says something else; rows 2 .. head-1 are re-hashed so each links to the one before.
        let prev: Buffer = rows[0]!.hash;
        for (let i = 1; i < rows.length - 1; i++) {
          const r = rows[i]!;
          const detail = i === 1 ? JSON.stringify({ field: 'large_trade_limit_usd', from: 1, to: 99 }) : r.detail;
          const hash = chainHash(prev, { id: r.id, at: r.at, actorKind: r.actor_kind, actorId: r.actor_id, actorRole: r.actor_role, tradeCode: r.trade_code, action: r.action, detail });
          await deps.db.query('update activity_log set detail = $2, prev_hash = $3, hash = $4 where id = $1', [r.id, detail, prev, hash]);
          prev = hash;
        }
      },
      async () => {
        // What an incremental check from the newest checkpoint would say: nothing wrong.
        expect((await verifyLogChain(deps.db, checkpoint)).ok).toBe(true);
        // The owner's check re-hashes from the first row: the head no longer links to the row before it.
        const c = (await owner.post('/staff/v1/log/integrity/check', {})).json() as Check;
        expect(c.chain).toEqual({ ok: false, brokenAt: head.id });
      },
    );
  });
});

describe("the training curator's list, paged newest closed first (re-review m3)", () => {
  type Review = { items: Array<{ id: string; status: string }>; next: string | null };
  const idOf = (seq: number) => trainingId(deps.config.trainingIdKey, closed.code, seq);
  /** Newest closed first: seq N..3, then 2 and 1 (closed at the same moment) by seq, descending. */
  const expected = () => Array.from({ length: CLOSED_ROUNDS }, (_, i) => idOf(CLOSED_ROUNDS - i));

  it('the first page holds REVIEW_PAGE cases and a cursor; the next holds the rest; no case twice, none missed', async () => {
    const one = (await owner.get('/staff/v1/training/review')).json() as Review;
    expect(one.items).toHaveLength(REVIEW_PAGE);
    expect(one.next).toBe(one.items[REVIEW_PAGE - 1]!.id);
    const two = (await owner.get(`/staff/v1/training/review?before=${one.next}`)).json() as Review;
    expect(two.items).toHaveLength(CLOSED_ROUNDS - REVIEW_PAGE);
    expect(two.next).toBeNull();
    expect([...one.items, ...two.items].map((i) => i.id)).toEqual(expected());
    // The trade code is never in an answer, the cursor included.
    expect(JSON.stringify([one, two])).not.toContain(closed.code);
  });

  it('a cursor on the tie reads the tied case after it, then nothing', async () => {
    const p = (await owner.get(`/staff/v1/training/review?before=${idOf(2)}`)).json() as Review;
    expect(p).toEqual({ items: [expect.objectContaining({ id: idOf(1), status: 'unmarked' })], next: null });
    expect((await owner.get(`/staff/v1/training/review?before=${idOf(1)}`)).json()).toEqual({ items: [], next: null });
  });

  it('closings within one millisecond: the cursor compares Postgres microseconds, so the older one is not skipped', async () => {
    const base = new Date(T0.getTime() + 4 * MIN);
    await deps.db.query(`update disputes set closed_at = $2::timestamptz + interval '400 microseconds' where code = $1 and seq = 5`, [closed.code, base]);
    await deps.db.query(`update disputes set closed_at = $2::timestamptz + interval '100 microseconds' where code = $1 and seq = 4`, [closed.code, base]);
    try {
      const p = (await owner.get(`/staff/v1/training/review?before=${idOf(5)}`)).json() as Review;
      expect(p.items.map((i) => i.id)).toEqual([idOf(4), idOf(3), idOf(2), idOf(1)]);
    } finally {
      for (const seq of [4, 5]) await deps.db.query('update disputes set closed_at = $3 where code = $1 and seq = $2', [closed.code, seq, new Date(T0.getTime() + seq * MIN)]);
    }
  });

  it('an unknown cursor is a 404; a malformed one or another key is a 400; only a curator reads it', async () => {
    expect((await owner.get(`/staff/v1/training/review?before=${'0'.repeat(32)}`)).statusCode).toBe(404);
    for (const qs of ['before=xyz', `before=${'A'.repeat(32)}`, 'page=2']) expect((await owner.get(`/staff/v1/training/review?${qs}`)).statusCode, qs).toBe(400);
    expect((await mod.get(`/staff/v1/training/review?before=${idOf(2)}`)).statusCode).toBe(403);
  });
});

// Re-review m3: the scan of every closed dispute (to name a case by its opaque id) is the curator's
// only (training.curate, the owner by role). Every reader route goes through the stored id on a
// curation row that still fits, and hands out no id a reader could not open.
describe('readers go through the stored id only; the scan is the curator\'s (re-review m3)', () => {
  type Items = { items: Array<{ id: string }>; next: string | null };
  const idOf = (seq: number) => trainingId(deps.config.trainingIdKey, closed.code, seq);
  /** Seq 4 is the last row of the reader's first page (newest closed first): it goes stale. Seq 3 is left unmarked. */
  const STALE = 4;
  const UNMARKED = 3;
  let reader: StaffBrowser;
  let senior: StaffBrowser;

  beforeAll(async () => {
    expect(CLOSED_ROUNDS - (TRAINING_PAGE - 1)).toBe(STALE);
    for (let seq = 1; seq <= CLOSED_ROUNDS; seq++) {
      if (seq === UNMARKED) continue;
      const r = (await owner.get(`/staff/v1/training/review/${idOf(seq)}`)).json() as { reviewTag: string };
      expect((await owner.send('PUT', `/staff/v1/training/review/${idOf(seq)}`, { masks: [], reviewTag: r.reviewTag })).statusCode).toBe(200);
    }
    // A field the curator never saw: the curation no longer fits, so the case is hidden (stale).
    await deps.db.query('update disputes set note = $3 where code = $1 and seq = $2', [closed.code, STALE, 'STALE-SENTINEL added after curation']);
    // Every per-person box on a moderator and a senior (training.curate is not one: the store refuses it).
    const grants = [...GRANTABLE_PERMS];
    const m = await seedStaff(deps, { role: 'mod', grants });
    const s = await seedStaff(deps, { role: 'senior', grants });
    reader = new StaffBrowser(app).withSession((await insertSession(deps, m.id, 'staff')).token);
    senior = new StaffBrowser(app).withSession((await insertSession(deps, s.id, 'staff')).token);
  });

  afterAll(async () => {
    await deps.db.query('delete from training_cases where code = $1', [closed.code]);
    await deps.db.query("update disputes set note = '' where code = $1 and seq = $2", [closed.code, STALE]);
  });

  it('GET /staff/v1/training: full pages of readable cases; the cursor is never a hidden case', async () => {
    const one = (await reader.get('/staff/v1/training')).json() as Items;
    expect(one.items).toHaveLength(TRAINING_PAGE);
    expect(one.next).toBe(one.items[TRAINING_PAGE - 1]!.id);
    const two = (await reader.get(`/staff/v1/training?before=${one.next}`)).json() as Items;
    expect(two.next).toBeNull();
    const seen = [...one.items, ...two.items].map((i) => i.id);
    const readable = Array.from({ length: CLOSED_ROUNDS }, (_, i) => CLOSED_ROUNDS - i).filter((s) => s !== STALE && s !== UNMARKED).map(idOf);
    expect(seen).toEqual(readable);
    const body = JSON.stringify([one, two]);
    for (const hidden of [idOf(STALE), idOf(UNMARKED), closed.code, 'STALE-SENTINEL']) expect(body).not.toContain(hidden);
  });

  it('GET /staff/v1/training?before=: a stale, unmarked or unknown case is not a cursor (404); the curator\'s list takes the unmarked one', async () => {
    for (const id of [idOf(STALE), idOf(UNMARKED), '0'.repeat(32)]) {
      for (const b of [reader, mod, senior]) expect((await b.get(`/staff/v1/training?before=${id}`)).statusCode, id).toBe(404);
    }
    expect((await owner.get(`/staff/v1/training?before=${idOf(UNMARKED)}`)).statusCode).toBe(404);
    expect((await owner.get(`/staff/v1/training/review?before=${idOf(UNMARKED)}`)).statusCode).toBe(200);
  });

  it('GET /staff/v1/training?before=: closings within one millisecond are compared in Postgres microseconds', async () => {
    const base = new Date(T0.getTime() + 6 * MIN);
    await deps.db.query(`update disputes set closed_at = $2::timestamptz + interval '400 microseconds' where code = $1 and seq = 7`, [closed.code, base]);
    await deps.db.query(`update disputes set closed_at = $2::timestamptz + interval '100 microseconds' where code = $1 and seq = 6`, [closed.code, base]);
    try {
      const p = (await reader.get(`/staff/v1/training?before=${idOf(7)}`)).json() as Items;
      expect(p.items.map((i) => i.id)).toEqual([6, 5, 2, 1].map(idOf));
    } finally {
      for (const seq of [6, 7]) await deps.db.query('update disputes set closed_at = $3 where code = $1 and seq = $2', [closed.code, seq, new Date(T0.getTime() + seq * MIN)]);
    }
  });

  it('GET /staff/v1/training/:id: only a marked case whose curation fits; never a closed case found by the scan', async () => {
    expect((await reader.get(`/staff/v1/training/${idOf(5)}`)).statusCode).toBe(200);
    for (const id of [idOf(STALE), idOf(UNMARKED)]) {
      for (const b of [reader, mod, senior, owner]) expect((await b.get(`/staff/v1/training/${id}`)).statusCode, id).toBe(404);
    }
  });

  it('the curator routes (GET /review, GET, PUT and DELETE /review/:id) refuse every reader, whatever boxes they hold', async () => {
    const tag = ((await owner.get(`/staff/v1/training/review/${idOf(UNMARKED)}`)).json() as { reviewTag: string; status: string });
    expect(tag.status).toBe('unmarked');
    for (const b of [reader, mod, senior]) {
      expect((await b.get('/staff/v1/training/review')).statusCode).toBe(403);
      expect((await b.get(`/staff/v1/training/review?before=${idOf(5)}`)).statusCode).toBe(403);
      for (const id of [idOf(UNMARKED), idOf(STALE), idOf(5)]) {
        expect((await b.get(`/staff/v1/training/review/${id}`)).statusCode, id).toBe(403);
        expect((await b.send('PUT', `/staff/v1/training/review/${id}`, { masks: [], reviewTag: tag.reviewTag })).statusCode, id).toBe(403);
        expect((await b.send('DELETE', `/staff/v1/training/review/${id}`)).statusCode, id).toBe(403);
      }
    }
    // Nothing changed: the unmarked case is still unmarked, the marked one still readable.
    expect((await deps.db.query('select 1 from training_cases where code = $1 and seq = $2', [closed.code, UNMARKED])).rowCount).toBe(0);
    expect((await reader.get(`/staff/v1/training/${idOf(5)}`)).statusCode).toBe(200);
    expect(((await owner.get(`/staff/v1/training/review/${idOf(STALE)}`)).json() as { status: string }).status).toBe('stale');
  });

  describe('scan cap (TRAINING_SCAN_CAP)', () => {
    /** The trade of the scan-cap tests: N closed cases, all marked, closed after every other case (seq N newest). */
    let gap: SeededTrade;
    const N = 483;
    const gid = (seq: number) => trainingId(deps.config.trainingIdKey, gap.code, seq);
    type Mark = 'ok' | 'stale';
    const tags = (m: Mark) => (m === 'ok' ? '{}' : '{"note":"0"}');
    /** Marks every gap case stale, then the given seqs readable. */
    const only = async (...readable: number[]) => {
      await deps.db.query(`update training_cases set field_tags = $2::jsonb where code = $1`, [gap.code, tags('stale')]);
      await deps.db.query(`update training_cases set field_tags = $3::jsonb where code = $1 and seq = any($2::int[])`, [gap.code, readable, tags('ok')]);
    };

    beforeAll(async () => {
      const gapSeller = await seedAccount(deps, { loginName: 'pg_gap_seller' });
      const gapBuyer = await seedAccount(deps, { loginName: 'pg_gap_buyer' });
      gap = await seedTrade(deps, { sellerId: gapSeller, buyerId: gapBuyer, poster: 'seller' });
      const base = new Date(T0.getTime() + 24 * 60 * MIN);
      await deps.db.query(
        `insert into disputes (code, seq, opened_by, reason, note, opened_at, reply_due_at, ruling_due_at, usd_cents, limit_usd_cents, status, closed_at)
         select $1, s, 'buyer', 'paid', '', $2, $2, $2, 41250, 100000, 'closed', $2::timestamptz + s * interval '1 second' from generate_series(1, $3::int) s`,
        [gap.code, base, N],
      );
      const seqs = Array.from({ length: N }, (_, i) => i + 1);
      // A readable curation reviewed no fields (none here); a stale one names a field the case no longer has.
      await deps.db.query(
        `insert into training_cases (code, seq, training_id, field_tags, marked_by, marked_at)
         select $1, s, t, $4::jsonb, $5, $6 from unnest($2::int[], $3::text[]) as x(s, t)`,
        [gap.code, seqs, seqs.map(gid), tags('stale'), ownerId, base],
      );
    });

    afterAll(async () => {
      if (!gap) return;
      await deps.db.query('delete from training_cases where code = $1', [gap.code]);
      await deps.db.query('delete from disputes where code = $1', [gap.code]);
    });

    it('GET /staff/v1/training reads at most TRAINING_SCAN_CAP rows: a short page, `next` readable, and paging still reaches the cases behind', async () => {
      expect(TRAINING_SCAN_CAP).toBe(5 * TRAINING_PAGE);
      // A trade closed after every other case, newest first: R0, 240 stale, R1, 240 stale, R2
      // (more than 5 pages of stale cases in front of R2), then the earlier cases.
      const R = { R0: N, R1: N - 241, R2: 1 };
      await only(R.R0, R.R1, R.R2);
      const one = (await reader.get('/staff/v1/training')).json() as Items;
      expect(one).toEqual({ items: [expect.objectContaining({ id: gid(R.R0) }), expect.objectContaining({ id: gid(R.R1) })], next: gid(R.R1) });
      const two = (await reader.get(`/staff/v1/training?before=${one.next}`)).json() as Items;
      expect(two.items.length).toBeLessThan(TRAINING_PAGE);
      expect(two.items[0]!.id).toBe(gid(R.R2));
      expect(two.next).toBe(two.items[two.items.length - 1]!.id);
      expect((await reader.get(`/staff/v1/training/${two.next}`)).statusCode).toBe(200);
      // Paging on reaches every readable case, each once, and ends.
      const seen = [...one.items, ...two.items].map((i) => i.id);
      let next = two.next;
      while (next !== null) {
        const p = (await reader.get(`/staff/v1/training?before=${next}`)).json() as Items;
        seen.push(...p.items.map((i) => i.id));
        next = p.next;
      }
      const earlier = Array.from({ length: CLOSED_ROUNDS }, (_, i) => CLOSED_ROUNDS - i).filter((q) => q !== STALE && q !== UNMARKED).map(idOf);
      expect(seen).toEqual([gid(R.R0), gid(R.R1), gid(R.R2), ...earlier]);
      // A run of hidden cases longer than the cap with nothing readable in it ends the list there.
      await deps.db.query(`update training_cases set field_tags = '{"note":"0"}' where code = $1 and seq = $2`, [gap.code, R.R1]);
      const short = (await reader.get('/staff/v1/training')).json() as Items;
      expect(short).toEqual({ items: [expect.objectContaining({ id: gid(R.R0) })], next: gid(R.R0) });
      expect((await reader.get(`/staff/v1/training?before=${gid(R.R0)}`)).json()).toEqual({ items: [], next: null });
    });

    it('GET /staff/v1/training: the cap boundary is exactly TRAINING_SCAN_CAP rows, and a list that ends at it is not capped', async () => {
      const get = async (before?: string) => (await reader.get(`/staff/v1/training${before ? `?before=${before}` : ''}`)).json() as Items;
      const CAP = TRAINING_SCAN_CAP;
      // Newest first, the row at position k (from 1) after the cursor gid(N) is gid(N - k); with no cursor, gid(N) is position 1.
      await only(N, N - CAP);
      // (2) From the top: gid(N) at position 1, the other readable case at position CAP + 1: it is not on this page...
      expect(await get()).toEqual({ items: [expect.objectContaining({ id: gid(N) })], next: gid(N) });
      // (1) ...and after the cursor it sits at position CAP exactly: it is on that page, and the page is capped.
      expect(await get(gid(N))).toEqual({ items: [expect.objectContaining({ id: gid(N - CAP) })], next: gid(N - CAP) });

      // (3) Exactly CAP rows after a cursor, then none: the list ends there, uncapped. The earlier
      // trade's cases are made stale for this, so the CAP rows are gap seqs 1..(CAP - 52) and those 52.
      const earlier = await deps.db.query<{ seq: number; field_tags: unknown }>('select seq, field_tags from training_cases where code = $1', [closed.code]);
      const cursor = CAP - earlier.rowCount! + 1;
      try {
        await deps.db.query(`update training_cases set field_tags = $2::jsonb where code = $1`, [closed.code, tags('stale')]);
        await only(cursor);
        expect(await get(gid(cursor))).toEqual({ items: [], next: null });
        // The oldest of those CAP rows readable: it is the CAP-th row read, and nothing is left unread, so `next` is null.
        const oldest = (await deps.db.query<{ seq: number }>(
          `select tc.seq from training_cases tc join disputes d on d.code = tc.code and d.seq = tc.seq where tc.code = $1 and d.status = 'closed' order by d.closed_at, d.code, d.seq limit 1`,
          [closed.code],
        )).rows[0]!.seq;
        expect(oldest).toBe(1);
        await deps.db.query(`update training_cases set field_tags = $2::jsonb where code = $1 and seq = 1`, [closed.code, JSON.stringify(earlier.rows.find((r) => r.seq === 1)!.field_tags)]);
        expect(await get(gid(cursor))).toEqual({ items: [expect.objectContaining({ id: idOf(1) })], next: null });
      } finally {
        for (const r of earlier.rows) await deps.db.query('update training_cases set field_tags = $3::jsonb where code = $1 and seq = $2', [closed.code, r.seq, JSON.stringify(r.field_tags)]);
      }
    });
  });
});

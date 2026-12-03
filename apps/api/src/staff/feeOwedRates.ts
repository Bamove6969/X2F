import { FEE_OWED_RATE_FIELDS, feeOwedRatesProblem, type FeeOwedRateSettings, type KeyTapIntent } from '@x2f/staff';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { withTx } from '../auth/liveSession.js';
import type { Queryable } from '../db/pool.js';
import { FEE_OWED_RATE_KEYS, loadFeeOwedRates } from '../disputes/feeOwed.js';
import { ApiError } from '../errors.js';
import { appendLog } from '../log/append.js';
import { requireStaff, type StaffContext } from './guard.js';
import { consumeKeyTap } from './keyTap.js';

/**
 * Owner (Jess, 2 Dec 2026; docs/lien-recovery.md "Owed fees"): the owed-fee collection rates, owner
 * settings on the staff API, built as the starter limits (starterLimits.ts). They live in
 * `owner_settings` (migration 996 writes the defaults; a missing or out-of-range row is the default,
 * @x2f/staff FEE_OWED_RATE_DEFAULTS: 50% for the first 7 days of a debt, 75% after).
 *
 * The PUT names every number (FEE_OWED_RATE_FIELDS) and a tap `fee-owed-rates` bound to exactly them,
 * since they decide how much of a debtor's later trades X2F takes (a stolen owner session without
 * the key must not raise them). Each changed number appends one `settings.changed` `{ field, from,
 * to }`. Nothing changed: no tap is needed, nothing is logged. A change applies to trades taken after
 * it: a trade's rate is pinned at take (`fee_owed_holds.rate_bps`, the signed terms).
 *
 * - `GET /staff/v1/fee-owed-rates` → `{ ...FeeOwedRateSettings, updatedAt }`.
 * - `PUT /staff/v1/fee-owed-rates { ...FeeOwedRateSettings, tapId }` → the same view after it. 400
 *   `bad-request` (with `field`) for a number out of bounds, 403 `tap-invalid` without a valid tap.
 * Perm `settings.write` (the owner).
 */

export interface FeeOwedRatesView extends FeeOwedRateSettings {
  updatedAt: string | null;
}

const KEYS = FEE_OWED_RATE_FIELDS.map((f) => FEE_OWED_RATE_KEYS[f]);

async function viewOf(q: Queryable): Promise<FeeOwedRatesView> {
  const s = await loadFeeOwedRates(q);
  const { rows } = await q.query<{ at: Date | null }>('select max(updated_at) as at from owner_settings where key = any($1)', [KEYS]);
  return { ...s, updatedAt: rows[0]?.at?.toISOString() ?? null };
}

const badRequest = (field?: string): ApiError => new ApiError(400, 'bad-request', field ? { field } : undefined);

/** The PUT body: every rate number (whole, in bounds) and the `tapId`. */
export function parseFeeOwedRates(body: unknown): { next: FeeOwedRateSettings; tapId: string } {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw badRequest();
  const r = body as Record<string, unknown>;
  if (Object.keys(r).sort().join(',') !== [...FEE_OWED_RATE_FIELDS, 'tapId'].sort().join(',')) throw badRequest();
  const next = {} as FeeOwedRateSettings;
  for (const f of FEE_OWED_RATE_FIELDS) {
    const v = r[f];
    if (typeof v !== 'number') throw badRequest(f);
    next[f] = v;
  }
  const problem = feeOwedRatesProblem(next);
  if (problem !== null) throw badRequest(problem.field);
  if (typeof r.tapId !== 'string') throw badRequest('tapId');
  return { next, tapId: r.tapId };
}

export function feeOwedRatesIntent(s: FeeOwedRateSettings): KeyTapIntent {
  return { kind: 'fee-owed-rates', firstRateBps: s.firstRateBps, laterRateBps: s.laterRateBps, stepDays: s.stepDays };
}

/**
 * Saves the rates for the owner in `client`'s transaction: the settings row is locked as the owner's
 * settings mutex, the tap consumed for any change, the changed rows upserted and each change logged.
 */
export async function changeFeeOwedRates(
  client: pg.PoolClient,
  actor: Pick<StaffContext, 'accountId' | 'role'>,
  input: { next: FeeOwedRateSettings; tapId: string; sessionId?: string },
  now: Date,
): Promise<void> {
  await client.query('select 1 from settings where id = 1 for update');
  const cur = await loadFeeOwedRates(client);
  const changed = FEE_OWED_RATE_FIELDS.filter((f) => cur[f] !== input.next[f]);
  if (changed.length === 0) return;
  await consumeKeyTap(client, input.tapId, actor.accountId, feeOwedRatesIntent(input.next), now, input.sessionId !== undefined ? { sessionId: input.sessionId } : {});
  for (const f of changed) {
    await client.query(
      `insert into owner_settings (key, value, updated_at) values ($1, $2, $3)
         on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at`,
      [FEE_OWED_RATE_KEYS[f], input.next[f], now],
    );
  }
  for (const f of changed) {
    await appendLog(client, { at: now, actor: { kind: 'staff', id: actor.accountId, role: actor.role }, tradeCode: null, action: 'settings.changed', detail: { field: f, from: cur[f], to: input.next[f] } });
  }
}

export function staffFeeOwedRateRoutes(app: FastifyInstance): void {
  const perm = 'settings.write' as const;
  const opts = { config: { perm }, preHandler: requireStaff(perm) };
  app.get('/staff/v1/fee-owed-rates', opts, async (req) => viewOf(req.server.deps.db));
  app.put('/staff/v1/fee-owed-rates', opts, async (req) => {
    const input = parseFeeOwedRates(req.body);
    const { db, clock } = req.server.deps;
    await withTx(db, (c) => changeFeeOwedRates(c, req.staff, { ...input, sessionId: req.auth.sessionId }, clock()));
    return viewOf(db);
  });
}

import { FEE_OWED_RATE_DEFAULTS, feeOwedRateInBounds, type FeeOwedRateSettings } from '@x2f/staff';
import { WATCH_CLOSED_DAYS, expectedBuyerFeeOwed, expectedSellerFeeOwed, feeOwedRateFor } from '@x2f/trade';
import type pg from 'pg';
import type { Queryable } from '../db/pool.js';
import { ApiError } from '../errors.js';
import type { LogAction } from '../log/actions.js';
import { appendLog } from '../log/append.js';
import type { RetentionJob } from '../retention.js';
import { bookOwedFeeCollected } from '../staff/revenue.js';
import { HOLD_COUNTS_SQL, type DebtorSide, type TradeEnd } from './recovery.js';

/**
 * Owed fees collected from the debtor's later trades (Revision 2026-10-29c, R41; Plan 3 "Fees",
 * Plan 4 Task 12; docs/lien-recovery.md "Owed fees"; migration 996). A `fees_owed` row is the 1% a
 * dispute loser with nothing in the escrow still owes (disputes/lien.ts writes it). The owner's rule
 * (Jess, 2 Dec 2026) and lead defaults, arithmetic in @x2f/trade feeOwed.ts:
 *
 * - The rate: the owner's settings (`loadFeeOwedRates`: 50% for the debt's first 7 days, 75% after),
 *   chosen at take from the age of the debtor's oldest debt with anything left (`feeOwedRateFor`)
 *   and pinned in the holds (`fee_owed_holds.rate_bps`) and the signed terms.
 * - At take, a debtor who BUYS pays `expectedBuyerFeeOwed`: min(floor(proceeds × rate), the
 *   remaining debt, what its proceeds still allow after a lien recovery) (liens first,
 *   `FEE_OWED_BEFORE_LIENS`; a 100% lien leaves nothing, so the fee waits). A debtor who SELLS funds
 *   `expectedSellerFeeOwed` on top of amount + fee: min(floor(amount at take × rate), the remaining
 *   debt, the amount less a seller lien recovery). No floor. The figure is reserved against the debtor's
 *   owed fees, oldest first (`fee_owed_holds`, one per debt, trade and side), under each owed fee's
 *   row lock (after the liens': trade -> dispute -> totals -> accounts -> liens and owed fees ->
 *   chats), so two trades never reserve the same remainder.
 * - The debtor accepts the figure before committing, as for a lien (review B1): the taker's quote
 *   reads the preview and the take sends it (409 `fee-owed-changed` on any other); a posting seller
 *   sends it with the wallet route; a posting buyer's device accepts only signed terms that carry
 *   the figure it confirmed. The signed terms carry `buyerFeeOwedAtomic` / `sellerFeeOwedAtomic`;
 *   the moderation service signs them only against its own record of the debts (apps/moderation
 *   feeOwed.ts), never on this API's word.
 * - Evidence before enforcement (owner rule 4): only the chain-observed settled payout of a
 *   completed trade (`release`, `dispute-buyer`) collects (`settleFeeOwed`): the holds become
 *   `collected`, `fees_owed.collected_atomic` rises (settled at the amount) and the revenue ledger
 *   books it on the collecting trade (`bookOwedFeeCollected`). A refund, or a close before any
 *   escrow, releases the holds; a close with an escrow keeps a buyer's holds while late coins could
 *   still be ruled for the buyer (as a lien recovery, review M2) and releases a seller's at once.
 */

export interface FeeOwedPart {
  feeOwedId: string;
  amountAtomic: bigint;
}

/** What a trade reserves for one side's owed fees: the figure the signed terms carry and its parts per debt (oldest first). */
export interface FeeOwedPick {
  totalAtomic: bigint;
  /** The rate the figure was worked out at (basis points), pinned in the holds and the signed terms. */
  rateBps: number;
  parts: FeeOwedPart[];
}

/** The `owner_settings` key of each collection rate (migration 996; the owner changes them in Settings). */
export const FEE_OWED_RATE_KEYS: Readonly<Record<keyof FeeOwedRateSettings, string>> = Object.freeze({
  firstRateBps: 'fee_owed_first_rate_bps',
  laterRateBps: 'fee_owed_later_rate_bps',
  stepDays: 'fee_owed_step_days',
});

/** The owner's collection rates; each missing or out-of-range row falls back to its default (@x2f/staff FEE_OWED_RATE_DEFAULTS). */
export async function loadFeeOwedRates(db: Queryable): Promise<FeeOwedRateSettings> {
  const { rows } = await db.query<{ key: string; value: string }>('select key, value from owner_settings where key = any($1)', [Object.values(FEE_OWED_RATE_KEYS)]);
  const out = { ...FEE_OWED_RATE_DEFAULTS };
  for (const name of Object.keys(FEE_OWED_RATE_KEYS) as (keyof FeeOwedRateSettings)[]) {
    const raw = rows.find((r) => r.key === FEE_OWED_RATE_KEYS[name])?.value;
    const n = raw === undefined ? NaN : Number(raw);
    if (feeOwedRateInBounds(name, n)) out[name] = n;
  }
  return out;
}

/** A log entry for the caller to append last (append.ts: the log lock is taken just before the commit). */
export interface FeeOwedLog {
  action: Extract<LogAction, `fee.${string}`>;
  detail: Record<string, string>;
}

const DAY_MS = 86_400_000;

/**
 * The account's open owed fees (oldest first) and what is free of each: amount − collected − holds
 * that still count (`HOLD_COUNTS_SQL`). With `lock` the rows are locked `for update`.
 */
async function openDebts(c: Queryable, accountId: string, now: Date, lock: boolean): Promise<Array<{ id: string; createdAt: Date; free: bigint }>> {
  const closedBefore = new Date(now.getTime() - WATCH_CLOSED_DAYS * DAY_MS);
  const { rows } = await c.query<{ id: string; created_at: Date; amount_atomic: string; collected_atomic: string; held: string }>(
    `select f.id::text, f.created_at, f.amount_atomic::text, f.collected_atomic::text,
            (select coalesce(sum(h.amount_atomic), 0) from fee_owed_holds h where h.fee_owed_id = f.id and ${HOLD_COUNTS_SQL('h', '$2')})::text as held
       from fees_owed f
      where f.account_id = $1 and f.settled_at is null
      order by f.created_at, f.id
      ${lock ? 'for update of f' : ''}`,
    [accountId, closedBefore],
  );
  return rows.map((r) => {
    const free = BigInt(r.amount_atomic) - BigInt(r.collected_atomic) - BigInt(r.held);
    return { id: r.id, createdAt: r.created_at, free: free > 0n ? free : 0n };
  });
}

/**
 * Spreads `figure(left, rate)` over the debts oldest first; null when nothing is owed or the figure is
 * 0 (a lien took the room, or the trade is too small). The rate is the owner's for the age at `now` of
 * the oldest debt with anything left (the one this trade collects first); the settings are read in
 * the caller's transaction, so the take uses one value throughout.
 */
async function pick(c: Queryable, accountId: string, now: Date, lock: boolean, figure: (leftAtomic: bigint, rateBps: number) => bigint): Promise<FeeOwedPick | null> {
  const debts = (await openDebts(c, accountId, now, lock)).filter((d) => d.free > 0n);
  const left = debts.reduce((a, d) => a + d.free, 0n);
  if (left === 0n) return null;
  const rateBps = feeOwedRateFor(debts[0]!.createdAt, now, await loadFeeOwedRates(c));
  let total = figure(left, rateBps);
  if (total <= 0n) return null;
  if (total > left) total = left;
  const parts: FeeOwedPart[] = [];
  let rest = total;
  for (const d of debts) {
    if (rest === 0n) break;
    const take = d.free < rest ? d.free : rest;
    parts.push({ feeOwedId: d.id, amountAtomic: take });
    rest -= take;
  }
  return { totalAtomic: total, rateBps, parts };
}

/**
 * The owed fee a buying debtor pays on this trade (`expectedBuyerFeeOwed`): `proceedsAtomic` is what
 * a release pays the buyer, `lienRecoveryAtomic` this trade's buyer lien recovery (0 when the fee
 * comes first). With `lock`, inside the take's transaction; without, for the buyer's quote.
 */
export async function pickBuyerFeeOwed(c: Queryable, a: { buyerId: string; proceedsAtomic: bigint; lienRecoveryAtomic: bigint; now: Date }, lock: boolean): Promise<FeeOwedPick | null> {
  return pick(c, a.buyerId, a.now, lock, (left, rateBps) => expectedBuyerFeeOwed({ proceedsAtomic: a.proceedsAtomic, lienRecoveryAtomic: a.lienRecoveryAtomic, leftAtomic: left, rateBps }));
}

/** The owed fee a selling debtor funds on this trade (`expectedSellerFeeOwed`) on top of amount + fee and any lien extra. */
export async function pickSellerFeeOwed(c: Queryable, a: { sellerId: string; takeAmountAtomic: bigint; sellerLienRecoveryAtomic: bigint; now: Date }, lock: boolean): Promise<FeeOwedPick | null> {
  return pick(c, a.sellerId, a.now, lock, (left, rateBps) => expectedSellerFeeOwed({ takeAmountAtomic: a.takeAmountAtomic, sellerLienRecoveryAtomic: a.sellerLienRecoveryAtomic, leftAtomic: left, rateBps }));
}

/** Review B1 for owed fees: the figure the debtor accepted (null: not asked here) must be exactly the trade's. 409 `fee-owed-changed` otherwise. */
export function checkFeeOwedAccepted(figure: FeeOwedPick | null, accepted: bigint | null): void {
  if (accepted !== null && (figure?.totalAtomic ?? 0n) !== accepted) throw new ApiError(409, 'fee-owed-changed');
}

/** Writes the trade's holds for `p` (one per debt, each with the pinned rate) and returns the log entries for the caller to append last. */
export async function holdFeeOwed(c: pg.PoolClient, code: string, side: DebtorSide, p: FeeOwedPick, now: Date): Promise<FeeOwedLog[]> {
  const logs: FeeOwedLog[] = [];
  for (const part of p.parts) {
    await c.query(
      'insert into fee_owed_holds (fee_owed_id, trade_code, debtor_side, amount_atomic, rate_bps, created_at) values ($1, $2, $3, $4, $5, $6)',
      [part.feeOwedId, code, side, part.amountAtomic.toString(), p.rateBps, now],
    );
    logs.push({ action: 'fee.owed-reserved', detail: { feeOwedId: part.feeOwedId, amountAtomic: part.amountAtomic.toString(), side, rateBps: String(p.rateBps) } });
  }
  return logs;
}

/**
 * The owed fees the trade's signed terms carry: the buyer's is the sum of its open buyer holds; the
 * seller's is the trade's fixed `seller_fee_owed_atomic` (its funding plan). 0: none.
 */
export async function feeOwedForTerms(q: Queryable, code: string): Promise<{ buyerAtomic: bigint; sellerAtomic: bigint }> {
  const { rows } = await q.query<{ buyer: string; seller: string | null }>(
    `select (select coalesce(sum(h.amount_atomic), 0) from fee_owed_holds h where h.trade_code = $1 and h.debtor_side = 'buyer' and h.status = 'open')::text as buyer,
            (select t.seller_fee_owed_atomic::text from trades t where t.code = $1) as seller`,
    [code],
  );
  return { buyerAtomic: BigInt(rows[0]?.buyer ?? '0'), sellerAtomic: BigInt(rows[0]?.seller ?? '0') };
}

/** The owed fee a trade reserved for `side` and may still collect or collected (not released), for that party's own view; null when none. */
export async function reservedFeeOwedAtomic(q: Queryable, code: string, side: DebtorSide): Promise<bigint | null> {
  const { rows } = await q.query<{ s: string | null }>(
    `select sum(amount_atomic)::text as s from fee_owed_holds where trade_code = $1 and debtor_side = $2 and status <> 'released'`,
    [code, side],
  );
  const s = rows[0]?.s ?? null;
  return s === null ? null : BigInt(s);
}

/**
 * The trade ended (as `settleRecovery`, called right after it in the same transaction). `completed`:
 * each open hold is collected: `fees_owed.collected_atomic` rises by what was still owed of it
 * (settled at the amount), the revenue ledger books it on this trade, and anything past what was
 * owed (a late payout after the hold stopped counting) is logged `fee.owed-over-collected`.
 * `refunded`, or `closed` with no escrow ever set up: the holds are released. `closed` with an
 * escrow: a buyer's holds stay open while late coins could still be ruled for the buyer; a seller's
 * on a trade that never received a coin are released at once. Returns the log entries.
 */
export async function settleFeeOwed(c: pg.PoolClient, code: string, end: TradeEnd, escrowSetUp: boolean, now: Date, receivedAtomic = 0n): Promise<FeeOwedLog[]> {
  const logs: FeeOwedLog[] = [];
  for (const side of ['buyer', 'seller'] as const) logs.push(...(await settleSide(c, code, side, end, escrowSetUp, receivedAtomic, now)));
  return logs;
}

/** The terms key a side's owed fee is signed under. */
const TERMS_KEY: Record<DebtorSide, string> = { buyer: 'buyerFeeOwedAtomic', seller: 'sellerFeeOwedAtomic' };

async function settleSide(c: pg.PoolClient, code: string, side: DebtorSide, end: TradeEnd, escrowSetUp: boolean, receivedAtomic: bigint, now: Date): Promise<FeeOwedLog[]> {
  type Hold = { id: string; fee_owed_id: string; amount_atomic: string };
  let holds = (
    await c.query<Hold>(
      `select id::text, fee_owed_id::text, amount_atomic::text from fee_owed_holds where trade_code = $1 and debtor_side = $2 and status = 'open' order by created_at, id for update`,
      [code, side],
    )
  ).rows;
  // As a lien recovery (re-review N3 with review M2): holds released after they stopped counting,
  // whose trade was paid late after all. The payout paid what the attested terms carry, so the
  // money moved; collected only when the terms carry exactly these holds' sum.
  let late = false;
  if (holds.length === 0 && end === 'completed') {
    const released = (
      await c.query<Hold & { signed: string | null }>(
        `select h.id::text, h.fee_owed_id::text, h.amount_atomic::text, a.attestation->'terms'->>$3 as signed
           from fee_owed_holds h join trade_attestations a on a.code = h.trade_code
          where h.trade_code = $1 and h.debtor_side = $2 and h.status = 'released' order by h.created_at, h.id`,
        [code, side, TERMS_KEY[side]],
      )
    ).rows;
    const sum = released.reduce((a, h) => a + BigInt(h.amount_atomic), 0n);
    if (released.length > 0 && released[0]!.signed === sum.toString()) {
      holds = released;
      late = true;
    }
  }
  if (holds.length === 0) return [];
  if (end !== 'completed') {
    if (end === 'closed' && escrowSetUp && !(side === 'seller' && receivedAtomic === 0n)) return [];
    const logs: FeeOwedLog[] = [];
    for (const h of holds) {
      await c.query(`update fee_owed_holds set status = 'released', closed_at = $2 where id = $1`, [h.id, now]);
      logs.push({ action: 'fee.owed-released', detail: { feeOwedId: h.fee_owed_id, amountAtomic: h.amount_atomic } });
    }
    return logs;
  }
  const logs: FeeOwedLog[] = [];
  for (const h of holds) {
    const debt = (
      await c.query<{ amount_atomic: string; collected_atomic: string; settled_at: Date | null }>(
        'select amount_atomic::text, collected_atomic::text, settled_at from fees_owed where id = $1 for update',
        [h.fee_owed_id],
      )
    ).rows[0]!;
    if (!late) await c.query(`update fee_owed_holds set status = 'collected', closed_at = $2 where id = $1`, [h.id, now]);
    const paid = BigInt(h.amount_atomic);
    const owed = BigInt(debt.amount_atomic) - BigInt(debt.collected_atomic);
    const recorded = paid < owed ? paid : owed;
    if (recorded > 0n) {
      const collected = BigInt(debt.collected_atomic) + recorded;
      const full = collected === BigInt(debt.amount_atomic);
      await c.query('update fees_owed set collected_atomic = $2, settled_at = $3 where id = $1', [h.fee_owed_id, collected.toString(), full ? now : null]);
      await bookOwedFeeCollected(c, { code, debtId: h.fee_owed_id, collectedAtomic: recorded, at: now });
    }
    logs.push({ action: 'fee.owed-collected', detail: { feeOwedId: h.fee_owed_id, amountAtomic: recorded.toString(), remainingAtomic: (owed - recorded).toString() } });
    if (paid > recorded) logs.push({ action: 'fee.owed-over-collected', detail: { feeOwedId: h.fee_owed_id, amountAtomic: (paid - recorded).toString() } });
  }
  return logs;
}

/**
 * As `releaseStaleHolds` for lien recoveries: releases every open owed-fee hold that no longer
 * counts (`HOLD_COUNTS_SQL`: its trade closed without a coin for the moderation watch, a seller's at
 * once, or the trade is gone). A late payout still collects what its signed terms carried.
 */
export async function releaseStaleFeeOwedHolds(c: Queryable, now: Date): Promise<Array<{ tradeCode: string; feeOwedId: string; amountAtomic: string }>> {
  const closedBefore = new Date(now.getTime() - WATCH_CLOSED_DAYS * DAY_MS);
  const { rows } = await c.query<{ trade_code: string; fee_owed_id: string; amount_atomic: string }>(
    `update fee_owed_holds h set status = 'released', closed_at = $1
      where h.status = 'open' and not ${HOLD_COUNTS_SQL('h', '$2')}
      returning h.trade_code, h.fee_owed_id::text, h.amount_atomic::text`,
    [now, closedBefore],
  );
  return rows.map((r) => ({ tradeCode: r.trade_code, feeOwedId: r.fee_owed_id, amountAtomic: r.amount_atomic }));
}

/** The retention job (RETENTION_JOBS) that releases owed-fee holds that stopped counting, logged on their trades. */
export async function releaseStaleFeeOwedHoldsRun(db: pg.Pool, now: Date): Promise<number> {
  const client = await db.connect();
  try {
    await client.query('begin');
    try {
      const released = await releaseStaleFeeOwedHolds(client, now);
      for (const h of released) {
        await appendLog(client, { at: now, actor: { kind: 'system' }, tradeCode: h.tradeCode, action: 'fee.owed-released', detail: { feeOwedId: h.feeOwedId, amountAtomic: h.amountAtomic } });
      }
      await client.query('commit');
      return released.length;
    } catch (e) {
      await client.query('rollback');
      throw e;
    }
  } finally {
    client.release();
  }
}

export const releaseStaleFeeOwedHoldsJob: RetentionJob = { name: 'releaseStaleFeeOwedHolds', run: releaseStaleFeeOwedHoldsRun };


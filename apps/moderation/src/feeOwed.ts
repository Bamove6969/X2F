import { normalizeTradeCode } from '@x2f/core';
import { buyerProceeds, checkFeeOwed, checkFeeOwedRates, escrowPlan, type AttestedTerms } from '@x2f/trade';
import type pg from 'pg';
import { sourceFacts, type LienRulings } from './lienRecovery.js';

/**
 * Owed fees (Revision 2026-10-29c, R41; docs/lien-recovery.md "Owed fees"; migration 996). A party
 * who lost a dispute with nothing in the escrow owes the 1% from their next completed trades; the
 * API reserves a figure at take and the terms carry it (`buyerFeeOwedAtomic` out of the buyer's
 * proceeds, `sellerFeeOwedAtomic` funded on top by the seller), paid with the 1% to X2F's fee outputs
 * (@x2f/trade feeOwed.ts). Under the threat model of the lien reviews (the API and its database
 * compromised; gate.bin, the MOD_* secrets and honest staff keys not), this service signs such a
 * figure only when its own records back it, and never more:
 *
 * 1. the work item names each debt the figure collects (`feeOwedSource` / `sellerFeeOwedSource`:
 *    the debt, its disputed source trade and dispute number, its debtor and amount, and the part this
 *    trade collects), and every source trade is one this service attested (`signed_terms`);
 * 2. the debtor's side in that source trade is its poster, and the source's rulings, as this
 *    service's gate verifies them (staff key taps rooted in the owner's pinned keys, never the API's
 *    rows), can leave the poster owing the 1% (@x2f/staff `feeOwedByPosterOf`);
 * 3. the debt is at most that source trade's 1% as this service recorded it, and its source,
 *    number, debtor and amount are the ones this service pinned the first time it saw the debt
 *    (`mod_fees_owed`);
 * 4. the debtor is this trade's buyer (`feeOwedSource`) or seller (`sellerFeeOwedSource`), as the API
 *    names the accounts (the same gap as a lien's debtor binding: account ids are its word);
 * 5. the parts add up to exactly the signed figure, and together with a lien recovery the figure is
 *    within the caps every co-signer checks (`checkFeeOwed`: what the buyer's payout keeps; at most
 *    the trade amount for the seller), whichever comes first; and it is at most its pinned rate's
 *    share of the take-time proceeds or amount (`checkFeeOwedRates`; owner 2 Dec 2026, 50% for a
 *    debt's first 7 days, 75% after). Which of the owner's rates applies (the settings and the
 *    debt's age) is the API's word, bounded by 100% and the caps, as the whole remaining debt was
 *    before the owner's rule;
 * 6. under a lock per source trade and per debt, each part is at most what is left of the debt
 *    after every part this service signed for it and has not seen end without paying
 *    (`mod_fee_owed_collections`), and every unfreed part for the same source trade plus this one
 *    is at most that trade's 1% (security review B1: at most one debt per source and side, so a new
 *    debt id or dispute number never collects the same 1% again).
 *
 * The money goes only to X2F's own fee outputs (payoutsFor), never to an address the API names. A
 * refusal is never final (the traders did nothing wrong): the work is logged
 * (`fee-owed-refused-<reason>`) and skipped, like a lien refusal.
 */
export type FeeOwedRefusal = 'bad-source' | 'no-source' | 'no-authority' | 'source-unknown' | 'not-poster' | 'not-owed' | 'not-debtor' | 'debt-changed' | 'over-owed' | 'over-cap' | 'over-rate';

export class FeeOwedRefused extends Error {
  constructor(readonly reason: FeeOwedRefusal) {
    super(`fee-owed-refused-${reason}`);
    this.name = 'FeeOwedRefused';
  }
}

/** One debt part this service may sign, to be recorded with the attestation (`recordFeeOwed`). */
export interface CheckedFeeOwed {
  side: 'buyer' | 'seller';
  feeOwedId: string;
  source: string;
  disputeSeq: number;
  debtorSide: 'buyer' | 'seller';
  debtor: string;
  owedAtomic: bigint;
  amountAtomic: bigint;
  /** The source trade's 1% as this service recorded it (rule 3; the cap of rule 6 per source). */
  sourceFeeAtomic: bigint;
}

export interface FeeOwedCheckDeps {
  db: Pick<pg.Pool, 'query'>;
  feeWallet: string;
  payrollWallet: string;
  rulings: LienRulings | null;
}

type FeeOwedWork = { trade: string; terms: AttestedTerms; feeOwedSource?: unknown; sellerFeeOwedSource?: unknown };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DECIMAL = /^[1-9]\d{0,30}$/;
const PART_KEYS = ['amountAtomic', 'debtorAccount', 'debtorSide', 'disputeSeq', 'feeOwedId', 'fromCode', 'owedAtomic'].join(',');

/** Both sides' checked parts (buyer first), each to be recorded with the attestation; throws FeeOwedRefused on either. */
export async function checkFeesOwed(w: FeeOwedWork, d: FeeOwedCheckDeps): Promise<CheckedFeeOwed[]> {
  const t = w.terms;
  // Rule 5, the caps (the same check every co-signer makes from the terms alone).
  try {
    checkFeeOwed({
      proceedsAtomic: buyerProceeds(t.deal), takeAmountAtomic: BigInt(t.deal.takeAmountAtomic),
      lienRecoveryAtomic: t.lienRecovery === undefined ? 0n : BigInt(t.lienRecovery.amountAtomic),
      sellerLienRecoveryAtomic: t.sellerLienRecovery === undefined ? 0n : BigInt(t.sellerLienRecovery.amountAtomic),
      buyerFeeOwedAtomic: t.buyerFeeOwedAtomic === undefined ? 0n : BigInt(t.buyerFeeOwedAtomic),
      sellerFeeOwedAtomic: t.sellerFeeOwedAtomic === undefined ? 0n : BigInt(t.sellerFeeOwedAtomic),
    });
  } catch {
    throw new FeeOwedRefused('over-cap');
  }
  // Rule 5, the pinned rates (the same check every device makes in verifyAttestation).
  try {
    checkFeeOwedRates({
      proceedsAtomic: buyerProceeds(t.deal), takeAmountAtomic: BigInt(t.deal.takeAmountAtomic),
      buyerFeeOwedAtomic: t.buyerFeeOwedAtomic === undefined ? 0n : BigInt(t.buyerFeeOwedAtomic),
      sellerFeeOwedAtomic: t.sellerFeeOwedAtomic === undefined ? 0n : BigInt(t.sellerFeeOwedAtomic),
      buyerFeeOwedRateBps: t.buyerFeeOwedRateBps, sellerFeeOwedRateBps: t.sellerFeeOwedRateBps,
    });
  } catch {
    throw new FeeOwedRefused('over-rate');
  }
  const out: CheckedFeeOwed[] = [];
  for (const side of ['buyer', 'seller'] as const) out.push(...(await checkSide(w, side, d)));
  return out;
}

async function checkSide(w: FeeOwedWork, side: 'buyer' | 'seller', d: FeeOwedCheckDeps): Promise<CheckedFeeOwed[]> {
  const figure = side === 'buyer' ? w.terms.buyerFeeOwedAtomic : w.terms.sellerFeeOwedAtomic;
  const src = side === 'buyer' ? w.feeOwedSource : w.sellerFeeOwedSource;
  const partyKey = side === 'buyer' ? 'buyerAccount' : 'sellerAccount';
  if (figure === undefined) {
    if (src !== undefined) throw new FeeOwedRefused('bad-source');
    return [];
  }
  if (src === undefined || src === null) throw new FeeOwedRefused('no-source');
  if (typeof src !== 'object' || Array.isArray(src)) throw new FeeOwedRefused('bad-source');
  const s = src as Record<string, unknown>;
  if (Object.keys(s).sort().join(',') !== [partyKey, 'parts'].sort().join(',')) throw new FeeOwedRefused('bad-source');
  const party = s[partyKey];
  if (typeof party !== 'string' || !UUID.test(party) || !Array.isArray(s.parts) || s.parts.length === 0 || s.parts.length > 64) throw new FeeOwedRefused('bad-source');
  const here = normalizeTradeCode(w.trade);
  const parts: CheckedFeeOwed[] = [];
  const seen = new Set<string>();
  let total = 0n;
  for (const raw of s.parts as unknown[]) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new FeeOwedRefused('bad-source');
    const p = raw as Record<string, unknown>;
    const fromCode = typeof p.fromCode === 'string' ? normalizeTradeCode(p.fromCode) : null;
    if (
      Object.keys(p).sort().join(',') !== PART_KEYS || typeof p.feeOwedId !== 'string' || !UUID.test(p.feeOwedId) || seen.has(p.feeOwedId) ||
      fromCode === null || fromCode === here || typeof p.disputeSeq !== 'number' || !Number.isSafeInteger(p.disputeSeq) || p.disputeSeq < 1 ||
      typeof p.debtorAccount !== 'string' || !UUID.test(p.debtorAccount) || (p.debtorSide !== 'buyer' && p.debtorSide !== 'seller') ||
      typeof p.owedAtomic !== 'string' || !DECIMAL.test(p.owedAtomic) || typeof p.amountAtomic !== 'string' || !DECIMAL.test(p.amountAtomic) ||
      BigInt(p.amountAtomic) > BigInt(p.owedAtomic)
    ) {
      throw new FeeOwedRefused('bad-source');
    }
    seen.add(p.feeOwedId);
    // Rule 4: the debt's debtor is this trade's buyer (a seller part: its seller).
    if (p.debtorAccount !== party) throw new FeeOwedRefused('not-debtor');
    parts.push({
      side, feeOwedId: p.feeOwedId, source: fromCode, disputeSeq: p.disputeSeq, debtorSide: p.debtorSide, debtor: p.debtorAccount,
      owedAtomic: BigInt(p.owedAtomic), amountAtomic: BigInt(p.amountAtomic), sourceFeeAtomic: 0n,
    });
    total += BigInt(p.amountAtomic);
  }
  // Rule 5: the parts are exactly the signed figure.
  if (total !== BigInt(figure)) throw new FeeOwedRefused('bad-source');
  if (d.rulings === null || d.rulings.feeOwedByPoster === undefined) throw new FeeOwedRefused('no-authority');
  for (const p of parts) {
    // Rule 1: a source trade this service attested.
    const facts = await sourceFacts(d.db, p.source, d.feeWallet, d.payrollWallet);
    if (facts === null) throw new FeeOwedRefused('source-unknown');
    // Rule 2: only ever the source's poster owes it.
    if (p.debtorSide !== facts.recorded.poster) throw new FeeOwedRefused('not-poster');
    // Rule 3: never more than that trade's 1% as this service recorded it.
    p.sourceFeeAtomic = escrowPlan({ amountAtomic: facts.recorded.amountAtomic, poster: facts.recorded.poster }).feeAtomic;
    if (p.owedAtomic > p.sourceFeeAtomic) throw new FeeOwedRefused('over-owed');
    const pinned = (
      await d.db.query<{ source_code: string; dispute_seq: number; debtor_side: string; debtor: string; amount_atomic: string }>(
        'select source_code, dispute_seq, debtor_side, debtor, amount_atomic::text from mod_fees_owed where fee_owed_id = $1',
        [p.feeOwedId],
      )
    ).rows[0];
    if (pinned !== undefined && !samePin(pinned, p)) throw new FeeOwedRefused('debt-changed');
    // Review B1: one debt per source trade and side; another id for it is refused.
    const other = await d.db.query('select 1 from mod_fees_owed where source_code = $1 and debtor_side = $2 and fee_owed_id <> $3', [p.source, p.debtorSide, p.feeOwedId]);
    if ((other.rowCount ?? 0) > 0) throw new FeeOwedRefused('debt-changed');
    // Rule 2: the gate-verified rulings can leave the poster owing the 1%. Review B2: an overturned
    // round-1 refund counts only when this service's own watcher saw that refund settle.
    const refunded = await d.db.query(
      `select 1 from mod_settled_statements where trade = $1 and statement->>'kind' = 'dispute-seller'
        union all select 1 from mod_settled_pending where trade = $1 and kind = 'dispute-seller' limit 1`,
      [p.source],
    );
    const owed = await d.rulings.feeOwedByPoster(p.source, facts.recorded, (refunded.rowCount ?? 0) > 0);
    if (owed === null) throw new FeeOwedRefused('no-authority');
    if (!owed) throw new FeeOwedRefused('not-owed');
  }
  return parts;
}

function samePin(k: { source_code: string; dispute_seq: number; debtor_side: string; debtor: string; amount_atomic: string }, p: CheckedFeeOwed): boolean {
  return k.source_code === p.source && k.dispute_seq === p.disputeSeq && k.debtor_side === p.debtorSide && k.debtor === p.debtor && k.amount_atomic === p.owedAtomic.toString();
}

/**
 * Rules 3 and 6, inside the transaction that stores the attestation, serialised per debt (advisory
 * lock): the debt is pinned on first sight (or must match its pin), and the part is at most what is
 * left of it after every part signed for it and not freed (a restart re-records the same trade and
 * side). Throws FeeOwedRefused, and the caller rolls back.
 */
export async function recordFeeOwed(c: pg.PoolClient, trade: string, p: CheckedFeeOwed): Promise<void> {
  // Review B1: the source trade's lock first (every debt of one source waits on it), then the debt's.
  await c.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`x2f-fee-owed:${p.source}`]);
  await c.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`x2f-fee-owed:${p.feeOwedId}`]);
  // No conflict target: a second id for the same source and side (mod_fees_owed_one_per_source) is
  // not pinned either, and is refused below.
  await c.query(
    `insert into mod_fees_owed (fee_owed_id, source_code, dispute_seq, debtor_side, debtor, amount_atomic) values ($1, $2, $3, $4, $5, $6)
     on conflict do nothing`,
    [p.feeOwedId, p.source, p.disputeSeq, p.debtorSide, p.debtor, p.owedAtomic.toString()],
  );
  const kept = (
    await c.query<{ source_code: string; dispute_seq: number; debtor_side: string; debtor: string; amount_atomic: string }>(
      'select source_code, dispute_seq, debtor_side, debtor, amount_atomic::text from mod_fees_owed where fee_owed_id = $1',
      [p.feeOwedId],
    )
  ).rows[0];
  if (kept === undefined || !samePin(kept, p)) throw new FeeOwedRefused('debt-changed');
  // Review B1, as recordLienRecovery's `forSource`: every unfreed part signed for this source trade
  // (whatever debt id it named) plus this one, at most that trade's 1%.
  const forSource = BigInt(
    (
      await c.query<{ s: string }>(
        `select coalesce(sum(k.amount_atomic), 0)::text as s from mod_fee_owed_collections k join mod_fees_owed f on f.fee_owed_id = k.fee_owed_id
          where f.source_code = $1 and k.freed_at is null and not (k.trade = $2 and k.debtor_side = $3)`,
        [p.source, trade, p.side],
      )
    ).rows[0]!.s,
  );
  if (p.sourceFeeAtomic <= 0n || forSource + p.amountAtomic > p.sourceFeeAtomic) throw new FeeOwedRefused('over-owed');
  const signed = BigInt(
    (
      await c.query<{ s: string }>(
        `select coalesce(sum(amount_atomic), 0)::text as s from mod_fee_owed_collections
          where fee_owed_id = $1 and freed_at is null and not (trade = $2 and debtor_side = $3)`,
        [p.feeOwedId, trade, p.side],
      )
    ).rows[0]!.s,
  );
  if (signed + p.amountAtomic > p.owedAtomic) throw new FeeOwedRefused('over-owed');
  await c.query(
    `insert into mod_fee_owed_collections (trade, debtor_side, fee_owed_id, amount_atomic) values ($1, $2, $3, $4)
     on conflict (trade, debtor_side, fee_owed_id) where trade <> '' do nothing`,
    [trade, p.side, p.feeOwedId, p.amountAtomic.toString()],
  );
}

/**
 * Review of 0dff897b5 (refused reports): the parts recorded with an attestation the API did not take
 * (any answer but 201, or none) stop counting while the attestation stays unposted, so a debt is
 * never held by a trade that cannot go ahead. Safe on the API's word alone: no escrow can be set up
 * without this service's own party, which starts only after a 201 and after `reclaimFeeOwed` counted
 * the parts again. The watcher never frees an unposted trade's parts (it watches posted trades only),
 * so a freed part of an unposted trade is always one this freed.
 */
export async function freeFeeOwedUnposted(db: Pick<pg.Pool, 'query'>, trade: string): Promise<void> {
  await db.query(
    `update mod_fee_owed_collections k set freed_at = now()
      where k.trade = $1 and k.freed_at is null
        and exists (select 1 from signed_terms s where s.trade = k.trade and s.posted_at is null)`,
    [trade],
  );
}

/**
 * Before an unposted attestation is posted again: its parts freed by a refused report count again,
 * each only if it still fits (rules 3 and 6 as `recordFeeOwed`, under the same locks in the same
 * order); otherwise FeeOwedRefused('over-owed') and the caller rolls back and does not post (the
 * room went to another trade meanwhile; this one waits until the API ends it). Nothing to do when
 * none is freed.
 */
export async function reclaimFeeOwed(c: pg.PoolClient, trade: string, d: { feeWallet: string; payrollWallet: string }): Promise<void> {
  const posted = await c.query('select 1 from signed_terms where trade = $1 and posted_at is null', [trade]);
  if ((posted.rowCount ?? 0) === 0) return;
  const { rows } = await c.query<{ id: string; fee_owed_id: string; amount_atomic: string; source_code: string; owed: string }>(
    `select k.id::text, k.fee_owed_id, k.amount_atomic::text, f.source_code, f.amount_atomic::text as owed
       from mod_fee_owed_collections k join mod_fees_owed f on f.fee_owed_id = k.fee_owed_id
      where k.trade = $1 and k.freed_at is not null
      order by f.source_code, k.fee_owed_id, k.id`,
    [trade],
  );
  for (const r of rows) {
    await c.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`x2f-fee-owed:${r.source_code}`]);
    await c.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`x2f-fee-owed:${r.fee_owed_id}`]);
    const facts = await sourceFacts(c, r.source_code, d.feeWallet, d.payrollWallet);
    if (facts === null) throw new FeeOwedRefused('source-unknown');
    const sourceFee = escrowPlan({ amountAtomic: facts.recorded.amountAtomic, poster: facts.recorded.poster }).feeAtomic;
    const forSource = BigInt(
      (
        await c.query<{ s: string }>(
          `select coalesce(sum(k.amount_atomic), 0)::text as s from mod_fee_owed_collections k join mod_fees_owed f on f.fee_owed_id = k.fee_owed_id
            where f.source_code = $1 and k.freed_at is null`,
          [r.source_code],
        )
      ).rows[0]!.s,
    );
    const forDebt = BigInt(
      (await c.query<{ s: string }>('select coalesce(sum(amount_atomic), 0)::text as s from mod_fee_owed_collections where fee_owed_id = $1 and freed_at is null', [r.fee_owed_id])).rows[0]!.s,
    );
    const amount = BigInt(r.amount_atomic);
    if (forSource + amount > sourceFee || forDebt + amount > BigInt(r.owed)) throw new FeeOwedRefused('over-owed');
    await c.query('update mod_fee_owed_collections set freed_at = null where id = $1', [r.id]);
  }
}

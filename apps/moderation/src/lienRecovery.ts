import { normalizeTradeCode } from '@x2f/core';
import type { Participants } from '@x2f/protocol';
import { feeOwedByPosterOf, lienCreditorsOf, type LienSide, type RulingOutcome } from '@x2f/staff';
import {
  LIEN_DEFAULT_RATE_BPS,
  LIEN_RECOVERY_MAX_BPS,
  LIEN_RECOVERY_MIN_ATOMIC,
  buyerProceeds,
  escrowPlan,
  expectedRecovery,
  expectedSellerRecovery,
  lienRecoveryCap,
  sellerLienRecoveryCap,
  recoveryAddressValid,
  signLienStatement,
  type AttestedTerms,
  type LienStatement,
} from '@x2f/trade';
import sodium from 'libsodium-wrappers';
import type pg from 'pg';
import { gateCheck, noteCounter, recordedTerms, syncRegistry, verifyTap, type GateContext, type GateSource, type GateState, type GateStore, type RecordedTerms, type StoredTap } from './gate/index.js';
import type { RulingSource } from './execute.js';
import { fromJson } from './shadow.js';

/**
 * Lien recovery, review B1 (security, 2026-11-16; docs/lien-recovery.md), with the provisional owner
 * answers of 17 Nov 2026. Under the threat model of the reviews (the API and its database
 * compromised; gate.bin, the MOD_* secrets and honest staff keys not), this service signs a
 * `lienRecovery` only when its own records back it, and then never more than its own figure:
 *
 * 1. the work item names the recovery's source and lien (`lienSource`: the disputed trade, the
 *    creditor's side in it, the lien, its parties, this trade's buyer and the rate), and that trade
 *    is one this service attested (`signed_terms`);
 * 2. the rulings of that trade's dispute, as this service's gate verifies them (staff key taps
 *    rooted in the owner's pinned keys, never the API's rows), make that side a lien's creditor
 *    (`lienCreditorsOf`);
 * 3. Q2: the recovery pays the address the CREDITOR's own device signed for it (@x2f/trade
 *    RecoveryAddressStatement), checked against that side's trade identity in the source trade as
 *    this service attested it; never one of this trade's own addresses or the fee wallet (B2);
 * 4. the lien's debtor is this trade's buyer, and the lien's source, side, parties and amount are
 *    the ones this service pinned the first time it saw the lien (`mod_liens`);
 * 5. Q1: the rate is the one this service last applied to the lien (the 100% default until then;
 *    owner 26 Nov 2026), or another rate (1..100%, in practice lower) that a senior moderator's (or the owner's) `lien-rate` key tap approved for
 *    this lien, verified by its gate (`LienRates`), that it has not applied before. A tap it has
 *    applied is spent for the lien: an API cannot replay an old approval, nor go back to the default
 *    once another rate was applied, without a new tap (the replaced rate stays good for
 *    LIEN_RATE_GRACE_HOURS, for trades the buyer accepted before the change). Owner change 26 Nov
 *    2026 5:53 PM: a senior's approval no longer takes a tap, so an approved rate request as the API
 *    records it also counts (`lienRateRequestApprovals`: 1..100%, decided by the owner or a senior in
 *    this gate's registry, never the proposer, each request once). That rate is the API's word: a
 *    compromised API can pick any rate from 1% to 100%, never above 100% and never to another address;
 * 6. the amount is at most @x2f/trade `expectedRecovery` of the buyer's proceeds at that rate, on
 *    what is left of the lien (its amount less every recovery this service signed for it and has not
 *    seen end without paying), and at least LIEN_RECOVERY_MIN_ATOMIC, never past the source trade's
 *    XMR in total (`mod_lien_recoveries`, rule 2), under the same advisory lock. Not exactly that
 *    figure (fix-lien-reserve-order): the API's is lower when it also counted the hold of a trade
 *    this service has not signed yet, and that must not depend on which trade is signed first;
 * 7. it then signs a LienStatement for the lien (kept in `mod_liens`, posted to the API).
 *
 * What a compromised API can still do (docs/lien-recovery.md): name a real lien against a buyer
 * who is not its debtor (account ids are its word; this service pins them on first sight). The
 * money then still goes only to the real creditor's own signed address, within the lien's total,
 * at the verified rate, and the buyer's device refuses any figure the buyer did not accept on the
 * quote before the take.
 *
 * Seller debtors (owner 27 Nov 2026, docs/lien-recovery.md "Debtor is the seller"): the terms' separate
 * `sellerLienRecovery` (extra the seller funds on top of amount + fee) is checked by the same rules,
 * with the work item's `sellerLienSource` (naming this trade's seller, `sellerAccount`): rule 4 makes
 * the lien's debtor this trade's SELLER, rule 6's figure is `expectedSellerRecovery` of the amount at
 * take, and the address is never the buyer recovery's. Both recoveries of one trade are recorded with
 * the attestation, each against its own lien (`mod_lien_recoveries.debtor_side`, migration 891).
 *
 * Re-review N1: all of this runs only while this service's own switch is on (`MOD_LIEN_RECOVERY=on`,
 * off by default); while it is off every recovery is refused (`off`) and no lien statement is signed.
 *
 * A refusal is never final (the traders did nothing wrong): the work is logged
 * (`lien-refused-<reason>`) and skipped, like malformed terms.
 */
export type LienRefusal =
  | 'off'
  | 'no-source'
  | 'bad-source'
  | 'no-authority'
  | 'source-unknown'
  | 'wrong-address'
  | 'not-creditor'
  | 'not-debtor'
  | 'lien-changed'
  | 'rate-unverified'
  | 'over-rate'
  | 'over-owed'
  | 'not-expected';

export class LienRefused extends Error {
  constructor(readonly reason: LienRefusal) {
    super(`lien-refused-${reason}`);
    this.name = 'LienRefused';
  }
}

/**
 * The work item's claim of where its recovery comes from (apps/api internal/routes.ts); every field is
 * the API's word. `lienSource` names this trade's buyer (`buyerAccount`); `sellerLienSource` (owner 27
 * Nov 2026) has the same keys with `sellerAccount`, this trade's seller, in its place.
 */
export interface LienSource {
  fromCode: string;
  creditor: LienSide;
  lienId: string;
  debtorAccount: string;
  creditorAccount: string;
  /** This trade's buyer account (`sellerAccount` in a `sellerLienSource`). */
  buyerAccount: string;
  rateBps: number;
  /** Q2: the creditor device's signed statement of the address (RecoveryAddressStatement) and its signature. */
  address: { statement: unknown; sig: unknown };
}

/**
 * Q1: the rates a senior moderator's (or the owner's) `lien-rate` key taps (or approved rate
 * requests) approved for `lienId`, each verified by the gate, with the tap's nonce (which the gate
 * binds to that lien and rate). Implementations MUST return approvals oldest-first: `checkSide`
 * spends the last matching approval and everything before it, leaving newer approvals pending.
 */
export interface LienRates {
  approvals(lienId: string): Promise<ReadonlyArray<{ rateBps: number; nonce: string }>>;
}

/** The creditor sides of a trade's dispute rulings, each verified by the gate; null when none verifies (or there is no gate). */
export interface LienRulings {
  creditors(code: string, recorded: RecordedTerms): Promise<readonly LienSide[] | null>;
  /**
   * Owed fees (feeOwed.ts): whether the trade's verified rulings can leave its poster owing the 1%
   * (@x2f/staff `feeOwedByPosterOf`); null when none verifies. Absent: no owed fee is ever signed.
   * `round1RefundSettled`: this service's own watcher recorded the trade's escrow settled as a
   * `dispute-seller` refund (no fee output; review B2).
   */
  feeOwedByPoster?(code: string, recorded: RecordedTerms, round1RefundSettled: boolean): Promise<boolean | null>;
}

/** A recovery this service may sign, to be recorded with the attestation (`recordLienRecovery`). */
export interface CheckedRecovery {
  /** Which party of this trade owes the lien: 'buyer' (`lienRecovery`) or 'seller' (`sellerLienRecovery`). */
  side: 'buyer' | 'seller';
  source: string;
  creditor: LienSide;
  amountAtomic: bigint;
  /** The source trade's XMR, as the gate verified the rulings against it: the lien's most. */
  owedAtomic: bigint;
  /**
   * The basis of the upper bound on the figure: the buyer's proceeds on this trade (`expectedRecovery`), or for a
   * seller recovery the amount at take (`expectedSellerRecovery`).
   */
  proceedsAtomic: bigint;
  lienId: string;
  debtor: string;
  creditorAccount: string;
  rateBps: number;
  /** Gate-verified rate approvals for this lien (oldest-first), re-checked against `mod_lien_rate_taps` under the lock. */
  rateApprovals: ReadonlyArray<{ rateBps: number; nonce: string }>;
}

export interface LienCheckDeps {
  /** Re-review N1: this service's own switch (`MOD_LIEN_RECOVERY=on`). False: every recovery is refused (`off`). */
  enabled: boolean;
  db: Pick<pg.Pool, 'query'>;
  feeWallet: string;
  payrollWallet: string;
  rulings: LienRulings | null;
  /** Absent or null: only the default rate is ever signed. */
  rates?: LienRates | null;
}

/** The source trade's terms as this service signed and posted them, and its recorded terms (its own shadow trade when it has one). */
export async function sourceFacts(db: Pick<pg.Pool, 'query'>, code: string, feeWallet: string, payrollWallet: string): Promise<{ terms: AttestedTerms; recorded: RecordedTerms; participants: Participants } | null> {
  const { rows } = await db.query<{ attestation: { terms?: AttestedTerms; participants?: Participants } }>('select attestation from signed_terms where trade = $1 and posted_at is not null', [code]);
  const terms = rows[0]?.attestation.terms;
  const participants = rows[0]?.attestation.participants;
  if (terms === undefined || participants === undefined) return null;
  // The trade as this service's own desk saw it (it may have grown since take), else the attested deal.
  const desk = await db.query<{ record: unknown }>('select record from mod_trade_desk where trade = $1', [code]);
  type Shadow = { amountAtomic?: unknown; feeAtomic?: unknown; sellerFundsAtomic?: unknown; poster?: unknown };
  const shadowOf = (record: unknown): Shadow | null => {
    try {
      return (fromJson(record) as { shadow?: Shadow | null }).shadow ?? null;
    } catch {
      return null;
    }
  };
  const shadow = desk.rows[0] === undefined ? null : shadowOf(desk.rows[0].record);
  let trade: { amountAtomic: bigint; feeAtomic: bigint; sellerFundsAtomic: bigint; poster: 'buyer' | 'seller' };
  if (
    shadow !== null && typeof shadow.amountAtomic === 'bigint' && typeof shadow.feeAtomic === 'bigint' && typeof shadow.sellerFundsAtomic === 'bigint' &&
    (shadow.poster === 'buyer' || shadow.poster === 'seller')
  ) {
    trade = { amountAtomic: shadow.amountAtomic, feeAtomic: shadow.feeAtomic, sellerFundsAtomic: shadow.sellerFundsAtomic, poster: shadow.poster };
  } else {
    const take = BigInt(terms.deal.takeAmountAtomic);
    const plan = escrowPlan({
      amountAtomic: take, poster: terms.deal.poster,
      sellerLienRecoveryAtomic: terms.sellerLienRecovery === undefined ? 0n : BigInt(terms.sellerLienRecovery.amountAtomic),
      sellerFeeOwedAtomic: terms.sellerFeeOwedAtomic === undefined ? 0n : BigInt(terms.sellerFeeOwedAtomic),
    });
    trade = { amountAtomic: take, feeAtomic: plan.feeAtomic, sellerFundsAtomic: plan.sellerFundsAtomic, poster: terms.deal.poster };
  }
  try {
    return { terms, recorded: recordedTerms({ terms, trade, feeWallet, payrollWallet }), participants };
  } catch {
    return null;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SOURCE_KEYS: Record<'buyer' | 'seller', string> = {
  buyer: ['address', 'buyerAccount', 'creditor', 'creditorAccount', 'debtorAccount', 'fromCode', 'lienId', 'rateBps'].join(','),
  seller: ['address', 'creditor', 'creditorAccount', 'debtorAccount', 'fromCode', 'lienId', 'rateBps', 'sellerAccount'].join(','),
};

type LienWork = { trade: string; terms: AttestedTerms; lienSource?: unknown; sellerLienSource?: unknown };

/**
 * Checks the work item's buyer recovery (rules 1 to 5 above) against this service's own records. Null
 * when the terms carry none (and the item names no source); throws LienRefused otherwise. The exact
 * figure (rule 6) is checked by `recordLienRecovery`, under the lien's lock.
 */
export async function checkLienRecovery(w: LienWork, d: LienCheckDeps): Promise<CheckedRecovery | null> {
  return checkSide(w, 'buyer', d);
}

/** Owner 27 Nov 2026: the same checks for the terms' `sellerLienRecovery` and the item's `sellerLienSource`. */
export async function checkSellerLienRecovery(w: LienWork, d: LienCheckDeps): Promise<CheckedRecovery | null> {
  return checkSide(w, 'seller', d);
}

/** Both sides' checked recoveries (buyer first), each to be recorded with the attestation; throws LienRefused on either. */
export async function checkLienRecoveries(w: LienWork, d: LienCheckDeps): Promise<CheckedRecovery[]> {
  const out: CheckedRecovery[] = [];
  for (const side of ['buyer', 'seller'] as const) {
    const r = await checkSide(w, side, d);
    if (r !== null) out.push(r);
  }
  return out;
}

async function checkSide(w: LienWork, side: 'buyer' | 'seller', d: LienCheckDeps): Promise<CheckedRecovery | null> {
  const rec = side === 'buyer' ? w.terms.lienRecovery : w.terms.sellerLienRecovery;
  const src = side === 'buyer' ? w.lienSource : w.sellerLienSource;
  const partyKey = side === 'buyer' ? 'buyerAccount' : 'sellerAccount';
  if (rec === undefined) {
    if (src !== undefined) throw new LienRefused('bad-source');
    return null;
  }
  // Re-review N1: nothing outside the API switched recovery on, so nothing carrying one is signed.
  if (!d.enabled) throw new LienRefused('off');
  if (src === undefined || src === null) throw new LienRefused('no-source');
  if (typeof src !== 'object' || Array.isArray(src)) throw new LienRefused('bad-source');
  const s = src as Record<string, unknown>;
  const fromCode = typeof s.fromCode === 'string' ? normalizeTradeCode(s.fromCode) : null;
  const creditor = s.creditor;
  const ids = [s.lienId, s.debtorAccount, s.creditorAccount, s[partyKey]];
  if (
    Object.keys(s).sort().join(',') !== SOURCE_KEYS[side] || fromCode === null || (creditor !== 'buyer' && creditor !== 'seller') ||
    !ids.every((x) => typeof x === 'string' && UUID.test(x)) || s.debtorAccount === s.creditorAccount ||
    typeof s.address !== 'object' || s.address === null || Array.isArray(s.address)
  ) {
    throw new LienRefused('bad-source');
  }
  if (fromCode === normalizeTradeCode(w.trade)) throw new LienRefused('bad-source');
  const lienId = s.lienId as string;
  const debtor = s.debtorAccount as string;
  const creditorAccount = s.creditorAccount as string;
  // Rule 4: the lien's debtor is this trade's buyer (a seller recovery: its seller).
  if (debtor !== s[partyKey]) throw new LienRefused('not-debtor');
  // Rule 5 (Q1): a rate outside 1..100% (LIEN_RECOVERY_MAX_BPS) is never signed.
  const rateBps = s.rateBps;
  if (typeof rateBps !== 'number' || !Number.isSafeInteger(rateBps) || rateBps < 1 || rateBps > LIEN_RECOVERY_MAX_BPS) throw new LienRefused('over-rate');
  const amount = BigInt(rec.amountAtomic);
  // The basis: the buyer's proceeds, or the seller's earnings (the amount at take, owner 27 Nov 2026).
  const proceeds = side === 'buyer' ? buyerProceeds(w.terms.deal) : BigInt(w.terms.deal.takeAmountAtomic);
  const cap = side === 'buyer' ? lienRecoveryCap(proceeds) : sellerLienRecoveryCap(proceeds);
  // The shared limits every co-signer applies (B1, B3, Q1, Q5); the upper bound on what is left comes later (recordLienRecovery).
  if (amount < LIEN_RECOVERY_MIN_ATOMIC || amount > cap) throw new LienRefused('over-rate');
  if (d.rulings === null) throw new LienRefused('no-authority');
  const facts = await sourceFacts(d.db, fromCode, d.feeWallet, d.payrollWallet);
  if (facts === null) throw new LienRefused('source-unknown');
  // Rule 3 (Q2, B2): the creditor's own signed address, checked against its identity in the source
  // trade as this service attested it; never one of this trade's addresses or the fee wallet.
  const a = s.address as Record<string, unknown>;
  const st = a.statement;
  const signer = facts.participants[creditor].signPublic;
  await sodium.ready;
  if (
    !recoveryAddressValid(st, a.sig, signer) || st.fromCode !== fromCode || st.creditorSide !== creditor || st.address !== rec.address ||
    rec.address === w.terms.buyerPayout || rec.address === w.terms.sellerRefund || rec.address === d.feeWallet || rec.address === d.payrollWallet ||
    // Owner 27 Nov 2026: one output per address, so never both recoveries to one.
    (side === 'seller' && rec.address === w.terms.lienRecovery?.address)
  ) {
    throw new LienRefused('wrong-address');
  }
  // Rule 4: the parties, source and amount this service pinned for the lien the first time.
  const pinned = (
    await d.db.query<{ source_code: string; creditor_side: string; debtor: string; creditor: string; amount_atomic: string; rate_bps: number }>(
      'select source_code, creditor_side, debtor, creditor, amount_atomic::text, rate_bps from mod_liens where lien_id = $1',
      [lienId],
    )
  ).rows[0];
  if (
    pinned !== undefined &&
    (pinned.source_code !== fromCode || pinned.creditor_side !== creditor || pinned.debtor !== debtor || pinned.creditor !== creditorAccount ||
      pinned.amount_atomic !== facts.recorded.amountAtomic.toString())
  ) {
    throw new LienRefused('lien-changed');
  }
  const sides = await d.rulings.creditors(fromCode, facts.recorded);
  if (sides === null) throw new LienRefused('no-authority');
  if (!sides.includes(creditor)) throw new LienRefused('not-creditor');
  // Rule 5 (Q1): the rate this service last applied (the default until then), or a change a
  // senior's key tap or tapless approved request authorized that has not been applied yet (verified
  // by its gate). Applying one spends that approval and the older ones, and leaves newer ones
  // pending. Re-checked under the lock in `recordLienRecovery` so concurrent trades cannot pin a
  // stale rate.
  const rateApprovals = await validRateApprovals(d, lienId);
  const current = pinned?.rate_bps ?? LIEN_DEFAULT_RATE_BPS;
  await resolveRateSpends(d.db, lienId, current, rateBps, rateApprovals);
  return {
    side, source: fromCode, creditor, amountAtomic: amount, owedAtomic: facts.recorded.amountAtomic, proceedsAtomic: proceeds,
    lienId, debtor, creditorAccount, rateBps, rateApprovals,
  };
}

/**
 * How long a rate this service replaced stays good for trades reserved before the change
 * (`LIEN_RATE_GRACE_HOURS`): a buyer who accepted a figure on the quote at the old rate, and whose
 * trade is attested after another trade applied the new one, still gets the figure it accepted.
 */
export const LIEN_RATE_GRACE_HOURS = 24;

/** Whether `rateBps` is the rate the lien's last applied change replaced, less than LIEN_RATE_GRACE_HOURS ago (this service's clock). */
async function justReplaced(db: Pick<pg.Pool, 'query'>, lienId: string, rateBps: number): Promise<boolean> {
  const { rows } = await db.query<{ from_rate_bps: number; recent: boolean }>(
    `select from_rate_bps, applied_at > now() - make_interval(hours => $2) as recent from mod_lien_rate_taps
      where lien_id = $1 order by applied_at desc, nonce limit 1`,
    [lienId, LIEN_RATE_GRACE_HOURS],
  );
  return rows[0] !== undefined && rows[0].recent && rows[0].from_rate_bps === rateBps;
}

/** The gate-verified rate approvals for `lienId` (oldest-first), filtered to valid rates. */
async function validRateApprovals(d: LienCheckDeps, lienId: string): Promise<Array<{ rateBps: number; nonce: string }>> {
  if (d.rates == null) return [];
  const all = await d.rates.approvals(lienId);
  return all
    .filter((t) => Number.isSafeInteger(t.rateBps) && t.rateBps >= 1 && t.rateBps <= LIEN_RECOVERY_MAX_BPS)
    .map((t) => ({ rateBps: t.rateBps, nonce: t.nonce }));
}

/**
 * Rule 5 (Q1): resolves which unspent approvals `rateBps` spends against `currentRateBps`.
 * Returns `[]` when `rateBps` matches `currentRateBps` or is within the grace period of the just-replaced rate;
 * returns the nonces up to the last matching unspent approval otherwise; throws `LienRefused('rate-unverified')` if none verifies.
 */
async function resolveRateSpends(
  db: Pick<pg.Pool, 'query'>,
  lienId: string,
  currentRateBps: number,
  rateBps: number,
  approvals: ReadonlyArray<{ rateBps: number; nonce: string }>,
): Promise<string[]> {
  if (rateBps === currentRateBps) return [];
  if (approvals.length > 0) {
    const { rows } = await db.query<{ nonce: string }>('select nonce from mod_lien_rate_taps where lien_id = $1', [lienId]);
    const spent = new Set(rows.map((r) => r.nonce));
    const unspent = approvals.filter((t) => !spent.has(t.nonce));
    const last = unspent.map((t) => t.rateBps).lastIndexOf(rateBps);
    if (last !== -1) return unspent.slice(0, last + 1).map((t) => t.nonce);
  }
  if (await justReplaced(db, lienId, rateBps)) return [];
  throw new LienRefused('rate-unverified');
}

/**
 * Rules 6 and 7, inside the transaction that stores the attestation, serialised per source
 * (advisory lock): the amount is at most `expectedRecovery` on what is left of the lien after every
 * recovery signed for it and not freed (and at least LIEN_RECOVERY_MIN_ATOMIC), and with every recovery signed for the same source it stays
 * within the source's XMR; then the lien is pinned (first sight) and its LienStatement signed and
 * kept (`mod_liens`) when new or its rate changed. Throws LienRefused, and the caller rolls back.
 * Returns the statement to post to the API, or null when it was already kept.
 */
export async function recordLienRecovery(
  c: pg.PoolClient,
  trade: string,
  r: CheckedRecovery,
  sign: { signingSecret: Uint8Array; now: Date },
): Promise<{ statement: LienStatement; sig: string } | null> {
  await c.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`x2f-lien:${r.source}:${r.creditor}`]);
  const kept = (
    await c.query<{ source_code: string; creditor_side: string; debtor: string; creditor: string; amount_atomic: string; rate_bps: number }>(
      'select source_code, creditor_side, debtor, creditor, amount_atomic::text, rate_bps from mod_liens where lien_id = $1 for update',
      [r.lienId],
    )
  ).rows[0];
  // Re-verify pinned lien fields (rule 4) and rate approvals (rule 5) under the lock.
  if (
    kept !== undefined &&
    (kept.source_code !== r.source || kept.creditor_side !== r.creditor || kept.debtor !== r.debtor || kept.creditor !== r.creditorAccount ||
      kept.amount_atomic !== r.owedAtomic.toString())
  ) {
    throw new LienRefused('lien-changed');
  }
  const current = kept?.rate_bps ?? LIEN_DEFAULT_RATE_BPS;
  const spends = await resolveRateSpends(c, r.lienId, current, r.rateBps, r.rateApprovals);
  // Every recovery signed and not freed, but this one (a restart re-records the same trade and side).
  const sum = async (where: string, args: unknown[]): Promise<bigint> =>
    BigInt((await c.query<{ s: string }>(
      `select coalesce(sum(amount_atomic), 0)::text as s from mod_lien_recoveries where ${where} and freed_at is null and not (trade = $1 and debtor_side = $2)`,
      [trade, r.side, ...args],
    )).rows[0]!.s);
  const forSource = await sum('source_code = $3 and creditor = $4', [r.source, r.creditor]);
  if (forSource + r.amountAtomic > r.owedAtomic) throw new LienRefused('over-owed');
  const forLien = await sum('lien_id = $3', [r.lienId]);
  const left = r.owedAtomic > forLien ? r.owedAtomic - forLien : 0n;
  const expected = r.side === 'buyer'
    ? expectedRecovery({ proceedsAtomic: r.proceedsAtomic, rateBps: r.rateBps, leftAtomic: left })
    : expectedSellerRecovery({ takeAmountAtomic: r.proceedsAtomic, rateBps: r.rateBps, leftAtomic: left });
  // fix-lien-reserve-order: at most the exact figure, never more. The API reserves against every open
  // hold of the lien, also those of trades this service has not signed yet, so its figure can be lower
  // than this one (the trades are signed in another order than they were taken). A lower figure only
  // under-collects on this trade (the rest carries forward, and a compromised API could already
  // reserve nothing); it never takes more than is left, so the total stays within the lien.
  if (r.amountAtomic < LIEN_RECOVERY_MIN_ATOMIC || r.amountAtomic > expected) throw new LienRefused('not-expected');
  let out: { statement: LienStatement; sig: string } | null = null;
  // First sight, or a rate change this recovery applies (it spends taps); a recovery at the rate just
  // replaced (the grace period) changes nothing kept.
  if (kept === undefined || (spends.length > 0 && kept.rate_bps !== r.rateBps)) {
    const statement: LienStatement = {
      v: 1, lienId: r.lienId, fromCode: r.source, creditorSide: r.creditor, debtor: r.debtor, creditor: r.creditorAccount,
      amountAtomic: r.owedAtomic.toString(), rateBps: r.rateBps, issuedAt: sign.now.toISOString(),
    };
    const sig = await signLienStatement(statement, sign.signingSecret);
    const res = await c.query(
      `insert into mod_liens (lien_id, source_code, creditor_side, debtor, creditor, amount_atomic, rate_bps, statement, sig, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       on conflict (lien_id) do update
         set rate_bps = excluded.rate_bps, statement = excluded.statement, sig = excluded.sig, posted_at = null, updated_at = excluded.updated_at
         where mod_liens.source_code = excluded.source_code
           and mod_liens.creditor_side = excluded.creditor_side
           and mod_liens.debtor = excluded.debtor
           and mod_liens.creditor = excluded.creditor
           and mod_liens.amount_atomic = excluded.amount_atomic`,
      [r.lienId, r.source, r.creditor, r.debtor, r.creditorAccount, r.owedAtomic.toString(), r.rateBps, statement, sig, sign.now],
    );
    if (res.rowCount === 0) throw new LienRefused('lien-changed');
    out = { statement, sig };
  }
  await c.query(
    "insert into mod_lien_recoveries (trade, debtor_side, lien_id, source_code, creditor, amount_atomic) values ($1, $2, $3, $4, $5, $6) on conflict (trade, debtor_side) where trade <> '' do nothing",
    [trade, r.side, r.lienId, r.source, r.creditor, r.amountAtomic.toString()],
  );
  // Q1: the rate taps this change applied are spent for the lien (an old approval is never replayed).
  for (const nonce of spends) {
    await c.query(
      'insert into mod_lien_rate_taps (nonce, lien_id, rate_bps, from_rate_bps, trade, applied_at) values ($1, $2, $3, $4, $5, clock_timestamp()) on conflict (nonce) do nothing',
      [nonce, r.lienId, r.rateBps, current, trade],
    );
  }
  return out;
}

/** Lien statements this service signed and the API has not taken yet (posted by `postLienStatements`). */
export async function unpostedLienStatements(db: Pick<pg.Pool, 'query'>): Promise<Array<{ lienId: string; statement: LienStatement; sig: string }>> {
  const { rows } = await db.query<{ lien_id: string; statement: LienStatement; sig: string }>('select lien_id, statement, sig from mod_liens where posted_at is null order by updated_at');
  return rows.map((r) => ({ lienId: r.lien_id, statement: r.statement, sig: r.sig }));
}

export async function markLienStatementPosted(db: Pick<pg.Pool, 'query'>, lienId: string, sig: string): Promise<void> {
  await db.query('update mod_liens set posted_at = now() where lien_id = $1 and sig = $2', [lienId, sig]);
}

/**
 * Q1 (provisional, 17 Nov 2026): the gate-backed LienRates. A rate is approved for a lien by each
 * used `lien-rate` tap that names that lien and a rate of at most LIEN_RECOVERY_MAX_BPS, by a
 * senior moderator or the owner, verifies against the gate's registry (the key the gate trusts for
 * that person, the WebAuthn assertion over the tap's challenge on the staff origin), and whose nonce
 * was never used for anything else (it is bound here to this lien and rate). The registry is synced
 * first, so a switch-off already counts.
 */
export function lienRateVerifier(o: { store: GateStore; source: GateSource & { approvedRateRequests?: RateRequestSource }; ctx: GateContext }): LienRates {
  return {
    approvals: (lienId) =>
      o.store.exclusive(async () => {
        await syncRegistry(o.source, o.store.state, o.ctx);
        const ok = await lienRateTaps(o.store.state, await o.source.usedTaps(['lien-rate']), lienId, o.ctx);
        // Owner 26 Nov 2026 5:53 PM: a senior approves without a key tap; the API's approved requests count too.
        const asked = o.source.approvedRateRequests === undefined ? [] : lienRateRequestApprovals(o.store.state, await o.source.approvedRateRequests(lienId), lienId, o.ctx);
        await o.store.save();
        // Both sources are oldest-first, and legacy `lien-rate` taps predate tapless rate requests.
        return [...ok, ...asked];
      }),
  };
}

type RateRequestSource = (lienId: string) => Promise<Array<{ id: string; rateBps: number; proposedBy: string; decidedBy: string | null }>>;

/**
 * Owner change, 26 Nov 2026 5:53 PM (docs/lien-recovery.md Security): a senior moderator (or the
 * owner) approves a lower rate WITHOUT a security-key tap, after reading the dispute's chat. So an
 * approved request is the API's word, and this service checks what it still can: the rate is
 * 1..LIEN_RECOVERY_MAX_BPS, the decider is not the proposer, and the decider is the owner or a senior
 * moderator who is joined, not switched off and not removed in this gate's own registry (rooted in
 * the owner's pinned keys, not the API's staff rows). Each request counts once for the lien: its id
 * stands in for a tap's nonce (`req:<id>`, spent in `mod_lien_rate_taps` when applied). A
 * compromised API could write its own "approved" request: a lower rate only slows the creditor's
 * recovery, and it can at most put a lowered rate back to 100%; it can never go above 100% or send
 * the money elsewhere (the other checks of `checkLienRecovery`).
 */
export function lienRateRequestApprovals(
  g: GateState,
  requests: ReadonlyArray<{ id: string; rateBps: number; proposedBy: string; decidedBy: string | null }>,
  lienId: string,
  ctx: GateContext,
): Array<{ rateBps: number; nonce: string }> {
  if (g.ownerAccountId === null || g.stopped) return [];
  const out: Array<{ rateBps: number; nonce: string }> = [];
  for (const r of requests) {
    if (!UUID.test(r.id) || !Number.isSafeInteger(r.rateBps) || r.rateBps < 1 || r.rateBps > LIEN_RECOVERY_MAX_BPS) continue;
    const by = r.decidedBy;
    if (by === null || by === r.proposedBy) {
      ctx.log({ reason: 'gate.refused.lien-rate-self' });
      continue;
    }
    const staff = Object.hasOwn(g.staff, by) ? g.staff[by] : undefined;
    const senior = staff !== undefined && staff.role === 'senior' && staff.joined && !staff.revoked && !staff.removed;
    if (by !== g.ownerAccountId && !senior) {
      ctx.log({ reason: 'gate.refused.lien-rate-role' });
      continue;
    }
    out.push({ rateBps: r.rateBps, nonce: `req:${lienId}:${r.id}` });
  }
  return out;
}

/** The pure part of `lienRateVerifier`, on gate state `g` and the API's stored `lien-rate` taps: every verified approval for `lienId`. Binds each nonce it relied on. */
export async function lienRateTaps(g: GateState, taps: readonly StoredTap[], lienId: string, ctx: GateContext): Promise<Array<{ rateBps: number; nonce: string }>> {
  if (g.ownerAccountId === null || g.stopped) return [];
  const out: Array<{ rateBps: number; nonce: string }> = [];
  for (const tap of taps) {
    const c = await verifyTap(g, tap, ctx);
    if (!c.ok || c.intent.kind !== 'lien-rate' || c.intent.lienId !== lienId) continue;
    const rateBps = c.intent.rateBps;
    if (!Number.isSafeInteger(rateBps) || rateBps < 1 || rateBps > LIEN_RECOVERY_MAX_BPS) continue;
    if (c.role !== 'senior' && c.role !== 'owner') {
      ctx.log({ reason: 'gate.refused.lien-rate-role' });
      continue;
    }
    const use = `lien-rate:${lienId}:${rateBps}`;
    const bound = Object.hasOwn(g.usedNonces, tap.nonceHex) ? g.usedNonces[tap.nonceHex] : undefined;
    if (bound !== undefined && bound !== use) {
      ctx.log({ reason: 'gate.refused.nonce-reused' });
      continue;
    }
    g.usedNonces[tap.nonceHex] = use;
    noteCounter(g, c.accountId, c.credentialId, c.counter);
    out.push({ rateBps, nonce: tap.nonceHex });
  }
  return out;
}

/** Whether a verified tap approves exactly `want.rateBps` for `want.lienId` (`lienRateTaps`). */
export async function lienRateApproved(g: GateState, taps: readonly StoredTap[], want: { lienId: string; rateBps: number }, ctx: GateContext): Promise<boolean> {
  if (!Number.isSafeInteger(want.rateBps) || want.rateBps < 1 || want.rateBps > LIEN_RECOVERY_MAX_BPS) return false;
  return (await lienRateTaps(g, taps, want.lienId, ctx)).some((t) => t.rateBps === want.rateBps);
}

/**
 * Review M2: the watcher counted a sweep for `trade` that pays its signed recovery (a release, or a
 * ruling for the buyer, after late coins on a trade it had seen refunded): the recovery counts
 * against its lien again, so this service never signs past what is owed.
 */
export async function unfreeLienRecoveries(db: Pick<pg.Pool, 'query'>, trade: string, side?: 'buyer' | 'seller'): Promise<void> {
  await db.query('update mod_lien_recoveries set freed_at = null where trade = $1 and freed_at is not null and ($2::text is null or debtor_side = $2)', [trade, side ?? null]);
  // Owed fees (feeOwed.ts) are paid and refunded by the same payouts: they count again with them.
  await db.query('update mod_fee_owed_collections set freed_at = null where trade = $1 and freed_at is not null and ($2::text is null or debtor_side = $2)', [trade, side ?? null]);
}

/**
 * The watcher saw `trade` end without paying its recovery: it no longer counts against its lien.
 * `side` limits it to one side's row (owner 27 Nov 2026: a seller's extra on a trade closed with no
 * coin is freed at once, as the API releases its hold).
 */
export async function freeLienRecoveries(db: Pick<pg.Pool, 'query'>, trade: string, side?: 'buyer' | 'seller'): Promise<void> {
  await db.query('update mod_lien_recoveries set freed_at = now() where trade = $1 and freed_at is null and ($2::text is null or debtor_side = $2)', [trade, side ?? null]);
  // Owed fees (feeOwed.ts): a trade that can no longer pay its recovery can no longer pay its owed fee either.
  await db.query('update mod_fee_owed_collections set freed_at = now() where trade = $1 and freed_at is null and ($2::text is null or debtor_side = $2)', [trade, side ?? null]);
}

/**
 * The gate-backed LienRulings: the source trade's round-1 ruling (and its appeal's, if published)
 * as the API stores them, each checked by the gate with its stored taps (`gateCheck` with
 * `verifyOnly`: nothing is settled or co-signed), then `lienCreditorsOf`. Any ruling that does not
 * verify: null. Re-review N2: also null when the gate has seen a round-2 ruling for the trade and the
 * API presents none (a hidden appeal), and when the appeal presented does not name the round 1
 * presented with it (`round1Id`, logged `gate.refused.lien-round1-mismatch`). Partial: an appeal the
 * gate never saw cannot be known here.
 * Review F2: a `verifyOnly` check of round 1 is not refused as stale once the appeal is authorised
 * (so the verifier answers the same on every call). Round 1 must verify on its own: one the gate
 * authorised while its signers were in good standing still does after they lose it (F1's re-check on
 * the very taps and intents it was authorised on); any other round 1 by someone switched off,
 * removed or reset since (`revoked`), seen for its signers only or never seen, is null. A retired or
 * switched-off key never decides round 1's outcome here (review of F2, F-A): round 2's check is not
 * given round 1 (no N1 reading of past signers), and rests on round 1 as this check saw it.
 */
export function lienRulingVerifier(o: { store: GateStore; source: Pick<RulingSource, 'storedRulings' | 'rulingTaps' | 'ownerKeys' | 'usedTaps' | 'credential' | 'invite' | 'staff'>; ctx: GateContext }): LienRulings {
  const verified = async (code: string, recorded: RecordedTerms): Promise<{ r1: RulingOutcome; r2: RulingOutcome | null } | null> => {
    const stored = await o.source.storedRulings(code);
    const r1 = stored.current?.round === 1 ? stored.current : stored.round1;
    if (r1 === null) return null;
    const appeal = stored.current !== null && stored.current.round === 2 ? stored.current : null;
    // The appeal must review this very round 1: its creditors are worked out from the pair. Checked
    // here on its own, not left to examine()'s stale-round check keeping a trade to one round 1.
    if (appeal !== null && appeal.round1Id !== r1.id) {
      o.ctx.log({ reason: 'gate.refused.lien-round1-mismatch' });
      return null;
    }
    const a1 = await gateCheck(o.store, o.source, { ruling: r1, recorded, balanceAtomic: 0n, verifyOnly: true }, o.ctx);
    if (!a1.ok) {
      o.ctx.log({ reason: `gate.refused.lien-round1-${a1.reason}` });
      return null;
    }
    let r2 = null;
    if (appeal !== null) {
      const a2 = await gateCheck(o.store, o.source, { ruling: appeal, recorded, balanceAtomic: 0n, involved: stored.involved, verifyOnly: true }, o.ctx);
      if (!a2.ok) {
        o.ctx.log({ reason: `gate.refused.lien-round2-${a2.reason}` });
        return null;
      }
      r2 = appeal.outcome;
    } else {
      // Re-review N2: the API may hide the appeal and serve round 1 alone. When this gate has seen
      // a round-2 ruling for the trade that the API did not present, nothing verifies.
      const want = normalizeTradeCode(code);
      if (Object.values(o.store.state.rulingsSeen).some((seen) => seen.code === want && seen.round >= 2)) {
        o.ctx.log({ reason: 'gate.refused.lien-hidden-appeal' });
        return null;
      }
    }
    return { r1: r1.outcome, r2 };
  };
  return {
    async creditors(code, recorded) {
      const v = await verified(code, recorded);
      return v === null ? null : lienCreditorsOf(v.r1, v.r2);
    },
    async feeOwedByPoster(code, recorded, round1RefundSettled) {
      const v = await verified(code, recorded);
      return v === null ? null : feeOwedByPosterOf(v.r1, v.r2, round1RefundSettled);
    },
  };
}

/**
 * Settled-without-device proof, phase 2 (the device side; phase 1 is the sending side: the moderation
 * service signs a settled statement, the API stores it and serves it after the close).
 *
 * When the API shows a trade closed in a way that needed nothing from this device (the seller in a
 * buyer cancel; a buyer that never tapped "I've paid" in an auto or lapse refund; the other trader's
 * co-sign of a ruling this device verified), the device no longer takes the API's closed kind for it:
 * 1. it reads the settled statement and verifies it against the pinned moderation key, its own trade
 *    code, the escrow address its own party derived, and the kinds its own state allows
 *    (`verifySettledStatement`);
 * 2. it proves the statement's tx on its own daemon with the statement's tx key (monero check_tx_key,
 *    `PartyHandle.keyPays`): the tx is in a block and pays every payout this device itself works out
 *    for that kind over the whole escrow it read (`settledPayouts`): its own payout, when it is a
 *    payee, at the amount it would build or approve; and in every case the whole escrow, so the tx
 *    emptied it (the buyer in a refund has no payout of its own: only that the whole escrow went to the
 *    seller's signed refund address is checked).
 *
 * Threat model. The API is honest but may be compromised; the moderation key is the root of trust.
 * - A compromised API can say "closed" for a trade whose coins went elsewhere (or nowhere). It cannot
 *   sign a statement, so for a trade that expects one the device shows escrow-failed (an integrity
 *   failure, kept) once the grace runs out without a proven statement. A false "closed" for an open
 *   trade is then a false alarm on this device: the safe direction (nothing is signed or sent for it).
 * - It cannot turn a trade that expects a statement into one that does not: the device expects one by
 *   itself for every trade the moderation key attested at or after SETTLED_STATEMENT_REQUIRED_FROM
 *   (`statementExpected`), and the API's `settledStatementExpected` only adds older trades the API
 *   recorded as settled after migration 970. A slow API (a statement not yet posted or stored) is never
 *   "no statement will come": the expectation does not depend on the statement having arrived, only on
 *   signed and recorded facts, so slowness only delays the verdict until the grace ends.
 * - It can serve a statement of another trade, escrow or kind, or replay an old one: each is refused
 *   here (`verifySettledStatement` against this device's own facts) and the tx proof is over this
 *   device's own expected payouts, never the statement's or the API's.
 * - The moderation key itself is trusted to sign only a sweep its watcher counted (phase 1); the device
 *   still checks the tx on its own daemon, so a statement whose tx does not pay what this device expects
 *   is refused all the same.
 * Older trades (attested before the cutoff, and never marked by the API) keep the earlier rule: the
 * API's closed kind decides, with this device's own wallet reading showing the escrow empty.
 */
import { MAX_NETWORK_FEE } from '@x2f/core';
import type { Payout } from '@x2f/escrow';
import { SETTLED_STATEMENT_REQUIRED_FROM, verifySettledStatement, type RulingKind, type SettledStatementRefusal, type SettleKind } from '@x2f/trade';

export type SettledKind = SettleKind | RulingKind;

/**
 * Whether a settled statement is due for this trade (see the module comment): the API recorded its
 * settle after the statement shipped, or the moderation key attested it at or after
 * SETTLED_STATEMENT_REQUIRED_FROM (`attestedAt`: the verified attestation's `issuedAt`; null when this
 * run verified none). Fails toward expecting one: an `attestedAt` that is not a time leaves only the
 * API's word, which can only add.
 */
export function statementExpected(o: { apiSays: boolean; attestedAt: string | null }, since: string = SETTLED_STATEMENT_REQUIRED_FROM): boolean {
  if (o.apiSays === true) return true;
  if (typeof o.attestedAt !== 'string') return false;
  const at = Date.parse(o.attestedAt);
  return Number.isFinite(at) && at >= Date.parse(since);
}

/**
 * The kinds this device's own state allows for a close by the other two parties, or null when it is
 * not one: `ruling` is the winner of a ruling this device verified (its payout closes the trade with
 * no settlement named); otherwise the seller in a buyer cancel, and a buyer that fixed no amount ("I've
 * paid" never tapped) in an auto or lapse refund. Only the device's own records name the ruling's
 * winner; the API's state and kind only select which of these applies.
 */
export function settledKindsFor(o: {
  role: 'buyer' | 'seller';
  state: string;
  settling: SettleKind | null;
  rulingWinner: 'buyer' | 'seller' | null;
  acceptedAtomic: bigint | null;
}): SettledKind[] | null {
  if (o.rulingWinner !== null && o.settling === null) {
    if (o.rulingWinner === 'buyer' && o.state === 'released') return ['dispute-buyer'];
    if (o.rulingWinner === 'seller' && o.state === 'refunded') return ['dispute-seller'];
  }
  if (o.state !== 'refunded') return null;
  if (o.role === 'seller' && o.settling === 'buyer-cancel') return ['buyer-cancel'];
  if (o.role === 'buyer' && (o.settling === 'auto-refund' || o.settling === 'lapse-refund') && o.acceptedAtomic === null) return ['auto-refund', 'lapse-refund'];
  return null;
}

/**
 * The escrow that sweep emptied, as this device's wallet read it (lead call, Q4): every payment into
 * it in a block below the sweep's own block (`sweepHeight`), the sweep's own outputs back to it left
 * out. A payment in the sweep's block or later, or still in the pool, came after the sweep: late coins,
 * handled as late funds (the moderation watcher reports them and the trade reopens), never counted
 * against this sweep. Null when a payment's block is unknown (a wallet engine that gives none: fail
 * closed) or nothing arrived before the sweep. A non-participant's wallet never sees the sweep spend
 * the escrow (it holds no key images), so its balance is no proof of an empty escrow; what came in is.
 */
export function escrowTotal(
  incoming: readonly { txHash: string; amountAtomic: bigint; confirmations: number; height?: number | null }[],
  sweepTx: string,
  sweepHeight: number,
): bigint | null {
  let total = 0n;
  for (const x of incoming) {
    if (x.txHash === sweepTx) continue;
    if (x.height === undefined) return null;
    if (x.height === null || x.height >= sweepHeight) continue; // in the pool or later: late coins
    total += x.amountAtomic;
  }
  return total > 0n ? total : null;
}

/**
 * What this device checks a sweep of one kind against (`payouts` below):
 * - `exact`: the set it would build or approve itself over the whole escrow; every payout must be paid
 *   (`keyPays`), its own included.
 * - `bounded` (lead call, Q6; review (a)): a buyer ruling on a trade whose amount this device never
 *   fixed (no acceptedAtomic: the seller without the buyer's signed amount, a buyer that never tapped
 *   paid) cannot know the exact shares, and the API's amount is not taken. The strictest check its own
 *   facts give: the amount lies between the take amount (`minSet`, the buyer ruling's set there) and
 *   this device's own largest size (`maxSet`). The tx must pay the trade's own addresses at least the
 *   whole escrow less the network fee (so the sweep spent all of it on this trade's parties), pay the
 *   buyer between its share in `minSet` (less the network fee it bears) and its share in `maxSet`, and
 *   pay the seller between its surplus in `maxSet` and its surplus in `minSet`.
 */
export type SettledExpected = { exact: Payout[] } | { bounded: Bounded };
type Bounded = { minSet: Payout[]; maxSet: Payout[]; buyer: string; seller: string };

export type SettledCheck =
  | { ok: true; kind: SettledKind; txHash: string }
  | { ok: false; reason: 'missing' | SettledStatementRefusal | 'not-in-block' | 'not-synced' | 'escrow-unknown' | 'no-payouts' | 'not-paid' | 'unavailable' };

type Received = { received: bigint[]; feeAtomic: bigint } | null | 'unavailable';

/** Q6's bounded check (see SettledExpected), given what each of `addresses` received. Pure. */
export function boundedPaid(b: Bounded, total: bigint, addresses: readonly string[], got: { received: bigint[]; feeAtomic: bigint }): boolean {
  if (got.received.length !== addresses.length || got.feeAtomic < 0n || got.feeAtomic > MAX_NETWORK_FEE) return false;
  const at = (a: string): bigint => got.received[addresses.indexOf(a)] ?? 0n;
  const owed = (set: Payout[], a: string): bigint => set.filter((p) => p.address === a).reduce((x, p) => x + p.amountAtomic, 0n);
  // The payout that bears the network fee gets its share less that fee (payoutsFor).
  const least = (set: Payout[], a: string): bigint => owed(set, a) - (set.some((p) => p.address === a && p.bearsNetworkFee === true) ? got.feeAtomic : 0n);
  const paid = got.received.reduce((x, r) => x + r, 0n);
  // p3 follow-up 1: every other output (the fee and payroll wallets, a lien creditor: a third party's
  // address, docs/lien-recovery.md) gets no more than it is owed at the largest size, so no slack the
  // two sides' ranges leave can go to it. One not in the set at all is owed nothing.
  const others = addresses.every((a) => a === b.buyer || a === b.seller || at(a) <= owed(b.maxSet, a));
  return paid + got.feeAtomic >= total && others
    && at(b.buyer) >= least(b.minSet, b.buyer) && at(b.buyer) <= owed(b.maxSet, b.buyer)
    && at(b.seller) >= least(b.maxSet, b.seller) && at(b.seller) <= owed(b.minSet, b.seller);
}

/**
 * Verifies a served settled statement and proves its tx (see the module comment): the sweep's block on
 * this device's own daemon (`txHeight`), the escrow it emptied (`escrowTotal`), then this device's own
 * expected set for that kind over that total (`payouts`): an exact set through `keyPays`, a bounded one
 * through `keyReceived`. Never throws: a daemon that did not answer is `unavailable`, to be asked again.
 */
export async function checkSettled(i: {
  got: { statement: unknown; sig: unknown } | null;
  modSigningPublic: string;
  trade: string;
  escrowAddress: string;
  kinds: readonly SettledKind[];
  incoming: readonly { txHash: string; amountAtomic: bigint; confirmations: number; height?: number | null }[];
  /**
   * Review (b): the height this device's wallet had scanned to when it read `incoming` (Funds.chainHeight,
   * the wallet's height: blocks scanned, so the last scanned block is one below). Undefined when the
   * engine gives none.
   */
  walletHeight: number | undefined;
  payouts: (kind: SettledKind, total: bigint) => SettledExpected | null;
  txHeight: (txHash: string) => Promise<number | null>;
  keyPays: (txHash: string, txKey: string, to: Payout[]) => Promise<boolean | 'unavailable'>;
  keyReceived?: (txHash: string, txKey: string, addresses: string[]) => Promise<Received>;
}): Promise<SettledCheck> {
  if (i.got === null) return { ok: false, reason: 'missing' };
  const v = await verifySettledStatement(i.got.statement, i.got.sig, i.modSigningPublic, { trade: i.trade, escrowAddress: i.escrowAddress, kinds: i.kinds });
  if (!v.ok) return { ok: false, reason: v.reason };
  const s = v.statement;
  try {
    const height = await i.txHeight(s.txHash);
    if (height === null) return { ok: false, reason: 'not-in-block' };
    // Review (b): `incoming` is complete below the sweep's block only once the wallet scanned that block;
    // a wallet still behind it (or one that gives no height) proves nothing yet: asked again later.
    if (typeof i.walletHeight !== 'number' || !Number.isSafeInteger(i.walletHeight) || i.walletHeight <= height) return { ok: false, reason: 'not-synced' };
    const total = escrowTotal(i.incoming, s.txHash, height);
    if (total === null) return { ok: false, reason: 'escrow-unknown' };
    const want = i.payouts(s.kind, total);
    if (want === null) return { ok: false, reason: 'no-payouts' };
    if ('exact' in want) {
      // The whole escrow, and nothing but it: the expected set sweeps exactly the total (payoutsFor).
      if (want.exact.length === 0 || want.exact.reduce((a, p) => a + p.amountAtomic, 0n) !== total) return { ok: false, reason: 'no-payouts' };
      const paid = await i.keyPays(s.txHash, s.txKey, want.exact);
      if (paid === 'unavailable') return { ok: false, reason: 'unavailable' };
      return paid === true ? { ok: true, kind: s.kind, txHash: s.txHash } : { ok: false, reason: 'not-paid' };
    }
    if (i.keyReceived === undefined) return { ok: false, reason: 'no-payouts' };
    const addresses = [...new Set([...want.bounded.minSet, ...want.bounded.maxSet].map((p) => p.address).concat(want.bounded.buyer, want.bounded.seller))];
    const got = await i.keyReceived(s.txHash, s.txKey, addresses);
    if (got === 'unavailable') return { ok: false, reason: 'unavailable' };
    return got !== null && boundedPaid(want.bounded, total, addresses, got) ? { ok: true, kind: s.kind, txHash: s.txHash } : { ok: false, reason: 'not-paid' };
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
}

/**
 * Lead call (Q3): after the alarm, this device keeps checking the proof, at most once per
 * SETTLED_RECHECK_EVERY_MS, for SETTLED_RECHECK_WINDOW_MS from the alarm (the moderation service's own
 * window for a missed key and for posting: SETTLED_STATEMENT_POST_MAX_MS). A proof that passes then
 * moves the trade to settled without this device; after the window the alarm is final.
 */
export const SETTLED_RECHECK_EVERY_MS = 60 * 60_000;
export const SETTLED_RECHECK_WINDOW_MS = 7 * 24 * 60 * 60_000;

/**
 * The verdict for a close by the other two parties on a trade that expects a statement: `settled`
 * once a check passed; otherwise `wait` until `graceMs` after this device first judged the close
 * (`since`), then `failed` (escrow-failed, an integrity failure: kept, rechecked for a while: above).
 */
export function settledVerdict(o: { check: SettledCheck | null; since: number; now: number; graceMs: number }): 'settled' | 'wait' | 'failed' {
  if (o.check?.ok === true) return 'settled';
  return o.now - o.since >= o.graceMs ? 'failed' : 'wait';
}

/** Whether an alarm raised at `failedAt` is still rechecked at `now` (Q3); never for a record without it. */
export function rechecking(failedAt: number | null | undefined, now: number): boolean {
  return typeof failedAt === 'number' && Number.isFinite(failedAt) && now < failedAt + SETTLED_RECHECK_WINDOW_MS;
}

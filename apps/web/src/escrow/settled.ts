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
 * The whole escrow as this device's wallet read it: every payment into it, all in a block, the sweep's
 * own outputs back to it left out. Null while a payment is still in the pool (the total is not known
 * yet) or when nothing arrived. A non-participant's wallet never sees the sweep spend the escrow (it
 * holds no key images), so its balance is no proof of an empty escrow; what came in is.
 */
export function escrowTotal(incoming: readonly { txHash: string; amountAtomic: bigint; confirmations: number }[], sweepTx: string): bigint | null {
  let total = 0n;
  for (const x of incoming) {
    if (x.txHash === sweepTx) continue;
    if (x.confirmations <= 0) return null;
    total += x.amountAtomic;
  }
  return total > 0n ? total : null;
}

export type SettledCheck =
  | { ok: true; kind: SettledKind; txHash: string }
  | { ok: false; reason: 'missing' | SettledStatementRefusal | 'escrow-unknown' | 'no-payouts' | 'not-paid' | 'unavailable' };

/**
 * Verifies a served settled statement and proves its tx (see the module comment). `payouts(kind,
 * total)` is this device's own expected set for that kind over the whole escrow; `keyPays` is the
 * party's check_tx_key proof (in a block, every payout paid). Never throws: a proof that rejects (a
 * daemon that did not answer) is `unavailable`, to be asked again.
 */
export async function checkSettled(i: {
  got: { statement: unknown; sig: unknown } | null;
  modSigningPublic: string;
  trade: string;
  escrowAddress: string;
  kinds: readonly SettledKind[];
  incoming: readonly { txHash: string; amountAtomic: bigint; confirmations: number }[];
  payouts: (kind: SettledKind, total: bigint) => Payout[] | null;
  keyPays: (txHash: string, txKey: string, to: Payout[]) => Promise<boolean | 'unavailable'>;
}): Promise<SettledCheck> {
  if (i.got === null) return { ok: false, reason: 'missing' };
  const v = await verifySettledStatement(i.got.statement, i.got.sig, i.modSigningPublic, { trade: i.trade, escrowAddress: i.escrowAddress, kinds: i.kinds });
  if (!v.ok) return { ok: false, reason: v.reason };
  const s = v.statement;
  const total = escrowTotal(i.incoming, s.txHash);
  if (total === null) return { ok: false, reason: 'escrow-unknown' };
  const to = i.payouts(s.kind, total);
  // The whole escrow, and nothing but it: the expected set sweeps exactly the total (payoutsFor).
  if (to === null || to.length === 0 || to.reduce((a, p) => a + p.amountAtomic, 0n) !== total) return { ok: false, reason: 'no-payouts' };
  let paid: boolean | 'unavailable';
  try {
    paid = await i.keyPays(s.txHash, s.txKey, to);
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
  if (paid === 'unavailable') return { ok: false, reason: 'unavailable' };
  return paid === true ? { ok: true, kind: s.kind, txHash: s.txHash } : { ok: false, reason: 'not-paid' };
}

/**
 * The verdict for a close by the other two parties on a trade that expects a statement: `settled`
 * once a check passed; otherwise `wait` until `graceMs` after this device first judged the close
 * (`since`), then `failed` (escrow-failed, an integrity failure: kept).
 */
export function settledVerdict(o: { check: SettledCheck | null; since: number; now: number; graceMs: number }): 'settled' | 'wait' | 'failed' {
  if (o.check?.ok === true) return 'settled';
  return o.now - o.since >= o.graceMs ? 'failed' : 'wait';
}

/**
 * The escrow runtime for one device: everything `useEscrow` drives, run inside the worker.
 *
 * Per trade: make (once) and store the trade identity and the R27 wallet password, register the
 * identity with its proof, poll the attestation, verify it against the pinned moderation key
 * (any failure: `participants-mismatch`, stop, the party never runs), exchange signed
 * trade.terms on the signals channel, then run `runParty` with the attested participants. A
 * loop reads the trade view and this device's own `funds()`, keeps the trade's size from its
 * own reading (deviceAmount), and settles only outcomes that pass `cosignPolicy`. Everything is
 * saved before it is acted on, so a reload resumes from the store and settles the same outcome
 * (Review Focus 1). One tab at a time runs a trade (a Web Lock per trade), because two
 * parties signing from the same saved nonces would leak the key share (R26).
 */
import { normalizeTradeCode, type Role } from '@x2f/core';
import { EscrowError, PartyError, TransportClosedError, type EscrowEngine, type Outcome, type PartyArgs, type PartyHandle, type Payout, type Transport } from '@x2f/escrow';
import type { Identity, Participants } from '@x2f/protocol';
import {
  AttestationError,
  attestationKeys,
  channelFor,
  escrowCheckWords,
  fiatCents,
  identityProofBytes,
  instructionsMatch,
  verifyAfterRefundStatement,
  isRecoveryAddressStatement,
  signRecoveryAddress,
  verifyAttestation,
  verifyRulingStatement,
  type Attestation,
  type AttestedTerms,
  type RecoveryAddressStatement,
  type SettleKind,
  type TradeState,
} from '@x2f/trade';
import sodium from 'libsodium-wrappers';
import { parseTradeView, type EscrowTradeView } from './adapters.js';
import { restoredForRun } from './backup.js';
import { cosignPolicy, deviceAmount, outcomeFor, rulingOutcomeFor, settledPayouts, type Deal, type PolicyContext } from './policy.js';
import { checkSettled, rechecking, SETTLED_RECHECK_EVERY_MS, settledKindsFor, settledVerdict, statementExpected, type SettledExpected, type SettledKind } from './settled.js';
import { runSignals, sameDeal, type SignalsHandle, type UserSignal } from './signals.js';
import type { EscrowRecord, EscrowStore, StoredIntent } from './store.js';

/**
 * `settled-without-device`: the trade closed with the escrow emptied by the other two parties, in
 * a way that needed nothing from this device (see EscrowRecord.settledWithoutDevice). Not an error.
 */
export type EscrowPhase = 'idle' | 'registering' | 'verifying' | 'setting-up' | 'ready' | 'signing' | 'done' | 'settled-without-device' | 'error';
/**
 * `participants-mismatch` is the plan's; the others are additions: the API or the moderator's
 * attestation disagrees with what the user confirmed (`deal-mismatch`, checked again on every
 * start, never kept), the party failed (a peer reported another escrow address, or the store
 * could not save), or the browser has no Web Locks.
 */
export type EscrowErrorCode = 'participants-mismatch' | 'deal-mismatch' | 'not-confirmed' | 'escrow-failed' | 'unsupported-browser';

/**
 * What the user saw and confirmed on this device when the trade started (the take or accept
 * screens, Tasks 18/19): their role, their own address (buyer payout / seller refund) and the
 * deal. It is the only source of what this device signs in trade.terms; the API's TradeView is
 * only checked against it, and any difference stops the trade before anything is signed.
 */
export interface ConfirmedTrade {
  role: 'buyer' | 'seller';
  ownAddress: string;
  deal: Deal;
  /**
   * Lien recovery (owner 16 Nov 2026, docs/lien-recovery.md): the part of the buyer's proceeds this
   * trade pays to the person they owe, as the take (or the poster's own trade view) told the buyer.
   * Buyer only; absent = none. Kept out of `deal`, which both sides sign and compare.
   */
  lienRecoveryAtomic?: bigint;
  /**
   * Seller lien recovery (owner 27 Nov 2026, docs/lien-recovery.md "Debtor is the seller"): the extra
   * XMR this trade's escrow holds for the person the seller owes, as the take (or the poster's own
   * trade view, on the accepted sheet) told the seller and the seller accepted. Seller only; absent =
   * none. Kept out of `deal` (both sides sign and compare it; the buyer is never told of it).
   */
  sellerLienRecoveryAtomic?: bigint;
  /**
   * Owed fees (docs/lien-recovery.md "Owed fees"): the fee this side owes from an earlier trade that
   * this trade collects, as the take (or the poster's own trade view) told it and it accepted: the
   * buyer's out of its proceeds, the seller's funded on top. Each side's own only; absent = none.
   * Kept out of `deal` (the other side is never told of it).
   */
  buyerFeeOwedAtomic?: bigint;
  sellerFeeOwedAtomic?: bigint;
}

/**
 * Something this device refuses for now without stopping the trade, shown to the user (never
 * silent). `amount-out-of-range`: the API's trade amount is below the amount at take or above
 * what this device worked out from its own escrow reading, so nothing is settled until it is
 * back in range (Plan 3 Revision 2026-10-24, starter caps; lead 2026-10-24). `amount-changed`:
 * this device already fixed the amount (paid, or an outcome handed to the party) and the API now
 * shows another one; nothing is signed until it shows the fixed amount again.
 * `paid-amount-refused` (seller, for good): the buyer's signed trade.paid has a total that does
 * not fit its amount, an amount below the take amount, or differs from an earlier trade.paid; no
 * release is signed. `paid-amount-waiting` (seller): the signed amount is above what this device's
 * own escrow reading supports yet; it is fixed as soon as the reading catches up. `amount-unknown`
 * (buyer): this device knows of "I've paid" but holds no fixed amount (a record from before the
 * field, or a paid state it never tapped); no release is signed. Refunds are never refused for
 * an amount (they pay the whole balance to the seller's signed address whatever the amount).
 * `attempts-exhausted`: the party used up its settlement attempts for the current outcome; it is
 * not retried (the trade needs a dispute or another outcome). `release-unbuildable`: the wallet
 * refused to build this release for good (an output is below its network fee share,
 * `PartyError('unbuildable')`); it is not retried, and the party stays alive for another outcome.
 * `view-mismatch`: the API's trade
 * view disagrees with the deal this device signed (role, poster, currency, rate or maximum);
 * nothing is settled while it does, and the trade goes on once the view is right again (a lying
 * or drifting API never stops the device's key share for good). It is also `view-mismatch` when the
 * view's method or payment instructions are not the attested ones (`instructionsMismatch`, Task 34
 * review I1): the API may be showing the buyer someone else's payment details.
 * `payout-not-confirmed` (buyer, Plan 6 Task 17): this trade's payout address is not pinned on this
 * device (payoutPins.ts), so nothing that pays the buyer is co-signed until the user confirms it
 * (`EscrowStatus.payoutToConfirm`, the `confirm-payout` action). Refunds and cancels are unaffected.
 */
export type EscrowRefusal = 'amount-out-of-range' | 'amount-changed' | 'paid-amount-refused' | 'paid-amount-waiting' | 'amount-unknown' | 'attempts-exhausted' | 'release-unbuildable' | 'view-mismatch' | 'payout-not-confirmed';

export interface EscrowStatus {
  phase: EscrowPhase;
  error: EscrowErrorCode | null;
  /**
   * The error may be transient (a daemon or relay error, a failed save, a party that stopped
   * for a reason that is not an integrity failure): `retry()` (or a reload) runs the trade again,
   * and refunds stay possible. False for integrity failures, which are kept and stay stopped.
   */
  retryable: boolean;
  refusal: EscrowRefusal | null;
  checkWords: string[] | null;
  keepOpen: boolean;
  role: 'buyer' | 'seller' | null;
  /**
   * The trade amount this device will accept for a release right now, and its fiat total at the
   * locked rate: the amount a release is bound to (I1), else the fixed one (I2), else the API's
   * amount within [take, this device's own size]; null when none fits. The trade screens (Tasks
   * 18/19) show ONLY this as the sum to pay, never the API's amount (review 2026-10-26, I3).
   */
  amountAtomic: bigint | null;
  fiatCents: bigint | null;
  /**
   * The multisig address THIS device's party derived and confirmed (`party.ready()`, the address
   * the check words are computed from), or null until then. The only address the funding screen
   * (Task 22's TradeFund) shows or puts in a wallet link; the API's address is only compared with it.
   */
  escrowAddress: string | null;
  /** The deal this device stored from what the user confirmed (never the API's), or null before the record exists. */
  deal: Deal | null;
  /**
   * The payment instructions locked at take, ONLY when the API view's text hashes to the
   * moderator-attested `terms.deal.instructionsSha256` and the view's method is the attested one
   * (Task 34 review I1, restored after J-16); null otherwise (before the escrow is secured, before
   * the attestation, or on a mismatch). A screen shows payment details only from here, never from
   * the TradeView.
   */
  paymentInstructions: string | null;
  /**
   * Review M2 (lead's call): the payment method the moderator attested for this trade
   * (`terms.deal.methodId`), or null before an attestation verified. The trade screens show the
   * method of this id (named from the bundled catalog), never the API view's own.
   */
  methodId: string | null;
  /** The view's payment instructions (or their method) differ from the attested ones: show a warning, never the text. */
  instructionsMismatch: boolean;
  /**
   * Buyer only: this device recorded the buyer's own "I've paid" (the tap fixed the amount, saved
   * before `trade.paid` left). False for the seller, and for a buyer that knows of paid only from
   * the API (then `refusal` is `amount-unknown`, and the tap must be finished on this device).
   * "Marked as paid" reads this (Task 23 review 2026-10-27, I2/I3; there is no ack of trade.paid).
   */
  paidRecorded: boolean;
  /**
   * The settle the user TAPPED on this device and that is saved (`buyer-cancel`, `mutual-cancel`,
   * `release`, a refund), done or not; null when there is none or the runtime chose it itself.
   * A screen offering "Try again" for a tap compares this with what the trade view asks for: the
   * same kind means the tap is saved and only waits (for unlocked coins, the other side), so there
   * is nothing to try again (Task 23 round 2, Minor 1).
   */
  intentKind: SettleKind | null;
  /**
   * This device's part of the settle it is signing is finished as far as it knows
   * (PartyHandle.settleSent for the stored outcome): the co-signer submitted the signed tx, by its
   * own signed report (DONE) when this device built it, not yet checked on the chain. False with no
   * settle under way, or before then. The seller's refund view words the wait by it (gap 4, 20 Nov);
   * "you can close" waits for `phase` done (the device's own settle seen in a block).
   */
  handedOff: boolean;
  /**
   * The escrow `balance` exactly as this device's party read it with `funds()` on the last tick
   * (the wallet's own figure), or null until the first reading. Before any settlement it is what
   * has arrived; after one it falls to what is left.
   */
  receivedAtomic: bigint | null;
  /**
   * The sum of `funds().incoming[].amountAtomic` with `confirmations >= 1`, from the same reading
   * as `receivedAtomic`, or null until the first reading. It counts arrivals only (spends never
   * lower it), so it can exceed `balance` once the escrow paid out; it leaves out pool (0-conf)
   * payments, whatever the wallet engine counts in `balance`.
   * TradeFund sets its `funded` mark for good only from this (a 0-conf tx can be dropped).
   */
  confirmedAtomic: bigint | null;
  /**
   * Plan 4 Task 12 (A6), seller only: where and how much a `seller-sends-xmr` ruling's payment
   * goes: the address from the moderator-attested terms this device verified in this run
   * (`buyerPayout`), never an API field; the amount is `amountAtomic`, this device's own accepted
   * trade size (bound, else fixed, else the API's amount only within [take, own escrow-funded
   * size]), so a grown trade pays the grown amount (review B1). Null for the buyer, until an
   * attestation verified (another device, or a record already forgotten after the close), and
   * while this device accepts no amount. Absent: null. Review p4t22 M2: and null until the
   * moderation service's signed after-refund statement verified on this device against the pinned
   * key, for this trade, with exactly this amount and address (`loadAfterRefund`): a ruling the API
   * alone shows gets no pay form.
   */
  restitution?: { address: string; amountAtomic: bigint } | null;
  /**
   * Owner 27 Nov 2026, seller only: the extra for the seller's own lien that this trade's escrow must
   * hold on top of amount + fee: the figure the seller accepted (its record), which the attestation
   * must carry exactly. Null for the buyer (never shown the seller's lien) and when there is none.
   */
  sellerLienRecoveryAtomic?: bigint | null;
  /**
   * Plan 6 Task 17, buyer only: this trade's payout address while it is not pinned on this device
   * (the trade still open), for the prompt "Is this your wallet 4AdUnd…k3Fzq9Xs?". Null (or absent) once it
   * is pinned, for the seller, and for a closed trade. The page confirms it with `confirm-payout`.
   */
  payoutToConfirm?: string | null;
  /**
   * Owed fees, seller only: the fee owed from an earlier trade that this escrow must hold on top of
   * amount + fee (+ any lien extra), the figure the seller accepted. Null for the buyer and when none.
   */
  sellerFeeOwedAtomic?: bigint | null;
}

export type EscrowAction =
  | { type: 'release' }
  | { type: 'build-refund' }
  | { type: 'buyer-cancel' }
  | { type: 'propose-cancel-sign' }
  /** The buyer's "I've paid", with the fiat total the buyer confirmed (the device checks it). */
  | { type: 'paid'; fiatCents: bigint }
  | { type: 'signal'; signal: Exclude<UserSignal, 'trade.paid'> }
  /**
   * Plan 6 Task 17: the buyer confirmed on this device that `address` (this trade's payout address,
   * as `EscrowStatus.payoutToConfirm` showed it) is its own wallet: it is pinned (payoutPins.ts).
   */
  | { type: 'confirm-payout'; address: string };

/** The API calls the runtime makes (Tasks 6 and 8 routes). */
export interface EscrowApi {
  getTrade(code: string): Promise<unknown>;
  /** POST /v1/trades/:code/identity; 409 identity-exists counts as registered. */
  registerIdentity(code: string, body: { signPublic: string; boxPublic: string; proof: string }): Promise<void>;
  /** GET /v1/trades/:code/attestation; null while it answers 202. */
  getAttestation(code: string): Promise<{ attestation: unknown; sig: unknown } | null>;
  /**
   * Haveno review finding 2: GET /v1/trades/:code/ruling-statement, the moderation service's signed
   * statement of a round-1 ruling's payout (untrusted: verified on this device); null while it
   * answers 204. Asked only while the trade is disputed.
   */
  getRulingStatement(code: string): Promise<{ statement: unknown; sig: unknown } | null>;
  /**
   * Review p4t22 M2: GET /v1/trades/:code/after-refund-statement, the moderation service's signed
   * statement of the after-refund `seller-sends-xmr` ruling in force (untrusted: verified on this
   * device); null while it answers 204. Asked by the seller once the trade is closed. Absent: never
   * asked, so the pay form never shows.
   */
  getAfterRefundStatement?(code: string): Promise<{ statement: unknown; sig: unknown } | null>;
  /**
   * Settled-without-device proof, phase 2: GET /v1/trades/:code/settled-statement, the moderation
   * service's signed statement of the sweep that settled the trade (untrusted: verified on this device
   * and its tx proven on its own daemon, settled.ts); null while it answers 204. Asked only once the
   * trade is closed in a way that needed nothing from this device, and only for a trade that expects
   * one. Absent: never asked, so such a trade is never proven settled (escrow-failed after the grace).
   */
  getSettledStatement?(code: string): Promise<{ statement: unknown; sig: unknown } | null>;
}

export interface RuntimeConfig {
  modSigningPublic: string;
  feeWallet: string;
  payrollWallet: string;
  relayUrl: string;
  daemonUri: string;
}

/** Plan 6 Task 17: the device's pinned payout addresses (payoutPins.ts; the worker passes the IndexedDB one). */
export interface PayoutPinsDep {
  isPinned(address: string): Promise<boolean>;
  pin(address: string, label?: string): Promise<void>;
}

export interface RuntimeDeps {
  api: EscrowApi;
  store: EscrowStore;
  /** Plan 6 Task 17: the buyer's payout is co-signed only to an address pinned here. */
  pins: PayoutPinsDep;
  config: RuntimeConfig;
  engine: EscrowEngine;
  /** Makes a fresh trade identity (the worker passes the protocol's; only the worker may name it). */
  newIdentity(): Promise<Identity>;
  runParty(a: PartyArgs): PartyHandle;
  transport(a: { url: string; code: string; role: Role; me: Identity }): Transport;
  /** Runs `fn` holding an exclusive lock `name` (navigator.locks by default). */
  lock?: (name: string, fn: () => Promise<void>) => Promise<void>;
  pollMs?: number;
  /** The device clock in ms (Date.now by default); only for the after-close keep rules. */
  now?: () => number;
  /**
   * How long a closed, emptied escrow may wait for this device's own settle to resolve before
   * it counts as settled elsewhere (escrow-failed). Default 5 min: the party re-checks within 60 s.
   */
  settledElsewhereMs?: number;
  /**
   * Regtest e2e gap 5 (Plan 5 Tasks 15 and 20): registers this device's identity for the trade's
   * chat (the worker passes chat/prepare.ts's, over the worker's one chat engine). Called in the
   * background once the trade identity is registered, tried again (every `pollMs`) while it throws,
   * and kept done in the record (`chatPrepared`). The escrow never waits on it. Without it a chat is
   * attested only after both traders opened it. Only while the trade is open (lead call 20 Nov): each
   * try reads the trade view first and asks nothing for a released, refunded, cancelled or lapsed
   * trade, or one the API answers 404 or 410 (purged) for.
   */
  prepareChat?: (code: string) => Promise<void>;
  /**
   * Review m4: a disputed trade asks for the ruling statement at most this often (default
   * RULING_POLL_MS); it has none for the whole open dispute before a ruling.
   */
  rulingPollMs?: number;
  /**
   * Gap 3: how long a tap that arrives before the run has loaded the trade's saved record (a
   * reload: the run waits for the per-trade lock first) waits for it, default ACT_LOAD_WAIT_MS.
   */
  actLoadWaitMs?: number;
  onStatus(code: string, s: EscrowStatus): void;
}

export interface EscrowRuntime {
  /** `confirmed` is required the first time (no stored record); a resume needs none. */
  start(code: string, confirmed?: ConfirmedTrade): Promise<void>;
  /** Starts every trade in the store (page load). */
  resumeAll(): Promise<void>;
  act(code: string, action: EscrowAction): Promise<void>;
  /** Runs a trade stopped by a retryable error again (from its stored record). */
  retry(code: string): Promise<void>;
  stop(code: string): Promise<void>;
  stopAll(): Promise<void>;
  /**
   * Lien recovery, provisional owner answer Q2 (docs/lien-recovery.md): the creditor's "pay my
   * recoveries from the dispute of trade `code` to `address`", signed with this device's own trade
   * identity from that trade (the side it had there). Null when this device has no record of it
   * (another device, or past the 30-day keep). Nothing else is signed with it.
   */
  signRecoveryAddress?(code: string, address: string, issuedAt: string): Promise<{ statement: RecoveryAddressStatement; sig: string } | null>;
}

const CLOSED: readonly TradeState[] = ['released', 'refunded', 'cancelled'];
/**
 * Gap 3: a tap that arrives right after a reload, before the run has loaded the saved record,
 * waits this long for it, then is refused ('escrow not running') like a tap on a stopped run.
 */
export const ACT_LOAD_WAIT_MS = 30_000;
/** Review m4: how often a disputed trade asks for the ruling statement until one verifies. */
export const RULING_POLL_MS = 30_000;
/** Gap 5, lead call 20 Nov: the trade states in which no chat is made or registered (every terminal one). */
const CHAT_CLOSED: readonly TradeState[] = ['released', 'refunded', 'cancelled', 'lapsed'];
/** The escrow store outlives the trade by at least this long (lead 2026-10-24). */
export const KEEP_AFTER_CLOSE_MS = 30 * 24 * 60 * 60 * 1000;
const GROW_STATES: readonly TradeState[] = ['funding', 'securing', 'secured'];
/** Where a seller still waiting to fix the signed paid amount keeps reading its own size (I2). */
const SELLER_WAIT_STATES: readonly TradeState[] = ['paid', 'settling'];
const BUYER_RELEASE_STATES: readonly TradeState[] = ['secured', 'paid', 'settling'];
/**
 * Where a mutual cancel can be proposed (Task 2 CANCEL_STATES) and the buyer may cancel alone
 * before settling: never `paid`, no cancel of any kind after "I've paid" (owner, Revision
 * 2026-10-29b; Task 39 review I2), so a cancel tapped earlier no longer holds once paid.
 */
const CANCEL_STATES: readonly TradeState[] = ['funding', 'securing', 'secured'];
const BUYER_CANCEL_STATES: readonly TradeState[] = ['funding', 'securing', 'secured'];

/**
 * Whether the trade view still supports a choice the user tapped. While the trade is settling,
 * only the kind it is settling; otherwise mutual cancel needs a standing proposal, the seller's
 * release needs secured or paid, and each refund its own state. A tap the view no longer
 * supports gives way to the automatic choice (a buyer who proposed a cancel and then paid
 * co-signs the release).
 */
export function viewSupports(kind: SettleKind, v: Pick<EscrowTradeView, 'state' | 'settling' | 'cancelProposedBy'>): boolean {
  if (v.state === 'settling') return v.settling === kind;
  switch (kind) {
    case 'mutual-cancel':
      return v.cancelProposedBy !== null && CANCEL_STATES.includes(v.state);
    case 'buyer-cancel':
      return BUYER_CANCEL_STATES.includes(v.state);
    case 'release':
      return v.state === 'secured' || v.state === 'paid';
    case 'auto-refund':
      return false; // only while settling as `auto-refund`, the seller's cancel (owner 8 Nov; first line)
    case 'lapse-refund':
      return v.state === 'lapsed';
  }
}

const toHex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
/** The API's error code on a thrown httpEscrowApi error (`{ status, code }`), if any. */
const apiCode = (e: unknown): string | null =>
  typeof e === 'object' && e !== null && typeof (e as { code?: unknown }).code === 'string' ? (e as { code: string }).code : null;
const sumOf = (to: readonly Payout[]): bigint => to.reduce((s, p) => s + p.amountAtomic, 0n);
// The fee marks are part of what the tx pays (policy.ts samePayouts), so a marked set and an
// unmarked one are never the same key in the refused / exhausted / in-flight sets (review B3).
const key = (o: { to: readonly Payout[]; builder: string; cosigner: string } | null): string =>
  o === null ? '' : JSON.stringify([o.builder, o.cosigner, o.to.map((p) => [p.address, p.amountAtomic.toString(), p.bearsNetworkFee === true])]);

function validConfirmed(c: ConfirmedTrade): boolean {
  const d = c.deal;
  return (
    (c.role === 'buyer' || c.role === 'seller') &&
    typeof c.ownAddress === 'string' &&
    c.ownAddress.length > 0 &&
    c.ownAddress.length <= 256 &&
    (d.poster === 'buyer' || d.poster === 'seller') &&
    typeof d.currency === 'string' &&
    /^[A-Z]{3}$/.test(d.currency) &&
    [d.takeAmountAtomic, d.centsPerXmr, d.maxFiatCents].every((x) => typeof x === 'bigint' && x > 0n) &&
    // Owner 27 Nov 2026: a seller's lien extra, if any, is a positive figure and only ever the seller's.
    (c.sellerLienRecoveryAtomic === undefined || (c.role === 'seller' && typeof c.sellerLienRecoveryAtomic === 'bigint' && c.sellerLienRecoveryAtomic > 0n)) &&
    // Owed fees: each side's figure, if any, is a positive figure and only ever that side's.
    (c.buyerFeeOwedAtomic === undefined || (c.role === 'buyer' && typeof c.buyerFeeOwedAtomic === 'bigint' && c.buyerFeeOwedAtomic > 0n)) &&
    (c.sellerFeeOwedAtomic === undefined || (c.role === 'seller' && typeof c.sellerFeeOwedAtomic === 'bigint' && c.sellerFeeOwedAtomic > 0n))
  );
}

/**
 * The fixed parts of the TradeView agree with this device's deal (the amount may grow; the policy
 * checks it). The own payout address is not compared here: the view does not carry it. It is
 * verified through the attestation (`wrong-terms`) and at the settle points, never from the API view.
 */
function viewMatches(v: EscrowTradeView, role: 'buyer' | 'seller', d: Deal): boolean {
  return (
    v.role === role &&
    v.poster === d.poster &&
    v.currency === d.currency &&
    v.centsPerXmr === d.centsPerXmr &&
    v.maxFiatCents === d.maxFiatCents
  );
}

/**
 * States in which the escrow has been secured, so the view must carry the payment instructions
 * (review M1). Closed states are judged by the after-close rules, never by this check.
 */
const INSTRUCTIONS_DUE: readonly TradeState[] = ['secured', 'paid', 'settling'];

/** The view says the escrow has been secured (review M1): `securedAt` set, or a state past securing that needs the text. */
const securedPer = (v: EscrowTradeView): boolean => v.securedSeen || INSTRUCTIONS_DUE.includes(v.state);

/** At most this many texts keep their hash result (re-verify R2): the attested one and the last other. */
const HASH_CACHE_MAX = 2;

/** Party failures that mean someone cheated or the escrow is gone: never retried. */
function integrityError(e: unknown): boolean {
  return e instanceof PartyError && (e.code === 'equivocation' || e.code === 'address-mismatch' || e.code === 'settled-elsewhere');
}

function navigatorLock(name: string, fn: () => Promise<void>): Promise<void> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  if (!locks) return Promise.reject(new Error('unsupported-browser'));
  return locks.request(name, { mode: 'exclusive' }, fn);
}

export function createEscrowRuntime(deps: RuntimeDeps): EscrowRuntime {
  const pollMs = deps.pollMs ?? 5000;
  const now = deps.now ?? (() => Date.now());
  const settledElsewhereMs = deps.settledElsewhereMs ?? 5 * 60 * 1000;
  const rulingPollMs = deps.rulingPollMs ?? RULING_POLL_MS;
  const actLoadWaitMs = deps.actLoadWaitMs ?? ACT_LOAD_WAIT_MS;
  const lock = deps.lock ?? navigatorLock;
  const runs = new Map<string, TradeRun>();

  class TradeRun {
    stopped = false;
    private wake: (() => void) | null = null;
    private rec!: EscrowRecord;
    private saving: Promise<void> = Promise.resolve();
    private party: PartyHandle | null = null;
    private signals: SignalsHandle | null = null;
    private participants: Participants | null = null;
    /** The moderator-attested terms, from the attestation verified in this run. */
    private attested: AttestedTerms | null = null;
    /**
     * Plan 4 rulings (Haveno finding 2): the moderation service's ruling statement as the API served
     * it, kept only once it verified on this device for this trade and the escrow address this
     * device's own party derived (`loadRuling`), with the winner it names. cosignPolicy verifies it
     * again, with the exact payouts and that winner, before every hand-over. Owner 26 Nov: either
     * side co-signs the winner's set (whichever app opens first); the winner is also kept in the
     * record (`rulingWinner`, and `rulingLost` for the losing side, review M1). `round` and
     * `paysTo` are the verified statement's own (the round signed in it, its payout addresses).
     */
    private ruling: { statement: unknown; sig: unknown; winner: 'buyer' | 'seller'; round: 1 | 2; paysTo: readonly string[] } | null = null;
    /** Review m4: when this run last asked for the ruling statement (device clock, ms). */
    private rulingAskedAt: number | null = null;
    /**
     * Review p4t22 M2: the after-refund `seller-sends-xmr` statement, as last verified on this
     * device (its amount and address), or null; and when this run last asked for it.
     */
    private afterRefund: { amountAtomic: bigint; address: string } | null = null;
    private afterRefundAskedAt: number | null = null;
    /**
     * Settled-without-device proof, phase 2: when this run last asked for the settled statement, and
     * when it first judged the trade closed by the other two parties with a statement due (the grace
     * runs from then; device clock, ms, in memory: a reload starts the grace again).
     */
    private settledAskedAt: number | null = null;
    private statementWaitSince: number | null = null;
    private view: EscrowTradeView | null = null;
    /** The view's payment instructions as last checked against the attested hash (review I1); null while the view has none. */
    private instructions: { text: string | null; ok: boolean } | null = null;
    private isReady = false;
    /**
     * Plan 6 Task 17: this run found the buyer's payout address pinned on this device (a positive
     * answer is kept: pins are never removed). False for the seller, and until a check said so.
     */
    private payoutPinned = false;
    /** Plan 6 Task 17: a pin check has answered in this run (the prompt shows only after one did). */
    private pinChecked = false;
    /**
     * Device clock (ms) of the last pin check that answered "not pinned": `checkPin` does not open
     * the pins database again for one `pollMs` after it, unless forced (`confirm-payout`, `paid`).
     * A cached "not pinned" only ever keeps the buyer's payout refused (fail closed).
     */
    private pinNegativeAt: number | null = null;
    private words: string[] | null = null;
    /** The address `party.ready()` resolved with (EscrowStatus.escrowAddress). */
    private address: string | null = null;
    /** The last `funds()` reading (EscrowStatus.receivedAtomic / confirmedAtomic). */
    private reading: { balance: bigint; confirmed: bigint } | null = null;
    error: EscrowErrorCode | null = null;
    retryable = false;
    private refusal: EscrowRefusal | null = null;
    /** The party gave up on these outcomes (attempts used up); shown, never retried silently. */
    private exhausted = new Set<string>();
    /** Outcomes the wallet cannot build (output below its network fee share); shown, never retried. */
    private unbuildable = new Set<string>();
    private phase: EscrowPhase = 'idle';
    private last = '';
    /** The settle() call in flight, by outcome key. */
    private inflight: string | null = null;
    /** resumePrior handed the saved prior release to this run's party (review M2): once per run. */
    private priorHanded = false;
    /** The settled intent (done) is set in memory and its save has not resolved yet: not shown as done. */
    private doneUnsaved = false;
    /** Outcomes the party refused because another was already committed. */
    private refused = new Set<string>();
    private ticking: Promise<void> = Promise.resolve();
    /** Device clock when the escrow was first seen emptied while this device's settle was still open. */
    private emptiedWhileSettling: number | null = null;
    /**
     * The party's relay connection ended for good (the relay closes a trade's channels when the
     * trade ends, Task 7: 4404; or refused this role). Judged in tick against the view: expected
     * once the trade is closed, a retryable failure while it is open.
     */
    private relayClosed = false;
    readonly finished: Promise<void>;
    private finish!: () => void;
    acquired!: Promise<void>;
    /** The lock callback entered: the run is (or was) running and `ended` will resolve. */
    entered = false;
    /** Resolves once the run has returned and every save it started is stored. */
    readonly ended: Promise<void>;
    markEnded!: () => void;
    /**
     * Gap 3: resolves once the run holds the trade's record (loaded from the store, or made and
     * stored on a first start), so a tap that came in before it can act on it; rejects when the
     * run stops or fails first. Only `act` waits on it: it never holds the lock or blocks halt().
     */
    private readonly loaded: Promise<void>;
    private markLoaded!: () => void;
    private loadFailed!: (e: Error) => void;
    private loadSettled = false;

    constructor(
      readonly code: string,
      private readonly confirmed: ConfirmedTrade | undefined,
    ) {
      this.finished = new Promise((r) => (this.finish = r));
      this.ended = new Promise((r) => (this.markEnded = r));
      this.loaded = new Promise<void>((resolve, reject) => {
        this.markLoaded = () => {
          this.loadSettled = true;
          resolve();
        };
        this.loadFailed = (e) => {
          this.loadSettled = true;
          reject(e);
        };
      });
      this.loaded.catch(() => undefined); // nobody may be waiting
    }

    /** The record is loaded (or the run ended without one): settles `loaded` once. */
    private loadDone(e?: Error): void {
      if (this.loadSettled) return;
      if (e) this.loadFailed(e);
      else this.markLoaded();
    }

    emit(): void {
      const amountAtomic = this.deviceAcceptedAmount();
      const s: EscrowStatus = {
        phase: this.error ? 'error' : this.phase,
        error: this.error,
        retryable: this.error ? this.retryable : false,
        // Plan 6 Task 17: the pin refusal lasts only while the prompt does (confirmed, or the trade closed).
        refusal: this.error || (this.refusal === 'payout-not-confirmed' && !this.payoutUnconfirmed()) ? null : this.refusal,
        checkWords: this.words,
        keepOpen: ['registering', 'verifying', 'setting-up', 'signing'].includes(this.phase) && !this.error,
        role: this.rec?.role ?? null,
        amountAtomic,
        fiatCents: amountAtomic === null ? null : fiatCents(amountAtomic, { currency: this.rec.deal.currency, centsPerXmr: this.rec.deal.centsPerXmr }),
        escrowAddress: this.address,
        deal: (this.rec as EscrowRecord | undefined)?.deal ?? null,
        methodId: this.attested?.deal.methodId ?? null,
        paymentInstructions: this.instructions?.ok === true ? this.instructions.text : null,
        instructionsMismatch: this.instructions !== null && !this.instructions.ok,
        paidRecorded: this.rec?.role === 'buyer' && this.rec.paidSeen === true && (this.rec.acceptedAtomic ?? null) !== null,
        intentKind: (() => {
          const i = (this.rec as EscrowRecord | undefined)?.intent ?? null;
          return i !== null && !i.auto && i.kind !== 'ruling' ? i.kind : null;
        })(),
        handedOff: (() => {
          if (this.error) return false;
          const i = (this.rec as EscrowRecord | undefined)?.intent ?? null;
          if (i === null || i.outcome === null) return false;
          return i.done || this.party?.settleSent?.(this.fromStored(i.outcome)) === true;
        })(),
        receivedAtomic: this.reading?.balance ?? null,
        confirmedAtomic: this.reading?.confirmed ?? null,
        // Review B1: the amount is this device's own accepted trade size (the one a release
        // trusts), not the take amount: a grown trade's ruling payment is the grown amount. Null
        // (no amount this device accepts) means no form.
        // Review p4t22 M2: only for a verified statement of exactly this amount and address.
        restitution:
          this.attested !== null && this.rec?.role === 'seller' && amountAtomic !== null && this.afterRefund !== null &&
          this.afterRefund.amountAtomic === amountAtomic && this.afterRefund.address === this.attested.buyerPayout
            ? { address: this.attested.buyerPayout, amountAtomic }
            : null,
        sellerLienRecoveryAtomic: this.rec?.role === 'seller' ? (this.rec.sellerLienRecoveryAtomic ?? null) : null,
        payoutToConfirm: this.payoutUnconfirmed() ? this.rec.ownAddress : null,
        sellerFeeOwedAtomic: this.rec?.role === 'seller' ? (this.rec.sellerFeeOwedAtomic ?? null) : null,
      };
      const j = JSON.stringify(s, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
      if (j !== this.last) {
        this.last = j;
        deps.onStatus(this.code, s);
      }
    }

    private set(p: EscrowPhase): void {
      this.phase = p;
      this.emit();
    }

    /** See EscrowStatus.amountAtomic: bound, else fixed, else the API's amount within [take, own size], else null. */
    private deviceAcceptedAmount(): bigint | null {
      const r = this.rec as EscrowRecord | undefined;
      if (!r) return null;
      // A rebind the party refused: it is committed to an earlier release whose amount this device
      // no longer knows, so no sum is shown and no tap is taken (gap 2, growth-before-paid note).
      if (r.releaseRebindRefused === true) return null;
      const bound = this.effectiveBound();
      if (bound !== null) {
        // Review m6: a bound above this buyer's own escrow-funded size (the extra coins went, a deep
        // reorg) is a sum no tap can pass before paid: show none (the refusal says out of range).
        if (r.role === 'buyer' && (r.acceptedAtomic ?? null) === null && bound > r.sizeAtomic) return null;
        return bound;
      }
      const fixed = r.acceptedAtomic ?? null;
      if (fixed !== null) return fixed;
      const v = this.view;
      if (!v || r.paidRefused === true) return null;
      return v.amountAtomic >= r.deal.takeAmountAtomic && v.amountAtomic <= r.sizeAtomic ? v.amountAtomic : null;
    }

    /**
     * Stops the trade on this device. Integrity failures (participants mismatch, and an
     * escrow-failed the caller marks `integrity`: the party's own) are kept in the record, so a
     * reload stops again and nothing retries them. Every other escrow-failed is transient: kept in
     * memory only and shown as retryable. A deal mismatch is neither: it is found again on the
     * next start from the attestation or the API, so nothing is kept (review 2026-10-26, I2).
     */
    fail(e: EscrowErrorCode, o: { integrity?: boolean } = {}): void {
      const integrity = e === 'participants-mismatch' || (e === 'escrow-failed' && o.integrity === true);
      this.error = e;
      this.retryable = e === 'escrow-failed' && !integrity;
      // A run that fails before it loaded the record goes no further: a tap waiting for it is refused.
      this.loadDone(new Error('escrow not running'));
      this.emit();
      if (integrity && this.rec && !this.stopped && this.rec.failed !== e) {
        this.rec.failed = e as NonNullable<EscrowRecord['failed']>;
        this.persist().catch(() => undefined);
      }
    }

    /**
     * Stores a snapshot of the record; resolves once it is stored. Saves never reorder. A stopped
     * run never writes again: another tab may hold the lock by now, and a late write would
     * replace its newer state (R26). Its callers stop instead of acting on an unsaved state.
     */
    persist(): Promise<void> {
      if (this.stopped) return Promise.reject(new Error('escrow run stopped'));
      const snap = structuredClone(this.rec);
      const p = this.saving.then(() => deps.store.save(snap));
      this.saving = p.catch(() => undefined);
      return p;
    }

    private sleep(ms: number): Promise<void> {
      return new Promise((r) => {
        const t = setTimeout(() => {
          this.wake = null;
          r();
        }, ms);
        this.wake = () => {
          clearTimeout(t);
          this.wake = null;
          r();
        };
      });
    }

    poke(): void {
      this.wake?.();
    }

    /**
     * Gap 5: asks the worker to register the trade chat's identity, again every `pollMs` while the
     * ask throws, until it is done or the run stops. Its own timer, never `sleep` (one waker, the
     * main loop's). Marked done in memory only: the run's next save keeps it (a background save
     * could race the run's own), and a run that ends before one simply asks again next time, which
     * is harmless (the step is idempotent).
     */
    private async prepareChat(ask: (code: string) => Promise<void>): Promise<void> {
      while (!this.stopped) {
        try {
          // Lead call (20 Nov): only for a trade still open. Each try reads the trade view first, and
          // a closed trade (or one the API no longer has: 404, purged 410) is never asked for, so it
          // never creates a chat or registers a chat identity. Nothing is marked: there is nothing to do.
          const v = parseTradeView(await deps.api.getTrade(this.code));
          if (!v) throw new Error('unreadable trade view');
          if (CHAT_CLOSED.includes(v.state)) return;
          await ask(this.code);
          if (!this.stopped) this.rec.chatPrepared = true;
          return;
        } catch (e) {
          const status = (e as { status?: unknown } | null)?.status;
          if (status === 404 || status === 410) return;
          await new Promise((r) => setTimeout(r, pollMs));
        }
      }
    }

    /** Retries an API call until it answers or the run stops. */
    private async retry<T>(fn: () => Promise<T>): Promise<T | undefined> {
      while (!this.stopped) {
        try {
          return await fn();
        } catch {
          await this.sleep(pollMs);
        }
      }
      return undefined;
    }

    async run(): Promise<void> {
      const loaded = await deps.store.load(this.code);
      if (loaded) {
        this.rec = loaded;
        // Plan 6 Task 18: a record restored from a backup runs only as restoredForRun makes it (a
        // fresh export/import round before any build or co-sign, R26), stored before anything runs.
        if (loaded.restored === true) {
          this.rec = restoredForRun(loaded);
          await this.persist();
        }
        // A deal mismatch kept by a record from before the fix of 2026-10-26 (one bad view or
        // trade.terms stopped the device for good) is dropped: it is checked again below.
        if (loaded.failed === 'deal-mismatch') {
          loaded.failed = null;
          // Stored at once (best effort, as before it was only dropped in memory), so the record no
          // longer says stopped while this run waits on the API below.
          await this.persist().catch(() => undefined);
        }
        // Q3: an alarm for an unproven settlement stays shown, but the run goes on (read-only for a
        // closed trade: tick() stops after afterClose) so the proof is checked again for its window.
        const recheck = loaded.failed === 'escrow-failed' && rechecking(loaded.settledRecheckFrom, now());
        if (loaded.failed && !recheck) return this.fail(loaded.failed, { integrity: true }); // stopped for good before: stays stopped
        if (recheck) this.fail('escrow-failed', { integrity: true });
      }
      else {
        const view = await this.retry(async () => {
          const v = parseTradeView(await deps.api.getTrade(this.code));
          if (!v) throw new Error('unreadable trade view');
          return v;
        });
        if (!view) return;
        const c = this.confirmed;
        if (!c) return this.fail('not-confirmed');
        if (!validConfirmed(c)) return this.fail('not-confirmed');
        // The API must agree with what the user confirmed, or nothing is made, registered or signed.
        if (!viewMatches(view, c.role, c.deal) || view.amountAtomic !== c.deal.takeAmountAtomic) return this.fail('deal-mismatch');
        const id = await deps.newIdentity();
        this.rec = {
          v: 1,
          code: this.code,
          role: c.role,
          identity: { signPublic: id.signPublic, boxPublic: id.boxPublic, signSecret: id.signSecret, boxSecret: id.boxSecret },
          identityCreatedAt: now(),
          registered: false,
          attestation: null,
          partyState: null,
          signalGuard: null,
          signalSeq: 0,
          ownAddress: c.ownAddress,
          theirAddress: null,
          deal: { ...c.deal },
          ...(c.role === 'buyer' && typeof c.lienRecoveryAtomic === 'bigint' ? { lienRecoveryAtomic: c.lienRecoveryAtomic } : {}),
          ...(c.role === 'seller' && typeof c.sellerLienRecoveryAtomic === 'bigint' ? { sellerLienRecoveryAtomic: c.sellerLienRecoveryAtomic } : {}),
          ...(c.role === 'buyer' && typeof c.buyerFeeOwedAtomic === 'bigint' ? { buyerFeeOwedAtomic: c.buyerFeeOwedAtomic } : {}),
          ...(c.role === 'seller' && typeof c.sellerFeeOwedAtomic === 'bigint' ? { sellerFeeOwedAtomic: c.sellerFeeOwedAtomic } : {}),
          theirDeal: null,
          sizeAtomic: c.deal.takeAmountAtomic,
          paidSeen: false,
          termsAcked: false,
          intent: null,
          fundedSeen: false,
        };
        await this.persist(); // the identity is stored before the API ever sees it
      }
      // Gap 3: the record is in memory (any restored or dropped-failure form already stored): a tap
      // that came in during the load acts on it from here.
      this.loadDone();
      const password = await deps.store.createPassword(this.code);
      const me: Identity = { ...this.rec.identity };

      if (!this.rec.registered) {
        this.set('registering');
        await sodium.ready;
        const proof = toHex(sodium.crypto_sign_detached(identityProofBytes(this.code, this.rec.role, me.signPublic, me.boxPublic), me.signSecret));
        // 409 identity-conflict (the other slot already holds this key) is final: never retried.
        const ok = await this.retry(() =>
          deps.api.registerIdentity(this.code, { signPublic: me.signPublic, boxPublic: me.boxPublic, proof }).then(
            () => true,
            (e: unknown) => {
              if (apiCode(e) === 'identity-conflict') return false;
              throw e;
            },
          ),
        );
        if (ok === undefined) return;
        if (!ok) return this.fail('participants-mismatch');
        this.rec.registered = true;
        await this.persist();
      }
      // Gap 5: the trade's chat identity, in the background (never awaited: the escrow goes on).
      if (deps.prepareChat && this.rec.chatPrepared !== true) void this.prepareChat(deps.prepareChat);

      this.set('verifying');
      let att = this.rec.attestation;
      while (!att && !this.stopped) {
        // 409 attestation-refused (the moderation service refused the trade's identities) is final.
        // 409 trade-closed (the trade closed before any attestation, review M2) is final too.
        const got = await this.retry(() =>
          deps.api.getAttestation(this.code).catch((e: unknown) => {
            const c = apiCode(e);
            if (c === 'attestation-refused') return 'refused' as const;
            if (c === 'trade-closed') return 'closed' as const;
            throw e;
          }),
        );
        if (got === undefined) return;
        if (got === 'refused') return this.fail('participants-mismatch');
        if (got === 'closed') return this.closedUnattested();
        if (got === null) await this.sleep(pollMs);
        else att = { attestation: got.attestation, sig: typeof got.sig === 'string' ? got.sig : '' };
      }
      if (!att || this.stopped) return;
      // Fail closed: no own address means nothing this device could sign terms for.
      if (this.rec.ownAddress === null || this.rec.ownAddress === '') return this.fail('deal-mismatch');
      // The time to pay the API's trade view shows on this device (the buyer's countdown): the
      // attested one, which the moderation service's refund guard runs on, must be the same
      // (`wrong-terms`). Read on every start, as the stored attestation is checked again. The web
      // and the API ship together, so a view without a valid one fails closed (launch-rules review
      // F2): only a lying API leaves it out. The first value this device saw is kept in its record,
      // and a later view that shows another one is refused too, so it cannot be changed afterwards.
      // The payment method the view shows is read with it: the attested one must be the same (review
      // I1, restored after J-16); a view without one fails closed the same way.
      const view0 = await this.retry(async () => {
        const v = parseTradeView(await deps.api.getTrade(this.code));
        if (!v) throw new Error('unreadable trade view');
        return { payWindowMin: v.payWindowMin, methodId: v.methodId, takenAt: v.takenAt };
      });
      if (view0 === undefined || this.stopped) return;
      const shown = view0.payWindowMin;
      // A deal mismatch: not kept as failed, found again on the next start (as `fail` says).
      if (shown === null || view0.methodId === null) return this.fail('deal-mismatch');
      const pinned = this.rec.payWindowMin ?? null;
      if (pinned !== null && pinned !== shown) return this.fail('deal-mismatch');
      try {
        // The built-in key list (review F5: one key today). `issuedAt` must not be in this device's
        // future, nor older than the identity this device made for the trade (review M1: a time
        // only this device knows; a record from before it was kept has none), nor older than the
        // trade's take time when the (unsigned) view shows one, an extra check only.
        await verifyAttestation(
          att.attestation as Attestation,
          att.sig,
          attestationKeys(deps.config.modSigningPublic),
          {
            trade: this.code, role: this.rec.role, signPublic: me.signPublic, boxPublic: me.boxPublic,
            // The buyer accepts only the lien recovery it confirmed (none: none), @x2f/trade verifyAttestation.
            // The seller accepts only the lien extra it confirmed (none: none; owner 27 Nov 2026).
            deal: {
              ...this.rec.deal,
              ...(this.rec.lienRecoveryAtomic !== undefined ? { lienRecoveryAtomic: this.rec.lienRecoveryAtomic } : {}),
              ...(this.rec.sellerLienRecoveryAtomic !== undefined ? { sellerLienRecoveryAtomic: this.rec.sellerLienRecoveryAtomic } : {}),
              // Owed fees: each side accepts only the owed fee it confirmed (none: none).
              ...(this.rec.buyerFeeOwedAtomic !== undefined ? { buyerFeeOwedAtomic: this.rec.buyerFeeOwedAtomic } : {}),
              ...(this.rec.sellerFeeOwedAtomic !== undefined ? { sellerFeeOwedAtomic: this.rec.sellerFeeOwedAtomic } : {}),
            },
            ownAddress: this.rec.ownAddress,
            payWindowMin: shown,
            methodId: view0.methodId,
            now: now(),
            identityCreatedAt: this.rec.identityCreatedAt ?? null,
            ...(view0.takenAt !== null ? { takenAt: view0.takenAt } : {}),
          },
        );
      } catch (e) {
        // stop: no terms, no party, no funding address. A time refusal (`bad-time`) may be this
        // device's clock: not kept as an integrity failure, found again on the next start.
        if (e instanceof AttestationError && e.code === 'bad-time') return this.fail('escrow-failed');
        this.fail(e instanceof AttestationError && e.code === 'wrong-terms' ? 'deal-mismatch' : 'participants-mismatch');
        return;
      }
      // The first time to pay that verified, kept for every later start.
      if (pinned === null) {
        this.rec.payWindowMin = shown;
        await this.persist();
      }
      const attestation = att.attestation as Attestation;
      this.participants = attestation.participants;
      // verifyAttestation refused a trade attestation without terms, so they are here.
      if (attestation.terms === undefined) return this.fail('participants-mismatch');
      this.attested = attestation.terms;
      this.instructionsHashOk.clear();
      if (!this.rec.attestation) {
        this.rec.attestation = att;
        await this.persist();
      }
      // The counterparty's terms are the attested ones or none: a record that adopted others
      // (written before the fix of 2026-10-26) waits for the attested terms again.
      const attestedTheirAddress = this.rec.role === 'buyer' ? this.attested.sellerRefund : this.attested.buyerPayout;
      if (this.rec.theirAddress !== null && (this.rec.theirAddress !== attestedTheirAddress || !this.rec.theirDeal || !sameDeal(this.rec.deal, this.rec.theirDeal))) {
        this.rec.theirAddress = null;
        this.rec.theirDeal = null;
        await this.persist();
      }

      const ownAddress = this.rec.ownAddress;
      const [escrowChannel, signalsChannel] = await Promise.all([channelFor(this.code, 'escrow'), channelFor(this.code, 'signals')]);
      const role = this.rec.role;
      this.signals = runSignals({
        channel: signalsChannel,
        role,
        me,
        participants: this.participants,
        transport: deps.transport({ url: deps.config.relayUrl, code: signalsChannel, role, me }),
        state: {
          guard: this.rec.signalGuard ?? { trade: signalsChannel, seen: {} },
          seq: this.rec.signalSeq,
          theirAddress: this.rec.theirAddress,
          theirDeal: this.rec.theirDeal,
          termsAcked: this.rec.termsAcked,
        },
        ownAddress,
        deal: this.rec.deal,
        attestedTheirAddress,
        save: async (s) => {
          this.rec.signalGuard = s.guard;
          this.rec.signalSeq = s.seq;
          this.rec.theirAddress = s.theirAddress;
          this.rec.theirDeal = s.theirDeal;
          this.rec.termsAcked = s.termsAcked;
          await this.persist();
        },
        // Folded into the record before the signals state is saved: one save holds both.
        absorb: (type, from, p) => {
          if (type === 'trade.paid' && from === 'buyer' && this.rec.role === 'seller') this.absorbPaid(p.amountAtomic as bigint, p.fiatCents as bigint);
        },
        onSignal: () => this.poke(),
      });

      this.set('setting-up');
      this.party = deps.runParty({
        role,
        trade: escrowChannel,
        me,
        participants: this.participants,
        transport: deps.transport({ url: deps.config.relayUrl, code: escrowChannel, role, me }),
        engine: deps.engine,
        daemonUri: deps.config.daemonUri,
        password,
        store: {
          load: async () => this.rec.partyState,
          save: async (s) => {
            this.rec.partyState = s;
            await this.persist();
          },
        },
      });
      this.party.ready().then(
        async (address) => {
          this.words = await escrowCheckWords(this.participants!, address);
          this.address = address;
          this.isReady = true;
          this.refresh();
          this.poke();
        },
        (e: unknown) => this.partyFailed(e),
      );

      // A stored outcome goes back to the party first (through the policy, over its own sum),
      // so a resumed party carries on with exactly the outcome it was settling.
      await this.loadView();
      await this.checkPin();
      const intent = this.rec.intent;
      if (intent?.outcome && !intent.done) this.settle(this.fromStored(intent.outcome));

      while (!this.stopped) {
        await this.tickOnce();
        if (this.stopped) break;
        await this.sleep(pollMs);
      }
    }

    private fromStored(o: NonNullable<StoredIntent['outcome']>): Outcome {
      // The fee marks come back too (review B3, 16 Nov): cosignPolicy compares them, so an unmarked
      // copy of a marked release was refused and a party resumed after the tx left the unlocked
      // balance never got its outcome again.
      return {
        kind: 'release',
        to: o.to.map((p) => ({ address: p.address, amountAtomic: p.amountAtomic, ...(p.bearsNetworkFee === true ? { bearsNetworkFee: true } : {}) })),
        builder: o.builder,
        cosigner: o.cosigner,
      };
    }

    tickOnce(): Promise<void> {
      // A tick that throws (a save that failed, most likely) left the record's memory copy ahead
      // of the store: nothing is settled on it. Shown as retryable; retry() reloads the stored record.
      this.ticking = this.ticking
        .then(() => this.tick())
        .catch(() => {
          if (!this.stopped && !this.error) this.fail('escrow-failed');
        });
      return this.ticking;
    }

    /** The policy context for this device right now, or null while the terms are incomplete. */
    /**
     * `refundOnly`: the outcome pays the whole balance to the seller's signed refund address, which
     * does not depend on the trade amount, so the API's amount is not consulted (an amount lie
     * never blocks a refund or cancel); the device's own size is used for the policy's maths.
     * `ruling`: a moderator-built ruling set (growth-binding review m4, decided): its amount is `rulingAmount`, which
     * the release-binding flags do not touch (a seller's full reversal is refund-shaped as well).
     * While the trade is disputed the context carries the verified ruling statement (`ruling`), with
     * this trade's code, the escrow address this device's own party derived and the pinned key.
     */
    private context(balance: bigint, refundOnly = false, ruling = false, amount?: bigint): PolicyContext | null {
      const v = this.view;
      const r = this.rec;
      if (!v || r.ownAddress === null || r.theirAddress === null || !r.theirDeal || !sameDeal(r.deal, r.theirDeal) || !this.theirAddressAttested()) return null;
      // `amount` (with refundOnly, settled proof only): an amount this device fixed or bounds itself.
      const size = amount !== undefined ? amount : refundOnly ? (r.acceptedAtomic ?? r.sizeAtomic) : ruling ? this.rulingAmount(v) : this.acceptedAmount(v);
      if (size === null) return null;
      const statement = v.state === 'disputed' && this.ruling !== null && this.address !== null ? this.ruling : null;
      const payout = r.role === 'buyer' ? r.ownAddress : r.theirAddress;
      const refund = r.role === 'seller' ? r.ownAddress : r.theirAddress;
      return {
        role: r.role,
        own: r.role === 'buyer'
          ? {
              ...(this.payoutPinned ? { payout: r.ownAddress } : {}),
              ...(r.lienRecoveryAtomic !== undefined ? { lienRecoveryAtomic: r.lienRecoveryAtomic } : {}),
              ...(r.buyerFeeOwedAtomic !== undefined ? { buyerFeeOwedAtomic: r.buyerFeeOwedAtomic } : {}),
            }
          : {
              refund: r.ownAddress,
              ...(r.sellerLienRecoveryAtomic !== undefined ? { sellerLienRecoveryAtomic: r.sellerLienRecoveryAtomic } : {}),
              ...(r.sellerFeeOwedAtomic !== undefined ? { sellerFeeOwedAtomic: r.sellerFeeOwedAtomic } : {}),
            },
        balance,
        trade: { state: v.state, poster: v.poster, amountAtomic: refundOnly ? size : v.amountAtomic, feeWallet: deps.config.feeWallet, payrollWallet: deps.config.payrollWallet, paidAt: v.paidAt, settling: v.settling },
        deal: { poster: r.deal.poster, amountAtomic: size },
        signedTerms: {
          payout,
          refund,
          // The lien recovery the moderation service signed (verified attestation only; never the API's view).
          ...(this.attested?.lienRecovery !== undefined ? { lienRecovery: { address: this.attested.lienRecovery.address, amountAtomic: BigInt(this.attested.lienRecovery.amountAtomic) } } : {}),
          // Owner 27 Nov 2026: the seller's signed lien extra (both devices build the same set with it).
          ...(this.attested?.sellerLienRecovery !== undefined ? { sellerLienRecovery: { address: this.attested.sellerLienRecovery.address, amountAtomic: BigInt(this.attested.sellerLienRecovery.amountAtomic) } } : {}),
          // Owed fees: the signed figures (verified attestation only; both devices build the same set with them).
          ...(this.attested?.buyerFeeOwedAtomic !== undefined ? { buyerFeeOwedAtomic: BigInt(this.attested.buyerFeeOwedAtomic) } : {}),
          ...(this.attested?.sellerFeeOwedAtomic !== undefined ? { sellerFeeOwedAtomic: BigInt(this.attested.sellerFeeOwedAtomic) } : {}),
        },
        ruling: statement === null ? null : { code: this.code, escrowAddress: this.address!, modSigningPublic: deps.config.modSigningPublic, statement: statement.statement, sig: statement.sig },
      };
    }

    // ── The trade amount: invariants (each has a test in test/attestation-flow.test.ts) ──
    //
    // I1 Release binding. A release is signed for one amount only: the amount of the FIRST release
    //    this device handed to its party (releaseBoundAtomic, saved before the hand-over, never
    //    cleared by an intent change). A release for another amount is refused ('amount-changed'),
    //    and so is an "I've paid" tap for another amount. Refunds ignore it. One exception, upward
    //    only (gap 2, docs/security/growth-before-paid-2026-11-20.md): a buyer in `secured` that
    //    knows nothing of paid and has fixed nothing moves the bound UP to a grown amount within
    //    [take, its own size] while its party reports no committed outcome (`mayRebindUp`). A
    //    switch the party then refuses ('already signed for another outcome') sets
    //    releaseRebindRefused: no sum, no tap, no release from this device. Tests: "growth after
    //    the standing co-sign", "the rebind is upward only", "no rebind when", "no rebind outside
    //    secured", "a rebind the party refuses", "I1: ... flips secured, lapsed, secured with a
    //    lower amount".
    // I2 Paid fixes the amount (acceptedAtomic). Buyer: only at its own tap, to the API amount if
    //    it lies in [take, this device's size], its fiat at the locked rate equals the total the
    //    buyer confirmed, and it equals any bound release; saved before trade.paid leaves. Seller:
    //    only from the buyer's signed trade.paid amount, folded into the same save as the signal's
    //    replay guard, never from the API: a total that fits and an amount >= take is kept pending
    //    and fixed once <= its own size (growth keeps running until then, 'paid-amount-waiting');
    //    a total that does not fit, an amount below take or a second different trade.paid is
    //    'paid-amount-refused' for good. Tests: "fixed by the tap itself", "a fiat total other than",
    //    "I2: a seller whose wallet saw the extra coins only after", "I2: a second, different",
    //    "the seller fixes the amount from the buyer's signed trade.paid", "a seller that sees paid
    //    in its API view first", "a signed trade.paid outside the seller's range".
    // I3 Once fixed, a release needs the view's amount to equal it ('amount-changed' otherwise),
    //    across reloads. Tests: "the API lowers / raises the amount after paid", "survives a reload".
    // I4 Without a fixed amount: the seller releases nothing ('amount-unknown'); a buyer that knows
    //    of paid releases nothing ('amount-unknown'); only a buyer before paid co-signs a release,
    //    within [take, its size] ('amount-out-of-range' outside). Tests: "the seller signs no
    //    release without the buyer's signed amount", "a buyer that knows of paid only from the
    //    API", "growth and starter caps".
    // I5 Refunds never depend on the amount: a refund-shaped outcome (the whole balance to the
    //    seller's signed refund address) uses this device's own size, never the API amount, is
    //    never bound and never refused for an amount. Tests: "an API amount lie never blocks a
    //    refund", "a hand-over before paid fixes nothing", the refund part of the I1 test.
    // I6 Growth only from this device's own funds(), only before it knows of paid.
    //    Tests: "no growth once this device knows of I've paid", "growth and starter caps".
    // I7 Missing or unknown fields fail closed: no acceptedAtomic means I4's refusals; a record
    //    without fundedSeen is unknown, never never-funded. Tests: I4's, "fail closed: a record
    //    without fundedSeen".
    // I8 Crash or reload at any step: every fixed or bound value is in the AES-GCM record (AAD
    //    bound to store and trade) before the action it guards (the tap's fix before trade.paid,
    //    releaseBoundAtomic before settle(), the seller's pending amount with the signal guard, the buyer-cancel
    //    intent before trade.cancel). Tests: the reload checks above, "buyerCancel saves its
    //    intent before trade.cancel leaves", "AAD binding" (escrow-store.test.ts).

    /**
     * I1's upward exception (gap 2, docs/security/growth-before-paid-2026-11-20.md): a buyer's
     * standing co-sign may move from `bound` up to `next` only while the trade may still grow on
     * this device (its own view is `secured`, it knows nothing of paid, nothing is fixed or
     * refused), `next` lies within [take, this device's own escrow-funded size], and the party
     * says it is committed to no outcome. A party without `committedBuilder` counts as committed
     * (fail closed). Never downward: a lying API cannot short a buyer who paid the shown sum.
     */
    private mayRebindUp(v: EscrowTradeView, bound: bigint, next: bigint): boolean {
      const r = this.rec;
      // Review m1: acceptedAmount() is the primary check of the paid and size limits (it returns null
      // for a buyer that knows of paid, and caps at sizeAtomic); these repeat them on purpose, so a
      // later change to acceptedAmount cannot widen the rebind.
      if (r.role !== 'buyer' || v.state !== 'secured' || r.paidSeen || v.paidAt !== null) return false;
      if ((r.acceptedAtomic ?? null) !== null || r.paidRefused === true || r.releaseRebindRefused === true) return false;
      // One rebind at a time (review M1): the next waits until the party took this one.
      if ((r.releasePrior ?? null) !== null || r.intent?.kind !== 'release' || !r.intent.outcome) return false;
      if (next <= bound || next < r.deal.takeAmountAtomic || next > r.sizeAtomic) return false;
      // Review m8: only once the party's queue took the outcome this device last handed it, so the
      // saved prior is exactly the outcome the party holds (and the only one it can be committed to).
      // Overlaps the one-at-a-time guard above on purpose (review m7: either alone stops a second rebind).
      const taken = this.party?.acceptedOutcome?.call(this.party) ?? null;
      if (taken === null || key(taken) !== key(r.intent.outcome)) return false;
      return this.partyUncommitted();
    }

    /** The party reports no committed outcome. A party without `committedBuilder` counts as committed (fail closed). */
    private partyUncommitted(): boolean {
      const committed = this.party?.committedBuilder;
      return typeof committed === 'function' && committed.call(this.party) === null;
    }

    /**
     * The release bound the status and the tap use: the bound before the latest rebind while the
     * party has not taken the rebound outcome yet (review M1), else releaseBoundAtomic.
     */
    private effectiveBound(): bigint | null {
      const r = this.rec;
      const prior = r.releasePrior ?? null;
      if (prior !== null && r.releaseRebindRefused !== true) return prior.boundAtomic;
      return r.releaseBoundAtomic ?? null;
    }

    /** Review M1/m3: the party took the rebound outcome (its queue switched to it): the prior is no longer needed. True when cleared now. */
    private priorTaken(): boolean {
      const r = this.rec;
      if ((r.releasePrior ?? null) === null || r.releaseRebindRefused === true || !r.intent?.outcome) return false;
      const taken = this.party?.acceptedOutcome?.call(this.party) ?? null;
      if (taken === null || key(taken) !== key(r.intent.outcome)) return false;
      r.releasePrior = null;
      return true;
    }

    /**
     * Review M2: after a refused rebind, hand the saved prior release back to the party once per
     * run, so the release it is committed to can complete (a reload otherwise never resumes it).
     * It skips cosignPolicy on purpose: this device approved exactly this outcome through the policy
     * when it first handed it over, and saved it before the rebind; the balance it was built for is
     * no longer the escrow's, so the policy's balance check cannot pass again.
     *
     * It also bypasses the payout pin (Plan 6 Task 17, security review) on purpose, for the same
     * reason: the prior is a release this device approved earlier through cosignPolicy (review M2),
     * which is where the pin is enforced (own.payout), and the party is already committed to that
     * exact outcome. Withholding it now could not unsign what was handed over, only leave the
     * escrow stuck. No new payout address can enter here: the outcome is the saved one, unchanged.
     */
    private resumePrior(): void {
      const r = this.rec;
      const prior = r.releasePrior ?? null;
      if (r.releaseRebindRefused !== true || prior === null || this.priorHanded) return;
      this.priorHanded = true;
      this.settle({ kind: 'release', to: prior.outcome.to, builder: prior.outcome.builder, cosigner: prior.outcome.cosigner }, true);
    }

    /**
     * The trade's size for a release (I1-I4): the fixed amount if there is one (the view must
     * equal it); otherwise, only for a buyer before paid, the API's amount within [take, this
     * device's size] (growth may stop lower, at the offer maximum or a starter cap the device does
     * not know), never above it. Otherwise null.
     */
    private acceptedAmount(v: EscrowTradeView): bigint | null {
      const r = this.rec;
      if (r.paidRefused === true || r.releaseRebindRefused === true) return null;
      return this.rulingAmount(v);
    }

    /**
     * The trade's size for a moderator-built ruling set (growth-binding review m4, decided 22 Nov, lead default for
     * the security review): acceptedAmount's rules without its two refusal flags. Those guard the
     * releases the counterparty builds (paidRefused: a seller-built release at the buyer's refused
     * signed amount; releaseRebindRefused: a seller-built release whose amount the party committed
     * to before a rebind), never a ruling: the ruling's set is the one the moderation service signed
     * (verified in cosignPolicy against the pinned key, this trade, this escrow, round 1, this side)
     * and must also be exactly the set this device works out for this size, so a refused flag cannot
     * keep a winner from its ruling. The seller's full reversal is refund-shaped (no amount at all).
     * The rest fails closed as before: a fixed amount must be the view's, a seller or a buyer that
     * knows of paid without a fixed amount has none, otherwise the API's amount within [take, size].
     */
    private rulingAmount(v: EscrowTradeView): bigint | null {
      const r = this.rec;
      const fixed = r.acceptedAtomic ?? null;
      if (fixed !== null) return v.amountAtomic === fixed ? fixed : null;
      // Fail closed (I1, I7): the seller releases only the amount the buyer's signed trade.paid
      // fixed; a buyer that knows of "I've paid" settles only an amount it fixed itself.
      if (r.role === 'seller' || r.paidSeen) return null;
      return v.amountAtomic >= r.deal.takeAmountAtomic && v.amountAtomic <= r.sizeAtomic ? v.amountAtomic : null;
    }

    /**
     * The seller's side of "I've paid": the buyer's signed amount and total, never the API's view.
     * The first trade.paid wins. A total that does not fit the amount at the locked rate, an amount
     * below the take amount, or a later trade.paid with another amount or total is refused for
     * good. Otherwise the amount is kept pending and fixed by `fixPending` once this device's own
     * size reaches it (its wallet may see the extra coins after the buyer's did).
     */
    private absorbPaid(amount: bigint, total: bigint): void {
      const r = this.rec;
      r.paidSeen = true;
      const first = r.paidPending ?? null;
      if (first !== null) {
        if (first.amountAtomic !== amount || first.fiatCents !== total) r.paidRefused = true;
        return;
      }
      if (r.paidRefused === true) return;
      const fits = amount >= r.deal.takeAmountAtomic && total === fiatCents(amount, { currency: r.deal.currency, centsPerXmr: r.deal.centsPerXmr });
      if (!fits) {
        r.paidRefused = true;
        return;
      }
      r.paidPending = { amountAtomic: amount, fiatCents: total };
      this.fixPending();
    }

    /** Seller: fixes the pending signed amount once it lies within [take, this device's size]. True when fixed now. */
    private fixPending(): boolean {
      const r = this.rec;
      const p = r.paidPending ?? null;
      if (r.role !== 'seller' || p === null || r.paidRefused === true || (r.acceptedAtomic ?? null) !== null) return false;
      if (p.amountAtomic < r.deal.takeAmountAtomic || p.amountAtomic > r.sizeAtomic) return false;
      const bound = r.releaseBoundAtomic ?? null;
      if (bound !== null && bound !== p.amountAtomic) {
        r.paidRefused = true;
        return true;
      }
      r.acceptedAtomic = p.amountAtomic;
      return true;
    }

    /**
     * Fixes the trade amount on this device (security fix), only at the buyer's own "I've paid"
     * tap: after this, a view with any other amount is refused for a release, so an API that
     * moves the amount after "I've paid" gets no signature. Returns true when it was fixed now.
     */
    private fixAmount(amount: bigint | null): boolean {
      if ((this.rec.acceptedAtomic ?? null) !== null || amount === null) return false;
      this.rec.acceptedAtomic = amount;
      return true;
    }

    /**
     * Plan 6 Task 17: asks the device's pins whether the buyer's payout address is pinned (once
     * it is, never again this run). A failed read counts as not pinned (fail closed: the user is asked).
     * A "not pinned" answer is reused for one `pollMs` (each tick would otherwise open IndexedDB
     * again); `force` asks the database anyway (a confirm, a tap).
     */
    private async checkPin(force = false): Promise<void> {
      const r = this.rec;
      if (this.payoutPinned || r.role !== 'buyer' || r.ownAddress === null || r.ownAddress === '') return;
      // A clock that moved back (negative age) never extends the cache: the database is asked again.
      const age = this.pinNegativeAt === null ? null : now() - this.pinNegativeAt;
      if (!force && this.pinChecked && age !== null && age >= 0 && age < pollMs) return;
      const pinned = await deps.pins.isPinned(r.ownAddress).catch(() => false);
      if (pinned === true) {
        this.payoutPinned = true;
        this.pinNegativeAt = null;
      } else {
        this.pinNegativeAt = now();
      }
      this.pinChecked = true;
    }

    /**
     * Buyer: the payout address is not pinned on this device and a payout to it is still ahead (the
     * prompt shows). Not while the trade settles anything but the release (a cancel or refund pays
     * the seller, and "I've paid" can no longer come): nothing then pays the buyer, so nothing asks.
     * A settle of no known kind still asks (fail closed). Nor while disputed under a final seller
     * ruling (`finalSellerRuling`). "I've paid" and the release co-sign keep their own checks (the
     * `paid` action, policy.ts `payoutPinned`).
     */
    private payoutUnconfirmed(): boolean {
      const r = this.rec as EscrowRecord | undefined;
      if (!r || r.role !== 'buyer' || this.payoutPinned || !this.pinChecked || r.ownAddress === null || r.ownAddress === '') return false;
      const v = this.view;
      if (!v || CLOSED.includes(v.state) || v.state === 'lapsed') return false;
      if (v.state === 'disputed' && this.finalSellerRuling(r.ownAddress)) return false;
      return !(v.state === 'settling' && v.settling !== null && v.settling !== 'release');
    }

    /**
     * A disputed trade whose ruling pays the buyer nothing and can no longer change: only the
     * device-verified statement counts (`this.ruling`, checked in `loadRuling` against the pinned
     * moderation key, this trade and this device's escrow address; never the API's view), naming
     * the seller the winner, with no payout to the buyer's own address, and of round 2. Round 2 is
     * the appeal's ruling and is never appealed again (packages/staff dispute.ts: traders appeal
     * round 1 only). A round-1 statement keeps asking: its appeal window (the owner's
     * `appealWindowH`) and any pending appeal are known only from the API, so this device cannot
     * tell that a buyer win will not follow (fail closed).
     */
    private finalSellerRuling(ownAddress: string): boolean {
      const g = this.ruling;
      return g !== null && g.winner === 'seller' && g.round === 2 && !g.paysTo.includes(ownAddress);
    }

    private refusalFor(v: EscrowTradeView): EscrowRefusal | null {
      if (this.acceptedAmount(v) !== null) return null;
      const r = this.rec;
      if (r.paidRefused === true) return 'paid-amount-refused';
      if ((r.acceptedAtomic ?? null) !== null || r.releaseRebindRefused === true) return 'amount-changed';
      if (r.role === 'seller' && (r.paidPending ?? null) !== null) return 'paid-amount-waiting';
      if (r.role === 'seller') return r.paidSeen || r.intent?.kind === 'release' ? 'amount-unknown' : null; // nothing to release yet
      if (r.paidSeen) return 'amount-unknown';
      return 'amount-out-of-range';
    }

    /** The one place the app calls settle(): cosignPolicy over exactly what the party will pay. */
    private settle(o: Outcome, approvedPrior = false): void {
      const k = key(o);
      if (this.error || !this.party || this.inflight === k || this.refused.has(k) || this.exhausted.has(k) || this.unbuildable.has(k)) return;
      // The party pays only when the balance equals the payouts' sum, so that is the balance the policy checks.
      // `approvedPrior` only from resumePrior (review M2): an outcome the policy passed when it was first handed over.
      if (!approvedPrior) {
        const refundAddress = this.rec.role === 'seller' ? this.rec.ownAddress : this.rec.theirAddress;
        const refundShaped = o.to.length === 1 && o.to[0]!.address === refundAddress;
        const ctx = this.context(sumOf(o.to), refundShaped, o.builder === 'mod');
        if (!ctx || !cosignPolicy(ctx, o)) return;
      }
      this.inflight = k;
      this.party.settle(o).then(
        async () => {
          if (this.rec.intent) {
            this.rec.intent = { ...this.rec.intent, outcome: { to: o.to, builder: o.builder, cosigner: o.cosigner }, done: true };
            // The 20 Nov flake: until this save resolves, no refresh (a tick's included) shows `done`,
            // which tells the user the device's part is over while the record still says otherwise.
            this.doneUnsaved = true;
            const saved = await this.persist().then(() => true, () => false);
            this.doneUnsaved = false;
            // Stopped meanwhile: the next run's party resolves the same outcome again.
            if (!saved) return;
          }
          if (this.inflight === k) this.inflight = null;
          this.refresh();
        },
        (e: unknown) => {
          if (this.inflight === k) this.inflight = null;
          if (e instanceof PartyError && e.code === 'unbuildable') {
            this.unbuildable.add(k);
            this.refusal = 'release-unbuildable';
            this.emit();
            return;
          }
          if (e instanceof PartyError && e.code === 'bad-outcome') {
            if (/already signed/.test(e.message)) {
              this.refused.add(k);
              void this.rebindRefused(o);
              void this.rulingRefused(o);
            } else if (/used up/.test(e.message)) {
              this.exhausted.add(k);
              this.refusal = 'attempts-exhausted';
              this.emit();
            }
            return;
          }
          if (e instanceof PartyError && e.code === 'stopped') return;
          this.partyFailed(e);
        },
      );
    }

    /**
     * Gap 2: the party refused a release this buyer rebound upward, because it is committed to an
     * earlier one (a commit that raced `mayRebindUp`). That earlier release goes on in the party;
     * this device no longer knows its amount, so it shows no sum and takes no tap (fail closed).
     */
    private async rebindRefused(o: Outcome): Promise<void> {
      const r = this.rec;
      // Only while a rebind is still untaken (releasePrior set, review m3), whether or not "I've
      // paid" was tapped meanwhile (review M1: a tap at the prior amount must still see the refusal).
      if (r.role !== 'buyer' || (r.releasePrior ?? null) === null || r.releaseRebindRefused === true) return;
      // Review m9, deliberate: ANY refused seller-built, buyer-co-signed outcome while a prior is
      // pending trips the flag (a lapse refund too), not only the rebound release. It fails closed:
      // no sum, no tap, and the prior goes back to the party.
      if (o.builder !== 'seller' || o.cosigner !== 'buyer') return;
      r.releaseRebindRefused = true;
      this.refusal = 'amount-changed';
      // Review m2: saved before the status shows it; a failed save stops the trade (retryable), and
      // the next run's party refuses the rebound release again.
      try {
        await this.persist();
      } catch (e) {
        if (!this.stopped) this.fail('escrow-failed');
        return;
      }
      this.emit();
      this.resumePrior();
    }

    /** A ready() or settle() rejection: the relay's close is judged by tick; anything else stops the trade. */
    private partyFailed(e: unknown): void {
      if (this.stopped) return;
      if (e instanceof TransportClosedError) {
        this.relayClosed = true;
        this.poke();
        return;
      }
      this.fail('escrow-failed', { integrity: integrityError(e) });
    }

    private refresh(): void {
      if (this.error) return this.emit();
      const i = this.rec.intent;
      if (!this.isReady) return this.set('setting-up');
      if (i?.done && !this.doneUnsaved) return this.set('done'); // only from this device's own settle, once stored
      if (this.rec.settledWithoutDevice === true) return this.set('settled-without-device');
      const active = i !== null && i.outcome !== null && (!i.auto || i.kind === 'ruling' || this.view?.state === 'settling' || this.view?.state === 'lapsed');
      this.set(active ? 'signing' : 'ready');
    }

    private async loadView(): Promise<void> {
      let view: EscrowTradeView | null = null;
      try {
        view = parseTradeView(await deps.api.getTrade(this.code));
      } catch {
        view = null;
      }
      if (view) this.view = view; // a view that disagrees with the deal stops the trade in tick()
    }

    /**
     * The hash check of a text, kept per text for this run (the attested terms do not change once
     * verified), so a tick that has seen the text before checks it without awaiting: an extra await
     * here would widen the window in which a tick holding an older view meets a fresh tap. Keyed by
     * the exact text; at most HASH_CACHE_MAX entries, least recently used evicted (re-verify R2).
     */
    private instructionsHashOk = new Map<string, boolean>();

    /**
     * The view's method is the attested one and its payment instructions, if it carries any, hash to
     * the attested `instructionsSha256` (Task 34 review I1, restored after J-16). Records the result
     * for the status (the text is passed on only when it holds). False before the attestation.
     */
    private instructionsAttested(v: EscrowTradeView): boolean | Promise<boolean> {
      const terms = this.attested;
      const methodOk = terms !== null && v.methodId === terms.deal.methodId;
      // Review M1: a value that is not text is malformed, and once the escrow is secured the view
      // must carry the text: null or missing then is a mismatch too, never "the offer gave none"
      // (fails closed, as a view without a time to pay, launch-rules F2). The API sends null only
      // while the escrow is not yet secured.
      if (v.instructionsMalformed || (v.paymentInstructions === null && (this.rec.securedSeen === true || securedPer(v)))) {
        this.instructions = { text: null, ok: false };
        return false;
      }
      const text = v.paymentInstructions;
      if (text === null) {
        this.instructions = null;
        return methodOk;
      }
      const done = (hashOk: boolean): boolean => {
        this.instructions = { text, ok: methodOk && hashOk };
        return this.instructions.ok;
      };
      const cache = this.instructionsHashOk;
      const known = cache.get(text);
      if (known !== undefined) {
        // Most recently used last, so a run of other texts evicts the oldest first.
        cache.delete(text);
        cache.set(text, known);
        return done(known);
      }
      if (terms === null) return done(false);
      return instructionsMatch(text, terms).then((ok) => {
        cache.delete(text);
        cache.set(text, ok);
        while (cache.size > HASH_CACHE_MAX) cache.delete(cache.keys().next().value as string);
        return done(ok);
      });
    }

    /** The counterparty's signed address is the one the moderator attested for its role (or none yet). */
    private theirAddressAttested(): boolean {
      const r = this.rec;
      if (r.theirAddress === null) return true;
      if (!this.attested) return false;
      return r.theirAddress === (r.role === 'buyer' ? this.attested.sellerRefund : this.attested.buyerPayout);
    }

    private async tick(): Promise<void> {
      if (this.stopped || !this.party) return;
      // Plan 6 Task 17: whether the buyer's payout is pinned, asked before the view is read, so this
      // await never widens the window between the view this tick acts on and a fresh tap.
      await this.checkPin();
      await this.loadView();
      const v = this.view;
      if (!v) return;
      const closed = CLOSED.includes(v.state);
      // Q3 follow-up: while an alarm is rechecked this device only re-proves the close. A view that
      // shows the trade open again (the API's word only) reads, keeps and acts on nothing: no funds,
      // no growth, no paid, no settle. Closed, the proof runs in afterClose below, then the same.
      if (!closed && this.inRecheck()) return this.refresh();
      // Review p4t22 M2: the seller's after-refund payment order (a refunded trade disputed again, or
      // closed), only once its signed statement verifies on this device; before any early return.
      if ((this.rec as EscrowRecord | undefined)?.role === 'seller' && (closed || v.state === 'disputed')) await this.loadAfterRefund();
      // The relay dropped an open trade: nothing can be settled until retry() reconnects. Once the
      // trade is closed the relay's close is expected (Task 7) and the after-close rules run below.
      if (this.relayClosed && !closed && !this.error) return this.fail('escrow-failed');
      // The balance comes from the party's own wallet, which it keeps reading after the relay closed
      // the trade (the least invasive way to read it without a live party: no second wallet session
      // on the same keys; see PartyHandle.funds). A rejection is the party's own failure, except a
      // daemon that is briefly unreachable (read again next tick) and stop().
      let f: Awaited<ReturnType<PartyHandle['funds']>>;
      try {
        f = await this.party.funds();
      } catch (e) {
        if (e instanceof PartyError && e.code === 'stopped') return this.refresh();
        if (e instanceof EscrowError && e.code === 'daemon-unavailable') return this.refresh();
        if (!this.error || this.retryable) this.fail('escrow-failed', { integrity: integrityError(e) });
        return;
      }
      const r = this.rec;
      let changed = false;
      this.reading = { balance: f.balance, confirmed: f.incoming.reduce((sum, x) => (x.confirmations >= 1 ? sum + x.amountAtomic : sum), 0n) };
      this.emit();
      // Saved at once: every later branch may return early, and a reload must still know.
      if (r.fundedSeen !== true && (f.balance > 0n || f.incoming.length > 0)) {
        r.fundedSeen = true;
        await this.persist();
      }
      // Re-verify R1: once any view showed the escrow secured, the text stays due on this device.
      if (r.securedSeen !== true && securedPer(v)) {
        r.securedSeen = true;
        await this.persist();
      }

      if (closed) {
        // No setup can finish over a closed relay, and none is needed: the after-close verdict is shown.
        if (this.relayClosed) this.isReady = true;
        if (await this.afterClose(f, v)) return;
        // Q3: an alarm being rechecked does nothing else on this closed trade.
        if (this.inRecheck()) return this.refresh();
      }
      // The API's view disagrees with the deal this device signed: shown, nothing settled this tick,
      // nothing kept (the view may be right again next tick). The counterparty's terms cannot
      // disagree: only the attested ones are ever adopted (signals.ts), and context() checks again.
      if (!viewMatches(v, r.role, r.deal)) {
        this.refusal = 'view-mismatch';
        this.refresh();
        return;
      }
      // Task 34 review I1 (restored after J-16): the method and the payment instructions the view
      // shows must be the attested ones; otherwise the text is never shown, the mismatch is, and
      // nothing is settled this tick (a buyer may be about to pay someone else).
      const instr = this.instructionsAttested(v);
      if (!(typeof instr === 'boolean' ? instr : await instr)) {
        this.refusal = 'view-mismatch';
        this.refresh();
        return;
      }
      if (!r.paidSeen && (v.paidAt !== null || v.state === 'paid')) {
        r.paidSeen = true;
        changed = true;
      }
      // Growth runs only before this device knows of paid, except on a seller that has fixed no
      // amount yet: its signed pending amount is then fixed once its own size reaches it (I2),
      // which is safe because the fix is capped by both the buyer's signed amount and own funds.
      const sellerWaiting = r.role === 'seller' && (r.acceptedAtomic ?? null) === null && r.paidRefused !== true;
      if ((!r.paidSeen || sellerWaiting) && (GROW_STATES.includes(v.state) || (sellerWaiting && SELLER_WAIT_STATES.includes(v.state))) && f.balance > 0n) {
        // The seller's signed lien extra is never growth (owner 27 Nov 2026).
        const extra = this.attested?.sellerLienRecovery !== undefined ? BigInt(this.attested.sellerLienRecovery.amountAtomic) : 0n;
        // Nor is the seller's signed owed fee (owed fees).
        const owed = this.attested?.sellerFeeOwedAtomic !== undefined ? BigInt(this.attested.sellerFeeOwedAtomic) : 0n;
        const size = deviceAmount(r.deal, r.sizeAtomic, f.balance, f.unlocked, extra, owed);
        if (size !== r.sizeAtomic) {
          r.sizeAtomic = size;
          changed = true;
        }
      }
      if (this.fixPending()) changed = true;
      if (this.priorTaken()) changed = true;
      this.resumePrior();
      // An amount this device does not accept is refused visibly (never silently) until it fits.
      // Plan 6 Task 17: the buyer's payout must be pinned on this device before anything pays it.
      const outcomeKey = r.intent?.outcome ? key(r.intent.outcome) : null;
      this.refusal =
        this.refusalFor(v) ??
        (this.payoutUnconfirmed() ? 'payout-not-confirmed' : null) ??
        (outcomeKey && this.unbuildable.has(outcomeKey)
          ? 'release-unbuildable'
          : outcomeKey && this.exhausted.has(outcomeKey)
            ? 'attempts-exhausted'
            : null);
      // Plan 4 rulings: while disputed, a verified ruling for this side is the one outcome this
      // device works toward; once saved as the `ruling` intent nothing else replaces it.
      if (v.state === 'disputed' && (await this.rulingTick(f, changed))) return this.refresh();
      // A tapped choice holds while the view supports it (or once it settled); otherwise the
      // automatic choice takes over, so an old tap never blocks the outcome the trade reached.
      const tapped = r.intent !== null && !r.intent.auto;
      const tapHolds = tapped && (r.intent!.done || (r.intent!.kind !== 'ruling' && viewSupports(r.intent!.kind, v)));
      // Once closed nothing new is chosen: an open settle stays as it is (settled elsewhere is judged in afterClose).
      // Review M2: an open outcome the party is committed to holds too (its builder's): the party can
      // finish only that one, and the close must still ask whether it landed.
      const committedHold = r.intent !== null && r.intent.outcome !== null && !r.intent.done && this.committedTo(r.intent.outcome.builder);
      if (!CLOSED.includes(v.state) && !tapHolds && !committedHold && !(r.intent?.auto && r.intent.done)) {
        const kind = this.autoKind(v);
        if (kind && (tapped || r.intent?.kind !== kind)) {
          r.intent = { kind, outcome: null, done: false, auto: true };
          changed = true;
        } else if (!kind && tapped) {
          r.intent = null;
          changed = true;
        }
      }
      const i = r.intent;
      if (i && i.kind !== 'ruling' && !i.done && f.balance > 0n && f.balance === f.unlocked) {
        const ctx = this.context(f.balance, i.kind !== 'release');
        let o = ctx ? outcomeFor(i.kind, ctx) : null;
        // I1: a release is bound to the amount of the first release ever handed over; another
        // amount is refused, whatever the intents did in between.
        if (o && ctx && i.kind === 'release') {
          const bound = r.releaseBoundAtomic ?? null;
          if (bound !== null && ctx.deal.amountAtomic !== bound && this.mayRebindUp(v, bound, ctx.deal.amountAtomic)) {
            // Gap 2: growth before paid moves the bound up; saved below, with the prior bound and
            // outcome, before the party gets the new outcome (I8, review M2).
            r.releasePrior = { boundAtomic: bound, outcome: r.intent!.outcome! };
            r.releaseBoundAtomic = ctx.deal.amountAtomic;
            r.releaseRebound = true;
            changed = true;
          } else if (bound !== null && ctx.deal.amountAtomic !== bound) {
            o = null;
            // Review m6: a bound above this device's own size is out of range, not a changed amount.
            this.refusal = r.role === 'buyer' && (r.acceptedAtomic ?? null) === null && bound > r.sizeAtomic ? 'amount-out-of-range' : 'amount-changed';
          } else if (bound === null) {
            r.releaseBoundAtomic = ctx.deal.amountAtomic;
            changed = true;
          }
        }
        // A changed balance (late surplus) before this side signed: re-derive and settle again.
        if (o && key(o) !== key(i.outcome)) {
          r.intent = { ...r.intent!, outcome: { to: o.to, builder: o.builder, cosigner: o.cosigner } };
          changed = true;
        }
        if (changed) await this.persist();
        if (o) this.settle(o);
      } else if (changed) await this.persist();
      this.refresh();
    }

    /**
     * The keep rules once the API says closed (lead 2026-10-24): the store stays for 30 days from
     * when this device first saw the trade closed, or until this device saw ITS OWN settle done
     * with the escrow empty and nothing in the pool, whichever is later; never on the API's word
     * alone. A funded escrow that empties without this device's own settle done was settled
     * elsewhere: escrow-failed (visible), never 'done', and the store stays. While this device's
     * own settle is still open, the party gets `settledElsewhereMs` to catch up first. An escrow
     * that never held coins has nothing to settle and goes after the 30 days.
     * Returns true once the trade is forgotten.
     */
    /**
     * The trade closed before any attestation (review M2): no escrow ever existed and nothing was
     * signed, so there is nothing to settle. Stop waiting (phase back to idle, no error) and keep the
     * record only for the 30-day after-close rule, as for a never-funded escrow; a resume after
     * that forgets it.
     */
    private async closedUnattested(): Promise<void> {
      const r = this.rec;
      const t = now();
      if (r.closedSeenAt == null) {
        r.closedSeenAt = t;
        await this.persist();
      }
      if (t >= r.closedSeenAt + KEEP_AFTER_CLOSE_MS) {
        await this.close();
        return;
      }
      this.set('idle');
    }

    private async afterClose(f: { balance: bigint; unlocked: bigint; chainHeight?: number; incoming: { txHash: string; amountAtomic: bigint; confirmations: number; height?: number | null }[] }, v: EscrowTradeView): Promise<boolean> {
      const r = this.rec;
      const t = now();
      let changed = false;
      if (r.closedSeenAt == null) {
        r.closedSeenAt = t;
        changed = true;
      }
      const emptyInBlock = f.balance === 0n && f.unlocked === 0n && f.incoming.every((x) => x.confirmations > 0);
      let ownDone = r.intent?.done === true;
      let ownOpen = r.intent !== null && r.intent.outcome !== null && !r.intent.done;
      let provenDone = false;
      // Fail closed: every sign of coins counts, and a record without the field is unknown.
      const coins = r.fundedSeen === true || r.intent?.outcome != null || r.paidSeen === true || (r.acceptedAtomic ?? null) !== null || f.balance > 0n || f.incoming.length > 0;
      const neverFunded = r.fundedSeen === false && !coins;
      // Review M1 (20 Nov): an own settle still open when the trade closed (the device was closed
      // before it saw the tx in a block, and the closed trade's relay no longer brings the DONE, nor
      // does cosignPolicy hand a closed trade's outcome to the party) is done once the party proves
      // from the chain that THIS outcome landed (PartyHandle.landed); only an emptying it cannot
      // prove counts as settled elsewhere below. Nothing is signed or sent for it.
      if (emptyInBlock && ownOpen && !this.error && this.party?.landed) {
        // After a refused rebind (gap 2) the party is committed to the saved prior release, which
        // resumePrior hands back: that outcome is the one that can have landed, so it is asked too
        // and, when proven, recorded as the settled outcome (as settle() does when it resolves).
        const prior = r.releaseRebindRefused === true ? (r.releasePrior?.outcome ?? null) : null;
        // Review M2: the intent a ruling replaced may be the one the party was committed to.
        const replaced = r.intent!.kind === 'ruling' ? (r.intent!.prior?.outcome ?? null) : null;
        const candidates = [r.intent!.outcome!, ...(prior !== null ? [prior] : []), ...(replaced !== null ? [replaced] : [])];
        let proven: string | null = null;
        let landedAs: (typeof candidates)[number] | null = null;
        for (const c of candidates) {
          proven = await this.party.landed(this.fromStored(c)).catch(() => null);
          if (proven !== null) {
            landedAs = c;
            break;
          }
        }
        if (proven !== null && landedAs !== null && r.intent !== null && r.intent.outcome !== null && !r.intent.done) {
          const was = r.intent.kind === 'ruling' && landedAs === replaced ? r.intent.prior! : r.intent;
          r.intent = { kind: was.kind, outcome: landedAs, done: true, auto: was.auto };
          // As settle() does (the 20 Nov flake): no refresh shows `done` before this record is saved.
          this.doneUnsaved = true;
          provenDone = true;
          this.emptiedWhileSettling = null;
          ownDone = true;
          ownOpen = false;
          changed = true;
        }
      }
      if (emptyInBlock && ownDone && r.settleSeenAt == null) {
        r.settleSeenAt = t;
        changed = true;
      }
      // Settled by the other two parties in a way that needs nothing from this device: the seller
      // in a buyer cancel; a buyer that never tapped "I've paid" in an auto or lapse refund. Only
      // with no tapped settle of its own still open. Not a failure (the 30-day rule applies).
      // Phase 2 (settled.ts): for a trade that expects the moderation service's settled statement it
      // is proven below with that statement's tx key on this device's own daemon; only an older trade
      // (no statement will ever come) is still decided by the API's closed kind.
      const tappedOpen = r.intent !== null && !r.intent.auto && r.intent.outcome !== null && !r.intent.done;
      // Plan 4 rulings (Task 21 fix): a ruling's payout closes the disputed trade with `settling` null
      // (the machine's `settled` for a RulingKind): released pays the buyer, refunded the seller. Owner
      // 26 Nov: the moderator builds and either trader co-signs (whichever app opens first), so the
      // other trader's co-sign may be the one that lands. Review M1: only for a device that verified
      // the signed statement (`rulingWinner`, or `rulingLost` from before 26 Nov) and only for a close
      // in that winner's direction; a device that never verified one is judged as any emptying below
      // (escrow-failed, fail closed: lead call 22 Nov). Phase 2: for a trade that expects a settled
      // statement the close is proven with its tx key too (below), never by the API's kind alone.
      const winner = r.rulingWinner ?? (r.rulingLost === true ? (r.role === 'buyer' ? 'seller' : 'buyer') : null);
      const rulingByOthers =
        winner !== null && v.settling === null && ((winner === 'buyer' && v.state === 'released') || (winner === 'seller' && v.state === 'refunded'));
      const byOthers =
        rulingByOthers ||
        (v.state === 'refunded' &&
          ((r.role === 'seller' && v.settling === 'buyer-cancel') ||
            (r.role === 'buyer' && (v.settling === 'auto-refund' || v.settling === 'lapse-refund') && (r.acceptedAtomic ?? null) === null)));
      // Settled-without-device proof, phase 2 (settled.ts): for a trade that expects the moderation
      // service's signed settled statement, the API's closed kind is never enough. The statement must
      // verify for this trade, escrow and a kind this device's own state allows, and its tx must pay,
      // on this device's own daemon, every payout this device works out for that kind over the whole
      // escrow it read; else escrow-failed (integrity) once `settledElsewhereMs` ran out. No wallet
      // reading of an empty escrow is needed: a wallet that took no part never sees the spend (it holds
      // no key images), the proof covers the whole escrow instead. Older trades: the rule below.
      const kinds = settledKindsFor({ role: r.role, state: v.state, settling: v.settling, rulingWinner: winner, acceptedAtomic: r.acceptedAtomic ?? null });
      const expectStatement = byOthers && kinds !== null && this.statementExpected(v);
      if (expectStatement && !ownDone && !tappedOpen && (!this.error || this.inRecheck())) {
        this.emptiedWhileSettling = null;
        if (r.settledWithoutDevice !== true) {
          this.statementWaitSince ??= t;
          const recheck = this.error !== null;
          const check = await this.proveSettled(f, kinds!, recheck ? SETTLED_RECHECK_EVERY_MS : rulingPollMs);
          if (this.stopped) return false;
          const verdict = settledVerdict({ check, since: this.statementWaitSince, now: t, graceMs: settledElsewhereMs });
          if (verdict === 'settled') {
            r.settledWithoutDevice = true;
            this.statementWaitSince = null;
            if (recheck) {
              // Q3: a proof that passed within the recheck window clears the alarm, and the record keeps when.
              r.failed = null;
              r.settledRecheckFrom = null;
              r.settledRecoveredAt = t;
              this.error = null;
              this.retryable = false;
            }
            changed = true;
          } else if (verdict === 'failed' && !recheck) {
            r.settledRecheckFrom = t;
            changed = true;
            this.fail('escrow-failed', { integrity: true });
          }
        }
      } else if (!expectStatement && emptyInBlock && !ownDone && byOthers && !tappedOpen && !this.error) {
        this.emptiedWhileSettling = null;
        if (r.settledWithoutDevice !== true) {
          r.settledWithoutDevice = true;
          changed = true;
        }
      } else if (emptyInBlock && !ownDone && (ownOpen || coins)) {
        if (!ownOpen) this.emptiedWhileSettling ??= t - settledElsewhereMs; // nothing of ours could still land
        else this.emptiedWhileSettling ??= t;
        if (!this.error && t - this.emptiedWhileSettling >= settledElsewhereMs) this.fail('escrow-failed', { integrity: true }); // confirmed settled elsewhere
      } else this.emptiedWhileSettling = null;
      if (changed) await this.persist();
      if (provenDone) {
        this.doneUnsaved = false;
        // As settle() does once its save resolves: the status shows `done` now, not only at the end
        // of this tick (whose instructions check may still await a hash on a fresh run: the lead's
        // 23 Nov attestation-flow flake, `ready` read right after the record said done).
        this.refresh();
      }
      const settled = r.settleSeenAt != null || neverFunded || r.settledWithoutDevice === true;
      if (!this.error && emptyInBlock && settled && t >= r.closedSeenAt + KEEP_AFTER_CLOSE_MS) {
        await this.close();
        return true;
      }
      return false;
    }

    /**
     * Settled-without-device proof, phase 2: a settled statement is due for this trade (settled.ts
     * `statementExpected`): the API says so, or the attestation this run verified against the pinned
     * key was issued at or after SETTLED_STATEMENT_REQUIRED_FROM. The API can only add to it.
     */
    private statementExpected(v: EscrowTradeView): boolean {
      const att = this.attested !== null ? (this.rec.attestation?.attestation as { issuedAt?: unknown } | undefined) : undefined;
      return statementExpected({ apiSays: v.settledStatementExpected, attestedAt: typeof att?.issuedAt === 'string' ? att.issuedAt : null });
    }

    /** Q3: this run shows an alarm for an unproven settlement that is still rechecked. */
    private inRecheck(): boolean {
      return this.error === 'escrow-failed' && this.rec.failed === 'escrow-failed' && rechecking(this.rec.settledRecheckFrom, now());
    }

    /**
     * Phase 2: what a sweep of `kind` must pay over `total` (settled.ts SettledExpected), never from the
     * API's amount. Every kind but a buyer ruling pays the whole escrow to the seller's signed refund
     * address, whatever the amount. A buyer ruling's set depends on the trade amount:
     * - review (a): the amount this device fixed itself (acceptedAtomic: the buyer's own tap, the seller
     *   from the buyer's signed trade.paid) gives the exact set, whatever the API's view says now;
     * - none fixed (Q6, and review (a) for a buyer before paid): the bounded check between the set at
     *   the take amount and the set at this device's own largest size (`sizeAtomic`, grown on this
     *   device only), the two ends of the range a trade amount can lie in.
     * The ruling statement is not used here: it is kept in memory while the trade is disputed only.
     */
    private settledExpected(kind: SettledKind, total: bigint): SettledExpected | null {
      const r = this.rec;
      if (kind !== 'dispute-buyer') {
        const ctx = this.context(total, true);
        const exact = ctx === null ? null : settledPayouts(kind, ctx);
        return exact === null ? null : { exact };
      }
      const fixed = r.acceptedAtomic ?? null;
      if (fixed !== null) {
        const ctx = this.context(total, true, false, fixed);
        const exact = ctx === null ? null : settledPayouts('dispute-buyer', ctx);
        return exact === null ? null : { exact };
      }
      const lo = this.context(total, true, false, r.deal.takeAmountAtomic);
      const hi = this.context(total, true, false, r.sizeAtomic);
      const minSet = lo === null ? null : settledPayouts('dispute-buyer', lo);
      const maxSet = hi === null ? null : settledPayouts('dispute-buyer', hi);
      if (hi === null || minSet === null || maxSet === null) return null;
      return { bounded: { minSet, maxSet, buyer: hi.signedTerms.payout, seller: hi.signedTerms.refund } };
    }


    /**
     * Settled-without-device proof, phase 2: reads the settled statement (at most once per
     * `rulingPollMs`) and checks it (settled.ts `checkSettled`): verified against the pinned key, this
     * trade, the escrow address this device's own party derived and `kinds`, and its tx proven on this
     * device's own daemon against this device's own payouts for that kind over the whole escrow. Null
     * when nothing was asked this time.
     */
    private async proveSettled(
      f: { chainHeight?: number; incoming: { txHash: string; amountAtomic: bigint; confirmations: number; height?: number | null }[] },
      kinds: SettledKind[],
      everyMs: number,
    ): Promise<Awaited<ReturnType<typeof checkSettled>> | null> {
      const t = now();
      if (this.settledAskedAt !== null && t - this.settledAskedAt < everyMs) return null;
      this.settledAskedAt = t;
      const get = deps.api.getSettledStatement;
      const party = this.party;
      // The address this device's own party derived: from ready(), else as its saved state holds it
      // (a run resumed over a closed relay, whose ready() never resolves).
      const escrowAddress = this.address ?? this.rec.partyState?.address ?? null;
      if (get === undefined || party?.keyPays === undefined || party.txHeight === undefined || escrowAddress === null) return null;
      let got: { statement: unknown; sig: unknown } | null;
      try {
        got = await get.call(deps.api, this.code);
      } catch {
        return null;
      }
      if (this.stopped) return null;
      return checkSettled({
        got,
        modSigningPublic: deps.config.modSigningPublic,
        trade: this.code,
        escrowAddress,
        kinds,
        incoming: f.incoming,
        walletHeight: f.chainHeight,
        payouts: (kind, total) => this.settledExpected(kind, total),
        txHeight: (h) => party.txHeight!(h),
        keyPays: (h, k, to) => party.keyPays!(h, k, to),
        ...(party.keyReceived !== undefined ? { keyReceived: (h: string, k: string, a: string[]) => party.keyReceived!(h, k, a) } : {}),
      });
    }

    /**
     * Plan 4 rulings (Haveno review finding 2; Task 21 found this missing): reads the moderation
     * service's signed ruling statement while the trade is disputed, and keeps it only once it
     * verifies for this trade and the escrow address this device's own party derived (none before
     * `ready()`), with the winner it names (owner 26 Nov: the losing side co-signs that winner's
     * exact set too). A statement that fails is asked for again next tick (the API may serve the
     * right one later); one that verifies ends the asking for this run. A verified winner other than
     * the one this device recorded earlier is refused (no co-sign; a round 2 that overturned round 1
     * before its payout keeps the device on the first verified winner, fail closed).
     */
    private async loadRuling(): Promise<void> {
      if (this.ruling !== null || this.address === null) return;
      const t = now();
      if (this.rulingAskedAt !== null && t - this.rulingAskedAt < rulingPollMs) return;
      this.rulingAskedAt = t;
      let got: { statement: unknown; sig: unknown } | null;
      try {
        got = await deps.api.getRulingStatement(this.code);
      } catch {
        return;
      }
      if (got === null || this.stopped) return;
      const want = { trade: this.code, escrowAddress: this.address };
      const check = await verifyRulingStatement(got.statement, got.sig, deps.config.modSigningPublic, want);
      if (!check.ok || this.stopped) return;
      const winner = check.statement.winner;
      const r = this.rec;
      const recorded = r.rulingWinner ?? (r.rulingLost === true ? (r.role === 'buyer' ? 'seller' : 'buyer') : null);
      if (recorded !== null && recorded !== winner) return;
      this.ruling = { statement: got.statement, sig: got.sig, winner, round: check.statement.round, paysTo: check.statement.payouts.map((p) => p.address) };
      // Review M1: only a verified statement lets the close of a ruling count as settled without this device.
      if (r.rulingWinner !== winner) {
        r.rulingWinner = winner;
        if (winner !== r.role) r.rulingLost = true;
        await this.persist();
      }
    }

    /**
     * Review p4t22 M2: reads the moderation service's signed after-refund statement (at most once per
     * `rulingPollMs`) and keeps its amount and address only when it verifies on this device against
     * the pinned key, for this trade, this device's own accepted amount and the buyer's address from
     * the attested terms. Anything else (none, forged, another amount or address) clears it, so the
     * pay form goes away with it; a read that fails keeps what was verified. Residual (a): only a
     * `seller-sends-xmr` statement shows the form (the others say a round was decided with nothing
     * to send), and only one for a round at or above the highest this device verified for the trade
     * (`afterRefundRound`, kept in the record across reloads).
     */
    private async loadAfterRefund(): Promise<void> {
      const get = deps.api.getAfterRefundStatement;
      if (get === undefined) return;
      const t = now();
      if (this.afterRefundAskedAt !== null && t - this.afterRefundAskedAt < rulingPollMs) return;
      this.afterRefundAskedAt = t;
      let got: { statement: unknown; sig: unknown } | null;
      try {
        got = await get.call(deps.api, this.code);
      } catch {
        return;
      }
      if (this.stopped) return;
      const amountAtomic = this.deviceAcceptedAmount();
      const before = this.afterRefund;
      if (got === null || this.attested === null || amountAtomic === null) {
        this.afterRefund = null;
      } else {
        const check = await verifyAfterRefundStatement(got.statement, got.sig, deps.config.modSigningPublic, { trade: this.code, amountAtomic, buyerPayout: this.attested.buyerPayout });
        // Residual (a): the highest round verified here is kept; a lower round never shows the form.
        const rec = this.rec as EscrowRecord | undefined;
        if (check.ok && rec !== undefined && check.statement.round > (rec.afterRefundRound ?? 0)) {
          rec.afterRefundRound = check.statement.round;
          await this.persist();
          if (this.stopped) return;
        }
        const pays = check.ok && rec !== undefined && check.statement.outcome === 'seller-sends-xmr' && check.statement.round >= (rec.afterRefundRound ?? 0);
        this.afterRefund = pays ? { amountAtomic, address: this.attested.buyerPayout } : null;
      }
      if (before?.amountAtomic !== this.afterRefund?.amountAtomic || before?.address !== this.afterRefund?.address) this.emit();
    }

    /**
     * The disputed tick's ruling part. With a verified statement (either winner: owner 26 Nov) and the escrow
     * wholly unlocked, the set cosignPolicy passes against it (`rulingOutcomeFor`: worked out on this
     * device, the statement's own list never used) is saved as the `ruling` intent, then handed to
     * the party (the moderator builds, this side co-signs). True when the ruling owns this tick (a
     * ruling intent exists, done or waiting), so no other outcome is chosen or handed over: the
     * party would otherwise switch between the ruling and the standing release co-sign. False with
     * no ruling for this side: the tick goes on as before.
     */
    private async rulingTick(f: { balance: bigint; unlocked: bigint }, changed: boolean): Promise<boolean> {
      const r = this.rec;
      const saved = r.intent?.kind === 'ruling' ? r.intent : null;
      if (saved?.done) {
        if (changed) await this.persist();
        return true;
      }
      // Review M2: a party committed to another builder's outcome can finish only that one, so no
      // ruling intent replaces it, and one saved before the party committed gives the earlier
      // intent back: the old path keeps handing it, and the close asks for it.
      if (this.committedElsewhere()) {
        if (saved !== null) {
          r.intent = saved.prior ?? null;
          changed = true;
        }
        if (changed) await this.persist();
        return false;
      }
      await this.loadRuling();
      // A seller win is refund-shaped (the whole balance to the seller, no fee): this device's own
      // size, never the amount (I5); a buyer win needs the fixed amount (rulingAmount, fail closed).
      const ruling = this.ruling;
      const ctx = ruling !== null && f.balance > 0n && f.balance === f.unlocked ? this.context(f.balance, ruling.winner === 'seller', true) : null;
      const o = ctx && ruling ? rulingOutcomeFor(ctx, ruling.winner) : null;
      if (o === null) {
        if (saved === null) return false;
        if (changed) await this.persist();
        return true;
      }
      if (saved === null || key(saved.outcome) !== key(o)) {
        const prior = saved !== null ? (saved.prior ?? null) : r.intent === null ? null : { kind: r.intent.kind, outcome: r.intent.outcome, done: r.intent.done, auto: r.intent.auto };
        r.intent = { kind: 'ruling', outcome: { to: o.to, builder: o.builder, cosigner: o.cosigner }, done: false, auto: true, prior };
        changed = true;
      }
      if (changed) await this.persist();
      this.settle(o);
      return true;
    }

    /**
     * Review M2: the party is committed to an outcome another builder than the moderator built (it
     * can no longer switch to a ruling). A party without `committedBuilder` counts as committed
     * (fail closed, as `partyUncommitted`).
     */
    private committedElsewhere(): boolean {
      const c = this.party?.committedBuilder;
      if (typeof c !== 'function') return true;
      const b = c.call(this.party);
      return b !== null && b !== 'mod';
    }

    /** The party is committed to an outcome `builder` built (false for a party without `committedBuilder`). */
    private committedTo(builder: Role): boolean {
      const c = this.party?.committedBuilder;
      return typeof c === 'function' && c.call(this.party) === builder;
    }

    /**
     * Review M2: the party refused the ruling set ("already signed": it committed to another outcome
     * meanwhile). The ruling intent gives the earlier intent back, saved, so that outcome is handed
     * again (this run and after a reload) and asked for at the close.
     */
    private async rulingRefused(o: Outcome): Promise<void> {
      const r = this.rec;
      if (o.builder !== 'mod' || r.intent?.kind !== 'ruling' || r.intent.done || key(r.intent.outcome) !== key(o)) return;
      r.intent = r.intent.prior ?? null;
      try {
        await this.persist();
      } catch {
        if (!this.stopped) this.fail('escrow-failed');
        return;
      }
      this.poke();
    }

    private autoKind(v: EscrowTradeView): SettleKind | null {
      if (this.rec.role === 'seller') {
        if (v.state === 'lapsed') return 'lapse-refund';
        if (v.state === 'settling' && v.settling === 'auto-refund') return 'auto-refund';
        if (v.state === 'settling' && v.settling === 'mutual-cancel') return 'mutual-cancel';
        return null;
      }
      if (v.state === 'lapsed') return 'lapse-refund';
      // Settling anything but a release (a cancel, the seller's refund): the buyer builds a cancel
      // only from its own tap (policy.ts ROUTE), so nothing is chosen for it here.
      if (v.state === 'settling' && v.settling !== null && v.settling !== 'release') return null;
      if (BUYER_RELEASE_STATES.includes(v.state)) return 'release'; // co-signing a release only pays the buyer
      return null;
    }

    async act(a: EscrowAction): Promise<void> {
      // Gap 3: right after a reload the run may still wait for the lock or the store; the tap waits
      // for the record (bounded), and is refused once the run stops or fails instead.
      if (this.stopped) throw new Error('escrow not running');
      if (!this.loadSettled) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            this.loaded,
            new Promise<never>((_ok, no) => (timer = setTimeout(() => no(new Error('escrow not running')), actLoadWaitMs))),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      const r = this.rec as EscrowRecord | undefined;
      if (!r || this.error || this.stopped) throw new Error('escrow not running');
      // A tap must fit the trade as the API shows it now: the page records the event with the
      // API first (propose or accept the cancel, start the release), then asks for the signature.
      const fresh = async (kind: SettleKind): Promise<void> => {
        await this.loadView();
        if (!this.view || !viewSupports(kind, this.view)) throw new Error(`escrow: the trade does not allow ${kind} now`);
      };
      // A tap changes the record only once its save succeeds (claude3, C10 follow-up). On a failed
      // save the fields it set go back to the last saved values, and the restored record is saved
      // again behind it, so no later save (a tick, a signals seq, one already queued behind the
      // failed one) stores a tap whose message never left. A field changed by someone else
      // meanwhile is left alone. Once a save succeeds the tap is committed: a later failed save
      // (after its message left) undoes nothing.
      const snap = () => ({ intent: r.intent, paidSeen: r.paidSeen, acceptedAtomic: r.acceptedAtomic ?? null, releaseBoundAtomic: r.releaseBoundAtomic ?? null });
      let saved: ReturnType<typeof snap> | null = null; // taken right before the tap changes the record
      const save = async (): Promise<void> => {
        const mine = snap();
        try {
          await this.persist();
        } catch (e) {
          if (!saved) throw e;
          if (r.intent === mine.intent) r.intent = saved.intent;
          if (r.paidSeen === mine.paidSeen) r.paidSeen = saved.paidSeen;
          if ((r.acceptedAtomic ?? null) === mine.acceptedAtomic) r.acceptedAtomic = saved.acceptedAtomic;
          if ((r.releaseBoundAtomic ?? null) === mine.releaseBoundAtomic) r.releaseBoundAtomic = saved.releaseBoundAtomic;
          this.persist().catch(() => undefined);
          this.emit();
          throw e;
        }
        saved = mine;
      };
      const user = (kind: SettleKind): void => {
        saved = snap();
        r.intent = { kind, outcome: null, done: false, auto: false };
      };
      switch (a.type) {
        case 'confirm-payout': {
          // Plan 6 Task 17: only this trade's own payout address, exactly as the prompt showed it.
          if (r.role !== 'buyer') throw new Error('only the buyer confirms a payout address');
          if (typeof a.address !== 'string' || r.ownAddress === null || a.address !== r.ownAddress) throw new Error('escrow: not this trade\'s payout address');
          await deps.pins.pin(r.ownAddress);
          // Read back (past any cached "not pinned"): shown as confirmed only once the pin is stored.
          this.pinNegativeAt = null;
          await this.checkPin(true);
          if (!this.payoutPinned) throw new Error('escrow: the payout address could not be pinned');
          this.poke();
          this.emit();
          return;
        }
        case 'release':
          if (r.role !== 'seller') throw new Error('only the seller releases');
          await fresh('release');
          user('release');
          break;
        case 'build-refund': {
          if (r.role !== 'seller') throw new Error('only the seller builds a refund');
          await this.loadView();
          const kind = this.view?.state === 'lapsed' ? 'lapse-refund' : 'auto-refund';
          await fresh(kind);
          user(kind);
          break;
        }
        case 'buyer-cancel':
          if (r.role !== 'buyer') throw new Error('only the buyer cancels alone');
          await fresh('buyer-cancel');
          if (!this.signals) throw new Error('escrow: the signals channel is not running yet');
          user('buyer-cancel');
          await save(); // the intent is saved before trade.cancel leaves: a reload still builds the refund
          await this.signals.send('trade.cancel');
          break;
        case 'propose-cancel-sign':
          await fresh('mutual-cancel');
          user('mutual-cancel');
          break;
        case 'paid': {
          if (r.role !== 'buyer') throw new Error('only the buyer marks paid');
          // Defence in depth beside the screen's payBlock (security review): no "I've paid" while
          // this trade's payout address is not pinned on this device, asked afresh for the tap.
          // A buyer with no payout address at all is refused too (nothing could ever pay it).
          await this.checkPin(true);
          await this.loadView();
          const v = this.view;
          if (this.payoutUnconfirmed() || !this.payoutPinned) throw new Error('escrow: confirm the payout wallet on this device first');
          // A view that disagrees with the deal this device signed (role, poster, currency, rate,
          // maximum) is the shown `view-mismatch`: no tap is taken on it, even when the total
          // agrees (Task 23 round 2, I1), since nothing settles while it lasts.
          // Re-verify R1: only on this device's own view of a secured trade (or one already paid on the
          // server, for "Finish marking as paid"): the screen's button reads another fetch, so a view
          // that tells this runtime "securing" (and so owes no text yet) never takes the tap.
          if (!v || (v.state !== 'secured' && v.state !== 'paid')) throw new Error('escrow: "I\'ve paid" needs the trade secured');
          if (r.securedSeen !== true) {
            r.securedSeen = true; // saved with the tap, or at the next tick's save
          }
          if (!viewMatches(v, r.role, r.deal)) throw new Error('escrow: the trade view does not match this device\'s deal');
          // Nor on payment instructions (or a method) that are not the attested ones (Task 34 review
          // I1): the buyer may have paid someone else, so the tap is not taken on this device.
          const instr = this.instructionsAttested(v);
          if (!(typeof instr === 'boolean' ? instr : await instr)) throw new Error('escrow: the trade view\'s payment instructions are not the attested ones');
          // The tap itself fixes the amount: the one already fixed, or the API's within [take, device size].
          const fixed = r.acceptedAtomic ?? null;
          const inRange = (x: bigint): boolean => x >= r.deal.takeAmountAtomic && x <= r.sizeAtomic;
          const amount = !v || r.paidRefused === true ? null : fixed !== null ? (v.amountAtomic === fixed ? fixed : null) : inRange(v.amountAtomic) ? v.amountAtomic : null;
          // The total the buyer confirmed must be this amount at the locked rate, or nothing happens.
          if (!v || amount === null || typeof a.fiatCents !== 'bigint' || a.fiatCents !== fiatCents(amount, { currency: r.deal.currency, centsPerXmr: r.deal.centsPerXmr })) {
            throw new Error('escrow: the total does not match the trade amount');
          }
          // I1: a release already handed over is bound to its amount; paying for another is refused.
          // Review M1: while the party has not taken a rebound release, the bound is the prior one.
          const bound = this.effectiveBound();
          if (bound !== null && bound !== amount) throw new Error('escrow: a release for another amount is already under way');
          if (r.releaseRebindRefused === true) throw new Error('escrow: a release for another amount is already under way');
          // Review M1: after any rebind, the party must also say it is committed to nothing.
          if (r.releaseRebound === true && !this.partyUncommitted()) throw new Error('escrow: a release for another amount is already under way');
          if (!this.signals) throw new Error('escrow: the signals channel is not running yet');
          const signals = this.signals;
          saved = snap();
          this.fixAmount(amount);
          r.paidSeen = true;
          // A tap at the prior amount while the rebind is untaken binds the release back to it (the
          // prior stays saved until the party takes the re-derived outcome, or for a refusal).
          if ((r.releasePrior ?? null) !== null) r.releaseBoundAtomic = amount; // not refused: the tap threw above
          // No cancel after "I've paid" (Task 39 review I2): a cancel tapped earlier and not yet
          // settled is dropped here, so this device never goes on signing it in `paid`.
          if (r.intent && !r.intent.done && (r.intent.kind === 'buyer-cancel' || r.intent.kind === 'mutual-cancel')) r.intent = null;
          await save(); // fixed before the signal leaves
          await signals.send('trade.paid', { amountAtomic: amount, fiatCents: a.fiatCents });
          break;
        }
        case 'signal':
          if ((a.signal as string) === 'trade.paid') throw new Error('escrow: use the paid action with the confirmed total');
          if (!this.signals) throw new Error('escrow: the signals channel is not running yet');
          await this.signals.send(a.signal);
          break;
      }
      await save();
      await this.tickOnce();
    }

    /**
     * Forgets the trade (the store's keep rules are met). The phase stays what it was: 'done' only
     * if this device's own settle was done; a never-funded or settled-without-device trade is
     * never reported 'done' (review 2026-10-26, minor 6).
     */
    private async close(): Promise<void> {
      await this.halt(false);
      await this.saving;
      await deps.store.delete(this.code);
    }

    /**
     * Stops the run. With `wait` (any caller outside the run) it resolves only once the run has
     * returned and its last save is stored, so nothing it started can write after this.
     */
    async halt(wait = true): Promise<void> {
      this.stopped = true;
      this.loadDone(new Error('escrow not running'));
      this.poke();
      this.signals?.stop();
      await this.party?.stop().catch(() => undefined);
      this.finish();
      if (wait && this.entered) await this.ended;
    }

    /** Waits for the saves already queued; nothing new is queued once stopped. */
    flushed(): Promise<void> {
      return this.saving;
    }
  }

  const start = async (raw: string, confirmed?: ConfirmedTrade): Promise<void> => {
    const code = normalizeTradeCode(raw);
    if (code === null) throw new TypeError('escrow: invalid trade code');
    if (runs.has(code)) return;
    const run = new TradeRun(code, confirmed);
    runs.set(code, run);
    run.emit();
    let acquired!: () => void;
    run.acquired = new Promise((r) => (acquired = r));
    lock(`x2f-escrow:${code}`, async () => {
      acquired();
      if (run.stopped) return;
      run.entered = true;
      try {
        await run.run();
      } catch {
        if (!run.stopped) {
          run.fail('escrow-failed');
        }
      }
      await run.finished.catch(() => undefined);
      // The lock is released only after the run's last save: the next holder reads it.
      await run.flushed();
      run.markEnded();
    }).catch(() => {
      acquired();
      run.fail('unsupported-browser');
    });
    // The run waits for the lock; another tab holding it means this one stays 'idle'.
  };

  return {
    start,
    async resumeAll() {
      for (const code of await deps.store.codes()) await start(code);
    },
    async act(raw, action) {
      const code = normalizeTradeCode(raw);
      const run = code === null ? undefined : runs.get(code);
      if (!run) throw new Error('escrow not running');
      await run.act(action);
    },
    async retry(raw) {
      const code = normalizeTradeCode(raw);
      const run = code === null ? undefined : runs.get(code);
      if (!run || !run.error || !run.retryable) return;
      runs.delete(run.code);
      await run.halt();
      await start(run.code);
    },
    async stop(raw) {
      const code = normalizeTradeCode(raw);
      const run = code === null ? undefined : runs.get(code);
      if (!run) return;
      runs.delete(run.code);
      await run.halt();
    },
    async stopAll() {
      await Promise.all([...runs.values()].map((r) => r.halt()));
      runs.clear();
    },
    async signRecoveryAddress(raw, address, issuedAt) {
      const code = normalizeTradeCode(raw);
      if (code === null || typeof address !== 'string' || address === '' || address.length > 256) return null;
      const rec = await deps.store.load(code);
      if (!rec) return null;
      const statement: RecoveryAddressStatement = { v: 1, fromCode: code, creditorSide: rec.role, address, issuedAt };
      if (!isRecoveryAddressStatement(statement)) return null;
      return { statement, sig: await signRecoveryAddress(statement, rec.identity.signSecret) };
    },
  };
}

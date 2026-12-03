import { addressEnd } from '@x2f/accounts';
import { reservedAtomic } from '../disputes/recovery.js';
import { reservedFeeOwedAtomic } from '../disputes/feeOwed.js';
import { normalizeTradeCode } from '@x2f/core';
import { CLIENT_EVENTS, TradeRuleError, UNLOCK_CONFIRMATIONS, type Trade, type TradeEvent } from '@x2f/trade';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { requireSession } from '../auth/sessions.js';
import { requireLiveSessionInTx } from '../auth/liveSession.js';
import { ApiError } from '../errors.js';
import { assertLiveMember, auditLead, auditMember, type AuditAction } from '../team/audit.js';
import { assertMemberMay, assertMemberMaySend, EVENT_ABILITY, eventAbility, MEMBER_CONFIRMED_EVENTS, MEMBER_EVENT_ABILITIES, TRADE_READ, tradePartAbility } from '../team/perms.js';
import { redeemConfirm, STRONG_CONFIRM_METHODS } from '../auth/confirm.js';
import { recordReturnConfirmed } from './cancelReturn.js';
import { noConfirmations, type TxConfirmations } from './chain.js';
import { applyEvent, loadTradeRow, noPublish, rowToTrade, type TradePublisher, type TradeRow } from './store.js';
import { roleOf, toTradeView, traderSummary, type TradeView } from './view.js';
import { tradeSelfDestruct } from '../retention/tradePurge.js';
import { appealOpenUntil, seesAppealDeadline } from '../disputes/appeals.js';
import type { TradeViewProfile } from '../methods/profiles.js';

/** The trade view's method profile (`tradeViewProfile`, wired in app.ts); the default knows none. */
export type ProfileLookup = (methodId: string) => TradeViewProfile | null;

export interface TradeRouteOptions {
  /** Task 19's event bus; a no-op until then. */
  publish?: TradePublisher;
  profile?: ProfileLookup;
  /** X2F's own node (the confirmations route's lookup): the seller's `confirm-cancel` needs the refund's confirmations. */
  txConfirmations?: TxConfirmations;
}

type ClientEventType = (typeof CLIENT_EVENTS)[number];
const CLIENT = new Set<string>(CLIENT_EVENTS);
/** A total in the currency's minor units: a plain non-negative decimal, at most 18 digits. */
const CENTS = /^(0|[1-9][0-9]{0,17})$/;

/**
 * The event a participant may post, from the body. Only CLIENT_EVENTS pass (P3-C2); every other
 * field, a `by` included, is ignored except `fiatCents` on `mark-paid`.
 */
function clientEvent(body: unknown): TradeEvent {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'bad-request');
  const b = body as Record<string, unknown>;
  const type = b.type;
  // open-dispute is a client event, but only POST /v1/trades/:code/dispute (Task 27) sends it, so
  // every dispute a trader opens has its reason row.
  if (typeof type !== 'string' || !CLIENT.has(type) || type === 'open-dispute') throw new ApiError(400, 'event-not-allowed');
  if (type === 'mark-paid') {
    const cents = b.fiatCents;
    if (typeof cents !== 'string' || !CENTS.test(cents)) throw new ApiError(400, 'bad-request');
    return { type, fiatCents: BigInt(cents) };
  }
  // The count is filled in by the route from X2F's own node, never from the body.
  if (type === 'confirm-cancel') return { type, returnConfirmations: 0 };
  return { type: type as Exclude<ClientEventType, 'mark-paid' | 'confirm-cancel'> };
}

/** The trade for a path code, or 404 for a malformed or unknown code. */
export async function tradeFor(req: FastifyRequest): Promise<TradeRow> {
  const raw = (req.params as { code?: unknown }).code;
  const code = typeof raw === 'string' ? normalizeTradeCode(raw) : null;
  if (code === null) throw new ApiError(404, 'not-found');
  const row = await loadTradeRow(req.server.deps.db, code);
  if (!row) throw new ApiError(404, 'not-found');
  return row;
}

/**
 * The session a trade's own routes take: the account owner's trader sessions (a recovery-code
 * login's too: it salvages the open trades, owner 26 Nov 2026), and members by their abilities.
 */
export const FINISH_OPEN_TRADES = { kinds: ['trader'] } as const satisfies Parameters<typeof requireSession>[0];

/**
 * `GET /v1/trades/:code` and `POST /v1/trades/:code/events` (Task 6). Trader sessions only, and
 * participants only: anyone else gets the same 404 as for an unknown code.
 */
export function tradeRoutes(app: FastifyInstance, opts: TradeRouteOptions = {}): void {
  // The account owner, or a team member with a box that covers the step (Plan 2 Task 18, Job 1c):
  // reading a trade (active or past), the trade events (each
  // event's own box, checked again in the handler: EVENT_ABILITY).
  const readTrade = requireSession({ ...FINISH_OPEN_TRADES, member: TRADE_READ });
  // Owner Jess, 2 Dec 2026: a member who still reads the trade but whose step box was taken away
  // reaches the handler, whose per-event check answers 403 `trade-access-ended` by name (the room
  // then drops the step on every trade); anyone else is `forbidden` here.
  const sendEvent = requireSession({ ...FINISH_OPEN_TRADES, member: [...MEMBER_EVENT_ABILITIES, ...TRADE_READ] });
  const hook = opts.publish ?? noPublish;
  const profile = opts.profile ?? (() => null);
  const txConfirmations = opts.txConfirmations ?? noConfirmations;
  // Delivery (Task 19: streams, pushes) runs after the actor's request, as the
  // nudge routes' `deliver` does: the store calls this after its commit, and setImmediate keeps
  // it out of the response, so the actor's response time says nothing about the counterparty's
  // subscriptions or open streams, and a slow push service never stalls the actor (review M8).
  // A failed delivery is logged as a fixed line: the error is reduced to its class and code by the
  // logger, and nothing about the trade is written.
  const publish: TradePublisher = async (t, e, by) => {
    setImmediate(() => {
      Promise.resolve()
        .then(() => hook(t, e, by))
        .catch((err: unknown) => app.log.error({ err }, 'trade publish failed'));
    });
  };

  /** The view of `t` (the trade after this request's change, if any) with the row's non-machine columns. */
  const view = async (req: FastifyRequest, t: Trade, row: TradeRow): Promise<TradeView> => {
    const deps = req.server.deps;
    const me = req.auth.accountId;
    const other = t.buyerId === me ? t.sellerId : t.buyerId;
    const now = deps.clock();
    return toTradeView(t, me, now, {
      counterparty: await traderSummary(deps.db, other, now, me, other === t.sellerId ? 'seller' : 'buyer'),
      profile: profile(t.methodId),
      sellerWalletApp: row.seller_wallet_app,
      paymentInstructions: row.method_instructions,
      lienRecoveryAtomic: t.buyerId === me ? await reservedAtomic(deps.db, t.code) : null,
      buyerFeeOwedAtomic: t.buyerId === me ? await reservedFeeOwedAtomic(deps.db, t.code, 'buyer') : null,
      // D-005: the File appeal button's deadline, only for the account owner or a member who can
      // both appeal and open the dispute page the button leads to (review S1, lead call 12 Nov:
      // File an appeal AND Answer the moderator).
      appealUntil: t.dispute !== null && seesAppealDeadline(req.auth)
        ? await appealOpenUntil(deps.db, t.code, now)
        : null,
      // Plan 7 Task 3: the self-destruct date, the same for both traders.
      deleteAt: (await tradeSelfDestruct(deps.db, t.code)).deleteAt,
    });
  };

  app.get('/v1/trades/:code', { preHandler: readTrade }, async (req) => {
    const row = await tradeFor(req);
    const t = rowToTrade(row);
    if (roleOf(t, req.auth.accountId) === null) throw new ApiError(404, 'not-found');
    // Review trades-list I1: a member reads an open trade with See active trades and a completed
    // one with See trade history, as the trades list does (the guard let in either box).
    assertMemberMay(req.auth, tradePartAbility(row.closed_at));
    return view(req, t, row);
  });

  // `POST /v1/trades/:code/final-alert-seen` is gone with the final alert (owner 8 Nov, p6-1): an
  // old client's receipt now gets the router's 404.

  app.post('/v1/trades/:code/events', { preHandler: sendEvent }, async (req) => {
    const e = clientEvent(req.body);
    // Task 18 (R44): a member funds or releases only with Fund the escrow / Release coins and Hold
    // trade keys and a key confirm (owner 26 Nov 2026, checked in the event's transaction below;
    // team/memberTrade.ts); then the event's own box (Job 1c), and a box that
    // reads the trade it acts on (review 2026-11-09 m1: no acting on a trade one cannot see).
    assertMemberMaySend(req.auth.memberId, e.type);
    assertMemberMay(req.auth, eventAbility(e.type));
    assertMemberMay(req.auth, TRADE_READ);
    const row = await tradeFor(req);
    // `by` is the session's side in this trade (P3-C2); the two sides never change after take.
    const by = roleOf(rowToTrade(row), req.auth.accountId);
    if (by === null) throw new ApiError(404, 'not-found');
    // Re-verify trades-list m3: no acting on a part one cannot see (open: See active trades; completed: See trade history).
    assertMemberMay(req.auth, tradePartAbility(row.closed_at));
    const deps = req.server.deps;
    // Once the server recorded the full count (cancel_confirmable_at) the node is not asked again (review M1).
    if (e.type === 'confirm-cancel' && row.tx_hash !== null && row.cancel_confirmable_at === null) {
      // "Confirm cancel" stays greyed out until the returned XMR has all its confirmations (owner
      // 2026-10-29): the count is X2F's node's for this trade's own refund tx; unknown counts as 0.
      let n: number | null = null;
      try {
        n = await txConfirmations(row.tx_hash);
      } catch (err) {
        req.log.warn({ err }, 'confirmations lookup failed');
      }
      e.returnConfirmations = n ?? 0;
      // The first full count also starts the 48 hours, if the watcher has not yet (cancelReturn.ts).
      // A member's request records it only while still a live Trades member: the check runs in the
      // record's transaction, as auditMember's does for the event (Task 18 review round 2, n2).
      await recordReturnConfirmed({ db: deps.db, clock: deps.clock, publish }, row, n, (client) =>
        assertLiveMember(client, req.auth, EVENT_ABILITY['confirm-cancel'], deps.clock(), { tradeCode: row.code }));
    }
    let next: Trade;
    try {
      // A member's event is in the account owner's audit log, in the event's transaction (only when it changed the trade).
      // Review round 5 M2 (Task 17): the session must still be live under the account lock, taken after the
      // trade row's (a mark-paid in flight across the owner's proof or a logout writes nothing; 401).
      next = await applyEvent(
        { db: deps.db, clock: deps.clock, publish },
        row.code,
        e,
        by,
        async (client, _prev, _next, now) => {
          // Owner question trades-release and Jess 26 Nov 2026 18:41 UTC: a member's release or
          // funding spends a `release-trade` / `fund-trade` confirm token for this trade, earned with
          // the member's own passkey, security key or PGP key (never an authenticator code; a
          // recovery-code window does not count either). In the event's transaction, so a refused
          // confirm writes nothing and a refused event spends no token (team/memberTrade.ts).
          let detail: Record<string, string> | undefined;
          const confirmKind = req.auth.memberId !== null ? MEMBER_CONFIRMED_EVENTS.get(e.type) : undefined;
          if (confirmKind !== undefined) {
            const raw = (req.body as { confirmToken?: unknown }).confirmToken;
            const token = raw === undefined ? undefined : typeof raw === 'string' ? raw : '';
            if (token === undefined) throw new ApiError(403, 'confirm-required', { action: confirmKind });
            const method = await redeemConfirm({ db: client, clock: deps.clock }, req, { kind: confirmKind, tradeCode: row.code }, token);
            if (!STRONG_CONFIRM_METHODS.includes(method)) throw new ApiError(403, 'method-not-allowed');
            detail = { confirmedWith: method };
          }
          await auditMember(client, req.auth, { action: e.type as AuditAction, tradeCode: row.code, ...(detail ? { detail } : {}) }, now);
          // T-076 (p7-1): on a team account the lead's release is in the team log too, with the amount.
          if (e.type === 'release-started') await auditLead(client, req.auth, { action: 'release-started', tradeCode: row.code }, now);
        },
        async (client, now) => {
          await requireLiveSessionInTx(client, req.auth, now);
        },
      );
    } catch (err) {
      if (err instanceof TradeRuleError) throw new ApiError(409, err.code);
      throw err;
    }
    return view(req, next, row);
  });
}

/** What `GET /v1/trades/:code/confirmations` answers. */
export interface ConfirmationsView {
  /** From X2F's own node: 0 while in the pool, null when the node does not know the tx or cannot be asked. */
  confirmations: number | null;
  /** The count at which Monero unlocks the coins (the released screen's "1 of 10"). */
  target: number;
  /** The buyer's own payout address ending (`addressEnd`), on a release, for the buyer only. */
  payoutEnd?: string;
}

/**
 * `GET /v1/trades/:code/confirmations` (Task 24): the released screen's live confirmations of the
 * trade's settlement tx, read from X2F's own node (spec 2.2 step 10). Task 6's rules: a trader
 * session, participants only, and anyone else the same 404 as an unknown code. Only this trade's
 * own `tx_hash` is ever looked up (nothing in the request names a tx). Before the trade has
 * settled (no tx yet) → 409 `wrong-state`. The buyer of a release also gets their own payout
 * address ending; nobody gets an address, an amount or the tx hash.
 */
export function confirmationsRoute(app: FastifyInstance, lookup: TxConfirmations = noConfirmations, hook: TradePublisher = noPublish): void {
  const session = requireSession({ ...FINISH_OPEN_TRADES, member: TRADE_READ });
  // A recorded `return-confirmed` (Task 39) is delivered after the response, as tradeRoutes does.
  const publish: TradePublisher = async (t, e, by) => {
    setImmediate(() => {
      Promise.resolve()
        .then(() => hook(t, e, by))
        .catch((err: unknown) => app.log.error({ err }, 'trade publish failed'));
    });
  };
  app.get('/v1/trades/:code/confirmations', { preHandler: session }, async (req): Promise<ConfirmationsView> => {
    const row = await tradeFor(req);
    const t = rowToTrade(row);
    const role = roleOf(t, req.auth.accountId);
    if (role === null) throw new ApiError(404, 'not-found');
    // Review trades-list I1: the part's box (a settled trade has closed: See trade history).
    assertMemberMay(req.auth, tradePartAbility(row.closed_at));
    if (t.txHash === null || (t.state !== 'released' && t.state !== 'refunded')) throw new ApiError(409, 'wrong-state');
    let confirmations: number | null = null;
    try {
      confirmations = await lookup(t.txHash);
    } catch (err) {
      // A fixed line: the logger reduces the error to its class and code (never the hash or the node's URL).
      req.log.warn({ err }, 'confirmations lookup failed');
    }
    // A buyer's cancel: the first full count makes the seller's Confirm cancel available (owner 2026-10-29).
    // A member's read records it only while still a live member who may read the trade (Task 18 review round 2, n2).
    await recordReturnConfirmed({ db: req.server.deps.db, clock: req.server.deps.clock, publish }, row, confirmations, (client) =>
      // A read: the band does not limit it (team/limits.ts), the working hours do.
      assertLiveMember(client, req.auth, TRADE_READ, req.server.deps.clock()),
    );
    const out: ConfirmationsView = { confirmations, target: UNLOCK_CONFIRMATIONS };
    if (role === 'buyer' && t.state === 'released' && row.buyer_payout !== null) out.payoutEnd = addressEnd(row.buyer_payout);
    return out;
  });
}

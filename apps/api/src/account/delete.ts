/**
 * Delete my account (Plan 7 Task 18; owner Q7, 2026-10-29: yes; Revision 2026-10-29b: both names
 * burned forever; P7-A12 lead defaults, Revision 2026-10-29c). Irreversible: everything here fails
 * closed, and nothing is written unless all of it is.
 *
 * `GET /v1/account/delete` → `{ refusal }`: what would refuse a delete right now (or null), so the
 * screen can say so before anyone types or confirms anything. Advice only; the delete checks again
 * under its locks.
 *
 * `POST /v1/account/delete { confirmToken }` → 200 `{ deleted: true }`, the session cookie cleared.
 * The account holder's own full session of a trader account only (a team member gets 403
 * `owner-only`, ability 66 `account-delete` is a hard owner-only rule; staff and owner accounts 403
 * `wrong-account-kind`; a backup session 403 `recovery-session`); refused during the account's
 * 24-hour hold (403 `recovery-hold`) and from a session whose login waits (403 `weak-session`: a
 * delete is never staged to apply later). The confirm-it's-you token for `delete-account` (403
 * `confirm-required` / `confirm-invalid`), any login method that may confirm a security change.
 *
 * Refusals (409, CantDoThat), checked under the locks, before the token is spent:
 * - `trade-open`: a trade of the account has not closed (or is disputed);
 * - `appeal-window`: a ruling on one of its trades is inside its 48-hour appeal window;
 * - `dispute-open`: a dispute on one of its trades is not closed (a ruling, an appeal, a payout or a
 *   payment still owed);
 * - `lien`: a lien either side (owed or owed to it) is active or suspended, a fee it owes is unpaid,
 *   a lien recovery on one of its trades is open, or a moderator's freeze is on (lead default, fail
 *   closed: all are debts or orders a dispute left);
 * - `refund-dispute-window`: a refunded trade is inside the buyer's window to dispute the refund
 *   (TIMERS.disputeAfterRefundHours, from the refund; any refunded trade, cancels included);
 * - `team-not-empty`: the account has a team member or an open invite (lead default, fail closed).
 *
 * Lock order (the canonical one, disputes/lienGrace.ts): the account's trades, their disputes, its
 * running totals, the account row, its liens, its chats. A take or a new chat that commits while
 * the delete waits for the account lock is seen by the checks that run after it.
 *
 * What goes, in the same transaction (DELETED below): every login method, session, device, approval
 * and hold, wallets, settings, alert channels and alerts, offers (one a trade or chat still names is
 * taken down and emptied instead: the trade keeps its own copy of the payment details), badge
 * choices, running totals, blocks and notes either way, past-reputation claims, support tickets,
 * the team log. Then both names are burned (account/burned.ts) and the row becomes a tombstone that
 * holds no name, login or key (migration 950's check): "Deleted user", which every reader shows.
 *
 * What stays: reviews by and about the account (reviews never show their author, so only reviews
 * about it show "Deleted user"); its trades, chats, proofs and dispute records until their own
 * auto-delete date (tradePurge.ts adds nothing to a deleted account's totals); liens and owed fees
 * (all ended, by the refusals); moderation records (bans, limits, freezes, the ban list); the
 * activity log. Backups keep deleted data for up to D6 days.
 */
import { randomBytes } from 'node:crypto';
import { DELETED_USER_NAME } from '@x2f/accounts';
import { TIMERS } from '@x2f/trade';
import type { FastifyInstance } from 'fastify';
import { redeemConfirm } from '../auth/confirm.js';
import { BOUND_COOKIE } from '../auth/deviceBound.js';
import { COOKIE_ATTRS } from '../auth/device.js';
import { eraseChatKeyEnvelopes } from '../auth/chatKeys.js';
import { holdInTx, holdRefusal, requireLiveSessionInTx, requireNotHeld, settleOf, weakOf, weakRefusal, withTx } from '../auth/hold.js';
import { realmOf, requireSession } from '../auth/sessions.js';
import type { Queryable } from '../db/pool.js';
import { ApiError } from '../errors.js';
import { burnNames } from './burned.js';

export const DELETE_ACCOUNT_PATH = '/v1/account/delete';

/** The refusals, in the order they are checked. */
export const DELETE_REFUSALS = ['trade-open', 'appeal-window', 'dispute-open', 'lien', 'refund-dispute-window', 'team-not-empty'] as const;
export type DeleteRefusal = (typeof DELETE_REFUSALS)[number];

/** `$1` is the account, `$2` now. SQL: the account is a party to trade `t`. */
const PARTY = '(t.seller_account_id = $1 or t.buyer_account_id = $1)';

const REFUSAL_SQL: Record<DeleteRefusal, string> = {
  'trade-open': `exists (select 1 from trades t where ${PARTY} and (t.closed_at is null or t.state = 'disputed'))`,
  'appeal-window': `exists (select 1 from disputes d join trades t on t.code = d.code where ${PARTY} and d.appeal_ends_at > $2)
    or exists (select 1 from dispute_rulings r join trades t on t.code = r.code where ${PARTY} and r.appeal_until > $2)`,
  'dispute-open': `exists (select 1 from disputes d join trades t on t.code = d.code where ${PARTY} and d.status <> 'closed')`,
  lien: `exists (select 1 from liens l where (l.debtor_account_id = $1 or l.creditor_account_id = $1) and l.status in ('active', 'suspended'))
    or exists (select 1 from fees_owed f where f.account_id = $1 and f.settled_at is null)
    or exists (select 1 from lien_recovery_holds h join trades t on t.code = h.trade_code where ${PARTY} and h.status = 'open')
    or exists (select 1 from trading_holds th where th.account_id = $1 and th.lifted_at is null)`,
  'refund-dispute-window': `exists (select 1 from trades t where ${PARTY} and t.state = 'refunded'
    and (t.closed_at is null or t.closed_at + make_interval(hours => $3::int) >= $2))`,
  'team-not-empty': `exists (select 1 from team_members m where m.account_id = $1 and m.removed_at is null)`,
};

/** The first refusal that holds for `accountId` at `now`, or null. Exact only under the delete's locks. */
export async function deleteRefusal(q: Queryable, accountId: string, now: Date): Promise<DeleteRefusal | null> {
  const { rows } = await q.query<Record<DeleteRefusal, boolean>>(
    `select ${DELETE_REFUSALS.map((r) => `(${REFUSAL_SQL[r]}) as "${r}"`).join(', ')}`,
    [accountId, now, TIMERS.disputeAfterRefundHours],
  );
  const row = rows[0]!;
  // Fail closed: anything but an explicit false refuses.
  return DELETE_REFUSALS.find((r) => row[r] !== false) ?? null;
}

/**
 * The tables emptied of the account's rows, in this order, each by its account column(s). Constant
 * names only, never input. test/deleteAccount.test.ts holds this list to the live schema: every
 * table with a foreign key to accounts is here, in KEPT_TABLES, or handled by name below.
 */
export const DELETED: readonly (readonly [table: string, columns: readonly string[]])[] = [
  // Login methods and everything that proves or holds a login.
  ['passwords', ['account_id']],
  ['totp', ['account_id']],
  ['recovery_codes', ['account_id']],
  ['recovery_code_reveals', ['account_id']],
  ['pgp_keys', ['account_id']],
  ['webauthn_credentials', ['account_id']],
  ['key_taps', ['account_id']],
  ['challenges', ['account_id']],
  ['login_approvals', ['account_id']],
  ['trusted_devices', ['account_id']],
  ['account_holds', ['account_id']],
  ['hold_changes', ['account_id']],
  ['closed_account_keys', ['account_id']],
  // Alert channels and alerts (the Jabber contact last of the channels: deleting it queues one
  // notice to the address that was getting them, so a thief cannot delete the account quietly).
  ['push_subscriptions', ['account_id']],
  ['alerts', ['account_id']],
  ['jabber_contacts', ['account_id']],
  // Sessions, with their confirm tokens (the rest of a session's rows go by cascade).
  ['confirm_tokens', ['account_id']],
  ['sessions', ['account_id']],
  ['chat_key_envelopes', ['account_id']],
  // Wallets and settings.
  ['wallets', ['account_id']],
  ['nudge_settings', ['account_id']],
  ['badge_prefs', ['account_id']],
  ['held_trades', ['account_id']],
  // Social rows either way.
  ['nudges', ['from_id', 'to_id']],
  ['account_blocks', ['account_id', 'blocked_id']],
  ['trader_notes', ['account_id', 'about_account_id']],
  // Reputation the account brought or built: past-reputation claims and the running totals.
  ['past_reputation', ['account_id']],
  ['account_action_minutes', ['account_id']],
  ['account_traded_totals', ['account_id']],
  // Support tickets (their messages go by cascade).
  ['tickets', ['account_id']],
  // The team: only removed members are left (an open one refuses), then the team log (950).
  ['team_members', ['account_id']],
  ['team_audit', ['account_id']],
];

/**
 * Tables with a foreign key to accounts whose rows of a deleted account stay, and why (the test
 * holds DELETED, this list and the special cases to the live schema).
 */
export const KEPT_TABLES: Readonly<Record<string, string>> = {
  trades: 'the trade record stays until its own auto-delete date (owner 2026-10-29b)',
  chats: "the trade's chat goes with the chat purge, on its own date",
  reviews: 'reviews by and about the account stay (owner Q7, P7-A12)',
  liens: 'every lien of the account has ended (the `lien` refusal); the record stays',
  fees_owed: 'every fee the account owed is paid (the `lien` refusal); the record stays',
  trading_holds: 'a moderation record (every freeze is lifted: the `lien` refusal)',
  account_bans: 'a moderation record',
  account_limits: 'a moderation record',
  limit_recommendations: 'a moderation record',
  account_locks: 'a moderation record of a compromised report',
  banned_identifiers: 'the ban list (keyed tags only)',
  // Columns that name an account as a staff actor: a trader account is never one.
  lien_rate_requests: 'staff actors only',
  review_disputes: 'staff actors only',
  training_cases: 'staff actors only',
  ticket_messages: 'staff actors only (the ticket and its messages go with `tickets`)',
  staff_invites: 'staff accounts only',
  staff_members: 'staff accounts only',
  staff_pay_items: 'staff accounts only',
  staff_payout_addresses: 'staff accounts only',
  staff_payouts: 'staff accounts only',
  staff_shifts: 'staff accounts only',
  // Handled by name in deleteAccountInTx.
  offers: 'deleted, or taken down and emptied while a trade or chat names it',
  feedback_form: 'anonymous feedback: the account id is cleared',
  name_keys: "the accounts trigger keeps it in step with the tombstone's names",
};

/**
 * The delete, inside the caller's transaction, after the locks and every check. Exported for the
 * tests; the route is the only caller.
 */
export async function deleteAccountInTx(db: Queryable, config: Parameters<typeof burnNames>[1], accountId: string, now: Date): Promise<void> {
  await eraseChatKeyEnvelopes(db, accountId);
  for (const [table, columns] of DELETED) {
    // Table and column names are the constants above, never input.
    await db.query(`delete from ${table} where ${columns.map((c) => `${c} = $1`).join(' or ')}`, [accountId]);
  }
  // Offers: an offer no trade and no chat names goes; one still named is taken down and emptied
  // (offers/routes.ts's removal: no payment details at rest; a trade keeps its own locked copy).
  const NAMED = `(exists (select 1 from trades t where t.offer_id = o.id) or exists (select 1 from chats c where c.offer_id = o.id))`;
  await db.query(`delete from offers o where o.account_id = $1 and not ${NAMED}`, [accountId]);
  const { rows: kept } = await db.query<{ id: string }>(
    `update offers o set status = 'removed', terms = '', gift_card_terms = null, updated_at = $2, paused_by_away = false
      where o.account_id = $1 returning o.id`,
    [accountId, now],
  );
  const ids = kept.map((r) => r.id);
  if (ids.length > 0) {
    await db.query(`update offer_methods set instructions = '' where offer_id = any($1::uuid[]) and instructions <> ''`, [ids]);
    await db.query(`update offer_method_currencies set instructions = null where offer_id = any($1::uuid[]) and instructions is not null`, [ids]);
  }
  await db.query('update feedback_form set account_id = null where account_id = $1', [accountId]);
  // Both names, burned forever, before they leave the row.
  await burnNames(db, config, accountId);
  const { rowCount } = await db.query(
    `update accounts set
       display_name = $2, display_key = 'deleted:' || id::text,
       login_tag = null, login_tag_key_id = null, login_name = null, login_key = null, legacy_login_name = false,
       webauthn_user_id = $3, had_wallet = false, terms_signature = null,
       disabled_at = coalesce(disabled_at, $4), closed_at = $4, closed_reason = 'deleted',
       one_device = false, account_type = 'trader', vendor_since = null, last_login_at = null, show_traded_total = false,
       idle_reminder_minutes = null, away_since = null, second_method_owed = false
     where id = $1 and kind = 'trader' and closed_reason is distinct from 'deleted'`,
    [accountId, DELETED_USER_NAME, randomBytes(32), now],
  );
  if (rowCount !== 1) throw new Error('delete account: account row not changed');
}

/** `GET /v1/account/delete` and `POST /v1/account/delete`. */
export function deleteAccountRoutes(app: FastifyInstance): void {
  const session = requireSession({ kinds: ['trader'] });

  app.get(DELETE_ACCOUNT_PATH, { preHandler: session }, async (req) => {
    const deps = req.server.deps;
    return { refusal: await deleteRefusal(deps.db, req.auth.accountId, deps.clock()) };
  });

  app.post(DELETE_ACCOUNT_PATH, { preHandler: [session, requireNotHeld] }, async (req, reply) => {
    const deps = req.server.deps;
    const body = req.body;
    const raw = body !== null && typeof body === 'object' && !Array.isArray(body) ? (body as { confirmToken?: unknown }).confirmToken : undefined;
    const token = raw === undefined ? undefined : typeof raw === 'string' ? raw : '';
    const accountId = req.auth.accountId;
    const now = deps.clock();
    await withTx(deps.db, async (c) => {
      // Lock order: trades, disputes, totals, the account, liens, chats.
      await c.query('select 1 from trades t where (t.seller_account_id = $1 or t.buyer_account_id = $1) order by t.code for update', [accountId]);
      await c.query(
        `select 1 from disputes d where d.code in (select t.code from trades t where t.seller_account_id = $1 or t.buyer_account_id = $1)
          order by d.code, d.seq for update`,
        [accountId],
      );
      await c.query('select 1 from account_traded_totals where account_id = $1 for update', [accountId]);
      await c.query('select 1 from accounts where id = $1 for update', [accountId]);
      await c.query('select 1 from liens where debtor_account_id = $1 or creditor_account_id = $1 order by id for update', [accountId]);
      await c.query('select 1 from chats where buyer_account_id = $1 or seller_account_id = $1 order by code for update', [accountId]);
      // The session, the hold and a waiting login, under the account lock (never staged).
      const live = await requireLiveSessionInTx(c, req.auth, now);
      if (live.kind !== 'trader') throw new ApiError(403, 'wrong-account-kind');
      const hold = await holdInTx(c, settleOf(req), accountId, now);
      if (hold !== null) throw holdRefusal(hold.holdUntil);
      if (weakOf(live, now)) throw weakRefusal();
      const refusal = await deleteRefusal(c, accountId, now);
      if (refusal !== null) throw new ApiError(409, refusal);
      // Only now is the token spent (a refusal above rolls back and spends nothing).
      await redeemConfirm({ db: c, clock: deps.clock }, req, { kind: 'delete-account' }, token);
      await deleteAccountInTx(c, deps.config, accountId, now);
    });
    // Every live stream of the account ends; the cookies go.
    req.server.events.closeAccount(accountId);
    void reply.clearCookie(realmOf(req).cookie, COOKIE_ATTRS);
    void reply.clearCookie(BOUND_COOKIE, COOKIE_ATTRS);
    return { deleted: true as const };
  });
}

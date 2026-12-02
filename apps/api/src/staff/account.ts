import type { FastifyInstance, FastifyRequest } from 'fastify';
import { lockAccount, withTx } from '../auth/liveSession.js';
import { applyRemoval, listMethods } from '../auth/methods.js';
import { pgpAddKeyRoutesAt } from '../auth/pgp.js';
import { ApiError } from '../errors.js';
import { pushRoutesAt } from '../push/routes.js';
import { requireStaff } from './guard.js';
import { consumeKeyTap, consumeSecondOwnerTap } from './keyTap.js';
import { attestedKeyCount, body, idParam, log, tapIdOf } from './members.js';

// Lead re-review 6 Nov, items 1 and 2: staff and the owner are refused on the trader site (owner
// Q19, Q13), so their own account work moves here (perm `self`, every role, own account only):
//
// - `GET /staff/v1/account/methods` → the account's login methods (as the trader route).
// - `POST /staff/v1/account/pgp/start { publicKey }` → a challenge to the new key, with the key's
//   `fingerprint` (lower-case hex: what the tap below binds);
//   `POST /staff/v1/account/pgp/finish { challengeId, code, tapId }` → `{ fingerprint }`: the code
//   proves the key, a tap `add-pgp-key` (bound to the fingerprint) by one of the person's security
//   keys or (staff, owner Jess 2 Dec 2026) passkeys confirms it, the key is stored and `staff.method-added` logged, in one transaction. The
//   owner sends `secondTapId` too: a tap for the same intent by his other key (owner G4; 409
//   `both-owner-keys-required` without it or from the same key).
// - `DELETE /staff/v1/account/methods/:type/:id { tapId, secondTapId? }` (pgp, security-key,
//   passkey) → 204: a tap `remove-method` confirms (the owner: both owner keys, owner G4); the
//   account's login rule must still hold afterwards (409 `last-login-method`: for staff, two usable
//   credentials of any kinds), the owner keeps two security keys (409 `owner-needs-two-keys`), and
//   a staff member keeps their last key the moderation gate pins (409 `last-ruling-key`: one with a
//   `staff_key_registrations` row, from an invite or reset link); every other session ends (as on the trader
//   site) and `staff.method-removed` is logged.
// - `GET /staff/v1/account/sessions` and `DELETE /staff/v1/account/sessions/:id` → the account's
//   live sessions (both sites) and ending one (no tap: it only takes power away).
// - `GET /staff/v1/account/alerts` and `POST /staff/v1/account/alerts/:id/seen`.
// - `GET|POST|DELETE /staff/v1/account/push`: Web Push on the staff site (the owner's price-health
//   alerts, a new staff login); the owner's subscriptions belong to the account, a staff member's
//   to the session.

const REMOVABLE = ['pgp', 'security-key', 'passkey'] as const;
type Removable = (typeof REMOVABLE)[number];

export function staffAccountRoutes(app: FastifyInstance): void {
  const opts = { config: { perm: 'self' as const }, preHandler: requireStaff('self') };

  app.get('/staff/v1/account/methods', opts, async (req) => listMethods(req.server.deps.db, req.staff.accountId));

  pgpAddKeyRoutesAt(app, '/staff/v1/account/pgp', {
    config: opts.config,
    preHandler: [...opts.preHandler],
    // The staff site's My security page signs the tap for this fingerprint (and shows it first).
    startNamesFingerprint: true,
    async inTx(c, req, fingerprint) {
      const intent = { kind: 'add-pgp-key' as const, fingerprint: fingerprint.toLowerCase() };
      const now = req.server.deps.clock();
      const first = await consumeKeyTap(c, tapIdOf(body(req)), req.staff.accountId, intent, now, { sessionId: req.auth.sessionId });
      // Owner G4 (review P-I1): the owner's PGP key is one of his login keys, so adding one is tapped
      // by both owner security keys (else one stolen key plus a live session could take the account).
      if (req.staff.role === 'owner') await consumeSecondOwnerTap(c, body(req).secondTapId, first, intent, now, { sessionId: req.auth.sessionId });
      await log(c as Parameters<typeof log>[0], req, 'staff.method-added', { method: 'pgp' });
    },
  });

  app.delete('/staff/v1/account/methods/:type/:id', opts, async (req, reply) => {
    const { type } = req.params as { type: string };
    if (!(REMOVABLE as readonly string[]).includes(type)) throw new ApiError(404, 'not-found');
    const methodType = type as Removable;
    const id = idParam(req);
    const tapId = tapIdOf(body(req));
    const { db, config, clock } = req.server.deps;
    const me = req.staff.accountId;
    const now = clock();
    await withTx(db, async (c) => {
      await lockAccount(c, me);
      const intent = { kind: 'remove-method' as const, methodType, methodId: id };
      const first = await consumeKeyTap(c, tapId, me, intent, now, { sessionId: req.auth.sessionId });
      if (methodType === 'security-key') {
        const { rows } = await c.query("select 1 from webauthn_credentials where id = $1 and account_id = $2 and kind = 'security-key' and attested", [id, me]);
        const keys = rows.length > 0 ? await attestedKeyCount(c, me) : Infinity;
        if (req.staff.role === 'owner' && keys <= 2) throw new ApiError(409, 'owner-needs-two-keys');
        // Lead call 2 Dec 2026 (owner Jess's staff pairs): staff taps take a passkey too, so a
        // moderator's last security key may go (lead review 7 Nov I-2's "security-key-required" is retired).
      }
      // Owner G4 (review P-I1): removing any of the owner's login methods (a security key or a PGP
      // key) is tapped by both owner keys.
      if (req.staff.role === 'owner') {
        await consumeSecondOwnerTap(c, body(req).secondTapId, first, intent, now, { sessionId: req.auth.sessionId });
      }
      // Lead call, 2 Dec 2026 (round 3): the moderation gate trusts only keys registered through an
      // owner-tapped invite or reset link (a `staff_key_registrations` row), and nothing else can add
      // one, so the last such key stays (409 `last-ruling-key`; a security reset brings new ones).
      if (methodType !== 'pgp') {
        const { rows } = await c.query<{ pinned: boolean; others: number }>(
          `select exists (select 1 from webauthn_credentials w join staff_key_registrations r on r.credential_id = w.credential_id
                           where w.id = $1 and w.account_id = $2) as pinned,
                  (select count(*)::int from webauthn_credentials w join staff_key_registrations r on r.credential_id = w.credential_id
                    where w.account_id = $2 and w.id <> $1) as others`,
          [id, me],
        );
        if (rows[0]!.pinned && rows[0]!.others === 0) throw new ApiError(409, 'last-ruling-key');
      }
      // Owner Jess, 2 Dec 2026 (lead call, replacing D-070's PGP key + passkey for moderators): any
      // staff member keeps two usable credentials of any kinds, which is `applyRemoval`'s login rule
      // (409 `last-login-method`); no kind is required.
      await applyRemoval(c, config, me, methodType, id, req.auth.sessionId, now);
      // Keep staff_members.has_security_key true to what is stored (202's column).
      await c.query('update staff_members set has_security_key = $2 where account_id = $1', [me, (await attestedKeyCount(c, me)) > 0]);
      await log(c, req, 'staff.method-removed', { method: methodType });
    });
    // The other sessions' streams end once the revocations have committed.
    req.server.events.closeAccount(me);
    return reply.code(204).send();
  });

  app.get('/staff/v1/account/sessions', opts, async (req) => {
    const { db, clock } = req.server.deps;
    const { rows } = await db.query<{ id: string; device_label: string; app: string; created_at: Date; last_seen_at: Date }>(
      `select id, device_label, app, created_at, last_seen_at from sessions
        where account_id = $1 and revoked_at is null and expires_at > $2
        order by last_seen_at desc, created_at desc, id`,
      [req.staff.accountId, clock()],
    );
    return rows.map((s) => ({
      id: s.id,
      deviceLabel: s.device_label,
      site: s.app,
      createdAt: s.created_at.toISOString(),
      lastSeenAt: s.last_seen_at.toISOString(),
      current: s.id === req.auth.sessionId,
    }));
  });

  app.delete('/staff/v1/account/sessions/:id', opts, async (req, reply) => {
    const id = idParam(req);
    const { db, clock } = req.server.deps;
    const ended = await withTx(db, async (c) => {
      const { rows } = await c.query('select 1 from sessions where id = $1 and account_id = $2', [id, req.staff.accountId]);
      if (rows.length === 0) throw new ApiError(404, 'not-found');
      const r = await c.query('update sessions set revoked_at = $2 where id = $1 and revoked_at is null', [id, clock()]);
      if ((r.rowCount ?? 0) > 0) await log(c, req, 'staff.session-ended', {});
      return (r.rowCount ?? 0) > 0;
    });
    if (ended) req.server.events.closeSession(req.staff.accountId, id);
    return reply.code(204).send();
  });

  app.get('/staff/v1/account/alerts', opts, async (req) => {
    const { rows } = await req.server.deps.db.query<{ id: string; kind: string; detail: unknown; created_at: Date; seen_at: Date | null }>(
      'select id, kind, detail, created_at, seen_at from alerts where account_id = $1 order by created_at desc, id desc limit 50',
      [req.staff.accountId],
    );
    return rows.map((a) => ({ id: a.id, kind: a.kind, detail: a.detail, createdAt: a.created_at.toISOString(), seenAt: a.seen_at?.toISOString() ?? null }));
  });

  app.post('/staff/v1/account/alerts/:id/seen', opts, async (req: FastifyRequest, reply) => {
    const id = idParam(req);
    const { db, clock } = req.server.deps;
    await withTx(db, async (c) => {
      const r = await c.query<{ kind: string }>(
        'update alerts set seen_at = coalesce(seen_at, $3) where id = $1 and account_id = $2 and seen_at is null returning kind',
        [id, req.staff.accountId, clock()],
      );
      const hidden = r.rows[0];
      if (!hidden) {
        const { rows } = await c.query('select 1 from alerts where id = $1 and account_id = $2', [id, req.staff.accountId]);
        if (rows.length === 0) throw new ApiError(404, 'not-found');
        return;
      }
      // Lead review 7 Nov M1: hiding an alert is logged, so a stolen session can't silence one unseen
      // (owner-alerts review OA2: with its kind).
      await log(c, req, 'staff.alert-seen', { kind: hidden.kind });
    });
    return reply.code(204).send();
  });

  pushRoutesAt(app, '/staff/v1/account/push', opts, {
    // Lead review 7 Nov M1: on the staff site a bare DELETE drops only this session's subscriptions
    // (the owner's other devices keep theirs), and every unsubscribe is logged.
    sessionOnlyDelete: true,
    onDelete: (c, req) => log(c, req, 'staff.push-removed', {}),
  });
}

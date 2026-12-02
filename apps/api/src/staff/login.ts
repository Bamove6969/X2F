import { navFor, windowEndsAt, type StaffRole } from '@x2f/staff';
import type { FastifyInstance } from 'fastify';
import { pgpLoginRoutes } from '../auth/pgp.js';
import { logoutRoute, sessionPolicy } from '../auth/sessions.js';
import { securityKeyLoginRoutes } from '../auth/webauthn.js';
import type { Queryable } from '../db/pool.js';
import { ApiError } from '../errors.js';
import { loadStaff, requireStaff, withinHours } from './guard.js';
import { isTrusted } from '../auth/device.js';
import { usablePgpIds } from '../auth/methods.js';
import type { OneFactorRule } from '../auth/login.js';
import type { Deps } from '../app.js';

export const PUBLIC_LOGIN = { perm: 'public-login' } as const;

/**
 * Plan 4 Task 4's `afterAuthenticate` for every staff login step. It runs only after the key or the
 * PGP code has verified, so a bad credential still gets Plan 2's refusal and nothing here can be
 * used to learn someone's hours. A staff account with no staff row, or one switched off: 403
 * `account-disabled`; outside the login hours (the owner has none): 403 `outside-login-hours`.
 */
export function staffLoginCheck(deps: { db: Queryable; clock: () => Date }): (accountId: string) => Promise<void> {
  return async (accountId) => {
    const s = await loadStaff(deps.db, accountId);
    if (s === null || s.switchedOff) throw new ApiError(403, 'account-disabled');
    if (!withinHours(s, deps.clock())) throw new ApiError(403, 'outside-login-hours');
  };
}

/**
 * Owner Jess, 2 Dec 2026 (lead call on the staff pairs, replacing D-070's "a PGP key and a passkey"):
 * what any staff member must hold, whatever the role: at least two usable credentials from PGP keys
 * (usable now: `usablePgpIds`), attested security keys and passkeys, no kind required. Any two of
 * them are a login pair (`pairAllowed`), so this is exactly "can log in".
 */
export async function holdsLoginPair(deps: Pick<Deps, 'db' | 'config'>, q: Queryable, accountId: string, now: Date): Promise<boolean> {
  return (await usableCredentials(deps, q, accountId, now)).total >= 2;
}

/** The account's usable login credentials by kind (PGP keys usable now, attested security keys, passkeys). */
export async function usableCredentials(
  deps: Pick<Deps, 'config'>,
  q: Queryable,
  accountId: string,
  now: Date,
): Promise<{ pgp: number; keys: number; passkeys: number; total: number }> {
  const { rows } = await q.query<{ keys: number; passkeys: number }>(
    `select (select count(*)::int from webauthn_credentials where account_id = $1 and kind = 'security-key' and attested) as keys,
            (select count(*)::int from webauthn_credentials where account_id = $1 and kind = 'passkey') as passkeys`,
    [accountId],
  );
  const pgp = (await usablePgpIds(q, deps.config, accountId, now)).size;
  const { keys, passkeys } = rows[0]!;
  return { pgp, keys, passkeys, total: pgp + keys + passkeys };
}

/**
 * All three of owner G3 (an attested security key, a PGP key and a passkey). Only the known-device
 * rule below reads it (a privilege, not a requirement: since owner Jess, 2 Dec 2026 no staff member
 * must hold any particular kind, `holdsLoginPair`); a moderator without all three always logs in
 * with two credentials.
 */
export async function holdsAllThree(db: Queryable, accountId: string): Promise<boolean> {
  const { rows } = await db.query<{ keys: number; passkeys: number; pgp: number }>(
    `select (select count(*)::int from webauthn_credentials where account_id = $1 and kind = 'security-key' and attested) as keys,
            (select count(*)::int from webauthn_credentials where account_id = $1 and kind = 'passkey') as passkeys,
            (select count(*)::int from pgp_keys where account_id = $1) as pgp`,
    [accountId],
  );
  const r = rows[0]!;
  return r.keys > 0 && r.passkeys > 0 && r.pgp > 0;
}

/** Roles owner G3 speaks of: moderators and senior moderators. */
export const THREE_METHOD_ROLES: readonly StaffRole[] = ['mod', 'senior'];

/**
 * Owner G3 (7 Nov): a moderator logs in with two methods on a new device (since owner Jess,
 * 2 Dec 2026, any two of their PGP keys, security keys and passkeys, two of one kind included:
 * `pairAllowed`) and with one on a device they have logged in on before (`trusted_devices`, the last 90 days). Only for
 * moderators and senior moderators who hold all three; the owner and helpers always use two.
 * Lead call, 2 Dec 2026 (round 3): that one factor is a PGP key or an attested security key only;
 * a passkey first factor (it may be synced off the device, and carries no hardware attestation)
 * always needs a second factor.
 */
export function knownDeviceRule(deps: Pick<Deps, 'db' | 'clock'>): OneFactorRule {
  return async (accountId, device, factor) => {
    if (!(factor.method === 'pgp' || (factor.method === 'security-key' && factor.attested))) return false;
    const s = await loadStaff(deps.db, accountId);
    if (s === null || !THREE_METHOD_ROLES.includes(s.role)) return false;
    if (!(await holdsAllThree(deps.db, accountId))) return false;
    return isTrusted(deps, accountId, device);
  };
}

/**
 * The staff login, logout and `me` routes:
 * - `POST /staff/v1/login/security-key/{start,finish}` and `POST /staff/v1/login/pgp/{start,finish}`
 *   (Plan 2's plugins, kinds staff and owner, two factors but for owner G3's known device); a staff
 *   passkey may be the first factor by `start {}` (discoverable, owner Jess 2 Dec 2026: two
 *   passkeys are a staff pair); a security key whose AAGUID is no
 *   longer on the current allowlist is not offered and is refused (`recheckAllowlist`, Plan 4 M1);
 * - `POST /staff/v1/logout` (never 401, clears the staff cookie);
 * - `GET /staff/v1/me` → `{ tradeTag, role, nav, grants, sessionEndsAt }`, where `sessionEndsAt` is the
 *   earliest of the idle limit, the absolute limit and the end of the login window.
 */
export async function staffLoginRoutes(app: FastifyInstance): Promise<void> {
  const afterAuthenticate = staffLoginCheck(app.deps);
  const oneFactorOnKnownDevice = knownDeviceRule(app.deps);
  const kinds = ['staff', 'owner'] as const;
  await app.register(securityKeyLoginRoutes, {
    prefix: '/staff/v1/login/security-key', kinds: [...kinds], realm: 'staff', afterAuthenticate, oneFactorOnKnownDevice, routeConfig: PUBLIC_LOGIN, recheckAllowlist: true,
    staffPasskeyFirst: true,
  });
  await app.register(async (sub) => pgpLoginRoutes(sub, { kinds: [...kinds], afterAuthenticate, oneFactorOnKnownDevice, routeConfig: PUBLIC_LOGIN }), {
    prefix: '/staff/v1/login/pgp',
  });
  logoutRoute(app, '/staff/v1/logout', PUBLIC_LOGIN);

  app.get('/staff/v1/me', { config: { perm: 'self' }, preHandler: requireStaff('self') }, async (req) => {
    const now = req.server.deps.clock();
    const { rows } = await req.server.deps.db.query<{ created_at: Date }>('select created_at from sessions where id = $1', [req.auth.sessionId]);
    const policy = sessionPolicy(req.auth.kind, req.auth.level);
    // Only a full trader session has no fixed policy; a staff or owner session always has one.
    if (policy === null) throw new ApiError(401, 'not-authenticated');
    // This request touched the session, so the idle limit runs from now.
    const ends = [now.getTime() + policy.idleMs, rows[0]!.created_at.getTime() + policy.absoluteMs];
    const windowEnd = req.staff.role === 'owner' ? null : windowEndsAt(req.staff.hours, now);
    if (windowEnd !== null) ends.push(windowEnd.getTime());
    return {
      tradeTag: req.staff.tradeTag,
      role: req.staff.role,
      nav: navFor(req.staff.role, req.staff.grants),
      // Owner 26 Nov 2026: the per-person boxes, so the pages show only what the API allows (ban, lift).
      grants: req.staff.grants,
      sessionEndsAt: new Date(Math.min(...ends)).toISOString(),
    };
  });
}

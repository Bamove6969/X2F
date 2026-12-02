// Route-guard audit across every Fastify instance in apps/api:
//   1. Trader API (`buildApi`): every registered route either runs behind `requireSession`
//      (trader auth / own-data / owner / member) or is listed in `TRADER_PUBLIC_ALLOWLIST`
//      with a one-line reason.
//   2. Staff API (`buildStaffApi`): every registered route declares a valid `config.perm`,
//      runs `requireStaff(perm)` (which includes `requireSession` + role/ability check), or
//      is listed in `STAFF_PUBLIC_ALLOWLIST` with a one-line reason.
//   3. Internal listener (`buildInternalListener`): zero public routes; every registered
//      route rejects unsigned and badly-signed requests with 401 (Ed25519 service key).
//
// Also proves that registering an unguarded route (or leaving a stale allowlist entry) fails
// the audit on every instance.
import { can, GRANTABLE_PERMS, PERMS, type Perm } from '@x2f/staff';
import Fastify, { type FastifyInstance, type RouteOptions } from 'fastify';
import sodium from 'libsodium-wrappers';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PUBLIC_ROUTES, runsInside } from '../src/auth/frontDoor.js';
import { memberAccessOf, runsWithSession } from '../src/auth/sessions.js';
import { buildInternalListener } from '../src/internal/routes.js';
import { guardedPerm, isStaffRoutePerm, PUBLIC_PERMS } from '../src/staff/guard.js';
import { INTERNAL_AT_HEADER, INTERNAL_SIG_HEADER } from '@x2f/trade';
import { staffApps } from './helpers/staffApp.js';

// Capture every route registered on every Fastify instance via Fastify's own `onRoute` hook.
const routesByApp = vi.hoisted(() => new WeakMap<FastifyInstance, RouteOptions[]>());
vi.mock('fastify', async (importOriginal) => {
  const m = await importOriginal<typeof import('fastify')>();
  const make = m.default as unknown as (...a: unknown[]) => FastifyInstance;
  const wrapped = Object.assign((...a: unknown[]) => {
    const app = make(...a);
    const list: RouteOptions[] = [];
    routesByApp.set(app, list);
    app.addHook('onRoute', (r) => {
      list.push(r);
    });
    return app;
  }, m.default);
  return { ...m, default: wrapped, fastify: wrapped };
});

/** Explicit public allowlist for the Trader API (`buildApi`), one-line reason per entry. */
const TRADER_PUBLIC_ALLOWLIST: Readonly<Record<string, string>> = {
  'GET /healthz': 'Liveness probe returning { ok: true } only.',
  'GET /v1/site': 'Outside the door returns only maintenance flag; banner/stop require a session.',
  'POST /v1/logout': 'Revokes whatever session the cookie names; returns no account data.',
  'GET /v1/terms': 'Terms and Privacy text read before agreeing at sign-up.',
  'GET /v1/pgp/signing-key': 'X2F public PGP signing key used to verify sign-up and login challenges.',
  'GET /.well-known/x2f-signing-key.asc': 'Same X2F public PGP signing key as a downloadable armor file.',
  'POST /v1/register/name-check': 'Rate-limited login-name availability check during sign-up.',
  'POST /v1/register/pgp/start': 'Starts PGP account registration before any session exists.',
  'POST /v1/register/pgp/finish': 'Completes PGP account registration and issues the first session.',
  'POST /v1/register/webauthn/start': 'Starts WebAuthn account registration before any session exists.',
  'POST /v1/register/webauthn/finish': 'Completes WebAuthn account registration and issues the first session.',
  'POST /v1/tickets/compromised': 'No-login compromised-account lockout (D-059); uniform response for all names.',
  'POST /v1/login/pgp/start': 'Starts PGP login challenge before any session exists.',
  'POST /v1/login/pgp/finish': 'Verifies PGP login challenge and issues a session.',
  'POST /v1/login/webauthn/start': 'Starts WebAuthn login challenge before any session exists.',
  'POST /v1/login/webauthn/finish': 'Verifies WebAuthn assertion and issues a session.',
  'POST /v1/login/totp': 'Completes trader TOTP login before any session exists.',
  'POST /v1/login/backup': 'Account recovery login via backup recovery code.',
  'POST /v1/login/approval/:id/poll': 'New-device login approval poll gated by secret approval id.',
  'POST /v1/login/approval/:id/cancel': 'Cancels a pending new-device login approval.',
  'POST /v1/team/invite': 'Opens a team invite by its secret code during member sign-up.',
  'POST /v1/team/join/start': 'Starts team member sign-up gated by the secret invite code.',
  'POST /v1/team/join/finish': 'Completes team member first-method sign-up gated by the invite code.',
  'POST /v1/team/join/second/webauthn/start': 'Starts team member second WebAuthn method during invite join.',
  'POST /v1/team/join/second/webauthn/finish': 'Completes team member second WebAuthn method during invite join.',
  'POST /v1/team/join/second/pgp/start': 'Starts team member second PGP method during invite join.',
  'POST /v1/team/join/second/pgp/finish': 'Completes team member second PGP method during invite join.',
};

/** Explicit public allowlist for the Staff API (`buildStaffApi`), one-line reason per entry. */
const STAFF_PUBLIC_ALLOWLIST: Readonly<Record<string, string>> = {
  'GET /healthz': 'Liveness probe returning { ok: true } only.',
  'POST /staff/v1/login/security-key/start': 'Starts staff security-key login before any staff session exists.',
  'POST /staff/v1/login/security-key/finish': 'Verifies staff security-key login and issues a staff session.',
  'POST /staff/v1/login/pgp/start': 'Starts staff PGP login challenge before any staff session exists.',
  'POST /staff/v1/login/pgp/finish': 'Verifies staff PGP login and issues a staff session.',
  'POST /staff/v1/logout': 'Revokes whatever staff session the cookie names; returns no data.',
  'GET /staff/v1/terms': 'Staff Terms text read before accepting a staff invite.',
  'GET /staff/v1/invites/accept/:token': 'Inspects a staff invite by its secret token before account creation.',
  'POST /staff/v1/invites/accept/:token/account': 'Creates the invited staff account gated by the secret invite token.',
  'POST /staff/v1/invites/accept/:token/key/start': 'Starts security-key enrollment during staff invite acceptance.',
  'POST /staff/v1/invites/accept/:token/key/finish': 'Completes security-key enrollment during staff invite acceptance.',
  'POST /staff/v1/invites/accept/:token/pgp/start': 'Starts PGP enrollment during staff invite acceptance.',
  'POST /staff/v1/invites/accept/:token/pgp/finish': 'Completes PGP enrollment during staff invite acceptance.',
  'POST /staff/v1/invites/accept/:token/finish': 'Finalizes staff invite acceptance and locks the invite.',
  'POST /staff/v1/setup/code': 'Validates one-time owner first-run setup code (404 once setup is locked).',
  'POST /staff/v1/setup/account': 'Creates the initial owner account during first-run setup (locked after).',
  'POST /staff/v1/setup/key/start': 'Starts owner security-key enrollment during first-run setup.',
  'POST /staff/v1/setup/key/finish': 'Completes owner security-key enrollment during first-run setup.',
  'POST /staff/v1/setup/pgp/start': 'Starts owner PGP enrollment during first-run setup.',
  'POST /staff/v1/setup/pgp/finish': 'Completes owner PGP enrollment during first-run setup.',
  'POST /staff/v1/setup/finish': 'Finalizes owner first-run setup and permanently locks setup routes.',
};

interface AuditResult {
  total: number;
  counts: Record<string, number>;
  failures: string[];
}

function methodsOf(r: RouteOptions): string[] {
  return [r.method].flat();
}

function preHandlersOf(r: RouteOptions): unknown[] {
  if (r.preHandler === undefined) return [];
  return Array.isArray(r.preHandler) ? r.preHandler : [r.preHandler];
}

/** Audit every route registered on a Trader API Fastify instance. */
function auditTraderRoutes(routes: readonly RouteOptions[], allowlist: Readonly<Record<string, string>>): AuditResult {
  const failures: string[] = [];
  const counts = { traderInside: 0, traderOwnerOnly: 0, traderMemberAllowed: 0, publicAllowlisted: 0 };
  const seenPublic = new Set<string>();
  const getPreHandlers = new Map<string, unknown[]>();
  const headRoutes: RouteOptions[] = [];

  for (const r of routes) {
    for (const m of methodsOf(r)) {
      if (m === 'HEAD') {
        headRoutes.push(r);
        continue;
      }
      const key = `${m} ${r.url}`;
      if (m === 'GET') getPreHandlers.set(r.url, preHandlersOf(r));

      if (runsWithSession(r.preHandler)) {
        if (runsInside(r.preHandler)) {
          counts.traderInside++;
        } else {
          const hasMember = preHandlersOf(r).some((h) => memberAccessOf(h) !== undefined);
          if (hasMember) counts.traderMemberAllowed++;
          else counts.traderOwnerOnly++;
        }
        if (Object.hasOwn(allowlist, key)) {
          failures.push(`guarded trader route is also in public allowlist: ${key}`);
        }
      } else if (Object.hasOwn(allowlist, key)) {
        const reason = allowlist[key]!.trim();
        if (reason.length < 6) failures.push(`public allowlist entry lacks a reason: ${key}`);
        seenPublic.add(key);
        counts.publicAllowlisted++;
      } else {
        failures.push(`UNGUARDED trader route not in public allowlist: ${key}`);
      }
    }
  }

  // Verify Fastify's auto-generated HEAD routes inherit the same session guard as their GET.
  for (const r of headRoutes) {
    const getHooks = getPreHandlers.get(r.url);
    if (getHooks !== undefined && runsWithSession(getHooks) !== runsWithSession(r.preHandler)) {
      failures.push(`HEAD ${r.url} does not match GET session guard`);
    }
  }

  // Fail on stale allowlist entries that no longer match any registered route.
  for (const key of Object.keys(allowlist)) {
    if (!seenPublic.has(key)) failures.push(`stale trader public allowlist entry: ${key}`);
  }

  const total = counts.traderInside + counts.traderOwnerOnly + counts.traderMemberAllowed + counts.publicAllowlisted;
  return { total, counts, failures };
}

/** True when `perm` can ONLY be exercised by the owner role (never granted to non-owners). */
function isOwnerOnlyPerm(perm: Perm): boolean {
  if ((GRANTABLE_PERMS as readonly string[]).includes(perm)) return false;
  return can('owner', perm, []) && !can('senior', perm, []) && !can('mod', perm, []) && !can('helper', perm, []);
}

/** Audit every route registered on a Staff API Fastify instance. */
function auditStaffRoutes(routes: readonly RouteOptions[], allowlist: Readonly<Record<string, string>>): AuditResult {
  const failures: string[] = [];
  const counts = { staffOwnerOnly: 0, staffRoleOrAbility: 0, publicAllowlisted: 0 };
  const seenPublic = new Set<string>();
  const getGuards = new Map<string, Perm | undefined>();
  const headRoutes: RouteOptions[] = [];

  for (const r of routes) {
    for (const m of methodsOf(r)) {
      if (m === 'HEAD') {
        headRoutes.push(r);
        continue;
      }
      const key = `${m} ${r.url}`;
      const perm = (r.config as { perm?: unknown } | undefined)?.perm;
      const guarded = guardedPerm(r.preHandler);
      if (m === 'GET') getGuards.set(r.url, guarded);

      if (!isStaffRoutePerm(perm)) {
        failures.push(`UNGUARDED staff route without valid config.perm: ${key}`);
        continue;
      }

      if ((PUBLIC_PERMS as readonly string[]).includes(perm)) {
        if (guarded !== undefined || runsWithSession(r.preHandler)) {
          failures.push(`public staff route unexpectedly runs session/staff guard: ${key}`);
        }
        if (Object.hasOwn(allowlist, key)) {
          const reason = allowlist[key]!.trim();
          if (reason.length < 6) failures.push(`staff public allowlist entry lacks a reason: ${key}`);
          seenPublic.add(key);
          counts.publicAllowlisted++;
        } else {
          failures.push(`public staff route not in STAFF_PUBLIC_ALLOWLIST: ${key} (${perm})`);
        }
      } else {
        if (!(PERMS as readonly string[]).includes(perm)) {
          failures.push(`staff route has unknown perm ${String(perm)}: ${key}`);
        } else if (guarded !== perm) {
          failures.push(`UNGUARDED staff route ${key} declares ${perm} without matching requireStaff('${perm}')`);
        } else if (!runsWithSession(r.preHandler)) {
          failures.push(`staff route ${key} lacks requireSession in preHandler`);
        } else {
          if (isOwnerOnlyPerm(perm)) counts.staffOwnerOnly++;
          else counts.staffRoleOrAbility++;
        }
        if (Object.hasOwn(allowlist, key)) {
          failures.push(`guarded staff route is also in STAFF_PUBLIC_ALLOWLIST: ${key}`);
        }
      }
    }
  }

  for (const r of headRoutes) {
    const getGuard = getGuards.get(r.url);
    if (getGuard !== undefined && guardedPerm(r.preHandler) !== getGuard) {
      failures.push(`HEAD ${r.url} does not match GET requireStaff guard`);
    }
  }

  for (const key of Object.keys(allowlist)) {
    if (!seenPublic.has(key)) failures.push(`stale staff public allowlist entry: ${key}`);
  }

  const total = counts.staffOwnerOnly + counts.staffRoleOrAbility + counts.publicAllowlisted;
  return { total, counts, failures };
}

/** Audit every route registered on an Internal Listener Fastify instance: zero public routes, all enforce Ed25519 signature. */
async function auditInternalRoutes(app: FastifyInstance, routes: readonly RouteOptions[]): Promise<AuditResult> {
  await app.ready();
  const failures: string[] = [];
  const counts = { internalServiceKey: 0, publicAllowlisted: 0 };

  for (const r of routes) {
    for (const m of methodsOf(r)) {
      if (m === 'HEAD') continue;
      const key = `${m} ${r.url}`;
      if (!r.url.startsWith('/internal/v1/')) {
        failures.push(`internal listener route outside /internal/v1/: ${key}`);
      }
      const injectUrl = r.url.replace(/:[A-Za-z_]+/g, '00000000-0000-4000-8000-000000000000');
      const bodyOpts = m === 'POST' || m === 'PUT' || m === 'PATCH' ? { payload: {} } : {};

      // 1. Unsigned request must be rejected with 401 `unsigned`.
      const unsigned = await app.inject({ method: m as 'GET', url: injectUrl, ...bodyOpts });
      if (unsigned.statusCode !== 401 || (unsigned.json() as { error?: string }).error !== 'unsigned') {
        failures.push(`UNGUARDED internal route ${key}: unsigned request returned ${unsigned.statusCode} ${unsigned.body}`);
        continue;
      }

      // 2. Forged signature must be rejected with 401 `bad-signature`.
      const forged = await app.inject({
        method: m as 'GET',
        url: injectUrl,
        headers: {
          [INTERNAL_AT_HEADER]: String(Date.now()),
          [INTERNAL_SIG_HEADER]: Buffer.alloc(64, 0xaa).toString('base64'),
        },
        ...bodyOpts,
      });
      if (forged.statusCode !== 401 || (forged.json() as { error?: string }).error !== 'bad-signature') {
        failures.push(`internal route ${key}: forged signature returned ${forged.statusCode} ${forged.body}`);
        continue;
      }

      counts.internalServiceKey++;
    }
  }

  return { total: counts.internalServiceKey, counts, failures };
}

let traderApp: FastifyInstance;
let staffApp: FastifyInstance;
let internalApp: FastifyInstance;
let closeStaffAndTrader: () => Promise<void>;
let modPubHex: string;
let dbPool: Awaited<ReturnType<typeof staffApps>>['deps']['db'];

beforeAll(async () => {
  await sodium.ready;
  const kp = sodium.crypto_sign_keypair();
  modPubHex = sodium.to_hex(kp.publicKey);

  const built = await staffApps();
  traderApp = built.trader;
  staffApp = built.app;
  dbPool = built.deps.db;
  closeStaffAndTrader = built.close;

  internalApp = await buildInternalListener({ db: dbPool, modSigningPublic: modPubHex });

  await traderApp.ready();
  await staffApp.ready();
  await internalApp.ready();
});

afterAll(async () => {
  await internalApp.close();
  await closeStaffAndTrader();
});

describe('route-guard audit: apps/api', () => {
  it('Trader API (buildApi): every registered route has a session guard or an explicit public allowlist entry with a reason', () => {
    const routes = routesByApp.get(traderApp) ?? [];
    expect(routes.length).toBeGreaterThan(0);

    const result = auditTraderRoutes(routes, TRADER_PUBLIC_ALLOWLIST);
    expect(result.failures).toEqual([]);
    expect(result.total).toBeGreaterThan(100);
    // Keep in sync with frontDoor.ts PUBLIC_ROUTES as well.
    expect(Object.keys(TRADER_PUBLIC_ALLOWLIST).sort()).toEqual(Object.keys(PUBLIC_ROUTES).sort());
  });

  it('Staff API (buildStaffApi): every registered route has requireStaff(perm) or an explicit public allowlist entry with a reason', () => {
    const routes = routesByApp.get(staffApp) ?? [];
    expect(routes.length).toBeGreaterThan(0);

    const result = auditStaffRoutes(routes, STAFF_PUBLIC_ALLOWLIST);
    expect(result.failures).toEqual([]);
    expect(result.total).toBeGreaterThan(50);
  });

  it('Internal listener (buildInternalListener): zero public routes; every registered route enforces Ed25519 service signature', async () => {
    const routes = routesByApp.get(internalApp) ?? [];
    expect(routes.length).toBeGreaterThan(0);

    const result = await auditInternalRoutes(internalApp, routes);
    expect(result.failures).toEqual([]);
    expect(result.counts.publicAllowlisted).toBe(0);
    expect(result.total).toBeGreaterThanOrEqual(8);
  });
});

describe('route-guard audit: negative tests (unguarded routes and stale allowlists must fail)', () => {
  it('fails when a Trader API Fastify instance registers a new route with no guard', async () => {
    const dummy = Fastify({ logger: false });
    dummy.get('/v1/audit-test-unguarded', async () => ({ leaked: true }));
    await dummy.ready();
    try {
      const routes = routesByApp.get(dummy) ?? [];
      const result = auditTraderRoutes(routes, {});
      expect(result.failures).toContain('UNGUARDED trader route not in public allowlist: GET /v1/audit-test-unguarded');
    } finally {
      await dummy.close();
    }
  });

  it('fails when a Trader public allowlist contains a stale entry', async () => {
    const dummy = Fastify({ logger: false });
    await dummy.ready();
    try {
      const routes = routesByApp.get(dummy) ?? [];
      const result = auditTraderRoutes(routes, { 'GET /v1/does-not-exist': 'Stale route that was removed.' });
      expect(result.failures).toContain('stale trader public allowlist entry: GET /v1/does-not-exist');
    } finally {
      await dummy.close();
    }
  });

  it('fails when a Staff API Fastify instance registers a route with no guard or an unallowlisted public route', async () => {
    const dummy = Fastify({ logger: false });
    dummy.get('/staff/v1/audit-test-unguarded', async () => ({ leaked: true }));
    dummy.get('/staff/v1/audit-test-unlisted-public', { config: { perm: 'public-login' } }, async () => ({ ok: true }));
    await dummy.ready();
    try {
      const routes = routesByApp.get(dummy) ?? [];
      const result = auditStaffRoutes(routes, {});
      expect(result.failures).toContain('UNGUARDED staff route without valid config.perm: GET /staff/v1/audit-test-unguarded');
      expect(result.failures).toContain('public staff route not in STAFF_PUBLIC_ALLOWLIST: GET /staff/v1/audit-test-unlisted-public (public-login)');
    } finally {
      await dummy.close();
    }
  });

  it('fails when a Staff public allowlist contains a stale entry', async () => {
    const dummy = Fastify({ logger: false });
    await dummy.ready();
    try {
      const routes = routesByApp.get(dummy) ?? [];
      const result = auditStaffRoutes(routes, { 'GET /staff/v1/removed': 'Stale staff route.' });
      expect(result.failures).toContain('stale staff public allowlist entry: GET /staff/v1/removed');
    } finally {
      await dummy.close();
    }
  });

  it('fails when an Internal listener Fastify instance registers a route without the signature guard', async () => {
    const mutated = await buildInternalListener({ db: dbPool, modSigningPublic: modPubHex });
    mutated.get('/internal/v1/audit-test-unguarded', async () => ({ leaked: true }));
    try {
      const routes = routesByApp.get(mutated) ?? [];
      const result = await auditInternalRoutes(mutated, routes);
      expect(result.failures.some((f) => f.includes('UNGUARDED internal route GET /internal/v1/audit-test-unguarded'))).toBe(true);
    } finally {
      await mutated.close();
    }
  });
});

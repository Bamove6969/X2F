// Route-guard audit across every Fastify instance in apps/api (including static web routes
// mounted outside buildApi/buildStaffApi via serveWeb and serveStaffWeb):
//   1. Trader API (`buildApi` + `serveWeb`): every registered route either runs behind
//      `requireSession` (trader auth / own-data / owner / member), is listed in
//      `PUBLIC_ROUTES` / `TRADER_WEB_PUBLIC_ALLOWLIST` with a one-line reason, or is a
//      fastify-static per-file GET route matching an actual built file in the web root.
//   2. Staff API (`buildStaffApi` + `serveStaffWeb`): every registered route declares a valid
//      `config.perm`, runs `requireStaff(perm)` (which includes `requireSession` + role/ability
//      check), or is listed in `STAFF_PUBLIC_ALLOWLIST` with a one-line reason.
//   3. Internal listener (`buildInternalListener`): zero public routes; every registered
//      route rejects unsigned and badly-signed requests with 401 (Ed25519 service key).
//
// Also proves that registering an unguarded route (or leaving a stale allowlist entry) fails
// the audit on every instance.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { can, GRANTABLE_PERMS, PERMS, type Perm } from '@x2f/staff';
import { INTERNAL_AT_HEADER, INTERNAL_SIG_HEADER } from '@x2f/trade';
import Fastify, { type FastifyInstance, type RouteOptions } from 'fastify';
import sodium from 'libsodium-wrappers';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PUBLIC_ROUTES, runsInside } from '../src/auth/frontDoor.js';
import { memberAccessOf, runsWithSession } from '../src/auth/sessions.js';
import { buildInternalListener } from '../src/internal/routes.js';
import { guardedPerm, isStaffRoutePerm, PUBLIC_PERMS } from '../src/staff/guard.js';
import { serveWeb } from '../src/static/serve.js';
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

/** Explicit public allowlist for static SPA routes mounted on the Trader API by `serveWeb`. */
const TRADER_WEB_PUBLIC_ALLOWLIST: Readonly<Record<string, string>> = {
  'GET /': 'Serves the built trader web app shell (index.html); holds no account data.',
  'GET /*': 'SPA fallback for trader web routes; returns 404 for unknown /v1/* and missing files.',
};

/** Combined Trader API + web public allowlist (`frontDoor.PUBLIC_ROUTES` used directly). */
const TRADER_PUBLIC_ALLOWLIST: Readonly<Record<string, string>> = {
  ...PUBLIC_ROUTES,
  ...TRADER_WEB_PUBLIC_ALLOWLIST,
};

/** Explicit public allowlist for the Staff API (`buildStaffApi` + `serveStaffWeb`), one-line reason per entry. */
const STAFF_PUBLIC_ALLOWLIST: Readonly<Record<string, string>> = {
  'GET /healthz': 'Liveness probe returning { ok: true } only.',
  'GET /': 'Serves the built staff web app shell (index.html); holds no staff data until signed in.',
  'GET /*': 'Serves built staff web assets and SPA pages; returns 404 for unknown /staff/* and dotfiles.',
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

/**
 * Audit every route registered on a Trader API Fastify instance (including `serveWeb`).
 * `staticFileUrls` is the exact set of URL paths (`/<file>`) for built files in `webRoot`;
 * only `GET` routes matching those exact files are accepted as fastify-static per-file routes.
 */
function auditTraderRoutes(
  routes: readonly RouteOptions[],
  allowlist: Readonly<Record<string, string>>,
  staticFileUrls: ReadonlySet<string> = new Set(),
): AuditResult {
  const failures: string[] = [];
  const counts = { traderInside: 0, traderOwnerOnly: 0, traderMemberAllowed: 0, publicAllowlisted: 0, staticWebFiles: 0 };
  const seenPublic = new Set<string>();
  const seenStaticFiles = new Set<string>();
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
      } else if (m === 'GET' && staticFileUrls.has(r.url)) {
        seenStaticFiles.add(r.url);
        counts.staticWebFiles++;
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

  // Verify every expected static file route from the fixture was actually registered.
  for (const url of staticFileUrls) {
    if (!seenStaticFiles.has(url)) failures.push(`missing expected fastify-static file route: GET ${url}`);
  }

  const total =
    counts.traderInside + counts.traderOwnerOnly + counts.traderMemberAllowed + counts.publicAllowlisted + counts.staticWebFiles;
  return { total, counts, failures };
}

/** True when `perm` can ONLY be exercised by the owner role (never granted to non-owners). */
function isOwnerOnlyPerm(perm: Perm): boolean {
  if ((GRANTABLE_PERMS as readonly string[]).includes(perm)) return false;
  return can('owner', perm, []) && !can('senior', perm, []) && !can('mod', perm, []) && !can('helper', perm, []);
}

/** Audit every route registered on a Staff API Fastify instance (including `serveStaffWeb`). */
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
let traderWebRoot: string;
let staffWebRoot: string;

const TRADER_WEB_STATIC_FILES = new Set([
  '/index.html',
  '/csp-hashes.json',
  '/assets/escrow-worker-CzS2KofQ.js',
  '/assets/app-1a2b.js',
]);

beforeAll(async () => {
  await sodium.ready;
  const kp = sodium.crypto_sign_keypair();
  modPubHex = sodium.to_hex(kp.publicKey);

  // Build temp web-root fixtures so serveWeb (trader) and serveStaffWeb (staff) mount their real routes.
  traderWebRoot = mkdtempSync(join(tmpdir(), 'x2f-audit-trader-web-'));
  writeFileSync(join(traderWebRoot, 'index.html'), '<!doctype html><title>X2F</title>');
  writeFileSync(join(traderWebRoot, 'csp-hashes.json'), JSON.stringify({ scriptHashes: ['sha256-LEXeR15d3q1/rh+rXPfyVnArkP3Ic0FASn7WVN3qvYs='] }));
  mkdirSync(join(traderWebRoot, 'assets'));
  writeFileSync(join(traderWebRoot, 'assets', 'escrow-worker-CzS2KofQ.js'), 'console.log(0)');
  writeFileSync(join(traderWebRoot, 'assets', 'app-1a2b.js'), 'console.log(1)');

  staffWebRoot = mkdtempSync(join(tmpdir(), 'x2f-audit-staff-web-'));
  writeFileSync(join(staffWebRoot, 'index.html'), '<!doctype html><title>X2F Staff</title>');
  mkdirSync(join(staffWebRoot, 'assets'));
  writeFileSync(join(staffWebRoot, 'assets', 'app-1a2b.js'), 'console.log(1)');

  const built = await staffApps({}, { webRoot: staffWebRoot });
  traderApp = built.trader;
  staffApp = built.app;
  dbPool = built.deps.db;
  closeStaffAndTrader = built.close;

  await serveWeb(traderApp, {
    root: traderWebRoot,
    relayOrigin: 'wss://relay.x2f.test',
    nodeProxyOrigin: 'https://node.x2f.test',
    siteOrigins: ['https://x2f.test'],
  });

  internalApp = await buildInternalListener({ db: dbPool, modSigningPublic: modPubHex });

  await traderApp.ready();
  await staffApp.ready();
  await internalApp.ready();
});

afterAll(async () => {
  if (internalApp) await internalApp.close();
  if (closeStaffAndTrader) await closeStaffAndTrader();
  if (traderWebRoot) rmSync(traderWebRoot, { recursive: true, force: true });
  if (staffWebRoot) rmSync(staffWebRoot, { recursive: true, force: true });
});

describe('route-guard audit: apps/api', () => {
  it('Trader API (buildApi + serveWeb): every registered route has a session guard, an explicit public allowlist entry, or is a built static file GET', () => {
    const routes = routesByApp.get(traderApp) ?? [];
    expect(routes.length).toBeGreaterThan(0);

    const result = auditTraderRoutes(routes, TRADER_PUBLIC_ALLOWLIST, TRADER_WEB_STATIC_FILES);
    expect(result.failures).toEqual([]);
    expect(result.counts.staticWebFiles).toBe(TRADER_WEB_STATIC_FILES.size);
    expect(result.total).toBeGreaterThan(100);
  });

  it('Staff API (buildStaffApi + serveStaffWeb): every registered route has requireStaff(perm) or an explicit public allowlist entry with a reason', () => {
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
  it('fails when a Trader API Fastify instance registers a new route with no guard, a non-GET on a static path, or an unexpected static path', async () => {
    const dummy = Fastify({ logger: false });
    dummy.get('/v1/audit-test-unguarded', async () => ({ leaked: true }));
    dummy.post('/assets/app-1a2b.js', async () => ({ leaked: true }));
    dummy.get('/assets/not-a-built-file.js', async () => ({ leaked: true }));
    await dummy.ready();
    try {
      const routes = routesByApp.get(dummy) ?? [];
      const result = auditTraderRoutes(routes, {}, new Set(['/assets/app-1a2b.js']));
      expect(result.failures).toContain('UNGUARDED trader route not in public allowlist: GET /v1/audit-test-unguarded');
      expect(result.failures).toContain('UNGUARDED trader route not in public allowlist: POST /assets/app-1a2b.js');
      expect(result.failures).toContain('UNGUARDED trader route not in public allowlist: GET /assets/not-a-built-file.js');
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

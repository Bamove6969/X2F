import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Queryable } from '../db/pool.js';
import { insideAccount } from '../auth/frontDoor.js';
import { MIN_TRADE_DEFAULT_ATOMIC } from '@x2f/trade';
import { ApiError } from '../errors.js';
import { readMinTradeAtomic } from '../trades/minTrade.js';

/**
 * The two kinds of maintenance (owner G19, 7 Nov: "Maintenance notices do not default to emergency
 * ... that is only known internally"): planned, announced ahead, and unplanned. Migration 350.
 */
export const MAINTENANCE_KINDS = ['planned', 'unplanned'] as const;
export type MaintenanceKind = (typeof MAINTENANCE_KINDS)[number];

/** A planned maintenance announced ahead (owner G19: "we will plan it and try and give 24-hour notice"). */
export interface PlannedMaintenance {
  startsAt: string;
  endsAt: string;
  message: string | null;
}

/** Plan 4 Task 8: the site controls as stored in Plan 3's one-row `site_flags` (migrations 206, 350). */
export interface SiteState {
  tradingPaused: boolean;
  stoppedAt: string | null;
  banner: { text: string; kind: 'info' | 'warning' } | null;
  /** `backBy`: when it should be back (unplanned: the best guess, optional; planned: the plan's end). */
  maintenance: { since: string; message: string | null; kind: MaintenanceKind; backBy: string | null } | null;
  /** The announced plan, kept until it is switched on or removed (the staff view shows it even after its end). */
  planned: PlannedMaintenance | null;
}

/** What a signed-in, set-up trader sees (`GET /v1/site` with a session that passes `requireInside`). */
export interface PublicSite {
  banner: { text: string; kind: 'info' | 'warning' } | null;
  tradingPaused: boolean;
  maintenance: { message: string | null; kind: MaintenanceKind; since: string; backBy: string | null } | null;
  /** The announced plan while its end is still ahead. */
  plannedMaintenance: PlannedMaintenance | null;
  /**
   * Plan 4 Task 29: the owner's community links (Task 8 settings, `community_matrix_url` and
   * `community_telegram_url`; matrix.to and t.me only), for the emergency-stop message on the
   * offer lists. Null when not set: the message leaves that link out.
   */
  communityLinks: CommunityLinks;
  /**
   * Owner Jess, 2 Dec 2026: the smallest trade X2F takes, XMR atomic units as a decimal string (the
   * owner's setting, migration 997), so the offer form and the quote can say it and stop below it.
   * The API's own checks (trades/minTrade.ts) are what count.
   */
  minTradeAtomic: string;
}

export interface CommunityLinks {
  matrix: string | null;
  telegram: string | null;
}

/** The owner's community links (no settings row reads as none set). */
export async function readCommunityLinks(db: Queryable): Promise<CommunityLinks> {
  const { rows } = await db.query<{ matrix: string | null; telegram: string | null }>(
    'select community_matrix_url as matrix, community_telegram_url as telegram from settings where id = 1',
  );
  return { matrix: rows[0]?.matrix ?? null, telegram: rows[0]?.telegram ?? null };
}

interface FlagsRow {
  trading_paused: boolean;
  stopped_at: Date | null;
  banner_text: string | null;
  banner_kind: 'info' | 'warning' | null;
  maintenance_since: Date | null;
  maintenance_message: string | null;
  maintenance_kind: MaintenanceKind | null;
  maintenance_back_by: Date | null;
  planned_start: Date | null;
  planned_end: Date | null;
  planned_message: string | null;
}

export async function readSiteState(db: Queryable): Promise<SiteState> {
  const { rows } = await db.query<FlagsRow>(
    `select trading_paused, stopped_at, banner_text, banner_kind, maintenance_since, maintenance_message, maintenance_kind,
            maintenance_back_by, planned_start, planned_end, planned_message
       from site_flags`,
  );
  const r = rows[0];
  if (!r) return { tradingPaused: false, stoppedAt: null, banner: null, maintenance: null, planned: null };
  return {
    tradingPaused: r.trading_paused,
    stoppedAt: r.stopped_at?.toISOString() ?? null,
    banner: r.banner_text !== null && r.banner_kind !== null ? { text: r.banner_text, kind: r.banner_kind } : null,
    // Migration 350 makes the kind required while maintenance is on: there is no default kind.
    maintenance:
      r.maintenance_since !== null && r.maintenance_kind !== null
        ? { since: r.maintenance_since.toISOString(), message: r.maintenance_message, kind: r.maintenance_kind, backBy: r.maintenance_back_by?.toISOString() ?? null }
        : null,
    planned:
      r.planned_start !== null && r.planned_end !== null
        ? { startsAt: r.planned_start.toISOString(), endsAt: r.planned_end.toISOString(), message: r.planned_message }
        : null,
  };
}

export function publicSite(
  s: SiteState,
  now: Date,
  communityLinks: CommunityLinks = { matrix: null, telegram: null },
  minTradeAtomic: bigint = MIN_TRADE_DEFAULT_ATOMIC,
): PublicSite {
  return {
    banner: s.banner,
    tradingPaused: s.tradingPaused,
    maintenance: s.maintenance ? { message: s.maintenance.message, kind: s.maintenance.kind, since: s.maintenance.since, backBy: s.maintenance.backBy } : null,
    plannedMaintenance: s.planned !== null && Date.parse(s.planned.endsAt) > now.getTime() ? s.planned : null,
    communityLinks,
    minTradeAtomic: minTradeAtomic.toString(),
  };
}

/**
 * What anyone outside the front door sees (owner, 8 Nov 2026): only whether the site is in
 * maintenance and its kind (planned or unplanned), for the front door's maintenance screen, and the
 * announced plan (lead default, owner p11-120). No banner, no trading pause and no message: those are
 * for signed-in traders.
 */
export interface OutsideSite {
  maintenance: { kind: MaintenanceKind } | null;
  /** The announced plan while its end is still ahead (lead default, owner p11-120: shown to everyone). */
  plannedMaintenance: PlannedMaintenance | null;
}

export function outsideSite(s: SiteState, now: Date): OutsideSite {
  return { maintenance: s.maintenance ? { kind: s.maintenance.kind } : null, plannedMaintenance: publicSite(s, now).plannedMaintenance };
}

/** The gate's one read (exported for tests that list a route's queries). */
export const MAINTENANCE_GATE_SQL = 'select maintenance_since is not null as on from site_flags';

/** The trader API routes that answer during maintenance: the site state itself (`/healthz` is not under `/v1/`). */
export const MAINTENANCE_OPEN = ['/v1/site'] as const;

/**
 * Plan 4 Task 8, the trader API's maintenance gate (an onRequest hook): while
 * `site_flags.maintenance_since` is set, every matched `/v1/*` route except `GET /v1/site` answers
 * 503 `maintenance`. It decides on the matched route pattern, so a percent-escaped path cannot slip
 * by; an unmatched path gets its 404 as usual. No `site_flags` row counts as no maintenance (the
 * row is inserted by migration 102 and never deleted). The relay, the node proxy and the staff API
 * are separate servers and are not gated.
 */
export async function maintenanceGate(req: FastifyRequest, _reply: FastifyReply): Promise<void> {
  const route = req.routeOptions.url;
  if (route === undefined || !route.startsWith('/v1/') || (MAINTENANCE_OPEN as readonly string[]).includes(route)) return;
  const { rows } = await req.server.deps.db.query<{ on: boolean }>(MAINTENANCE_GATE_SQL);
  if (rows[0]?.on === true) throw new ApiError(503, 'maintenance');
}

/**
 * `GET /v1/site`: `{ banner, tradingPaused, maintenance, plannedMaintenance, communityLinks, minTradeAtomic }` for a session that passes
 * `requireInside`, `{ maintenance: { kind } | null, plannedMaintenance }` for anyone else (the front door;
 * lead default, owner p11-120: the announced plan is shown to everyone). It answers during maintenance
 * (`MAINTENANCE_OPEN`). Never cached. The session check never touches the session (the shell polls it).
 */
export function siteRoutes(app: FastifyInstance): void {
  app.get('/v1/site', async (req, reply) => {
    const inside = (await insideAccount(app, req, reply)) !== null;
    const state = await readSiteState(app.deps.db);
    const now = app.deps.clock();
    return inside ? publicSite(state, now, await readCommunityLinks(app.deps.db), await readMinTradeAtomic(app.deps.db)) : outsideSite(state, now);
  });
}

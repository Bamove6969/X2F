import type { FastifyInstance } from 'fastify';
import { ApiError } from '../errors.js';
import { requireStaff } from '../staff/guard.js';
import { parseDay } from '../staff/revenue.js';
import { readDailyStats, type StatsRow } from './collect.js';

const DAY_MS = 86_400_000;
/** The longest range per request: about a year of days. */
export const STATS_MAX_DAYS = 366;
/** The range when `from` is left out: the 30 days up to `to`. */
const DEFAULT_DAYS = 30;

export interface StatsReport {
  from: string;
  to: string;
  rows: StatsRow[];
}

const isoDay = (t: number): string => new Date(t).toISOString().slice(0, 10);

/**
 * `?from=YYYY-MM-DD&to=YYYY-MM-DD` (UTC days, inclusive). `to` defaults to yesterday (the last day
 * that can have been collected), `from` to 29 days before `to`. Anything else, a range over
 * STATS_MAX_DAYS or `from` after `to` is `bad-request`.
 */
export function parseStatsQuery(query: unknown, now: Date): { from: string; to: string } {
  const q = (query ?? {}) as Record<string, unknown>;
  for (const k of Object.keys(q)) if (k !== 'from' && k !== 'to') throw new ApiError(400, 'bad-request', { field: k });
  const to = q.to === undefined ? Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00Z`) - DAY_MS : parseDay(q.to, 'to');
  const from = q.from === undefined ? to - (DEFAULT_DAYS - 1) * DAY_MS : parseDay(q.from, 'from');
  if (from > to || (to - from) / DAY_MS + 1 > STATS_MAX_DAYS) throw new ApiError(400, 'bad-request', { field: 'from' });
  return { from: isoDay(from), to: isoDay(to) };
}

/**
 * Plan 7 Task 14: `GET /staff/v1/stats?from&to` (perm `stats.read`: the owner's alone by role, and
 * not grantable) → `StatsReport`, the stored daily aggregate rows (stats/collect.ts) for the range.
 * The staff app answers it `no-store`, like every staff route. Nothing here is public: publication
 * (`publishable`) is the owner's later call.
 */
export function staffStatsRoutes(app: FastifyInstance): void {
  const perm = 'stats.read' as const;
  app.get('/staff/v1/stats', { config: { perm }, preHandler: requireStaff(perm) }, async (req): Promise<StatsReport> => {
    const { db, clock } = req.server.deps;
    const range = parseStatsQuery(req.query, clock());
    return { ...range, rows: await readDailyStats(db, range.from, range.to) };
  });
}

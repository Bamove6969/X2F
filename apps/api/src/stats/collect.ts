import type pg from 'pg';
import type { RetentionJob } from '../retention.js';

/**
 * Plan 7 Task 14 (owner: "collect now, publish later"; P7-A10): the daily aggregate statistics,
 * written to `daily_stats` (migration 704) for the owner's eyes only.
 *
 * What is kept, per finished UTC day:
 * - per currency and payment method (a trade's `locked_currency` and `method_id`):
 *   - `trades_started`: trades taken that day;
 *   - `trades_completed`: trades that closed that day as released (the buyer got the XMR, by the
 *     seller's release or a ruling);
 *   - `xmr_volume_atomic`: the XMR amount of those completed trades, in atomic units;
 *   - `trades_refunded_or_cancelled`: trades that closed that day any other way (refunded,
 *     cancelled, or lapsed with no coins);
 *   - `disputes_opened`, `disputes_closed`: dispute rows opened or closed that day, by their trade's
 *     currency and method;
 *   - `offers_live`: the offers live at the midnight that ended the day, counted once in every
 *     currency and method pair each one offers (see below);
 * - site-wide: `accounts_new`, trader accounts created that day (always written, 0 included: it is
 *   also the mark that the day has been collected).
 *
 * Privacy (Global Constraints, "Statistics are aggregates only"): every figure is a count or a sum
 * over a day and a market; no row names an account, a trade, an offer, a device or an address, and
 * nothing is read that a purge would remove before it is counted (the job runs first on the one
 * retention scheduler, every 10 minutes, and no trade or dispute is purged within 30 days of the
 * day it is counted on; the trade purge also deletes no trade whose days are not in `daily_stats`
 * yet, and takes STATS_LOCK shared so it never runs alongside a collection: retention/tradePurge.ts).
 * A row is written once and never recounted, so a purge after collection
 * changes nothing (704's trigger).
 *
 * Which days: each finished UTC day after the last one collected, up to yesterday. On the very
 * first run (no row yet) only yesterday is collected: earlier days are not rebuilt, since their
 * offers can no longer be read and their purged trades would be missing (stats start when this
 * job first runs). Offers have no history, so `offers_live` is read only for the day that ended at
 * the latest midnight, and only within OFFERS_SNAPSHOT_GRACE_MS of it; a day caught up later
 * (after downtime) has no `offers_live` rows rather than wrong ones.
 *
 * Safe to run twice at once: one transaction under a transaction-level advisory lock, taken with a
 * try (a collector that finds it held by a second collector, or by a trade purge holding
 * `STATS_LOCK` shared, writes nothing and returns 0, stepping aside for that tick the way
 * payrollSend.ts and feeSweep.ts do), and the unique key refuses a second row.
 */

export const STATS_METRICS = [
  'offers_live',
  'trades_started',
  'trades_completed',
  'trades_refunded_or_cancelled',
  'disputes_opened',
  'disputes_closed',
  'xmr_volume_atomic',
  'accounts_new',
] as const;
export type StatsMetric = (typeof STATS_METRICS)[number];

/** P7-A10: a later publication hides every figure built from fewer records than this. */
export const STATS_PUBLISH_MIN_COUNT = 5;

/** How long after midnight UTC the live offers may still be read as "live at midnight". */
export const OFFERS_SNAPSHOT_GRACE_MS = 3_600_000;

/** Serialises collectors (two API processes, or two overlapping ticks). "x2st". */
export const STATS_LOCK = 0x7832_7374;
const DAY_MS = 86_400_000;

export interface StatsRow {
  /** UTC day, `YYYY-MM-DD`. */
  day: string;
  metric: StatsMetric;
  currency: string | null;
  method: string | null;
  /** A whole number as a decimal string (XMR volume is in atomic units). */
  value: string;
}

const startOfUtcDay = (t: number): number => Math.floor(t / DAY_MS) * DAY_MS;
const isoDay = (t: number): string => new Date(t).toISOString().slice(0, 10);

/**
 * One day's figures, inserted from the live tables in one statement. `$1`/`$2` bound the day
 * (`[from, to)`), `$3` is the day, `$4` whether to read the live offers now.
 */
const DAY_SQL = `
  insert into daily_stats (day, metric, currency, method, value)
  select $3::date, s.metric, s.currency, s.method, s.value
    from (
      select 'trades_started' as metric, t.locked_currency as currency, t.method_id as method, count(*)::numeric as value
        from trades t where t.taken_at >= $1 and t.taken_at < $2
       group by t.locked_currency, t.method_id
      union all
      select 'trades_completed', t.locked_currency, t.method_id, count(*)::numeric
        from trades t where t.state = 'released' and t.closed_at >= $1 and t.closed_at < $2
       group by t.locked_currency, t.method_id
      union all
      select 'xmr_volume_atomic', t.locked_currency, t.method_id, sum(t.amount_atomic)
        from trades t where t.state = 'released' and t.closed_at >= $1 and t.closed_at < $2
       group by t.locked_currency, t.method_id
      union all
      select 'trades_refunded_or_cancelled', t.locked_currency, t.method_id, count(*)::numeric
        from trades t where t.state in ('refunded', 'cancelled', 'lapsed') and t.closed_at >= $1 and t.closed_at < $2
       group by t.locked_currency, t.method_id
      union all
      select 'disputes_opened', t.locked_currency, t.method_id, count(*)::numeric
        from disputes d join trades t on t.code = d.code where d.opened_at >= $1 and d.opened_at < $2
       group by t.locked_currency, t.method_id
      union all
      select 'disputes_closed', t.locked_currency, t.method_id, count(*)::numeric
        from disputes d join trades t on t.code = d.code where d.closed_at >= $1 and d.closed_at < $2
       group by t.locked_currency, t.method_id
      union all
      select 'offers_live', p.currency, p.method_id, count(distinct o.id)::numeric
        from offers o join offer_method_currencies p on p.offer_id = o.id
       where $4::boolean and o.status = 'live'
       group by p.currency, p.method_id
      union all
      select 'accounts_new', null, null, count(*)::numeric
        from accounts a where a.kind = 'trader' and a.created_at >= $1 and a.created_at < $2
    ) s
  on conflict on constraint daily_stats_key do nothing`;

/**
 * Collects every finished UTC day not collected yet (see the header); returns the rows written.
 * Takes the clock's `now`, never reads the database's.
 */
export async function collectDailyStats(db: pg.Pool, now: Date): Promise<number> {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new RangeError('bad clock');
  const today = startOfUtcDay(now.getTime());
  const yesterday = today - DAY_MS;
  const client = await db.connect();
  try {
    await client.query('begin');
    const locked = (await client.query<{ ok: boolean }>('select pg_try_advisory_xact_lock($1) as ok', [STATS_LOCK])).rows[0]?.ok === true;
    if (!locked) {
      // Another collector or a trade purge holds STATS_LOCK; step aside and retry on the next tick.
      await client.query('rollback');
      return 0;
    }
    const { rows } = await client.query<{ last: string | null }>(`select to_char(max(day), 'YYYY-MM-DD') as last from daily_stats`);
    const last = rows[0]?.last ?? null;
    const first = last === null ? yesterday : Date.parse(`${last}T00:00:00Z`) + DAY_MS;
    let written = 0;
    for (let day = first; day <= yesterday; day += DAY_MS) {
      const offersNow = day === yesterday && now.getTime() - today <= OFFERS_SNAPSHOT_GRACE_MS;
      const r = await client.query(DAY_SQL, [new Date(day), new Date(day + DAY_MS), isoDay(day), offersNow]);
      written += r.rowCount ?? 0;
    }
    await client.query('commit');
    return written;
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** On the one retention scheduler, before every purge (retentionJobs.ts). */
export const collectDailyStatsJob: RetentionJob = { name: 'collectDailyStats', run: (db, now) => collectDailyStats(db, now) };

/** The stored rows for the UTC days `from` to `to` (inclusive, `YYYY-MM-DD`), oldest first. */
export async function readDailyStats(db: Pick<pg.Pool, 'query'>, from: string, to: string): Promise<StatsRow[]> {
  const { rows } = await db.query<StatsRow>(
    `select to_char(day, 'YYYY-MM-DD') as day, metric, currency, method, value::text as value
       from daily_stats where day between $1::date and $2::date
      order by day, metric, currency nulls first, method nulls first`,
    [from, to],
  );
  return rows;
}

/** How many records a row was built from: its own count, or for XMR volume the completed trades of its cell. */
function basis(row: StatsRow, completed: ReadonlyMap<string, bigint>): bigint {
  if (row.metric === 'xmr_volume_atomic') return completed.get(`${row.day}|${row.currency}|${row.method}`) ?? 0n;
  return BigInt(row.value);
}

/**
 * P7-A10, for a later publication (the owner's call; wired to no route): drops every row built from
 * fewer than STATS_PUBLISH_MIN_COUNT records. A count stands for itself (trades, disputes, offers,
 * new accounts); the XMR volume of a cell is built from that cell's completed trades, so it goes
 * when they are fewer than the minimum (or are not in `rows`).
 */
export function publishable(rows: readonly StatsRow[]): StatsRow[] {
  const completed = new Map<string, bigint>();
  for (const r of rows) if (r.metric === 'trades_completed') completed.set(`${r.day}|${r.currency}|${r.method}`, BigInt(r.value));
  const min = BigInt(STATS_PUBLISH_MIN_COUNT);
  return rows.filter((r) => basis(r, completed) >= min);
}

// The trade purge deletes only trades the daily statistics already count (retention/tradePurge.ts).
// Test files that purge trades without running the collector mark every day as collected first.
import type pg from 'pg';

/**
 * Writes one `daily_stats` row (accounts_new = 0) for a far-future day, so the purge treats every
 * day up to it as collected. `daily_stats` is written once and never deleted (704): only for a test
 * database that never runs the collector itself.
 */
export async function markStatsCollected(db: Pick<pg.Pool, 'query'>, day = '2099-12-31'): Promise<void> {
  await db.query(`insert into daily_stats (day, metric, currency, method, value) values ($1::date, 'accounts_new', null, null, 0)`, [day]);
}

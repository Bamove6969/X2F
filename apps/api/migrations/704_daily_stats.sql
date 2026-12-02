-- Plan 7 Task 14 (owner: "collect now, publish later"; P7-A10): the daily aggregate statistics
-- (apps/api/src/stats/collect.ts). One row per UTC day, metric and, for the per-market metrics,
-- currency and payment method. Aggregates only (Global Constraints, "Statistics are aggregates
-- only"): no column names an account, a trade, an offer, a device or an address, and no row is
-- ever about one person. Kept indefinitely (they hold no personal data), so nothing purges them:
-- x2f_purge (104) is granted nothing here, and the rows are written once (the trigger below).
--
-- The plan's key is (day, metric, currency, method) with currency and method null for the
-- site-wide figure (new accounts). A primary key cannot hold a null, so the same key is a unique
-- constraint with `nulls not distinct` (PostgreSQL 15+): one site-wide row per day and metric.
create table daily_stats (
  day date not null,
  metric text not null check (metric in (
    'offers_live',
    'trades_started',
    'trades_completed',
    'trades_refunded_or_cancelled',
    'disputes_opened',
    'disputes_closed',
    'xmr_volume_atomic',
    'accounts_new'
  )),
  currency text check (char_length(currency) between 1 and 16),
  method text check (char_length(method) between 1 and 64),
  value numeric(30, 0) not null check (value >= 0),
  constraint daily_stats_key unique nulls not distinct (day, metric, currency, method),
  -- New accounts are counted site-wide only (P7-A10); every other figure is per currency and method.
  constraint daily_stats_dimensions check (
    (metric = 'accounts_new') = (currency is null and method is null)
    and (currency is null) = (method is null)
  )
);

-- Written once: a collected day is never recounted or removed (a later purge of the trades it was
-- built from must not change it), row by row or by TRUNCATE.
create function daily_stats_written_once() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $$
begin
  raise exception 'daily_stats is written once' using errcode = 'insufficient_privilege';
end
$$;

create trigger daily_stats_written_once
  before update or delete on daily_stats
  for each row execute function daily_stats_written_once();

create trigger daily_stats_no_truncate
  before truncate on daily_stats
  for each statement execute function daily_stats_written_once();

-- Settled-without-device proof, phase 2 (the device side; apps/web/src/escrow/settled.ts).
-- trades.settled_statement_expected: the moderation watcher's `settled` report was recorded for this
-- trade after the settled statement shipped (960), so the moderation service owes a signed settled
-- statement for its sweep. Set in the same transaction as the report (internal/routes.ts), never
-- cleared; the trade view sends it to both traders (`settledStatementExpected`). A trader's device
-- that took no part in the settlement then never takes the API's closed kind alone: without a
-- statement that verifies and whose tx it proves on its own daemon, it shows escrow-failed.
--
-- It is set when the report is recorded, never when the statement arrives, so a statement that is
-- slow to come never makes the trade look like one from before 960. And it can only add: the device
-- also expects a statement by itself for every trade the moderation key attested at or after
-- @x2f/trade SETTLED_STATEMENT_REQUIRED_FROM, whatever this column says (an API that clears it gains
-- nothing for those). Rows settled before this migration: false, except a trade that already holds a
-- statement (settled between 960 and 970).
alter table trades add column settled_statement_expected boolean not null default false;

update trades t set settled_statement_expected = true
 where exists (select 1 from settled_statements s where s.code = t.code);

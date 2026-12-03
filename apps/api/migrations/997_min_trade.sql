-- Owner decision (Jess, 2 Dec 2026): a minimum trade size. Since the 1% fee was split into two 0.5%
-- halves, each half pays its share of the Monero network fee, so a trade under about 67 network
-- fees (about 0.004 XMR on mainnet) can never be released or paid out on a buyer-wins ruling. The
-- exact number is still to be decided, so it is the owner's setting, on Task 8's one-row `settings`
-- (206), like the auto-assign minutes (910).
--
-- `min_trade_atomic`: the smallest trade, XMR atomic units (lead default 4,000,000,000 = 0.004 XMR;
-- 1 atomic unit to 1 XMR, @x2f/trade minTrade.ts MIN_TRADE_LOWEST_ATOMIC..MIN_TRADE_HIGHEST_ATOMIC).
-- Changed by the owner only (PUT /staff/v1/settings, perm settings.write, no key tap: it binds no
-- ruling), each change logged as `settings.changed` with its old and new value. Enforced by the API
-- (apps/api/src/trades/minTrade.ts): posting and relisting an offer whose smallest band is below it
-- at the rate a take would lock now (409 `below-min-trade`), and taking a trade below it (the same).
-- Offers already below it are not touched: a band that can never reach it is left off the lists,
-- and the take refuses any amount under it.
alter table settings
  add column min_trade_atomic bigint not null default 4000000000
    check (min_trade_atomic between 1 and 1000000000000);

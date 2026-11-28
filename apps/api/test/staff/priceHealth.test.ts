// Owner Q13 (6 Nov 2026): GET /staff/v1/price-health serves the owner dashboard's Price health
// data (`priceHealthBody`) on the staff API only (`stats.read`: owner only, `cache-control: no-store`).
// Real Postgres + buildStaffApi.
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Deps } from '../../src/app.js';
import { CURRENCY_EXPONENTS } from '../../src/price/currencies.js';
import { PRICE_FEED_DEFAULTS, createPriceFeed, type PriceQuote, type PriceSource } from '../../src/price/feed.js';
import { createFxRates, decimalToScaled, type FxSource } from '../../src/price/fx.js';
import { createMarketPrices, type MarketPrices } from '../../src/price/market.js';
import { priceHealthBody } from '../../src/price/routes.js';
import { seedAccount } from '../helpers/accounts.js';
import { StaffBrowser, errorOf, insertSession, seedStaff, staffApps, uniqueName } from '../helpers/staffApp.js';

const T0 = new Date('2026-11-12T09:00:00.000Z');
const MIN = 60_000;

function xmrStub(name: string, cents: () => bigint | Error): PriceSource {
  return {
    name,
    async fetchQuotes(): Promise<PriceQuote[]> {
      const v = cents();
      if (v instanceof Error) throw v;
      return [{ currency: 'USD', centsPerXmr: v }];
    },
  };
}

function fxStub(name: string, rates: () => Record<string, string> | Error): FxSource {
  return {
    name,
    async fetchRates() {
      const x = rates();
      if (x instanceof Error) throw x;
      return new Map(Object.entries(x).map(([c, v]) => [c, decimalToScaled(v)!]));
    },
  };
}

let now = T0;
let coingeckoUp = false;
let coinbaseUp = true;

let app: FastifyInstance;
let deps: Deps;
let prices: MarketPrices;
let close: () => Promise<void>;
let owner: StaffBrowser;

beforeAll(async () => {
  const clock = () => now;
  const xmr = createPriceFeed(
    [
      xmrStub('kraken', () => 33000n),
      xmrStub('bitfinex', () => 33010n),
      xmrStub('coingecko', () => (coingeckoUp ? 33005n : new Error('down'))),
    ],
    { ...PRICE_FEED_DEFAULTS, clock },
  );
  const fx = createFxRates(
    [
      fxStub('coinbase', () => (coinbaseUp ? { EUR: '0.90' } : new Error('timeout'))),
      fxStub('bitpay', () => ({ EUR: '0.91', JPY: '150.0' })),
    ],
    { clock },
  );
  prices = createMarketPrices({ xmr, fx, clock });
  ({ app, deps, close } = await staffApps({ prices, clock }));
  await prices.poll();

  const ownerId = (await seedStaff(deps, { role: 'owner' })).id;
  owner = new StaffBrowser(app).withSession((await insertSession(deps, ownerId, 'staff')).token);
});
afterAll(async () => close());

describe('GET /staff/v1/price-health', () => {
  it('owner receives 200 with the full priceHealthBody payload and cache-control: no-store', async () => {
    const res = await owner.get('/staff/v1/price-health');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');

    const body = res.json() as ReturnType<typeof priceHealthBody>;
    expect(body).toEqual(priceHealthBody(deps.prices));

    expect(body.xmr).toEqual([
      { name: 'kraken', lastGoodAt: T0.toISOString(), consecutiveFailures: 0, inUse: true },
      { name: 'bitfinex', lastGoodAt: T0.toISOString(), consecutiveFailures: 0, inUse: true },
      { name: 'coingecko', lastGoodAt: null, consecutiveFailures: 1, inUse: false },
    ]);
    expect(body.fx).toEqual([
      { name: 'coinbase', rank: 1, lastGoodAt: T0.toISOString(), consecutiveFailures: 0, stale: false, inUse: true, usedFor: ['EUR'] },
      { name: 'bitpay', rank: 2, lastGoodAt: T0.toISOString(), consecutiveFailures: 0, stale: false, inUse: true, usedFor: ['JPY'] },
    ]);
    expect(body.rejected).toEqual([]);
    expect(body.paused).toContain('GBP');
    expect(body.paused).not.toContain('EUR');
    expect(body.paused).not.toContain('JPY');
    expect(body.paused).not.toContain('USD');
    expect(body.coverage.EUR).toBe('market');
    expect(body.coverage.JPY).toBe('market');
    expect(body.coverage.USD).toBe('market');
    expect(body.coverage.GBP).toBeNull();
    expect(Object.keys(body.coverage)).toEqual(Object.keys(CURRENCY_EXPONENTS).sort());
    expect(body.settings).toEqual({ staleAfterMinutes: 60, sanityPercent: 10 });
  });

  it('reflects live source recovery and failures on subsequent polls', async () => {
    const T1 = new Date(T0.getTime() + MIN);
    now = T1;
    coingeckoUp = true;
    coinbaseUp = false;
    await prices.poll();

    const res = await owner.get('/staff/v1/price-health');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');

    const body = res.json() as ReturnType<typeof priceHealthBody>;
    expect(body).toEqual(priceHealthBody(deps.prices));
    expect(body.xmr[2]).toEqual({ name: 'coingecko', lastGoodAt: T1.toISOString(), consecutiveFailures: 0, inUse: true });
    expect(body.fx[0]).toEqual({
      name: 'coinbase', rank: 1, lastGoodAt: T0.toISOString(), consecutiveFailures: 1, stale: false, inUse: true, usedFor: ['EUR'],
    });
  });

  it('non-owner staff (senior, mod, helper) receive 403 forbidden', async () => {
    for (const role of ['senior', 'mod', 'helper'] as const) {
      const s = await seedStaff(deps, { role });
      const b = new StaffBrowser(app).withSession((await insertSession(deps, s.id, 'staff')).token);
      const res = await b.get('/staff/v1/price-health');
      expect(res.statusCode, `${role}: ${res.body}`).toBe(403);
      expect(errorOf(res), role).toBe('forbidden');
      expect(res.headers['cache-control'], role).toBe('no-store');
    }
  });

  it('unauthenticated callers and trader sessions receive 401 not-authenticated', async () => {
    const anon = await new StaffBrowser(app).get('/staff/v1/price-health');
    expect(anon.statusCode, anon.body).toBe(401);
    expect(errorOf(anon)).toBe('not-authenticated');
    expect(anon.headers['cache-control']).toBe('no-store');

    const traderId = await seedAccount(deps, { loginName: uniqueName('trader'), kind: 'trader' });
    const trader = new StaffBrowser(app).withSession((await insertSession(deps, traderId, 'trader')).token);
    const traderRes = await trader.get('/staff/v1/price-health');
    expect(traderRes.statusCode, traderRes.body).toBe(401);
    expect(errorOf(traderRes)).toBe('not-authenticated');
  });
});

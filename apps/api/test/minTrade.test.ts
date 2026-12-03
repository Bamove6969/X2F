import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { atomicForFiat, fiatCents } from '@x2f/trade';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Deps } from '../src/app.js';
import type { MarketPrices, MarketQuote } from '../src/price/market.js';
import { LIST_LIMIT, belowMinTradeEverywhere, type Flex } from '../src/offers/routes.js';
import { offerMinTradeRefusal, readMinTradeAtomic } from '../src/trades/minTrade.js';
import { makeVendor, seedAccount } from './helpers/accounts.js';
import { approvedLimit } from './helpers/limits.js';
import { insertOffer } from './helpers/offers.js';
import { tradeApp } from './helpers/tradeApp.js';
import { XMR, fakeAddress, seedReviews, seedTrade } from './helpers/trades.js';

// Owner decision (Jess, 2 Dec 2026): a minimum trade size, the owner's setting (migration 997,
// lead default 0.004 XMR). The API refuses posting or relisting an offer whose band starts below it
// at the rate a take would lock now, and taking a trade below it (409 `below-min-trade`
// `{ minAtomic }`); a band that can never reach it is left off the lists. Real Postgres (one
// database per file), a fake USD market at $330.00 / XMR.

const DAY = 86_400_000;
const MARKET = 33_000n;
const DEFAULT_MIN = 4_000_000_000n;

function quote(currency: string): MarketQuote | null {
  if (currency !== 'USD') return null;
  return { price: { currency, centsPerXmr: MARKET }, at: new Date('2026-10-17T11:59:00Z'), sources: 3, exponent: 2, usdCentsPerXmr: MARKET, fx: null };
}

const prices: MarketPrices = {
  current: (c) => quote(c)?.price ?? null,
  quote,
  health: () => ({}) as unknown as ReturnType<MarketPrices['health']>,
  poll: async () => {},
  start: () => {},
  stop: async () => {},
};

let app: FastifyInstance;
let deps: Deps;
let trader: Awaited<ReturnType<typeof tradeApp>>['trader'];
type Who = Awaited<ReturnType<typeof trader>> & { wallet: string };
let viewer: Who;

beforeAll(async () => {
  ({ app, deps, trader } = await tradeApp({}, { prices }));
  // Graduated (no starter caps) at 2 completed trades, as take.test.ts.
  await deps.db.query(
    `insert into owner_settings (key, value, updated_at) values ('building_min_trades', 1, now()), ('graduated_min_trades', 2, now())`,
  );
  viewer = await person();
});
afterAll(async () => {
  await app.close();
});
beforeEach(async () => {
  await setMin(null);
});

/** The owner's minimum, as the staff route writes it (null: the column's default). */
async function setMin(v: bigint | null): Promise<void> {
  if (v === null) await deps.db.query('update settings set min_trade_atomic = default');
  else await deps.db.query('update settings set min_trade_atomic = $1', [v.toString()]);
}

/** A Graduated trader (40 days, 2 released trades) with one usable wallet. */
async function person(): Promise<Who> {
  const t = await trader();
  const now = deps.clock();
  const { rows } = await deps.db.query<{ id: string }>(
    `insert into wallets (account_id, app, label, address, created_at, usable_from) values ($1, 'feather', 'Main', $2, $3, $4) returning id`,
    [t.id, fakeAddress(), new Date(now.getTime() - 2 * DAY), new Date(now.getTime() - DAY)],
  );
  await deps.db.query('update accounts set created_at = $2 where id = $1', [t.id, new Date(now.getTime() - 40 * DAY)]);
  for (let i = 0; i < 2; i++) {
    const other = await seedAccount(deps, { loginName: `mt${Math.random().toString(36).slice(2, 12)}` });
    const { code } = await seedTrade(deps, { sellerId: t.id, buyerId: other, poster: 'seller' });
    await deps.db.query(`update trades set state = 'released', closed_at = $2 where code = $1`, [code, now]);
    await seedReviews(deps, code);
  }
  await makeVendor(deps, t.id);
  return { ...t, wallet: rows[0]!.id };
}

const ZELLE = { methodId: 'ZELLE', adjustBps: 0, instructions: '' };
const PAYPAL_PLUS_2 = { methodId: 'PAYPAL', adjustBps: 200, instructions: '' };

/** A sell offer in USD at the market (margin 0): `min`/`max` atomic units (XMR) or whole dollars (fiat). */
function offer(unit: 'xmr' | 'fiat', min: string, max: string, methods: unknown[] = [ZELLE]): Record<string, unknown> {
  return { side: 'sell', amountUnit: unit, terms: '', currencies: [{ currency: 'USD', bands: [{ min, max, marginBps: 0, minTrades: null }] }], methods };
}

const refusal = (res: { statusCode: number; json(): unknown }) => {
  const b = res.json() as { error?: string; minAtomic?: string };
  return { status: res.statusCode, error: b.error, minAtomic: b.minAtomic };
};
const BELOW = (min = DEFAULT_MIN) => ({ status: 409, error: 'below-min-trade', minAtomic: min.toString() });

async function posted(who: Who, body: Record<string, unknown>): Promise<string> {
  const res = await who.browser.post('/v1/offers', body);
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { id: string }).id;
}

/** A take at the market rate (margin 0). */
function takeBody(who: Who, amountAtomic: bigint): Record<string, unknown> {
  return {
    amountAtomic: amountAtomic.toString(), walletId: who.wallet, centsPerXmr: MARKET.toString(),
    fiatCents: fiatCents(amountAtomic, { currency: 'USD', centsPerXmr: MARKET }).toString(), methodId: 'ZELLE', currency: 'USD',
  };
}

describe('the setting', () => {
  it('defaults to 0.004 XMR (migration 997) and the column keeps it within 1 atomic unit to 1 XMR', async () => {
    expect(await readMinTradeAtomic(deps.db)).toBe(DEFAULT_MIN);
    await expect(deps.db.query('update settings set min_trade_atomic = 0')).rejects.toThrow(/check/);
    await expect(deps.db.query('update settings set min_trade_atomic = 1000000000001')).rejects.toThrow(/check/);
  });

  it('GET /v1/site carries it for a signed-in trader', async () => {
    expect((await viewer.browser.get('/v1/site')).json()).toMatchObject({ minTradeAtomic: '4000000000' });
    await setMin(10_000_000_000n);
    expect((await viewer.browser.get('/v1/site')).json()).toMatchObject({ minTradeAtomic: '10000000000' });
  });
});

describe('posting an offer', () => {
  it('XMR: a band starting below the minimum is refused; at it and above it posts', async () => {
    const p = await person();
    const count = async () => (await deps.db.query<{ n: number }>('select count(*)::int as n from offers where account_id = $1', [p.id])).rows[0]!.n;
    const before = await count();
    expect(refusal(await p.browser.post('/v1/offers', offer('xmr', (DEFAULT_MIN - 1n).toString(), XMR.toString())))).toEqual(BELOW());
    // Nothing was written for the refused one.
    expect(await count()).toBe(before);
    await posted(p, offer('xmr', DEFAULT_MIN.toString(), XMR.toString()));
    await posted(p, offer('xmr', (DEFAULT_MIN + 1n).toString(), XMR.toString()));
    expect(await count()).toBe(before + 2);
  });

  it('fiat: the band start is converted to XMR at the rate a take would lock (floored); at, below and above', async () => {
    // $2.00 buys 6,060,606,060 atomic units at $330 (floored): make that exactly the minimum.
    const at = atomicForFiat(200n, { currency: 'USD', centsPerXmr: MARKET });
    expect(at).toBe(6_060_606_060n);
    const p = await person();
    await setMin(at + 1n);
    expect(refusal(await p.browser.post('/v1/offers', offer('fiat', '2', '100')))).toEqual(BELOW(at + 1n));
    await setMin(at);
    await posted(p, offer('fiat', '2', '100'));
    await setMin(at - 1n);
    await posted(p, offer('fiat', '2', '100'));
  });

  it('fiat: a method that raises the price makes the same start buy less XMR, so it is refused', async () => {
    const at = atomicForFiat(200n, { currency: 'USD', centsPerXmr: MARKET });
    await setMin(at);
    const p = await person();
    expect(refusal(await p.browser.post('/v1/offers', offer('fiat', '2', '100', [ZELLE, PAYPAL_PLUS_2])))).toEqual(BELOW(at));
    // A band for Zelle only is judged at Zelle's price.
    const body = offer('fiat', '2', '100', [ZELLE, PAYPAL_PLUS_2]);
    (body.currencies as { bands: Record<string, unknown>[] }[])[0]!.bands = [
      { min: '2', max: '100', marginBps: 0, minTrades: null, methodIds: ['ZELLE'] },
      { min: '3', max: '100', marginBps: 0, minTrades: null, methodIds: ['PAYPAL'] },
    ];
    await posted(p, body);
  });

  it('a currency with no market price is not judged at post (the take checks every trade); an XMR band needs no price', () => {
    const none = { current: () => null };
    const cur = [{ currency: 'EUR', tiers: [{ min: '100', marginBps: 0, methodIds: null }] }];
    expect(offerMinTradeRefusal('fiat', cur, [{ ...ZELLE, currencies: ['EUR'] }], none, DEFAULT_MIN)).toBeNull();
    expect(offerMinTradeRefusal('xmr', [{ currency: 'EUR', tiers: [{ min: '1', marginBps: 0, methodIds: null }] }], [{ ...ZELLE, currencies: ['EUR'] }], none, DEFAULT_MIN)).toBe('below-min-trade');
  });
});

describe('an offer from before the minimum (or before it was raised)', () => {
  /** Posted while the minimum was 1 atomic unit: 0.001 to 0.002 XMR, wholly below today's default. */
  async function oldOffer(p: Who): Promise<string> {
    await setMin(1n);
    const id = await posted(p, offer('xmr', '1000000000', '2000000000'));
    await setMin(null);
    return id;
  }

  it('is not deleted or changed; it is left off the lists, and only its poster sees it', async () => {
    const p = await person();
    const id = await oldOffer(p);
    expect((await deps.db.query('select status from offers where id = $1', [id])).rows[0]).toEqual({ status: 'live' });
    const list = (await viewer.browser.get('/v1/offers?side=sell&method=ZELLE&currency=USD')).json() as { id: string }[];
    expect(list.map((c) => c.id)).not.toContain(id);
    expect((await viewer.browser.get(`/v1/offers/${id}`)).statusCode).toBe(404);
    expect((await p.browser.get(`/v1/offers/${id}`)).statusCode).toBe(200);
  });

  it('a band that still reaches the minimum stays listed, with its own range', async () => {
    const p = await person();
    await setMin(1n);
    const id = await posted(p, offer('xmr', '1000000000', XMR.toString()));
    await setMin(null);
    const list = (await viewer.browser.get('/v1/offers?side=sell&method=ZELLE&currency=USD')).json() as { id: string; minAtomic: string }[];
    expect(list.find((c) => c.id === id)).toMatchObject({ minAtomic: '1000000000' });
  });

  it('is refused at take below the minimum; at it and above it the take goes through', async () => {
    const p = await person();
    await setMin(1n);
    const id = await posted(p, offer('xmr', '1000000000', XMR.toString()));
    await setMin(null);
    const low = await person();
    expect(refusal(await low.browser.post(`/v1/offers/${id}/take`, takeBody(low, DEFAULT_MIN - 1n)))).toEqual(BELOW());
    expect((await deps.db.query<{ n: number }>('select count(*)::int as n from trades where offer_id = $1', [id])).rows[0]!.n).toBe(0);
    const atMin = await person();
    const res = await atMin.browser.post(`/v1/offers/${id}/take`, takeBody(atMin, DEFAULT_MIN));
    expect(res.statusCode, res.body).toBe(200);
    const above = await person();
    const res2 = await above.browser.post(`/v1/offers/${id}/take`, takeBody(above, DEFAULT_MIN + 1n));
    expect(res2.statusCode, res2.body).toBe(200);
  });

  it('a fiat take is judged by its XMR: $1.31 at $330 is under 0.004 XMR, $1.32 is exactly it', async () => {
    const p = await person();
    // $1 buys 0.00303 XMR: refused at today's minimum, so it is posted under a lower one.
    expect(refusal(await p.browser.post('/v1/offers', offer('fiat', '1', '100')))).toEqual(BELOW());
    await setMin(1n);
    const fiatId = await posted(p, offer('fiat', '1', '100'));
    await setMin(null);
    const t1 = await person();
    const below = atomicForFiat(131n, { currency: 'USD', centsPerXmr: MARKET });
    expect(refusal(await t1.browser.post(`/v1/offers/${fiatId}/take`, takeBody(t1, below)))).toEqual(BELOW());
    const t2 = await person();
    const exact = atomicForFiat(132n, { currency: 'USD', centsPerXmr: MARKET });
    expect(exact).toBe(DEFAULT_MIN);
    const res = await t2.browser.post(`/v1/offers/${fiatId}/take`, takeBody(t2, exact));
    expect(res.statusCode, res.body).toBe(200);
  });

  it('turning it back on is refused (PATCH and My offers), and turning it off always works', async () => {
    const p = await person();
    const id = await oldOffer(p);
    expect((await p.browser.patch(`/v1/offers/${id}`, { status: 'paused' })).statusCode).toBe(200);
    expect(refusal(await p.browser.patch(`/v1/offers/${id}`, { status: 'live' }))).toEqual(BELOW());
    const bulk = await p.browser.post('/v1/account/offers/status', { ids: [id], status: 'live' });
    expect(bulk.statusCode, bulk.body).toBe(200);
    expect((bulk.json() as { results: unknown[] }).results).toEqual([{ id, status: 'paused', refused: 'below-min-trade' }]);
    expect((await deps.db.query('select status from offers where id = $1', [id])).rows[0]).toEqual({ status: 'paused' });
    // With the minimum lowered again (the owner's call), it turns on.
    await setMin(1n);
    expect((await p.browser.patch(`/v1/offers/${id}`, { status: 'live' })).statusCode).toBe(200);
  });
});

describe('GET /v1/methods (the counts and best rates match the lists)', () => {
  const VENMO = { methodId: 'VENMO', adjustBps: 0, instructions: '' };

  async function venmo(who: Who): Promise<{ offers: number; bestRate: string | null } | undefined> {
    const res = await who.browser.get('/v1/methods?side=sell&currency=USD');
    expect(res.statusCode, res.body).toBe(200);
    return (res.json() as { live: { id: string; offers: number; bestRate: string | null }[] }).live.find((m) => m.id === 'VENMO');
  }

  it('an offer the minimum hides is not counted, and a hidden band gives no best rate', async () => {
    const p = await person();
    const looker = await person();
    const MIN = 10_000_000_000n; // 0.01 XMR: $3.30 at the market
    await setMin(1n);
    // 0.001 to 0.002 XMR: wholly below 0.01 XMR, so hidden.
    await posted(p, offer('xmr', '1000000000', '2000000000', [VENMO]));
    // $1 to $1.99 at 10% under the market ($297.00) never reaches 0.01 XMR; $2 to $100 at 5% over
    // ($346.50) does.
    const body = offer('fiat', '1', '1', [VENMO]);
    (body.currencies as { bands: Record<string, unknown>[] }[])[0]!.bands = [
      { min: '1', max: '1', marginBps: -1000, minTrades: null },
      { min: '2', max: '100', marginBps: 500, minTrades: null },
    ];
    await posted(p, body);
    // Under a minimum of 1 atomic unit both are listed, the best at the cheap band.
    expect(await venmo(looker)).toMatchObject({ offers: 2, bestRate: '29700' });
    // Under 0.01 XMR: only the second, at its reachable band.
    await setMin(MIN);
    expect(await venmo(looker)).toMatchObject({ offers: 1, bestRate: '34650' });
    // The list agrees.
    const list = (await looker.browser.get('/v1/offers?side=sell&method=VENMO&currency=USD')).json() as unknown[];
    expect(list).toHaveLength(1);
    // The poster still counts their own, as they see them on the list.
    expect(await venmo(p)).toMatchObject({ offers: 2 });
  });
});

describe('belowMinTradeEverywhere (a band counts only for the methods it is offered with)', () => {
  type Band = { min: string; max: string; methodIds: string[] | null };
  /** A fiat USD offer (cents) with ZELLE at the market ($330.00) and PAYPAL at +2% ($336.60). */
  function flex(bands: Band[]): Flex {
    return {
      currencies: [{ currency: 'USD', tiers: bands.map((b) => ({ ...b, marginBps: 0, minTrades: null })) }],
      methods: [
        { methodId: 'ZELLE', instructions: '', adjustBps: 0, currencies: ['USD'], byCurrency: {} },
        { methodId: 'PAYPAL', instructions: '', adjustBps: 200, currencies: ['USD'], byCurrency: {} },
      ],
    };
  }
  const judge = (bands: Band[]) => belowMinTradeEverywhere('fiat', flex(bands), prices, DEFAULT_MIN);
  // $1.33 buys 0.00403 XMR at ZELLE's $330.00 (reaches 0.004 XMR) but 0.00395 at PAYPAL's $336.60
  // (does not); $1 buys 0.00303 at either (never reaches).
  const LOW_ALL: Band = { min: '100', max: '100', methodIds: null };

  it("a band only for PAYPAL that reaches the minimum at ZELLE's rate (not its own) and a low band for all: hidden", () => {
    // Were the band judged for ZELLE, its reach at ZELLE's rate would wrongly list the offer.
    expect(judge([{ min: '101', max: '133', methodIds: ['PAYPAL'] }, LOW_ALL])).toBe(true);
  });

  it('a band only for ZELLE that reaches the minimum with ZELLE, and a low band for all: listed (for ZELLE)', () => {
    expect(judge([{ min: '101', max: '133', methodIds: ['ZELLE'] }, LOW_ALL])).toBe(false);
  });

  it('vice versa: a band for all methods that reaches the minimum and a low band for one method: listed', () => {
    expect(judge([{ min: '100', max: '100', methodIds: ['ZELLE'] }, { min: '101', max: '10000', methodIds: null }])).toBe(false);
  });

  it('vice versa: a band for one method that reaches with neither method, and a low band for all: hidden', () => {
    expect(judge([{ min: '100', max: '100', methodIds: ['ZELLE'] }, { min: '101', max: '131', methodIds: null }])).toBe(true);
  });
});

describe('GET /v1/offers: the limit and the order count only the bands shown (item 43)', () => {
  // Buying offers: no other test in this file posts one, so these lists hold only this block's offers.
  type Band = { min: bigint; max: bigint; marginBps: number };
  type Spec = { unit: 'xmr' | 'fiat'; bands: Band[]; at: Date };
  const XMR_LOW: Band = { min: 1_000_000_000n, max: 2_000_000_000n, marginBps: 0 }; // wholly below 0.004 XMR
  const xmrOk = (marginBps: number): Band => ({ min: DEFAULT_MIN, max: XMR, marginBps });

  /** Live buying offers of `accountId` in USD for `method`, written straight to the tables (as posted); their ids in order. */
  async function bulk(accountId: string, method: string, specs: Spec[]): Promise<string[]> {
    const ids = specs.map(() => randomUUID());
    await deps.db.query(
      `insert into offers (id, account_id, side, price_mode, amount_unit, terms, status, created_at, updated_at)
       select id, $1, 'buy', 'market', u, '', 'live', at, at from unnest($2::uuid[], $3::text[], $4::timestamptz[]) as x(id, u, at)`,
      [accountId, ids, specs.map((s) => s.unit), specs.map((s) => s.at)],
    );
    await deps.db.query(`insert into offer_currencies (offer_id, position, currency) select id, 0, 'USD' from unnest($1::uuid[]) as x(id)`, [ids]);
    const tiers = specs.flatMap((s, i) => s.bands.map((b, position) => ({ id: ids[i]!, position, ...b })));
    await deps.db.query(
      `insert into offer_tiers (offer_id, currency, position, min_amount, max_amount, margin_bps)
       select o, 'USD', p, mn, mx, mg from unnest($1::uuid[], $2::int[], $3::numeric[], $4::numeric[], $5::int[]) as x(o, p, mn, mx, mg)`,
      [tiers.map((t) => t.id), tiers.map((t) => t.position), tiers.map((t) => t.min.toString()), tiers.map((t) => t.max.toString()), tiers.map((t) => t.marginBps)],
    );
    await deps.db.query(`insert into offer_methods (offer_id, position, method_id, instructions, adjust_bps) select id, 0, $2, '', 0 from unnest($1::uuid[]) as x(id)`, [ids, method]);
    await deps.db.query(`insert into offer_method_currencies (offer_id, method_id, currency) select id, $2, 'USD' from unnest($1::uuid[]) as x(id)`, [ids, method]);
    // Fresh statistics, as autovacuum keeps them: planned on none, a thousand new rows make the list's
    // query a nested loop over every pair of them.
    await deps.db.query('analyze offers, offer_currencies, offer_tiers, offer_methods, offer_method_currencies');
    return ids;
  }

  type Card = { id: string; rate: string };
  async function list(who: Who, method: string, sort = 'best'): Promise<Card[]> {
    const res = await who.browser.get(`/v1/offers?side=buy&method=${method}&currency=USD&sort=${sort}`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as Card[];
  }
  /** The rate a card shows at a margin (the market's $330.00, rounded half up). */
  const rateAt = (bps: number) => ((MARKET * BigInt(10_000 + bps) * 2n + 10_000n) / 20_000n).toString();

  it('a full page of LIST_LIMIT whatever the minimum and account limits hide, in the order of the rates shown, each offer once', async () => {
    const poster = await person();
    const limited = await person();
    await approvedLimit(deps, limited.id, { capUsd: 300 });
    const t0 = deps.clock().getTime();
    const at = (n: number) => new Date(t0 - DAY - n * 1000);
    // 520 listed offers at −10.00% … −4.81% (one basis point apart: one rate each); every tenth also
    // has a band the minimum hides at +30%, which the database's order cannot leave out.
    const visible = Array.from({ length: 520 }, (_, i): Spec => ({
      unit: 'xmr', at: at(i), bands: i % 10 === 0 ? [{ ...XMR_LOW, marginBps: 3000 }, xmrOk(-1000 + i)] : [xmrOk(-1000 + i)],
    }));
    const shownIds = await bulk(poster.id, 'VENMO', visible);
    // Hidden from everyone else and better priced than any listed offer: 400 wholly below the
    // minimum (+20%) and 300 wholly above their poster's $300 limit ($500 to $900 at +25%), more than
    // the first read of the database, then 600 listed below them all (−40%).
    await bulk(poster.id, 'VENMO', Array.from({ length: 400 }, (_, i) => ({ unit: 'xmr', at: at(i), bands: [{ ...XMR_LOW, marginBps: 2000 }] })));
    await bulk(limited.id, 'VENMO', Array.from({ length: 300 }, (_, i) => ({ unit: 'fiat', at: at(i), bands: [{ min: 50_000n, max: 90_000n, marginBps: 2500 }] })));
    await bulk(poster.id, 'VENMO', Array.from({ length: 600 }, (_, i) => ({ unit: 'xmr', at: at(i), bands: [xmrOk(-4000)] })));

    // Buying offers: the highest rate first, so −4.81% down to −9.80%.
    const expected = shownIds.map((id, i) => ({ id, rate: rateAt(-1000 + i) })).reverse().slice(0, LIST_LIMIT);
    for (const sort of ['best', 'online', 'trades']) {
      const cards = await list(viewer, 'VENMO', sort);
      expect(cards, sort).toHaveLength(LIST_LIMIT);
      expect(new Set(cards.map((c) => c.id)).size, sort).toBe(LIST_LIMIT);
      expect(cards.map((c) => ({ id: c.id, rate: c.rate })), sort).toEqual(expected);
    }
    // The poster's own list hides nothing (as before): their 52 offers at +30% first, the 400 at +20%,
    // then the rest of the listed ones from −4.81%.
    const own = (await list(poster, 'VENMO')).map((c) => c.rate);
    const rest = shownIds.map((_, i) => i).filter((i) => i % 10 !== 0).reverse().slice(0, LIST_LIMIT - 452).map((i) => rateAt(-1000 + i));
    expect(own).toEqual([...Array(52).fill(rateAt(3000)), ...Array(400).fill(rateAt(2000)), ...rest]);
  });

  it('a page is closed only once no offer still unread could come before a card on it', async () => {
    const poster = await person();
    const t0 = deps.clock().getTime();
    const at = (n: number) => new Date(t0 - DAY - n * 1000);
    // 520 offers read first for a hidden band at +30%, shown at −10.00% … −4.81%; then 100 at
    // +1.00% … +0.01%, more than the first read has room for.
    const behind = await bulk(poster.id, 'ZELLE', Array.from({ length: 520 }, (_, i): Spec => ({
      unit: 'xmr', at: at(i), bands: [{ ...XMR_LOW, marginBps: 3000 }, xmrOk(-1000 + i)],
    })));
    const ahead = await bulk(poster.id, 'ZELLE', Array.from({ length: 100 }, (_, i): Spec => ({ unit: 'xmr', at: at(i), bands: [xmrOk(100 - i)] })));
    const expected = [
      ...ahead.map((id, i) => ({ id, rate: rateAt(100 - i) })),
      ...behind.map((id, i) => ({ id, rate: rateAt(-1000 + i) })).reverse(),
    ].slice(0, LIST_LIMIT);
    expect((await list(viewer, 'ZELLE')).map((c) => ({ id: c.id, rate: c.rate }))).toEqual(expected);
  });

  it("an offer is placed by the rate its card shows, not by a band the minimum or the poster's limit hides", async () => {
    const plain = await person();
    const limited = await person();
    await approvedLimit(deps, limited.id, { capUsd: 300 });
    const at = deps.clock();
    // $50 to $100 at +1%, and $500 to $900 at +30%: wholly above the $300 limit, so the card shows +1%.
    const [capped] = await bulk(limited.id, 'PAYPAL', [{ unit: 'fiat', at, bands: [{ min: 5_000n, max: 10_000n, marginBps: 100 }, { min: 50_000n, max: 90_000n, marginBps: 3000 }] }]);
    // A band below the minimum at +40%, and one that reaches it at +2%: the card shows +2%.
    const [low] = await bulk(plain.id, 'PAYPAL', [{ unit: 'xmr', at, bands: [{ ...XMR_LOW, marginBps: 4000 }, xmrOk(200)] }]);
    const [mid] = await bulk(plain.id, 'PAYPAL', [{ unit: 'xmr', at, bands: [xmrOk(150)] }]);
    expect((await list(viewer, 'PAYPAL')).map((c) => ({ id: c.id, rate: c.rate }))).toEqual([
      { id: low, rate: rateAt(200) }, { id: mid, rate: rateAt(150) }, { id: capped, rate: rateAt(100) },
    ]);
  });
});

describe("the profile's Offers (n) counts only the offers another trader is shown (item 44)", () => {
  async function offersOn(who: Who, of: Who): Promise<number> {
    const res = await who.browser.get(`/v1/traders/${encodeURIComponent(of.tradeTag)}`);
    expect(res.statusCode, res.body).toBe(200);
    return (res.json() as { offers: number }).offers;
  }
  const raw = (p: Who, o: Partial<Parameters<typeof insertOffer>[1]>) =>
    insertOffer(deps.db, { accountId: p.id, side: 'sell', methodId: 'ZELLE', currency: 'USD', amountUnit: 'xmr', min: DEFAULT_MIN, max: XMR, ...o });

  it('not one no band of which can reach the minimum trade size; the poster sees the same count', async () => {
    const p = await person();
    await setMin(1n);
    await posted(p, offer('xmr', '1000000000', '2000000000'));
    await posted(p, offer('xmr', '1000000000', XMR.toString()));
    expect(await offersOn(viewer, p)).toBe(2);
    await setMin(null);
    expect(await offersOn(viewer, p)).toBe(1);
    expect(await offersOn(p, p)).toBe(1);
  });

  it("not one wholly above the poster's account limit", async () => {
    const p = await person();
    await approvedLimit(deps, p.id, { capUsd: 300 });
    // $500 to $900, and $50 to $100.
    await raw(p, { amountUnit: 'fiat', min: 50_000, max: 90_000 });
    await raw(p, { amountUnit: 'fiat', min: 5_000, max: 10_000 });
    expect(await offersOn(viewer, p)).toBe(1);
  });

  it('not one listed only in a currency with no market price now, or only with a method that may not be offered now', async () => {
    const p = await person();
    await raw(p, { currency: 'EUR' }); // this file's market prices only USD
    await raw(p, { methodId: 'SBP' }); // banned (owner 12 Nov): never available
    expect(await offersOn(viewer, p)).toBe(0);
    await raw(p, {});
    expect(await offersOn(viewer, p)).toBe(1);
  });
});

describe('Away', () => {
  it('turning Away off leaves an offer below the minimum paused, and says why', async () => {
    const p = await person();
    await setMin(1n);
    const low = await posted(p, offer('xmr', '1000000000', '2000000000'));
    const ok = await posted(p, offer('xmr', DEFAULT_MIN.toString(), XMR.toString()));
    await setMin(null);
    const on = await p.browser.put('/v1/account/away', { away: true });
    expect(on.statusCode, on.body).toBe(200);
    const off = await p.browser.put('/v1/account/away', { away: false });
    expect(off.statusCode, off.body).toBe(200);
    const resumed = (off.json() as { resumed: { id: string; status: string; refused?: string }[] }).resumed;
    expect([...resumed].sort((x, y) => x.id.localeCompare(y.id))).toEqual(
      [{ id: low, status: 'paused', refused: 'below-min-trade' }, { id: ok, status: 'live' }].sort((x, y) => x.id.localeCompare(y.id)),
    );
    const { rows } = await deps.db.query<{ id: string; status: string }>('select id, status from offers where id = any($1)', [[low, ok]]);
    expect(Object.fromEntries(rows.map((r) => [r.id, r.status]))).toEqual({ [low]: 'paused', [ok]: 'live' });
  });
});

describe('My offers (GET /v1/account/offers)', () => {
  type Mine = { id: string; status: string; hidden?: string; minTradeAtomic?: string };
  async function mine(who: Who): Promise<Map<string, Mine>> {
    const res = await who.browser.get('/v1/account/offers');
    expect(res.statusCode, res.body).toBe(200);
    return new Map((res.json() as Mine[]).map((o) => [o.id, o]));
  }

  it('says `below-min-trade` (with the minimum) only on a live offer no band of which can reach it', async () => {
    const p = await person();
    await setMin(1n);
    // 0.001 to 0.002 XMR, and $1 to $1 (0.00303 XMR at $330): wholly below 0.004 XMR.
    const lowXmr = await posted(p, offer('xmr', '1000000000', '2000000000'));
    const lowFiat = await posted(p, offer('fiat', '1', '1'));
    // Starts below it but reaches it: still listed, so not hidden.
    // (Three offers: the per-side cap.)
    const straddles = await posted(p, offer('xmr', '1000000000', XMR.toString()));
    // Under a minimum of 1 atomic unit nothing is hidden.
    for (const o of (await mine(p)).values()) expect(o.hidden, o.id).toBeUndefined();
    await setMin(null);
    const all = await mine(p);
    expect(all.get(lowXmr)).toMatchObject({ status: 'live', hidden: 'below-min-trade', minTradeAtomic: DEFAULT_MIN.toString() });
    expect(all.get(lowFiat)).toMatchObject({ status: 'live', hidden: 'below-min-trade', minTradeAtomic: DEFAULT_MIN.toString() });
    expect(all.get(straddles)!.hidden).toBeUndefined();
    expect(all.get(straddles)!.minTradeAtomic).toBeUndefined();
    // The lists agree: another trader sees only the one that can reach the minimum.
    const list = (await viewer.browser.get('/v1/offers?side=sell&method=ZELLE&currency=USD')).json() as { id: string }[];
    const ids = new Set(list.map((c) => c.id));
    expect([lowXmr, lowFiat, straddles].map((id) => ids.has(id))).toEqual([false, false, true]);
    // A paused offer is hidden from everyone anyway: no reason.
    expect((await p.browser.patch(`/v1/offers/${lowXmr}`, { status: 'paused' })).statusCode).toBe(200);
    const after = (await mine(p)).get(lowXmr)!;
    expect(after.status).toBe('paused');
    expect(after.hidden).toBeUndefined();
    expect(after.minTradeAtomic).toBeUndefined();
  });

  const raw = (p: Who, o: Partial<Parameters<typeof insertOffer>[1]>) =>
    insertOffer(deps.db, { accountId: p.id, side: 'sell', methodId: 'ZELLE', currency: 'USD', amountUnit: 'xmr', min: DEFAULT_MIN, max: XMR, ...o });
  /** Adds `currency` to offer `id` with one band (atomic units) and `methodId` offered in it (added to the offer if new). */
  async function addPair(id: string, currency: string, methodId: string, min: bigint, max: bigint): Promise<void> {
    await deps.db.query(`insert into offer_currencies (offer_id, position, currency) values ($1, 1, $2)`, [id, currency]);
    await deps.db.query(`insert into offer_tiers (offer_id, currency, position, min_amount, max_amount, margin_bps) values ($1, $2, 0, $3, $4, 0)`, [id, currency, min.toString(), max.toString()]);
    await deps.db.query(`insert into offer_methods (offer_id, position, method_id, instructions, adjust_bps) values ($1, 1, $2, '', 0) on conflict do nothing`, [id, methodId]);
    await deps.db.query(`insert into offer_method_currencies (offer_id, method_id, currency) values ($1, $2, $3)`, [id, methodId, currency]);
  }
  /** Whether another trader is shown `id` in any list it could be in (sell, USD/EUR, ZELLE/SBP/PAYPAL). */
  async function seenByOthers(id: string): Promise<boolean> {
    for (const currency of ['USD', 'EUR']) {
      for (const method of ['ZELLE', 'SBP', 'PAYPAL']) {
        const res = await viewer.browser.get(`/v1/offers?side=sell&method=${method}&currency=${currency}`);
        if (res.statusCode === 200 && (res.json() as { id: string }[]).some((c) => c.id === id)) return true;
      }
    }
    return false;
  }

  it('says `no-priced-method` when its available method is only in an unpriced currency and its priced one only has an unavailable method', async () => {
    const p = await person();
    // EUR (no market price here) with ZELLE, and USD (priced) with SBP (banned: never available).
    const split = await raw(p, { currency: 'EUR' });
    await addPair(split, 'USD', 'SBP', DEFAULT_MIN, XMR);
    // The same with ZELLE in USD too: shown in USD/ZELLE, so no reason.
    const fine = await raw(p, { currency: 'EUR' });
    await addPair(fine, 'USD', 'ZELLE', DEFAULT_MIN, XMR);
    const all = await mine(p);
    expect(all.get(split)).toMatchObject({ status: 'live', hidden: 'no-priced-method' });
    expect(all.get(split)!.minTradeAtomic).toBeUndefined();
    expect(all.get(fine)!.hidden).toBeUndefined();
    expect([await seenByOthers(split), await seenByOthers(fine)]).toEqual([false, true]);
  });

  it('an available method in a priced currency with no band for it (its only band is for a method now unavailable) says `no-priced-method`', async () => {
    const p = await person();
    const id = await raw(p, { currency: 'EUR' });
    await deps.db.query(`insert into offer_currencies (offer_id, position, currency) values ($1, 1, 'USD')`, [id]);
    await deps.db.query(`insert into offer_methods (offer_id, position, method_id, instructions, adjust_bps) values ($1, 1, 'SBP', '', 0)`, [id]);
    await deps.db.query(`insert into offer_method_currencies (offer_id, method_id, currency) values ($1, 'SBP', 'USD'), ($1, 'ZELLE', 'USD')`, [id]);
    await deps.db.query(`insert into offer_tiers (offer_id, currency, position, min_amount, max_amount, margin_bps, method_ids) values ($1, 'USD', 0, $2, $3, 0, array['SBP'])`, [id, DEFAULT_MIN.toString(), XMR.toString()]);
    const got = (await mine(p)).get(id)!;
    expect(got).toMatchObject({ status: 'live', hidden: 'no-priced-method' });
    expect(got.minTradeAtomic).toBeUndefined();
    expect(await seenByOthers(id)).toBe(false);
  });

  it("says `over-account-limit` when the poster's own limit leaves no band, and `below-min-trade` when the minimum already does", async () => {
    const p = await person();
    await approvedLimit(deps, p.id, { capUsd: 300 });
    // $500 to $900: wholly above the $300 limit, every band reaching the minimum.
    const over = await raw(p, { amountUnit: 'fiat', min: 50_000, max: 90_000 });
    // $50 to $100: within it.
    const within = await raw(p, { amountUnit: 'fiat', min: 5_000, max: 10_000 });
    // $1 to $1 (below the minimum) and nothing else: the minimum says why, not the limit.
    const low = await raw(p, { amountUnit: 'fiat', min: 100, max: 100 });
    const all = await mine(p);
    expect(all.get(over)).toMatchObject({ status: 'live', hidden: 'over-account-limit' });
    expect(all.get(over)!.minTradeAtomic).toBeUndefined();
    expect(all.get(within)!.hidden).toBeUndefined();
    expect(all.get(low)).toMatchObject({ hidden: 'below-min-trade', minTradeAtomic: DEFAULT_MIN.toString() });
    expect([await seenByOthers(over), await seenByOthers(within), await seenByOthers(low)]).toEqual([false, true, false]);
  });

  it("a poster's limit below the minimum trade size hides an offer whose bands reach it only above the limit: `over-account-limit`", async () => {
    const p = await person();
    await approvedLimit(deps, p.id, { capUsd: 300 });
    // 0.5 to 2 XMR reaches a 1 XMR minimum, but the $300 limit cuts it to about 0.909 XMR ($330 / XMR).
    const cut = await raw(p, { min: XMR / 2n, max: 2n * XMR });
    // Without the limit the same offer is shown.
    const free = await raw(viewer, { min: XMR / 2n, max: 2n * XMR });
    await setMin(XMR);
    expect((await mine(p)).get(cut)).toMatchObject({ status: 'live', hidden: 'over-account-limit' });
    expect((await mine(viewer)).get(free)!.hidden).toBeUndefined();
    expect(await seenByOthers(cut)).toBe(false);
    const other = await person();
    const list = (await other.browser.get('/v1/offers?side=sell&method=ZELLE&currency=USD')).json() as { id: string }[];
    expect(list.some((c) => c.id === free)).toBe(true);
  });

  type MethodRow = { id: string; offers: number; bestRate: string | null };
  async function methodStats(who: Who, method: string): Promise<MethodRow | undefined> {
    const res = await who.browser.get('/v1/methods?side=sell&currency=USD');
    expect(res.statusCode, res.body).toBe(200);
    return (res.json() as { live: MethodRow[] }).live.find((m) => m.id === method);
  }
  async function cards(who: Who, method: string): Promise<{ id: string; rate: string | null }[]> {
    const res = await who.browser.get(`/v1/offers?side=sell&method=${method}&currency=USD`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as { id: string; rate: string | null }[];
  }

  it('/v1/methods agrees with the list for a limit that cuts every band below the minimum: not counted, no best rate', async () => {
    const p = await person();
    await approvedLimit(deps, p.id, { capUsd: 300 });
    // CASH_APP is this test's alone: 0.5 to 2 XMR, cut to about 0.909 XMR by the $300 limit, under 1 XMR.
    const cut = await raw(p, { methodId: 'CASH_APP', min: XMR / 2n, max: 2n * XMR });
    await setMin(XMR);
    const other = await person();
    expect((await cards(other, 'CASH_APP')).some((c) => c.id === cut)).toBe(false);
    const stats = await methodStats(other, 'CASH_APP');
    expect(stats?.offers ?? 0, JSON.stringify(stats)).toBe(0);
    expect(stats?.bestRate ?? null).toBeNull();
  });

  it('/v1/methods counts a card that keeps only some bands, at the best rate of the bands it keeps', async () => {
    const p = await person();
    await approvedLimit(deps, p.id, { capUsd: 300 });
    // REVOLUT is this test's alone. $1 to $1 at 10% under (below the minimum), $50 to $100 at 1% over
    // (kept), $500 to $900 at 5% under (wholly above the $300 limit): the card shows 1% over.
    const id = await raw(p, { methodId: 'REVOLUT', amountUnit: 'fiat', min: 100, max: 100, marginBps: -1000 });
    await deps.db.query(
      `insert into offer_tiers (offer_id, currency, position, min_amount, max_amount, margin_bps) values ($1, 'USD', 1, 5000, 10000, 100), ($1, 'USD', 2, 50000, 90000, -500)`,
      [id],
    );
    const rate = ((MARKET * 10_100n * 2n + 10_000n) / 20_000n).toString();
    const other = await person();
    expect((await cards(other, 'REVOLUT')).map((c) => ({ id: c.id, rate: c.rate }))).toEqual([{ id, rate }]);
    expect(await methodStats(other, 'REVOLUT')).toMatchObject({ offers: 1, bestRate: rate });
    expect((await mine(p)).get(id)!.hidden).toBeUndefined();
  });

  it('one band below the minimum and the other over the limit: the limit is what hides it', async () => {
    const p = await person();
    await approvedLimit(deps, p.id, { capUsd: 300 });
    // $1 to $1 (below the minimum) and $500 to $900 (reaches it, but wholly above the $300 limit).
    const both = await raw(p, { amountUnit: 'fiat', min: 100, max: 100 });
    await deps.db.query(`insert into offer_tiers (offer_id, currency, position, min_amount, max_amount, margin_bps) values ($1, 'USD', 1, 50000, 90000, 0)`, [both]);
    expect((await mine(p)).get(both)).toMatchObject({ hidden: 'over-account-limit' });
    expect(await seenByOthers(both)).toBe(false);
  });

  it('a listed offer (in more than one currency, with an unavailable method beside) carries no reason, and neither does an unlimited poster', async () => {
    const p = await person();
    const plain = await raw(p, { amountUnit: 'fiat', min: 50_000, max: 90_000 });
    const mixed = await raw(p, {});
    await addPair(mixed, 'EUR', 'SBP', DEFAULT_MIN, XMR);
    const all = await mine(p);
    for (const id of [plain, mixed]) {
      expect(all.get(id)!.hidden, id).toBeUndefined();
      expect(await seenByOthers(id), id).toBe(true);
    }
  });

  it('an account-wide reason comes first', async () => {
    const p = await person();
    await setMin(1n);
    const low = await posted(p, offer('xmr', '1000000000', '2000000000'));
    await setMin(null);
    await deps.db.query('update site_flags set trading_paused = true');
    try {
      expect((await mine(p)).get(low)).toMatchObject({ hidden: 'trading-paused' });
      expect((await mine(p)).get(low)!.minTradeAtomic).toBeUndefined();
    } finally {
      await deps.db.query('update site_flags set trading_paused = false');
    }
  });
});

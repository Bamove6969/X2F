// @vitest-environment happy-dom
// Owner decision (Jess, 2 Dec 2026): a minimum trade size, the owner's setting (`GET /v1/site`
// `minTradeAtomic`). The offer form says it and keeps Post offer off for a band that starts below
// it; the quote says it and keeps Trade off below it; the API's refusals are worded. The API's own
// check is the one that counts (apps/api/test/minTrade.test.ts).
import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiCallError } from '../src/api/client.js';
import { SITE_OFF, SiteContext, type SiteInfo } from '../src/api/site.js';
import { PostOffer } from '../src/screens/PostOffer.js';
import { DEFAULT_FORM, addMethod, minTradeHelp, refusalText, setBand, validate, type FormState } from '../src/screens/post/offerForm.js';
import { quote, type QuoteOffer } from '../src/screens/quote/quoteModel.js';
import { takeRefusal } from '../src/screens/quote/takeErrors.js';
import { CANT_DO_CODES, myOffersCantDoRow, myOffersCantDoText } from '../src/ui/cantDoCodes.js';
import { fire, render } from './render.js';

const MIN = 4_000_000_000n; // 0.004 XMR
const USD = (c: string) => (c === 'USD' ? 33_000n : null); // $330.00 / XMR

afterEach(() => {
  vi.unstubAllGlobals();
});

function fiatForm(min: string, marginPct = '0'): FormState {
  let f: FormState = { ...DEFAULT_FORM, unit: 'fiat' };
  f = setBand(f, 'USD', 1, { min, max: '500', marginPct });
  return addMethod(f, 'ZELLE');
}

describe('the offer form', () => {
  it('fiat: a band whose start buys less than the minimum at its price has an error and nothing to post', () => {
    // $1 buys 0.00303 XMR at $330: below. The smallest whole start that reaches 0.004 XMR is $2.
    const low = validate(fiatForm('1'), { minTrade: { minAtomic: MIN, market: USD } });
    expect(low.body).toBeUndefined();
    expect(low.errors.bands?.USD?.rows[1]?.min).toBe('The smallest trade on X2F is 0.004 XMR, so start this band at $2 or more.');
    expect(validate(fiatForm('2'), { minTrade: { minAtomic: MIN, market: USD } }).body).toBeDefined();
  });

  it("fiat: judged at the band's own price with the payment method's change (a higher price buys less)", () => {
    // $2 buys 0.00606 XMR at market; set the minimum to exactly that.
    const at = 6_060_606_060n;
    expect(validate(fiatForm('2'), { minTrade: { minAtomic: at, market: USD } }).body).toBeDefined();
    expect(validate(fiatForm('2', '1'), { minTrade: { minAtomic: at, market: USD } }).body).toBeUndefined();
    const withChange: FormState = { ...fiatForm('2'), methods: [{ methodId: 'ZELLE', adjustBps: 100, same: true, instructions: '', byCurrency: {} }] };
    expect(validate(withChange, { minTrade: { minAtomic: at, market: USD } }).errors.bands?.USD?.rows[1]?.min).toBe('The smallest trade on X2F is 0.00606060606 XMR, so start this band at $3 or more.');
  });

  it('XMR: below, at and above the minimum', () => {
    const xmr = (min: string): FormState => addMethod(setBand({ ...DEFAULT_FORM, unit: 'xmr' }, 'USD', 1, { min, max: '1', marginPct: '0' }), 'ZELLE');
    const ctx = { minTrade: { minAtomic: MIN, market: USD } };
    expect(validate(xmr('0.003999999999'), ctx).errors.bands?.USD?.rows[1]?.min).toBe('The smallest trade on X2F is 0.004 XMR, so start this band at 0.004 XMR or more.');
    expect(validate(xmr('0.004'), ctx).body).toBeDefined();
    expect(validate(xmr('0.004000000001'), ctx).body).toBeDefined();
  });

  it('without the site minimum (not loaded) or a price for a fiat currency, the form leaves it to the API', () => {
    expect(validate(fiatForm('1')).body).toBeDefined();
    expect(validate(fiatForm('1'), { minTrade: { minAtomic: MIN, market: () => null } }).body).toBeDefined();
  });

  it("words the API's refusal at post, at turn-on and at take, with the API's figure", () => {
    expect(CANT_DO_CODES).toContain('below-min-trade');
    expect(refusalText('below-min-trade', { minAtomic: '4000000000' })).toBe(
      "The smallest trade on X2F is 0.004 XMR. One of your bands starts below it at today's price. Raise its start and post again.",
    );
    expect(refusalText('below-min-trade', {})).toBe("This is below X2F's smallest trade size. One of your bands starts below it at today's price. Raise its start and post again.");
    expect(myOffersCantDoRow('below-min-trade')).toBe("Stayed off: starts below X2F's smallest trade size.");
    expect(myOffersCantDoText('below-min-trade', 1)).toContain('so it stays off');
  });
});

/** Post offer under a site whose minimum is 0.004 XMR, with the given XMR band typed. */
async function postScreen(site: SiteInfo, min: string): Promise<HTMLElement> {
  const methods = { live: [], all: [{ id: 'ZELLE', name: 'Zelle', group: 'Payment apps', giftCard: false, offers: 0, bestRate: null }] };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://x2f.test');
      const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json' } });
      if (url.pathname === '/v1/methods') return json(methods);
      return json({ error: 'price-unavailable' }, 503);
    }),
  );
  sessionStorage.clear();
  const { host } = render(
    <SiteContext.Provider value={site}>
      <MemoryRouter initialEntries={['/post?method=ZELLE']}>
        <PostOffer />
      </MemoryRouter>
    </SiteContext.Provider>,
  );
  for (let i = 0; i < 6; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
  const type = (input: HTMLInputElement, value: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  type(host.querySelector<HTMLInputElement>('#USD-1-min')!, min);
  type(host.querySelector<HTMLInputElement>('#USD-1-max')!, '2');
  const minBox = host.querySelector<HTMLInputElement>('#USD-1-min')!;
  fire(minBox, new FocusEvent('focusout', { bubbles: true }));
  for (let i = 0; i < 3; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
  return host;
}

const postButton = (host: HTMLElement) => [...host.querySelectorAll('button')].find((b) => b.textContent === 'Post offer')!;

describe('Post offer with the site minimum', () => {
  it('says the minimum and keeps Post offer off for a band below it; at the minimum it is on', async () => {
    const site = { ...SITE_OFF, minTradeAtomic: MIN };
    const low = await postScreen(site, '0.001');
    expect(low.querySelector('[data-part="min-trade-help"]')?.textContent).toBe(minTradeHelp(MIN));
    expect(low.querySelector('[data-part="min-trade-help"]')?.textContent).toBe('The smallest trade on X2F is 0.004 XMR.');
    expect(postButton(low).disabled).toBe(true);
    document.body.innerHTML = '';
    const ok = await postScreen(site, '0.004');
    expect(postButton(ok).disabled).toBe(false);
  });

  it('before the site state has loaded, there is no line and the API decides', async () => {
    const host = await postScreen(SITE_OFF, '0.001');
    expect(host.querySelector('[data-part="min-trade-help"]')).toBeNull();
    expect(postButton(host).disabled).toBe(false);
  });
});

/** A sell ad, USD at $330.00, $1 to $1,500 (posted before the minimum). */
const AD: QuoteOffer = {
  id: 'offer-1', side: 'sell', currency: 'USD', poster: { tradeTag: 'satoshi_ghost', stage: 'graduated' }, pricing: { mode: 'market', marginBps: 0 },
  amountUnit: 'fiat', minAtomic: null, maxAtomic: null, minFiatCents: 100n, maxFiatCents: 150_000n, minTrades: 0, methodId: 'ZELLE', adjustBps: 0, tiers: [], viewerTrades: null,
};
const MARKET = { centsPerXmr: 33_000n, usdCentsPerXmr: 33_000n, exponent: 2 };

describe('the quote', () => {
  it('below the minimum is below-min (no Trade); exactly at it and above it quote', () => {
    expect(quote({ offer: AD, market: MARKET, text: '1.31', unit: 'fiat', minTradeAtomic: MIN })).toMatchObject({ kind: 'below-min', minAtomic: MIN });
    expect(quote({ offer: AD, market: MARKET, text: '1.32', unit: 'fiat', minTradeAtomic: MIN })).toMatchObject({ kind: 'ok', amountAtomic: MIN });
    expect(quote({ offer: AD, market: MARKET, text: '0.003999999999', unit: 'xmr', minTradeAtomic: MIN }).kind).toBe('below-min');
    expect(quote({ offer: AD, market: MARKET, text: '0.004', unit: 'xmr', minTradeAtomic: MIN }).kind).toBe('ok');
    expect(quote({ offer: AD, market: MARKET, text: '0.005', unit: 'xmr', minTradeAtomic: MIN }).kind).toBe('ok');
  });

  it("under the offer's own minimum too, the site's is said when it is the higher; without it the offer's range decides", () => {
    const ad = { ...AD, minFiatCents: 100n };
    expect(quote({ offer: ad, market: MARKET, text: '0.50', unit: 'fiat', minTradeAtomic: MIN }).kind).toBe('below-min');
    expect(quote({ offer: { ...AD, minFiatCents: 5_000n }, market: MARKET, text: '10', unit: 'fiat', minTradeAtomic: MIN }).kind).toBe('too-low');
    expect(quote({ offer: ad, market: MARKET, text: '1.31', unit: 'fiat' }).kind).toBe('ok');
    expect(quote({ offer: ad, market: MARKET, text: '1.31', unit: 'fiat', minTradeAtomic: null }).kind).toBe('ok');
  });

  it("words the take's refusal with the API's figure", () => {
    expect(takeRefusal(new ApiCallError(409, 'below-min-trade', { minAtomic: '4000000000' }), AD)).toBe('The smallest trade on X2F is 0.004 XMR. Enter a larger amount.');
  });
});

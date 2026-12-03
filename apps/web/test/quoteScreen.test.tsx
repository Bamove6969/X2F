// @vitest-environment happy-dom
// Task 18: BuyQuote and the seller quote, rendered against a stubbed API (the Task 3/4/5 shapes in
// src/screens/quote/api.ts, all on the line now).
import { act } from 'react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GIFT_CARD_TERMS, GIFT_CARD_TERMS_VERSION, fiatCents } from '@x2f/trade';
import { BuyQuote } from '../src/screens/quote/BuyQuote.js';
import { SellQuote } from '../src/screens/quote/SellQuote.js';
import { readConfirmed } from '../src/screens/quote/confirmed.js';
import { PENDING_TAKE_KEY, PENDING_TAKE_MS, rememberTake } from '../src/screens/quote/pendingTake.js';
import { quotePath } from '../src/screens/quote/quoteModel.js';
import { forgetQuotes, updateQuote } from '../src/screens/quote/quoteKept.js';
import { RATE_FIRST } from '../src/ui/cantDoCodes.js';
import { resetCourtesy, turnCourtesyOff } from '../src/screens/quote/courtesy.js';
import { OffersRoute } from '../src/screens/browse/OffersRoute.js';
import { BUY_COPY } from '../src/screens/browse/BuyCopy.js';
import { SELL_COPY } from '../src/screens/browse/SellCopy.js';
import { resetSyncFirst, syncNow } from '../src/session/syncFirst.js';
import { fire, render } from './render.js';
import { BLUR_CHECK_LINE } from '../src/screens/quote/tradeTerms.js';
import { forgetTypedAddresses } from '../src/screens/walletRecord.js';

const session = vi.hoisted(() => ({ status: 'signed-in' as 'signed-in' | 'signed-out' | 'loading', me: {} as Record<string, unknown> }));
vi.mock('../src/session/useSession.js', () => ({
  useSession: () => (session.status === 'signed-in' ? { status: 'signed-in', me: session.me } : { status: session.status }),
}));

const poster = (tradeTag: string) => ({
  tradeTag,
  completedTrades: 212,
  online: true,
  lastSeenAt: '2026-10-24T00:00:00.000Z',
  typicalMinutes: 6,
  positivePct: 99,
  badges: [],
  stage: 'graduated',
});

const GHOST = { id: 'offer-ghost', poster: poster('satoshi_ghost'), rate: '33000', pricing: { mode: 'market', marginBps: 0 }, minFiatCents: '5000', maxFiatCents: '150000', minTrades: 0 };
/** 50% above the market, the furthest an offer goes (owner F1); there are no fixed-price offers (owner Q1). */
const ABOVE = { ...GHOST, id: 'offer-above', pricing: { mode: 'market', marginBps: 5000 }, rate: '49500' };
const MIRA = { ...GHOST, id: 'offer-mira', poster: poster('mira.k') };

const WALLETS = [
  { id: 'w-cake', app: 'cake', label: 'Cake Wallet', address: '4AAAAk3Fz0a', addressEnd: 'DECOY1', usableFrom: '2026-10-01T00:00:00.000Z', usable: true },
  { id: 'w-ledger', app: 'ledger-trezor', label: 'Ledger (via Feather)', address: '4BBBB9QbP0b', addressEnd: 'DECOY2', usableFrom: '2026-10-01T00:00:00.000Z', usable: true },
  { id: 'w-edge', app: 'edge', label: 'Edge', address: '4CCCC7HcW0c', addressEnd: 'DECOY3', usableFrom: '2026-10-25T00:00:00.000Z', usable: false },
];

/** The take body as Task 5 reads it (Revision 2026-10-27): the amount, the wallet and the quoted rate and total. */
interface TakeBody {
  amountAtomic: string;
  walletId: string;
  centsPerXmr: string;
  fiatCents: string;
  lienRecoveryAtomic?: string;
  sellerLienRecoveryAtomic?: string;
  buyerFeeOwedAtomic?: string;
  sellerFeeOwedAtomic?: string;
}

interface Api {
  offers: unknown[];
  price: 'ok' | 'down';
  /** The market rate /v1/price answers now (the board's $330.00 by default). */
  rate: string;
  wallets: unknown[];
  take: (body: TakeBody) => { status: number; json: unknown };
  takes: TakeBody[];
  /** When set, a take's answer waits for it (a take still in flight). */
  gate?: Promise<void>;
  /** The method is a gift card (J-17): the quote shows the taker's tick-box terms. */
  giftCard?: boolean;
  /** Plan 5 Task 6: `GET /v1/reviews/pending`, one list per read (the last one repeats); unset is none. */
  pending?: unknown[][];
  /** The review and skip POSTs the rate-first sheet sent, by path. */
  reviews?: string[];
  /** Owner note #6: `POST /v1/wallets` from the quote's new-address sheet; unset answers 404. */
  addWallet?: (body: Record<string, unknown>) => { status: number; json: unknown };
  /** Review B1: what `GET /v1/account/liens/preview` answers (the buyer's lien recovery); '0' by default. */
  lienRecovery?: string;
  /** Owner 27 Nov 2026: the selling taker's extra for their own lien the preview answers; '0' by default. */
  sellerLienRecovery?: string;
  /** Owed fees: the taker's fee owed from an earlier trade the preview answers; '0' by default. */
  feeOwed?: string;
}

let stub: Api;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
  sessionStorage.clear();
  // The take tests below are about the take and the room it opens; the courtesy sheet (T-039) is the
  // trade room's (test/tradeRoom.test.tsx) and never shows on the quote; the block at the end checks that
  // with it turned on.
  turnCourtesyOff();
  arrivedState = null;
  session.status = 'signed-in';
  session.me = {};
  stub = {
    offers: [GHOST, ABOVE, MIRA],
    price: 'ok',
    rate: '33000',
    wallets: WALLETS,
    takes: [],
    take: (body) => ({ status: 200, json: { code: 'K7M2-9QXA-4FTR-8WPN', centsPerXmr: body.centsPerXmr, fiatCents: body.fiatCents, maxFiatCents: '150000' } }),
  };
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://x2f.test');
    if (url.pathname === '/v1/offers') return json(200, stub.offers);
    if (url.pathname === '/v1/methods') return json(200, { live: [{ id: 'ZELLE', name: 'Zelle', group: 'Payment apps', giftCard: stub.giftCard === true, offers: 1, bestRate: '33000' }], all: [] });
    if (url.pathname === '/v1/price') {
      const currency = url.searchParams.get('currency');
      return stub.price === 'ok' ? json(200, { currency, centsPerXmr: stub.rate, exponent: 2, at: '2026-10-24T00:00:00.000Z', usdCentsPerXmr: stub.rate }) : json(503, { error: 'price-unavailable' });
    }
    if (url.pathname === '/v1/wallets' && init?.method === 'POST') {
      const r = stub.addWallet?.(JSON.parse(String(init.body)) as Record<string, unknown>) ?? { status: 404, json: { error: 'not-found' } };
      return json(r.status, r.json);
    }
    if (url.pathname === '/v1/wallets') return session.status === 'signed-in' ? json(200, stub.wallets) : json(401, { error: 'not-authenticated' });
    if (url.pathname === '/v1/reviews/pending') {
      const lists = stub.pending ?? [[]];
      return json(200, { trades: lists.length > 1 ? lists.shift() : lists[0] });
    }
    if (/^\/v1\/trades\/[^/]+\/review(\/skip)?$/.test(url.pathname) && init?.method === 'POST') {
      (stub.reviews ??= []).push(url.pathname);
      return new Response(null, { status: url.pathname.endsWith('/skip') ? 204 : 201 });
    }
    if (/^\/v1\/trades\/[^/]+$/.test(url.pathname)) return json(200, { role: 'buyer' });
    if (url.pathname === '/v1/account/liens/preview') return json(200, { lienRecoveryAtomic: stub.lienRecovery ?? '0', sellerLienRecoveryAtomic: stub.sellerLienRecovery ?? '0', feeOwedAtomic: stub.feeOwed ?? '0' });
    const take = /^\/v1\/offers\/([^/]+)\/take$/.exec(url.pathname);
    if (take && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as TakeBody;
      stub.takes.push(body);
      if (stub.gate) await stub.gate;
      const r = stub.take(body);
      return json(r.status, r.json);
    }
    return json(404, { error: 'not-found' });
  }) as typeof fetch;
});

afterEach(() => {
  vi.restoreAllMocks();
  forgetQuotes();
});

/** Where the router went, and the navigation state it carried (read by `arrived`). */
let arrivedState: unknown = null;
function Where() {
  const l = useLocation();
  arrivedState = l.state;
  return <output data-where={l.pathname + l.search} />;
}

/** The browser's Back button, for the panes' history (lead review 2026-11-06 m1). */
function BrowserBack() {
  const navigate = useNavigate();
  return (
    <button type="button" data-browser-back="" onClick={() => void navigate(-1)}>
      browser back
    </button>
  );
}

/**
 * Lets the screen's reads land: at least 6 turns of the event loop, then on until 3 turns in a row
 * change nothing in the document and start no request (2 s at most). A fixed 6 turns raced the
 * chained reads (offer, price, wallets, the list read again after an add) on a loaded machine: the
 * quote was asserted on before its wallet list had rendered (quoteScreen.test.tsx:1404, full suite).
 */
async function settle(): Promise<void> {
  let changed = false;
  const watch = new MutationObserver(() => {
    changed = true;
  });
  watch.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  const calls = () => (vi.isMockFunction(globalThis.fetch) ? vi.mocked(globalThis.fetch).mock.calls.length : 0);
  const end = Date.now() + 2000;
  try {
    for (let i = 0, quiet = 0; i < 6 || quiet < 3; i += 1) {
      const before = calls();
      changed = false;
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      quiet = changed || calls() !== before ? 0 : quiet + 1;
      if (Date.now() > end) return;
    }
  } finally {
    watch.disconnect();
  }
}

async function open(url: string) {
  const r = render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/buy/:methodId/:offerId" element={<BuyQuote />} />
        <Route path="/sell/:methodId/:offerId" element={<SellQuote />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );
  await settle();
  return r;
}

const where = (host: HTMLElement) => host.querySelector('[data-where]')?.getAttribute('data-where') ?? null;
const primary = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-primary]')!;

function type(host: HTMLElement, value: string): void {
  const input = host.querySelector<HTMLInputElement>('#quote-amount')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** Picks a wallet, then lets the lien recovery read for it (review B1) answer before Trade is looked at. */
async function pick(host: HTMLElement, walletId: string): Promise<void> {
  fire(host.querySelector(`input[value="${walletId}"]`)!, new MouseEvent('click', { bubbles: true }));
  await settle();
}

const BUY = quotePath('sell', 'ZELLE', 'offer-ghost', 'USD');

describe('a gift-card quote (J-17, F13 tick-box terms)', () => {
  const boxes = (host: HTMLElement) => [...host.querySelectorAll<HTMLInputElement>('[data-part="gift-card-terms"] input[type="checkbox"]')];

  it('the buyer (who sends the card) ticks every sender term before Trade; the take carries the terms version', async () => {
    stub.giftCard = true;
    const { host } = await open(`${BUY}&amount=412.50`);
    await pick(host, 'w-cake');
    const ticks = boxes(host);
    expect(ticks.map((b) => b.closest('[data-term]')?.getAttribute('data-term'))).toEqual([...GIFT_CARD_TERMS.sender]);
    expect(primary(host).disabled).toBe(true);
    for (const b of ticks.slice(0, -1)) fire(b, new MouseEvent('click', { bubbles: true }));
    expect(primary(host).disabled).toBe(true);
    fire(ticks.at(-1)!, new MouseEvent('click', { bubbles: true }));
    expect(primary(host).disabled).toBe(false);
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(stub.takes).toHaveLength(1);
    expect((stub.takes[0] as unknown as Record<string, unknown>).giftCardTerms).toBe(GIFT_CARD_TERMS_VERSION);
  });

  it('the seller taking a buy ad ticks the checker terms', async () => {
    stub.giftCard = true;
    const { host } = await open(quotePath('buy', 'ZELLE', 'offer-ghost', 'USD'));
    expect(boxes(host).map((b) => b.closest('[data-term]')?.getAttribute('data-term'))).toEqual([...GIFT_CARD_TERMS.checker]);
  });

  it('no tick boxes and no terms version on any other method', async () => {
    const { host } = await open(`${BUY}&amount=412.50`);
    expect(boxes(host)).toEqual([]);
    await pick(host, 'w-cake');
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(stub.takes[0]).not.toHaveProperty('giftCardTerms');
  });
});

describe('BuyQuote', () => {
  it('design v2 (offers batch 3): the title is the kit screen title, the footnote the kit info Notice', async () => {
    const { host } = await open(`${BUY}&amount=412.50`);
    expect(host.querySelector('.x2f-screen-title')?.textContent).toBe('Buying from satoshi_ghost');
    const note = host.querySelector('.x2f-outcome[data-tone="info"]');
    expect(note?.textContent).toContain('Nothing changes after you tap Trade.');
    expect(note?.getAttribute('role')).toBeNull();
    expect(host.querySelector('.x2f-quote__figure .x2f-section-title')?.textContent).toBe('You receive');
  });

  it('shows the board: title, range help, wallets, You receive, Rate, total and the footnote', async () => {
    const { host } = await open(`${BUY}&amount=412.50`);
    const text = host.textContent ?? '';
    expect(text).toContain('Buying from satoshi_ghost');
    expect(text).toContain('Zelle · USD · $330.00 / XMR');
    expect(text).toContain('satoshi_ghost sells $50 to $1,500 per trade.');
    expect(text).toContain('Which wallet gets paid?');
    expect(text).toContain('1.250000 XMR');
    expect(text).toContain('$412.50 USD');
    expect(text).toContain('You send via Zelle');
    expect(text).toContain("Nothing changes after you tap Trade. satoshi_ghost then has 30 minutes to lock the XMR in escrow. You only pay once it's locked.");
    expect(host.querySelector('[data-username]')?.textContent).toBe('satoshi_ghost');
  });

  it("the header's Chat stays off until the trade starts: aria-disabled, described by its hint, and a tap opens no chat (Task 20 review I1)", async () => {
    const { host } = await open(`${BUY}&amount=412.50`);
    const chat = host.querySelector<HTMLButtonElement>('.x2f-quote__chat')!;
    expect(chat.textContent).toBe('Chat');
    expect(chat.getAttribute('aria-disabled')).toBe('true');
    const hint = host.querySelector(`#${chat.getAttribute('aria-describedby')}`);
    expect(hint?.textContent).toBe('Chat opens once the trade starts.');
    expect(hint?.classList.contains('x2f-quote__chat-hint--shown')).toBe(false);
    fire(chat, new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(hint?.classList.contains('x2f-quote__chat-hint--shown')).toBe(true);
    expect(host.querySelector('.x2f-chat')).toBeNull();
    const calls = (globalThis.fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => new URL(String(c[0]), 'http://x2f.test').pathname);
    expect(calls).not.toContain('/v1/chats');
  });

  it('has no X2F fee line, no "1%" and no Deposit row; the network fee row uses the OD-4 copy', async () => {
    const { host } = await open(`${BUY}&amount=412.50`);
    await pick(host, 'w-cake');
    const rows = host.querySelector('section[aria-label="What you get"]')!.textContent ?? '';
    expect(rows).not.toContain('X2F');
    expect(host.textContent).not.toContain('1%');
    expect(host.textContent).not.toMatch(/deposit/i);
    expect(rows).toContain('Network feeabout 0.00005 XMR for your payout, taken from it');
    // The only fee words on the page are the board's footer reassurance.
    expect((host.textContent ?? '').match(/X2F fee/g)).toEqual(['X2F fee']);
    expect(host.textContent).toContain('Taking an offer is free. No X2F fee is added.');
  });

  it('Trade waits for a usable wallet to be picked; waiting wallets are never offered', async () => {
    const { host } = await open(`${BUY}&amount=412.50`);
    expect(primary(host).textContent).toBe('Trade');
    expect(primary(host).disabled).toBe(true);
    expect(host.querySelector('input[value="w-edge"]')).toBeNull();
    expect(host.textContent).toContain('1 more wallet is still waiting');
    await pick(host, 'w-ledger');
    expect(primary(host).disabled).toBe(false);
    expect(host.textContent).toContain('In Ledger (via Feather), address ending …9QbP0b');
    // Re-review gap 2: every ending shown is cut from the full address, never the API's addressEnd.
    expect(host.textContent).not.toContain('DECOY');
  });

  it('Trade takes with the quoted amount and the picked wallet, then opens the trade room; the stored total is the quoted one (OD-5)', async () => {
    const { host } = await open(`${BUY}&amount=412.50`);
    await pick(host, 'w-cake');
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(stub.takes).toHaveLength(1);
    const sent = stub.takes[0]!;
    expect(sent.walletId).toBe('w-cake');
    // J-16: the take names the currency and the method the offer was opened under (the API refuses it otherwise).
    expect(sent).toMatchObject({ methodId: 'ZELLE', currency: 'USD' });
    expect(fiatCents(BigInt(sent.amountAtomic), { currency: 'USD', centsPerXmr: 33_000n })).toBe(41_250n);
    // The rate the person saw is the rate that locks: the take carries the quoted rate and total
    // (Task 5 Revision 2026-10-27), so the server locks exactly these or refuses price-changed.
    expect(sent.centsPerXmr).toBe('33000');
    expect(sent.fiatCents).toBe('41250');
    expect(where(host)).toBe('/trade/K7M2-9QXA-4FTR-8WPN');
  });

  it('review B1: a buyer who owes after a dispute sees what this purchase pays to the person they owe; Trade sends it and the device keeps it', async () => {
    stub.lienRecovery = '625000000000';
    stub.take = (body) => ({ status: 200, json: { code: 'K7M2-9QXA-4FTR-8WPN', centsPerXmr: body.centsPerXmr, fiatCents: body.fiatCents, maxFiatCents: '150000', lienRecoveryAtomic: '625000000000' } });
    const { host } = await open(`${BUY}&amount=412.50`);
    await pick(host, 'w-cake');
    expect(host.querySelector('[data-part="lien-recovery"]')?.textContent).toContain('0.625');
    expect(host.querySelector('[data-part="lien-recovery-note"]')?.textContent).toContain('You receive 0.625');
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(stub.takes[0]!.lienRecoveryAtomic).toBe('625000000000');
    expect(where(host)).toBe('/trade/K7M2-9QXA-4FTR-8WPN');
    expect(readConfirmed('K7M2-9QXA-4FTR-8WPN')?.lienRecoveryAtomic).toBe(625_000_000_000n);
  });

  it('review B1: a take that reserved another figure than the one shown is not recorded; a refusal reads the figure again', async () => {
    stub.lienRecovery = '625000000000';
    stub.take = (body) => ({ status: 200, json: { code: 'K7M2-9QXA-4FTR-8WPN', centsPerXmr: body.centsPerXmr, fiatCents: body.fiatCents, maxFiatCents: '150000', lienRecoveryAtomic: '625000000001' } });
    const { host } = await open(`${BUY}&amount=412.50`);
    await pick(host, 'w-cake');
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(where(host)).toBeNull();
    // The API refused: the quote reads the figure again and shows the new one.
    stub.take = () => ({ status: 409, json: { error: 'lien-recovery-changed' } });
    stub.lienRecovery = '500000000000';
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('What this purchase pays to the person you owe changed. Check it and tap Trade again.');
    expect(host.querySelector('[data-part="lien-recovery"]')?.textContent).toContain('0.5');
  });

  it('a price-changed refusal re-quotes at the price now and asks for a fresh tap; nothing is taken until then', async () => {
    const { host } = await open(`${BUY}&amount=412.50`);
    await pick(host, 'w-cake');
    expect(host.textContent).toContain('$330.00 / XMR');
    // The feed moved after the quote's last poll: the server refuses the stale rate.
    stub.rate = '34000';
    stub.take = (body) => (body.centsPerXmr === stub.rate ? { status: 200, json: { code: 'K7M2-9QXA-4FTR-8WPN', centsPerXmr: body.centsPerXmr, fiatCents: body.fiatCents, maxFiatCents: '150000' } } : { status: 409, json: { error: 'price-changed' } });
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(stub.takes).toHaveLength(1);
    expect(stub.takes[0]!.centsPerXmr).toBe('33000');
    expect(where(host)).toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('The price moved. Check the new total and tap Trade again.');
    // Re-quoted at the price now, with the same typed amount: $412.50 now buys less XMR.
    expect(host.textContent).toContain('$340.00 / XMR');
    expect(host.textContent).not.toContain('$330.00 / XMR');
    expect(host.textContent).toContain('$412.50 USD');
    expect(primary(host).disabled).toBe(false);
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(stub.takes).toHaveLength(2);
    expect(stub.takes[1]).toMatchObject({ centsPerXmr: '34000', fiatCents: '41250' });
    expect(where(host)).toBe('/trade/K7M2-9QXA-4FTR-8WPN');
  });

  it("the take hands the trade room the device's own record of what was confirmed, in the navigation state and in this tab's storage", async () => {
    const { host } = await open(`${BUY}&amount=412.50`);
    await pick(host, 'w-cake');
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(where(host)).toBe('/trade/K7M2-9QXA-4FTR-8WPN');
    // Task 12's ConfirmedTrade: the taker's role, the full address of the wallet picked (the screen
    // shows only its end) and the deal as shown: who posted, the XMR amount, the currency, the rate
    // and the offer's ceiling. Never built from the API's trade.
    const confirmed = {
      role: 'buyer',
      ownAddress: '4AAAAk3Fz0a',
      deal: { poster: 'seller', takeAmountAtomic: 1_250_000_000_000n, currency: 'USD', centsPerXmr: 33_000n, maxFiatCents: 150_000n },
    };
    expect(arrivedState).toEqual({ confirmed });
    // Stored before navigating, so a reload of the room (or a tab opened on it) can read it back.
    expect(readConfirmed('K7M2-9QXA-4FTR-8WPN')).toEqual(confirmed);
    expect(host.textContent).not.toContain('4AAAAk3Fz0a');
  });

  it("records the deal at the rate the server locked (within 0.5% of the quote), not the quoted one", async () => {
    // The server locks its own rate now (lead decision 2026-10-29): here 0.3% above the quote.
    stub.take = () => ({ status: 200, json: { code: 'K7M2-9QXA-4FTR-8WPN', centsPerXmr: '33099', fiatCents: '41373', maxFiatCents: '150000' } });
    const { host } = await open(`${BUY}&amount=412.50`);
    await pick(host, 'w-cake');
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(where(host)).toBe('/trade/K7M2-9QXA-4FTR-8WPN');
    expect(readConfirmed('K7M2-9QXA-4FTR-8WPN')?.deal.centsPerXmr).toBe(33_099n);
    expect((arrivedState as { confirmed: { deal: { centsPerXmr: bigint } } }).confirmed.deal.centsPerXmr).toBe(33_099n);
  });

  it("an XMR-set market offer: the feed ticks between quote and take, and the deal's fiat maximum is the server's, at the locked rate (review 2, I1)", async () => {
    const XMR_OFFER = { ...GHOST, id: 'offer-xmr', rate: '1500033', amountUnit: 'xmr', minAtomic: '100000000000', maxAtomic: '1000000000000', minFiatCents: null, maxFiatCents: null };
    stub.offers = [XMR_OFFER];
    stub.rate = '1500033';
    // The server locks 1 minor unit above the quote, well inside the 0.5% tolerance.
    stub.take = (body) => ({ status: 200, json: { code: 'K7M2-9QXA-4FTR-8WPN', centsPerXmr: '1500034', fiatCents: String(fiatCents(BigInt(body.amountAtomic), { currency: 'USD', centsPerXmr: 1_500_034n })), maxFiatCents: '1500034' } });
    const { host } = await open(`${quotePath('sell', 'ZELLE', 'offer-xmr', 'USD')}&amount=0.5&unit=xmr`);
    await pick(host, 'w-cake');
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(where(host)).toBe('/trade/K7M2-9QXA-4FTR-8WPN');
    expect(stub.takes[0]).toMatchObject({ amountAtomic: '500000000000', centsPerXmr: '1500033' });
    // The server records tradeFiatLimits(range, locked rate): fiatCents(1 XMR, 1,500,034) = 1,500,034.
    // The escrow runtime requires the device's figure to equal it exactly, or the room fails deal-mismatch.
    const deal = readConfirmed('K7M2-9QXA-4FTR-8WPN')?.deal;
    expect(deal).toMatchObject({ centsPerXmr: 1_500_034n, maxFiatCents: 1_500_034n });
    expect((arrivedState as { confirmed: { deal: unknown } }).confirmed.deal).toEqual(deal);
  });

  it('records the growth ceiling the take fixed (the launch cap, review F1), never one above the maximum shown', async () => {
    stub.take = (body) => ({ status: 200, json: { code: 'K7M2-9QXA-4FTR-8WPN', centsPerXmr: body.centsPerXmr, fiatCents: body.fiatCents, maxFiatCents: '120000' } });
    const { host } = await open(`${BUY}&amount=412.50`);
    await pick(host, 'w-cake');
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(where(host)).toBe('/trade/K7M2-9QXA-4FTR-8WPN');
    expect(readConfirmed('K7M2-9QXA-4FTR-8WPN')?.deal.maxFiatCents).toBe(120_000n);
    expect((arrivedState as { confirmed: { deal: { maxFiatCents: bigint } } }).confirmed.deal.maxFiatCents).toBe(120_000n);
  });

  it('a growth ceiling above the maximum shown is not recorded: the deal keeps what the person saw', async () => {
    stub.take = (body) => ({ status: 200, json: { code: 'K7M2-9QXA-4FTR-8WPN', centsPerXmr: body.centsPerXmr, fiatCents: body.fiatCents, maxFiatCents: '9000000' } });
    const { host } = await open(`${BUY}&amount=412.50`);
    await pick(host, 'w-cake');
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(readConfirmed('K7M2-9QXA-4FTR-8WPN')?.deal.maxFiatCents).toBe(150_000n);
  });

  it('a locked rate farther than 0.5% from the quote is not recorded: no trade room, the generic refusal', async () => {
    stub.take = () => ({ status: 200, json: { code: 'K7M2-9QXA-4FTR-8WPN', centsPerXmr: '33200', fiatCents: '41500', maxFiatCents: '150000' } });
    const { host } = await open(`${BUY}&amount=412.50`);
    await pick(host, 'w-cake');
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(where(host)).not.toBe('/trade/K7M2-9QXA-4FTR-8WPN');
    expect(readConfirmed('K7M2-9QXA-4FTR-8WPN')).toBeNull();
    expect(host.textContent).toContain('The trade could not start. Try again.');
  });

  it('with the feed down every offer, at any margin, is disabled with "Price unavailable right now" (no fixed price, owner Q1)', async () => {
    const above = await open(`${quotePath('sell', 'ZELLE', 'offer-above', 'USD')}&amount=495`);
    await pick(above.host, 'w-cake');
    expect(above.host.textContent).toContain('$495.00 / XMR');
    expect(above.host.textContent).toContain('1.000000 XMR');
    expect(primary(above.host).disabled).toBe(false);
    above.unmount();

    stub.price = 'down';
    for (const path of [`${BUY}&amount=412.50`, `${quotePath('sell', 'ZELLE', 'offer-above', 'USD')}&amount=495`]) {
      const { host, unmount } = await open(path);
      await pick(host, 'w-cake');
      expect(primary(host).disabled, path).toBe(true);
      expect(host.textContent, path).toContain('Price unavailable right now');
      unmount();
    }
  });

  it('out of range: the board\'s help, and Trade stays off', async () => {
    const { host } = await open(`${BUY}&amount=20`);
    await pick(host, 'w-cake');
    expect(host.textContent).toContain('Too low: the smallest trade is $50.');
    expect(primary(host).disabled).toBe(true);
    type(host, '2000');
    expect(host.textContent).toContain('Too high: the largest trade is $1,500.');
    type(host, 'abc');
    expect(host.textContent).toContain('Enter an amount between $50 and $1,500.');
  });

  it('with no usable wallet the primary is "Add a wallet": it records a pending take and comes back with its nonce', async () => {
    stub.wallets = [WALLETS[2]];
    const { host } = await open(`${BUY}&amount=412.50`);
    expect(primary(host).textContent).toBe('Add a wallet');
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    const to = new URL(where(host)!, 'http://x2f.test');
    expect(to.pathname).toBe('/wallets');
    expect(to.searchParams.get('add')).toBe('1');
    const back = new URL(to.searchParams.get('returnTo')!, 'http://x2f.test');
    expect(back.pathname).toBe('/buy/ZELLE/offer-ghost');
    expect(back.searchParams.get('amount')).toBe('412.50');
    const nonce = back.searchParams.get('resume')!;
    expect(nonce).toMatch(/^[0-9a-f]{32}$/);
    const stored = JSON.parse(sessionStorage.getItem(PENDING_TAKE_KEY)!) as Record<string, unknown>;
    expect(stored).toMatchObject({ offerId: 'offer-ghost', unit: 'fiat', text: '412.50', nonce });
  });

  /** A marker as Trade or Add a wallet leaves it, for `offerId` and `text`. */
  const mark = (offerId = 'offer-ghost', text = '412.50') => rememberTake({ offerId, unit: 'fiat', text })!;

  it('back with a matching marker and one usable wallet: the quote is shown again at the price now, the wallet picked, and nothing is taken until a tap', async () => {
    stub.wallets = [WALLETS[0]];
    const nonce = mark();
    // The feed moved while the person was away (up to 30 minutes): the quote must show the rate now.
    stub.rate = '34000';
    const { host } = await open(`${BUY}&amount=412.50&unit=fiat&resume=${nonce}`);
    await settle();
    expect(stub.takes).toHaveLength(0);
    expect(where(host)).toBeNull();
    expect(sessionStorage.getItem(PENDING_TAKE_KEY)).toBeNull();
    expect(host.querySelector('input[value="w-cake"]')).toHaveProperty('checked', true);
    expect(host.textContent).toContain('$340.00 / XMR');
    expect(host.querySelector('[role="status"]')?.textContent).toBe("You're back. Check the total, then tap Trade.");
    expect(primary(host).disabled).toBe(false);
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(stub.takes).toHaveLength(1);
    expect(stub.takes[0]).toMatchObject({ walletId: 'w-cake', centsPerXmr: '34000', fiatCents: '41250' });
    expect(where(host)).toBe('/trade/K7M2-9QXA-4FTR-8WPN');
  });

  it('a crafted link with resume= but no marker in this tab takes nothing: the quote waits, filled in, for a tap', async () => {
    stub.wallets = [WALLETS[0]];
    for (const resume of ['1', 'a'.repeat(32)]) {
      const { host, unmount } = await open(`${BUY}&amount=412.50&unit=fiat&resume=${resume}`);
      await settle();
      expect(stub.takes).toHaveLength(0);
      expect(where(host)).toBeNull();
      expect(host.querySelector<HTMLInputElement>('#quote-amount')!.value).toBe('412.50');
      expect(host.querySelector('[role="status"]')).toBeNull();
      expect(host.querySelector('input[value="w-cake"]')).toHaveProperty('checked', false);
      unmount();
    }
  });

  it('a marker for another offer, another amount or another nonce takes nothing, and is used up', async () => {
    stub.wallets = [WALLETS[0]];
    const cases = [
      { nonce: mark('offer-above'), url: `${BUY}&amount=412.50&unit=fiat` },
      { nonce: mark('offer-ghost', '1000'), url: `${BUY}&amount=412.50&unit=fiat` },
      { nonce: (mark(), 'b'.repeat(32)), url: `${BUY}&amount=412.50&unit=fiat` },
    ];
    for (const c of cases) {
      const { host, unmount } = await open(`${c.url}&resume=${c.nonce}`);
      await settle();
      expect(stub.takes).toHaveLength(0);
      expect(sessionStorage.getItem(PENDING_TAKE_KEY)).toBeNull();
      expect(host.querySelector('[role="status"]')).toBeNull();
      unmount();
    }
  });

  it('a marker works exactly once: the same link again is a plain quote (no wallet picked, no welcome back)', async () => {
    stub.wallets = [WALLETS[0]];
    const url = `${BUY}&amount=412.50&unit=fiat&resume=${mark()}`;
    const first = await open(url);
    await settle();
    expect(first.host.querySelector('[role="status"]')).not.toBeNull();
    first.unmount();
    // Opening it again is a later visit, not a fold in the same commit (quoteKept.ts).
    await settle();
    const again = await open(url);
    await settle();
    expect(again.host.querySelector('[role="status"]')).toBeNull();
    expect(again.host.querySelector('input[value="w-cake"]')).toHaveProperty('checked', false);
    expect(stub.takes).toHaveLength(0);
  });

  it('an expired marker is a plain quote', async () => {
    stub.wallets = [WALLETS[0]];
    const nonce = rememberTake({ offerId: 'offer-ghost', unit: 'fiat', text: '412.50' }, Date.now() - PENDING_TAKE_MS - 1)!;
    const { host } = await open(`${BUY}&amount=412.50&unit=fiat&resume=${nonce}`);
    await settle();
    expect(stub.takes).toHaveLength(0);
    expect(host.querySelector('[role="status"]')).toBeNull();
  });

  it('back with a marker and several wallets: no wallet is picked for the person (OD-11), nothing is taken', async () => {
    const { host } = await open(`${BUY}&amount=412.50&unit=fiat&resume=${mark()}`);
    await settle();
    expect(stub.takes).toHaveLength(0);
    expect(host.querySelector('[role="status"]')).not.toBeNull();
    expect(host.querySelectorAll('input[name="wallet"]:checked')).toHaveLength(0);
    expect(primary(host).disabled).toBe(true);
  });

  it('design review 8 Nov item 4: "You receive" shows 6 places (0.151515, not 0.151515151515); the take still sends the exact amount', async () => {
    const { host } = await open(`${BUY}&amount=50`);
    await pick(host, 'w-cake');
    const figure = host.querySelector('.x2f-quote__xmr')!;
    expect(figure.textContent).toBe('0.151515 XMR');
    expect(figure.hasAttribute('data-long')).toBe(false);
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(stub.takes[0]!.amountAtomic).toBe('151515151515');
  });

  it('design review 8 Nov item 4: logged out, "Which wallet gets paid?" is still there, saying the wallet comes with the account', async () => {
    session.status = 'signed-out';
    const { host } = await open(`${BUY}&amount=412.50`);
    const group = host.querySelector('[data-part="wallets-signed-out"]')!;
    expect(group.getAttribute('role')).toBe('group');
    const label = host.querySelector(`#${group.getAttribute('aria-labelledby')}`);
    expect(label?.textContent).toBe('Which wallet gets paid?');
    expect(group.textContent).toContain('You add your wallet when you set up your account, then pick it here.');
    // Nothing to pick yet: no radios, and no made-up wallet rows.
    expect(group.querySelector('input')).toBeNull();
    // Said once (review m5): the line under the figure does not repeat it.
    expect(host.textContent!.match(/when you set up your account/g)).toHaveLength(1);
  });

  it('logged out, Trade goes to setup with returnTo = this quote with a pending-take nonce', async () => {
    session.status = 'signed-out';
    const { host } = await open(`${BUY}&amount=412.50`);
    expect(host.querySelector('fieldset')).toBeNull();
    expect(primary(host).disabled).toBe(false);
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    const to = new URL(where(host)!, 'http://x2f.test');
    expect(to.pathname).toBe('/setup');
    const back = new URL(to.searchParams.get('returnTo')!, 'http://x2f.test');
    expect(back.pathname).toBe('/buy/ZELLE/offer-ghost');
    expect(back.searchParams.get('amount')).toBe('412.50');
    const nonce = back.searchParams.get('resume')!;
    expect(JSON.parse(sessionStorage.getItem(PENDING_TAKE_KEY)!)).toMatchObject({ offerId: 'offer-ghost', nonce });
    expect(stub.takes).toHaveLength(0);
  });

  it('a starter-limit refusal names only the caller\'s own stage', async () => {
    stub.take = () => ({ status: 409, json: { error: 'starter-limit', stage: 'starter', capUsdCents: '20000' } });
    const { host } = await open(`${BUY}&amount=412.50`);
    await pick(host, 'w-cake');
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    // A rule refused it: the reason opens in CantDoThat (a portal on the body), with its feedback link.
    const alert = document.querySelector('[role="dialog"] [data-part="cant-do-message"]')!.textContent ?? '';
    expect(alert).toBe('Your account is on Starter limits up to $200 per trade. Try a smaller amount.');
    expect(document.querySelector('[data-part="feedback-line"] a')?.getAttribute('href')).toBe('/feedback?from=starter-limit');
    expect(where(host)).toBeNull();
  });

  // Design 12 Nov (CantDoThat board, example trade-ban): take opts in to the ban popup (banNotice),
  // so a trade-ban refusal gets the ban's title and the way to the ban notice, not feedback.
  it('a trade-ban refusal opens the ban popup: "You can\'t trade right now" and the ban-notice line', async () => {
    stub.take = () => ({ status: 403, json: { error: 'trade-ban', reasonCode: 'trade-problems', until: '2026-11-14T14:05:00.000Z' } });
    const { host } = await open(`${BUY}&amount=412.50`);
    await pick(host, 'w-cake');
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.querySelector('h2')?.textContent).toBe("You can't trade right now");
    expect(dialog.querySelector('[data-part="cant-do-message"]')?.textContent).toContain('Your account is banned from trading until');
    expect(dialog.querySelector('[data-part="ban-notice-line"]')?.textContent).toBe('Think this is a mistake? See your ban notice to reach a moderator.');
    expect(dialog.querySelector('[data-part="feedback-line"]')).toBeNull();
    expect(where(host)).toBeNull();
  });

  it('an offer the API marks opensAt is greyed with "Opens at Building"', async () => {
    stub.offers = [{ ...GHOST, opensAt: 'building' }];
    const { host } = await open(`${BUY}&amount=412.50`);
    await pick(host, 'w-cake');
    expect(host.textContent).toContain('Opens at Building.');
    expect(primary(host).disabled).toBe(true);
  });

  it('a non-USD trade also shows its US-dollar value (spec 11.6)', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://x2f.test');
      if (url.pathname === '/v1/offers') return json(200, [GHOST]);
      if (url.pathname === '/v1/methods') return json(200, { live: [], all: [{ id: 'ZELLE', name: 'Zelle', group: 'x', giftCard: false, offers: 0, bestRate: null }] });
      if (url.pathname === '/v1/price') return json(200, { currency: 'EUR', centsPerXmr: '30000', exponent: 2, at: '2026-10-24T00:00:00.000Z', usdCentsPerXmr: '33000' });
      if (url.pathname === '/v1/wallets') return json(200, WALLETS);
      if (url.pathname === '/v1/account/liens/preview') return json(200, { lienRecoveryAtomic: stub.lienRecovery ?? '0', sellerLienRecoveryAtomic: stub.sellerLienRecovery ?? '0', feeOwedAtomic: stub.feeOwed ?? '0' });
      return json(404, { error: 'not-found' });
    }) as typeof fetch;
    const { host } = await open(`${quotePath('sell', 'ZELLE', 'offer-ghost', 'EUR')}&amount=300`);
    expect(host.textContent).toContain('€300.00 EUR');
    expect(host.textContent).toContain('$330.00 / XMR');
    expect(host.textContent).toContain('About $330.00 USD');
  });
});

describe('a 0-decimal currency', () => {
  it('a JPY offer is quoted and shown in whole yen from the price route\'s exponent', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://x2f.test');
      if (url.pathname === '/v1/offers') return json(200, [{ ...GHOST, minFiatCents: '5000', maxFiatCents: '150000' }]);
      if (url.pathname === '/v1/methods') return json(200, { live: [], all: [{ id: 'ZELLE', name: 'Zelle', group: 'x', giftCard: false, offers: 0, bestRate: null }] });
      if (url.pathname === '/v1/price') return json(200, { currency: 'JPY', centsPerXmr: '33000', exponent: 0, at: '2026-10-24T00:00:00.000Z', usdCentsPerXmr: '22000' });
      if (url.pathname === '/v1/wallets') return json(200, WALLETS);
      if (url.pathname === '/v1/account/liens/preview') return json(200, { lienRecoveryAtomic: stub.lienRecovery ?? '0', sellerLienRecoveryAtomic: stub.sellerLienRecovery ?? '0', feeOwedAtomic: stub.feeOwed ?? '0' });
      const take = /^\/v1\/offers\/([^/]+)\/take$/.exec(url.pathname);
      if (take && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as TakeBody;
        stub.takes.push(body);
        return json(200, { code: 'K7M2-9QXA-4FTR-8WPN', centsPerXmr: body.centsPerXmr, fiatCents: body.fiatCents, maxFiatCents: '150000' });
      }
      return json(404, { error: 'not-found' });
    }) as typeof fetch;
    const { host } = await open(`${quotePath('sell', 'ZELLE', 'offer-ghost', 'JPY')}&amount=41250`);
    await pick(host, 'w-cake');
    const text = host.textContent ?? '';
    expect(text).toContain('Zelle · JPY · ¥33,000 / XMR');
    expect(text).toContain('satoshi_ghost sells ¥5,000 to ¥150,000 per trade.');
    expect(text).toContain('1.250000 XMR');
    expect(text).toContain('¥41,250 JPY');
    expect(text).not.toMatch(/¥[\d,]+\.\d/);
    // The bands card reads the same exponent: whole yen, never ¥50 for ¥5,000.
    expect(text).toContain('¥5,000 – ¥150,000 JPY');
    expect(text).toContain('¥33,000 / XMR¥5,000');
    // The dollar figures stay in cents: ¥33,000 / XMR is $220.00 / XMR.
    expect(text).toContain('$220.00 / XMR');
    expect(text).toContain('About $275.00 USD');
    // A decimal is not an amount in yen.
    type(host, '412.50');
    expect(host.textContent).toContain('Enter an amount between ¥5,000 and ¥150,000.');
    expect(primary(host).disabled).toBe(true);
    type(host, '41250');
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(stub.takes[0]).toMatchObject({ amountAtomic: '1250000000000', centsPerXmr: '33000', fiatCents: '41250' });
  });
});

describe('SellQuote', () => {
  const SELL = quotePath('buy', 'ZELLE', 'offer-mira', 'USD');

  it('the XMR figure shows exactly what is sent: 1.0000009 typed is 1.0000009 XMR locked, not 1.000000', async () => {
    const { host } = await open(SELL);
    await pick(host, 'w-cake');
    type(host, '1.0000009');
    const rows = host.querySelector('section[aria-label="What you get"]')!.textContent ?? '';
    expect(rows).toContain('1.0000009 XMR');
    expect(rows).not.toContain('1.000000 XMR');
    // An exact figure past 6 places is the long size, so 12 places fit a phone card (review 8 Nov item 4).
    expect(host.querySelector('.x2f-quote__xmr')!.hasAttribute('data-long')).toBe(true);
    // Switching the unit and back keeps the exact amount: nothing is silently re-rounded.
    fire([...host.querySelectorAll('button')].find((b) => b.textContent === 'Enter USD')!, new MouseEvent('click', { bubbles: true }));
    expect(host.querySelector<HTMLInputElement>('#quote-amount')!.value).toBe('330.00');
    fire([...host.querySelectorAll('button')].find((b) => b.textContent === 'Enter XMR')!, new MouseEvent('click', { bubbles: true }));
    expect(host.querySelector<HTMLInputElement>('#quote-amount')!.value).toBe('1.000000');
    type(host, '1.0000009');
    // Owner 27 Nov 2026: Trade waits for the seller's lien figure for this amount (none here).
    await settle();
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(stub.takes[0]!.amountAtomic).toBe('1000000900000');
  });

  it('amount or Max, the funding and refund wallet, the same rows and no fee line', async () => {
    const { host } = await open(SELL);
    const text = host.textContent ?? '';
    expect(text).toContain('Selling to mira.k');
    expect(text).toContain('mira.k buys $50 to $1,500 per trade.');
    expect(text).toContain('Which wallet sends the XMR?');
    fire([...host.querySelectorAll('button')].find((b) => b.textContent === 'Max')!, new MouseEvent('click', { bubbles: true }));
    await pick(host, 'w-cake');
    const rows = host.querySelector('section[aria-label="What you get"]')!.textContent ?? '';
    // Max: $1,500 at $330.00, as 6-decimal XMR (4.545454); the seller locks exactly that (the
    // poster's 1% comes out of the poster's own payout), and it is still within the offer's maximum.
    expect(host.querySelector<HTMLInputElement>('#quote-amount')!.value).toBe('4.545454');
    expect(rows).toContain('4.545454 XMR');
    expect(rows).toContain('$1,500.00 USD');
    expect(rows).toContain('From Cake Wallet, address ending …k3Fz0a. Refunds go back to it.');
    expect(rows).not.toContain('X2F');
    expect(host.textContent).not.toContain('1%');
    expect(host.textContent).not.toMatch(/deposit/i);
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(stub.takes[0]!.amountAtomic).toBe('4545454000000');
    expect(where(host)).toBe('/trade/K7M2-9QXA-4FTR-8WPN');
    // The seller's record: role seller, the buy ad's poster is the buyer, the funding wallet's full address.
    const confirmed = {
      role: 'seller',
      ownAddress: '4AAAAk3Fz0a',
      deal: { poster: 'buyer', takeAmountAtomic: 4_545_454_000_000n, currency: 'USD', centsPerXmr: 33_000n, maxFiatCents: 150_000n },
    };
    expect(arrivedState).toEqual({ confirmed });
    expect(readConfirmed('K7M2-9QXA-4FTR-8WPN')).toEqual(confirmed);
  });

  it('owner 27 Nov 2026: a seller who owes after a dispute sees the extra they send; Trade sends it and the device keeps it', async () => {
    stub.sellerLienRecovery = '454545400000';
    stub.take = (body) => ({ status: 200, json: { code: 'K7M2-9QXA-4FTR-8WPN', centsPerXmr: body.centsPerXmr, fiatCents: body.fiatCents, maxFiatCents: '150000', sellerLienRecoveryAtomic: '454545400000' } });
    const { host } = await open(SELL);
    fire([...host.querySelectorAll('button')].find((b) => b.textContent === 'Max')!, new MouseEvent('click', { bubbles: true }));
    await pick(host, 'w-cake');
    expect(host.querySelector('[data-part="seller-lien-recovery"]')?.textContent).toContain('Extra for what you owe');
    expect(host.querySelector('[data-part="seller-lien-recovery"]')?.textContent).toContain('0.4545454');
    // Review item 4: the headline is everything the seller sends, the extra included.
    expect(host.querySelector('.x2f-quote__xmr')?.textContent).toContain('4.9999994');
    const note = host.querySelector('[data-part="seller-lien-recovery-note"]')?.textContent ?? '';
    expect(note).toContain('It goes to the person you owe when the trade completes; you get it back if the trade is refunded.');
    // The buyer's figure is never read or shown on a sale.
    expect(host.querySelector('[data-part="lien-recovery"]')).toBeNull();
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(stub.takes[0]!.sellerLienRecoveryAtomic).toBe('454545400000');
    expect(stub.takes[0]!.lienRecoveryAtomic).toBeUndefined();
    expect(where(host)).toBe('/trade/K7M2-9QXA-4FTR-8WPN');
    expect(readConfirmed('K7M2-9QXA-4FTR-8WPN')?.sellerLienRecoveryAtomic).toBe(454_545_400_000n);
  });

  it('owner 27 Nov 2026: a seller with no lien sends 0; a take that fixed another extra than the one shown is not recorded', async () => {
    stub.take = (body) => ({ status: 200, json: { code: 'K7M2-9QXA-4FTR-8WPN', centsPerXmr: body.centsPerXmr, fiatCents: body.fiatCents, maxFiatCents: '150000', sellerLienRecoveryAtomic: '1000000000' } });
    const { host } = await open(SELL);
    await pick(host, 'w-cake');
    type(host, '1');
    await settle();
    expect(host.querySelector('[data-part="seller-lien-recovery"]')).toBeNull();
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(stub.takes[0]!.sellerLienRecoveryAtomic).toBe('0');
    expect(where(host)).toBeNull();
    expect(readConfirmed('K7M2-9QXA-4FTR-8WPN')).toBeNull();
  });

  it('owed fees: a buyer who owes the 1% from an earlier trade sees it on the quote; Trade sends it and the device keeps it', async () => {
    stub.feeOwed = '4000000000';
    stub.take = (body) => ({ status: 200, json: { code: 'K7M2-9QXA-4FTR-8WPN', centsPerXmr: body.centsPerXmr, fiatCents: body.fiatCents, maxFiatCents: '150000', buyerFeeOwedAtomic: '4000000000' } });
    const { host } = await open(`${BUY}&amount=412.50`);
    await pick(host, 'w-cake');
    expect(host.querySelector('[data-part="fee-owed"]')?.textContent).toContain('Owed from an earlier trade');
    expect(host.querySelector('[data-part="fee-owed"]')?.textContent).toContain('0.004');
    const note = host.querySelector('[data-part="fee-owed-note"]')?.textContent ?? '';
    expect(note).toContain('Includes 0.004000 XMR owed from an earlier trade');
    expect(note).toContain('you receive 1.246000 XMR');
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(stub.takes[0]!.buyerFeeOwedAtomic).toBe('4000000000');
    expect(stub.takes[0]!.sellerFeeOwedAtomic).toBeUndefined();
    expect(where(host)).toBe('/trade/K7M2-9QXA-4FTR-8WPN');
    expect(readConfirmed('K7M2-9QXA-4FTR-8WPN')?.buyerFeeOwedAtomic).toBe(4_000_000_000n);
  });

  it('owed fees: none sends 0; a take that reserved another owed fee is not recorded; a 409 fee-owed-changed reads it again', async () => {
    stub.take = (body) => ({ status: 200, json: { code: 'K7M2-9QXA-4FTR-8WPN', centsPerXmr: body.centsPerXmr, fiatCents: body.fiatCents, maxFiatCents: '150000', buyerFeeOwedAtomic: '1' } });
    const { host } = await open(`${BUY}&amount=412.50`);
    await pick(host, 'w-cake');
    expect(host.querySelector('[data-part="fee-owed"]')).toBeNull();
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(stub.takes[0]!.buyerFeeOwedAtomic).toBe('0');
    expect(where(host)).toBeNull();
    expect(readConfirmed('K7M2-9QXA-4FTR-8WPN')).toBeNull();
    stub.take = () => ({ status: 409, json: { error: 'fee-owed-changed' } });
    stub.feeOwed = '2000000000';
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('What this trade collects of the fee you owe from an earlier trade changed. Check it and tap Trade again.');
    expect(host.querySelector('[data-part="fee-owed"]')?.textContent).toContain('0.002');
  });

  it('owed fees: a preview without a whole owed-fee figure keeps Trade off (fails closed)', async () => {
    stub.feeOwed = 'x';
    const { host } = await open(`${BUY}&amount=412.50`);
    await pick(host, 'w-cake');
    expect(primary(host).disabled).toBe(true);
    expect(host.querySelector('[data-part="fee-owed"]')).toBeNull();
  });

  it('owed fees: a selling taker sees the owed fee it sends on top, in the headline too; Trade sends it and the device keeps it', async () => {
    stub.feeOwed = '4000000000';
    stub.take = (body) => ({ status: 200, json: { code: 'K7M2-9QXA-4FTR-8WPN', centsPerXmr: body.centsPerXmr, fiatCents: body.fiatCents, maxFiatCents: '150000', sellerFeeOwedAtomic: '4000000000' } });
    const { host } = await open(SELL);
    fire([...host.querySelectorAll('button')].find((b) => b.textContent === 'Max')!, new MouseEvent('click', { bubbles: true }));
    await pick(host, 'w-cake');
    expect(host.querySelector('[data-part="fee-owed"]')?.textContent).toContain('0.004');
    // The headline is everything the seller sends (4.5454540 without the owed fee).
    expect(host.querySelector('.x2f-quote__xmr')?.textContent).toContain('4.549454');
    expect(host.querySelector('[data-part="fee-owed-note"]')?.textContent).toContain('you get it back if the trade is refunded');
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(stub.takes[0]!.sellerFeeOwedAtomic).toBe('4000000000');
    expect(stub.takes[0]!.buyerFeeOwedAtomic).toBeUndefined();
    expect(readConfirmed('K7M2-9QXA-4FTR-8WPN')?.sellerFeeOwedAtomic).toBe(4_000_000_000n);
  });
});

// Review 2026-11-01 M1-M3: a fold or unfold moves the quote between the phone screen and the pane
// beside the offers, which mounts a new QuoteScreen. What the person typed and picked, and the
// take's state (in flight, refused, "You're back", the blocked poster), stay with the offer.
describe("This offer's bands (BuyQuote board, canvas v142; owner 2026-11-08)", () => {
  const bands = (host: HTMLElement) => host.querySelector<HTMLElement>('section[data-part="offer-bands"]')!;
  const rows = (host: HTMLElement) => [...bands(host).querySelectorAll<HTMLElement>('[data-part="band"]')];
  const current = (host: HTMLElement) => rows(host).filter((r) => r.getAttribute('aria-current') === 'true');
  const part = (el: Element, p: string) => el.querySelector(`[data-part="${p}"]`)?.textContent ?? null;
  const view = (host: HTMLElement, label: string) => [...bands(host).querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((b) => b.textContent === label)!;
  const MARKED_UP = { ...GHOST, pricing: { mode: 'market', marginBps: 250 }, rate: '33825' };

  it('sits right under "You receive", titled and described as on the board', async () => {
    const { host } = await open(`${BUY}&amount=412.50`);
    const card = host.querySelector('section[aria-label="What you get"]')!;
    expect(card.nextElementSibling).toBe(bands(host));
    const titleId = bands(host).getAttribute('aria-labelledby')!;
    expect(bands(host).querySelector('h2')?.id).toBe(titleId);
    expect(bands(host).querySelector('h2')?.textContent).toBe("This offer's bands");
    expect(bands(host).textContent).toContain('The price changes with the amount');
    expect(bands(host).querySelector('[role="radiogroup"]')?.getAttribute('aria-label')).toBe('Amounts in XMR');
    expect(bands(host).querySelector('ul')?.getAttribute('aria-label')).toBe('Bands');
  });

  it('each band: its name, its rate per XMR, its range in the offer currency and in XMR, and its markup', async () => {
    stub.offers = [MARKED_UP];
    const { host } = await open(`${BUY}&amount=412.50`);
    const row = rows(host)[0]!;
    expect(rows(host)).toHaveLength(1);
    expect(row.textContent).toContain('Band 1');
    expect(part(row, 'band-rate')).toBe('$338.25');
    expect(row.textContent).toContain('$338.25 / XMR');
    expect(part(row, 'band-range')).toBe('$50 – $1,500');
    expect(row.textContent).toContain('$50 – $1,500 USD');
    // Design final call (10 Nov 2026): the one price wording, ui/margin.ts (was the board's "+2.50% markup").
    expect(part(row, 'band-markup')).toBe('2.5% above market');
    expect(row.querySelector('[data-part="band-markup"] .x2f-quote__mono')?.textContent).toBe('2.5%');
    expect(part(row, 'band-xmr')).toBe('≈ 0.147820 – 4.434589');
  });

  it("the range is the offer card's own (the same words on the offers screen)", async () => {
    stub.offers = [{ ...MIRA, minTrades: 10 }];
    const { host } = await open(`${quotePath('buy', 'ZELLE', 'offer-mira', 'CAD')}&amount=600&unit=fiat`);
    const row = rows(host)[0]!;
    expect(part(row, 'band-range')).toBe('CA$50 – CA$1,500');
    expect(row.textContent).toContain('CA$50 – CA$1,500 CAD');
    expect(row.textContent).toContain('10+ completed trades');
    const list = render(
      <MemoryRouter initialEntries={['/sell/ZELLE?currency=CAD']}>
        <Routes>
          <Route path="/sell/:methodId" element={<OffersRoute side="sell" copy={SELL_COPY} />} />
        </Routes>
      </MemoryRouter>,
    );
    await settle();
    // Batch 2's card has a row per unit; the poster's own (fiat here) is the band's range, word for word.
    expect(list.host.querySelector('[data-part="range-fiat"] .x2f-offer__figures')?.textContent).toBe(part(row, 'band-range'));
  });

  it('an offer set in XMR (batch 2): the band shows its XMR range, as the card does, and "≈" the fiat at the live rate (lead 9 Nov)', async () => {
    const XMR_SET = { ...MIRA, id: 'offer-mira', amountUnit: 'xmr', minAtomic: '100000000000', maxAtomic: '1000000000000', minFiatCents: null, maxFiatCents: null };
    stub.offers = [XMR_SET];
    const { host } = await open(`${quotePath('buy', 'ZELLE', 'offer-mira', 'USD')}&amount=0.5&unit=xmr`);
    const row = rows(host)[0]!;
    expect(part(row, 'band-range')).toBe('0.100000 – 1.000000');
    expect(row.textContent).toContain('0.100000 – 1.000000 XMR');
    // Converted at the band's rate ($330.00, at market): never shown as exact.
    expect(part(row, 'band-fiat')).toBe('≈ $33 – $330');
    expect(row.textContent).toContain('≈ $33 – $330 USD');
    expect(part(row, 'band-xmr')).toBeNull();
    // Placed by the XMR amount, the unit the take checks.
    expect(current(host)).toHaveLength(1);
    type(host, '1.000000000001');
    expect(current(host)).toHaveLength(0);
    type(host, '1');
    expect(current(host)).toHaveLength(1);
    const list = render(
      <MemoryRouter initialEntries={['/sell/ZELLE?currency=USD']}>
        <Routes>
          <Route path="/sell/:methodId" element={<OffersRoute side="sell" copy={SELL_COPY} />} />
        </Routes>
      </MemoryRouter>,
    );
    await settle();
    expect(list.host.querySelector('[data-part="range-xmr"] .x2f-offer__figures')?.textContent).toBe(part(row, 'band-range'));
  });

  it('With markup / Without: the XMR at the band price or at the market rate, with the freshness line; the fiat range and the quote stay', async () => {
    stub.offers = [MARKED_UP];
    const { host } = await open(`${BUY}&amount=412.50`);
    expect(view(host, 'With markup').getAttribute('aria-checked')).toBe('true');
    expect(bands(host).querySelector('[data-part="band-updated"]')).toBeNull();
    fire(view(host, 'Without'), new MouseEvent('click', { bubbles: true }));
    expect(view(host, 'Without').getAttribute('aria-checked')).toBe('true');
    const row = rows(host)[0]!;
    expect(part(row, 'band-xmr')).toBe('≈ 0.151516 – 4.545454');
    expect(part(row, 'band-rate')).toBe('$330.00');
    expect(row.textContent).toContain('market rate');
    expect(part(row, 'band-markup')).toBeNull();
    expect(part(bands(host), 'band-updated')).toBe('Market rate · updated 00:00 UTC');
    expect(part(row, 'band-range')).toBe('$50 – $1,500');
    expect(host.querySelector('section[aria-label="What you get"]')?.textContent).toContain('$412.50 USD');
    fire(view(host, 'With markup'), new MouseEvent('click', { bubbles: true }));
    expect(part(rows(host)[0]!, 'band-xmr')).toBe('≈ 0.147820 – 4.434589');
  });

  it('rings the band holding the amount with "Your amount", live, both edges inside; none outside the offer', async () => {
    const { host } = await open(`${BUY}&amount=412.50`);
    expect(current(host)).toHaveLength(1);
    expect(current(host)[0]!.textContent).toContain('Your amount');
    for (const [typed, inside] of [['49.99', false], ['50', true], ['1500', true], ['1500.01', false], ['', false]] as const) {
      type(host, typed);
      expect(current(host), typed).toHaveLength(inside ? 1 : 0);
    }
    expect(bands(host).textContent).not.toContain('Your amount');
  });

  it("BuyQuote keeps Max (owner #5): it fills the offer's largest trade and the ring follows", async () => {
    const { host } = await open(`${BUY}&amount=49`);
    expect(current(host)).toHaveLength(0);
    fire([...host.querySelectorAll('button')].find((b) => b.textContent === 'Max')!, new MouseEvent('click', { bubbles: true }));
    expect(host.querySelector<HTMLInputElement>('#quote-amount')?.value).toBe('1500.00');
    expect(current(host)).toHaveLength(1);
  });

  it('an XMR amount (SellQuote enters XMR first) is placed by its fiat total', async () => {
    const { host } = await open(quotePath('buy', 'ZELLE', 'offer-mira', 'USD'));
    expect(host.querySelector('.x2f-quote__unit')?.textContent).toBe('XMR');
    type(host, '1');
    expect(current(host)).toHaveLength(1);
    type(host, '5');
    expect(current(host)).toHaveLength(0);
  });

  it('one band: no clip line (the rate never changes with the amount)', async () => {
    const { host } = await open(`${BUY}&amount=412.50`);
    expect(bands(host).querySelectorAll('[data-part="band-clip"]')).toHaveLength(0);
  });

  it('with the price feed down the bands still show their ranges; no rate, no XMR, no band marked', async () => {
    stub.price = 'down';
    const { host } = await open(`${BUY}&amount=412.50`);
    const row = rows(host)[0]!;
    expect(part(row, 'band-range')).toBe('$50 – $1,500');
    expect(part(row, 'band-rate')).toBeNull();
    expect(part(row, 'band-xmr')).toBeNull();
    expect(current(host)).toHaveLength(0);
  });
});

describe('the quote across a fold (review M1, M2, M3)', () => {
  let panes = false;
  beforeEach(() => {
    panes = false;
    window.matchMedia = ((query: string) => ({
      matches: panes && query === '(min-width: 600px)',
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof window.matchMedia;
  });

  async function openRoute(url: string) {
    const r = render(
      <MemoryRouter initialEntries={[url]}>
        <Routes>
          <Route path="/buy/:methodId" element={<OffersRoute side="buy" copy={BUY_COPY} />} />
          <Route path="/buy/:methodId/:offerId" element={<OffersRoute side="buy" copy={BUY_COPY} />} />
          <Route path="*" element={<Where />} />
        </Routes>
        {/* The URL the panes leave behind (m2), read with `where`; the browser's Back (lead m1). */}
        <Where />
        <BrowserBack />
      </MemoryRouter>,
    );
    await settle();
    return r;
  }

  async function layout(two: boolean) {
    panes = two;
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
    });
    await settle();
  }

  const quotes = (host: HTMLElement) => host.querySelectorAll('[data-screen="quote"]');
  const amount = (host: HTMLElement) => host.querySelector<HTMLInputElement>('#quote-amount')!;
  const unitShown = (host: HTMLElement) => host.querySelector('.x2f-quote__unit')?.textContent;
  const picked = (host: HTMLElement) => host.querySelector<HTMLInputElement>('input[name][type="radio"]:checked')?.value ?? null;
  const MIRA_QUOTE = quotePath('sell', 'ZELLE', 'offer-mira', 'USD');

  it('unfold and fold back keep the amount, its unit, the wallet and the picked offer, with one quote mounted', async () => {
    const { host } = await openRoute(MIRA_QUOTE);
    type(host, '1.5');
    fire(host.querySelector('.x2f-quote__switch')!, new MouseEvent('click', { bubbles: true }));
    expect(unitShown(host)).toBe('XMR');
    const typed = amount(host).value;
    await pick(host, 'w-ledger');

    await layout(true);
    expect(quotes(host)).toHaveLength(1);
    expect(host.querySelector('[data-pane="side"] [data-screen="quote"]')).not.toBeNull();
    expect(amount(host).value).toBe(typed);
    expect(unitShown(host)).toBe('XMR');
    expect(picked(host)).toBe('w-ledger');
    const pressed = host.querySelector('[data-pane="main"] button[aria-pressed="true"]');
    expect(pressed?.textContent).toContain('mira.k');

    await layout(false);
    expect(quotes(host)).toHaveLength(1);
    expect(host.querySelector('[data-pane="side"]')).toBeNull();
    expect(host.textContent).toContain('mira.k');
    expect(amount(host).value).toBe(typed);
    expect(unitShown(host)).toBe('XMR');
    expect(picked(host)).toBe('w-ledger');

    await layout(true);
    expect(quotes(host)).toHaveLength(1);
    expect(amount(host).value).toBe(typed);
    expect(picked(host)).toBe('w-ledger');
  });

  it('a take in flight stays in flight across an unfold: Trade is off, and a tap takes nothing twice (M1)', async () => {
    let answer: () => void = () => undefined;
    stub.gate = new Promise<void>((r) => (answer = r));
    stub.take = () => ({ status: 409, json: { error: 'price-changed' } });
    const { host } = await openRoute(`${MIRA_QUOTE}&amount=412.50`);
    await pick(host, 'w-cake');
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(stub.takes).toHaveLength(1);

    await layout(true);
    expect(quotes(host)).toHaveLength(1);
    expect(primary(host).disabled).toBe(true);
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(stub.takes).toHaveLength(1);

    answer();
    await settle();
    // The refusal reaches the quote now on screen, and stays across a fold back.
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('The price moved. Check the new total and tap Trade again.');
    await layout(false);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('The price moved. Check the new total and tap Trade again.');
  });

  // Review 2026-11-06 m2: before an offer is picked, the pane shows the first offer's quote on the
  // list's URL. The first input there picks it (writes it to the URL), so a fold keeps that quote.
  const LIST = '/buy/ZELLE?currency=USD';
  it('with nothing picked, an amount typed in the pane quote stays across a fold (m2)', async () => {
    panes = true;
    const { host } = await openRoute(LIST);
    expect(host.querySelector('[data-pane="side"] [data-screen="quote"]')).not.toBeNull();
    // The pane shows the first offer, but the URL is still the list's.
    expect(new URL(where(host)!, 'http://x2f.test').pathname).toBe('/buy/ZELLE');
    type(host, '100');
    await settle();
    // The first input picks the shown offer: it is now in the URL, with the amount.
    const url = new URL(where(host)!, 'http://x2f.test');
    expect(url.pathname).toBe('/buy/ZELLE/offer-ghost');
    expect(url.searchParams.get('amount')).toBe('100');
    expect(host.querySelector('[data-pane="main"] button[aria-pressed="true"]')?.textContent).toContain('satoshi_ghost');
    expect(amount(host).value).toBe('100');

    await layout(false);
    expect(quotes(host)).toHaveLength(1);
    expect(host.textContent).toContain('Buying from satoshi_ghost');
    expect(amount(host).value).toBe('100');
  });

  // Lead review 2026-11-06 m1: Back to the list undoes the pick, so the pane's quote starts afresh
  // (it is on the list's URL again) and the next first input picks it again.
  it('Back to the list after the first input: the pane quote starts afresh, and the next input picks it again (lead m1)', async () => {
    panes = true;
    const { host } = await openRoute(LIST);
    type(host, '100');
    await settle();
    expect(new URL(where(host)!, 'http://x2f.test').pathname).toBe('/buy/ZELLE/offer-ghost');
    fire(host.querySelector<HTMLElement>('[data-browser-back]')!, new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(new URL(where(host)!, 'http://x2f.test').pathname).toBe('/buy/ZELLE');
    expect(amount(host).value).toBe('');
    type(host, '50');
    await settle();
    expect(new URL(where(host)!, 'http://x2f.test').pathname).toBe('/buy/ZELLE/offer-ghost');
    await layout(false);
    expect(quotes(host)).toHaveLength(1);
    expect(amount(host).value).toBe('50');
  });

  it('with nothing picked, a refusal that answers after a fold is shown on the phone quote (m2)', async () => {
    panes = true;
    let answer: () => void = () => undefined;
    stub.gate = new Promise<void>((r) => (answer = r));
    stub.take = () => ({ status: 409, json: { error: 'price-changed' } });
    // The amount sits in the list's URL (it came from the method list), so the first input is the tap.
    const { host } = await openRoute(`${LIST}&amount=412.50`);
    expect(amount(host).value).toBe('412.50');
    await pick(host, 'w-cake');
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(stub.takes).toHaveLength(1);
    expect(new URL(where(host)!, 'http://x2f.test').pathname).toBe('/buy/ZELLE/offer-ghost');

    await layout(false);
    expect(quotes(host)).toHaveLength(1);
    expect(primary(host).disabled).toBe(true);
    answer();
    await settle();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('The price moved. Check the new total and tap Trade again.');
    expect(stub.takes).toHaveLength(1);
  });

  it('"You\'re back" stays across an unfold (M1)', async () => {
    stub.wallets = [WALLETS[0]];
    const nonce = rememberTake({ offerId: 'offer-mira', unit: 'fiat', text: '412.50' })!;
    const { host } = await openRoute(`${MIRA_QUOTE}&amount=412.50&unit=fiat&resume=${nonce}`);
    await settle();
    expect(host.querySelector('[role="status"]')?.textContent).toBe("You're back. Check the total, then tap Trade.");
    await layout(true);
    expect(host.textContent).toContain("You're back. Check the total, then tap Trade.");
    expect(stub.takes).toHaveLength(0);
  });

  it('on a phone a typed amount stays with its offer: another offer, or the same one opened again, starts empty (M2)', async () => {
    const { host } = await openRoute(quotePath('sell', 'ZELLE', 'offer-ghost', 'USD'));
    type(host, '412');
    fire(host.querySelector('a[aria-label^="Back"]')!, new MouseEvent('click', { bubbles: true, button: 0 }));
    await settle();
    expect(quotes(host)).toHaveLength(0);
    const trades = [...host.querySelectorAll<HTMLAnchorElement | HTMLButtonElement>('[data-primary], a, button')].filter((e) => e.textContent === 'Trade');
    expect(trades.length).toBeGreaterThan(0);
    fire(trades[0]!, new MouseEvent('click', { bubbles: true, button: 0 }));
    await settle();
    expect(quotes(host)).toHaveLength(1);
    expect(amount(host).value).toBe('');
  });
});

// Build spec j31a section 1 (T-034, T-080): the taker's own "What applies to you" list.
describe('What applies to you on the quote (j31a section 1)', () => {
  const card = () => document.querySelector<HTMLElement>('[data-part="what-applies"]')!;
  const shown = () => [...card().querySelectorAll('li')].map((l) => l.textContent);

  it('BuyQuote shows the buyer-taker list: subtitle, three groups with counts, the first line of each and "Show all"', async () => {
    await open(`${BUY}&amount=412.50`);
    expect(card().querySelector('h2')?.textContent).toBe('What applies to you');
    expect(card().textContent).toContain("You're buying from a sell ad · information only");
    const heads = [...card().querySelectorAll('h3')].map((h) => [h.textContent, h.nextElementSibling?.textContent]);
    // The board's 13 "What affects you" lines less its placeholder: BLUR_CHECK_LINE waits behind the
    // proof-upload flag (off here) until BlurCheck is mounted and the wording signed (stack review S-M2).
    expect(heads).toEqual([
      ['Your responsibilities', '7'],
      ['What affects you', '12'],
      ['Your options', '5'],
    ]);
    expect(shown()).toEqual([
      'Pay only when "Pay now" shows; it never shows before the escrow is secured.',
      "Amounts can be shown with or without the vendor's markup.",
      "Opened trades with several people to see who answers first? Close the others once you've picked one, so they aren't left waiting.",
    ]);
    const toggle = [...card().querySelectorAll('button')].find((b) => b.textContent === 'Show all 24')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fire(toggle, new MouseEvent('click', { bubbles: true }));
    expect(toggle.textContent).toBe('Show less');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(shown()).toHaveLength(24);
    expect(shown()).not.toContain(BLUR_CHECK_LINE);
    expect(shown()).toContain('Seller gone quiet? Nudge them: it often brings them back and saves starting over. Optional, at most once every 15 minutes.');
    expect(card().textContent).not.toContain('[lead writes the wording]');
    // A taker sees no X2F fee line.
    expect(card().textContent).not.toMatch(/X2F fee|1%/);
    // Numbers in the mono face.
    expect([...card().querySelectorAll('.x2f-wa__mono')].map((m) => m.textContent)).toContain('15');
  });

  it('SellQuote shows the seller-taker list, with the buyer nudge and no fee line', async () => {
    await open(quotePath('buy', 'ZELLE', 'offer-mira', 'USD'));
    expect(card().textContent).toContain("You're selling to a buy ad · information only");
    fire([...card().querySelectorAll('button')].find((b) => b.textContent === 'Show all 21')!, new MouseEvent('click', { bubbles: true }));
    expect(shown()).toContain('Buyer gone quiet? Nudge them: it often brings them back and saves starting over. Optional, at most once every 15 minutes.');
    expect(shown()).toContain('Fund the escrow in full.');
    expect(card().textContent).not.toMatch(/X2F fee|1%/);
  });
});

// Build spec j31a section 2 (owner p9-3, T-039) and the design final call (10 Nov 2026): the courtesy
// sheet "Trading with more than one person?" shows OVER the trade room the first time the room opens
// (TradeRoom.tsx, test/tradeRoom.test.tsx), never on the quote between the take and the room, so the
// browser's Back can no longer lose the step into the room (review L2, 9 Nov).
describe('after Trade, the quote goes straight to the trade room (the courtesy sheet is the room\'s, j31a section 2)', () => {
  beforeEach(() => resetCourtesy());
  afterEach(() => resetCourtesy());

  const sheet = () => document.querySelector<HTMLElement>('[data-sheet="courtesy"]');

  async function takeIt(host: HTMLElement) {
    await pick(host, 'w-cake');
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
  }

  it('the take goes through and the room opens at once, with the confirmed state; no sheet on the quote', async () => {
    const { host } = await open(`${BUY}&amount=412.50`);
    await takeIt(host);
    expect(stub.takes).toHaveLength(1);
    expect(sheet()).toBeNull();
    expect(where(host)).toBe('/trade/K7M2-9QXA-4FTR-8WPN');
    expect(arrivedState).toMatchObject({ confirmed: { role: 'buyer' } });
  });

  it('SellQuote: the same, straight to the room', async () => {
    const { host } = await open(quotePath('buy', 'ZELLE', 'offer-mira', 'USD') + '&amount=1&unit=xmr');
    await takeIt(host);
    expect(sheet()).toBeNull();
    expect(where(host)).toBe('/trade/K7M2-9QXA-4FTR-8WPN');
  });

  it('a refused take opens no room and no sheet', async () => {
    stub.take = () => ({ status: 409, json: { error: 'price-changed' } });
    const { host } = await open(`${BUY}&amount=412.50`);
    await takeIt(host);
    expect(sheet()).toBeNull();
    expect(where(host)).toBeNull();
  });
});

describe('C-021 review S1: the offers and their quote read again on resume', () => {
  afterEach(() => resetSyncFirst());
  const reads = (path: string) =>
    (globalThis.fetch as unknown as { mock: { calls: [RequestInfo | URL][] } }).mock.calls.filter(([u]) => new URL(String(u), 'http://x2f.test').pathname === path).length;
  const resume = async () => {
    let phase: unknown;
    await act(async () => {
      phase = await syncNow();
    });
    await settle();
    return phase;
  };
  const down = () => {
    globalThis.fetch = vi.fn(async () => json(500, { error: 'internal' })) as typeof fetch;
  };

  it('the offer list: a resume reads the method, the price and the offers again before it is ready, and shows what changed; a failed read is stale', async () => {
    const { host } = render(
      <MemoryRouter initialEntries={['/sell/ZELLE?currency=USD']}>
        <Routes>
          <Route path="/sell/:methodId" element={<OffersRoute side="sell" copy={SELL_COPY} />} />
        </Routes>
      </MemoryRouter>,
    );
    await settle();
    expect(host.textContent).toContain('mira.k');
    const before = ['/v1/methods', '/v1/price', '/v1/offers'].map(reads);
    stub.offers = [GHOST, ABOVE];
    expect(await resume()).toBe('ready');
    expect(['/v1/methods', '/v1/price', '/v1/offers'].map(reads)).toEqual(before.map((n) => n + 1));
    expect(host.textContent).not.toContain('mira.k');
    down();
    expect(await resume()).toBe('stale');
    // A failed read keeps what was shown (the banner says it may be out of date).
    expect(host.textContent).toContain('satoshi_ghost');
  });

  it('the quote: a resume reads the offer, the method, the price and the wallets again before it is ready; an offer gone meanwhile shows as gone; a failed read is stale', async () => {
    const { host } = await open(BUY);
    expect(host.textContent).not.toContain('This offer is no longer listed.');
    const paths = ['/v1/offers', '/v1/methods', '/v1/price', '/v1/wallets'];
    const before = paths.map(reads);
    stub.offers = [ABOVE, MIRA];
    expect(await resume()).toBe('ready');
    for (const [i, p] of paths.entries()) expect(reads(p), p).toBeGreaterThan(before[i]!);
    expect(host.textContent).toContain('This offer is no longer listed.');
    down();
    expect(await resume()).toBe('stale');
  });
});

describe('a new address added on the quote (owner note #6; the API never swaps an address the device did not show)', () => {
  const TYPED = `4${'T'.repeat(88)}TYPED1`;
  const OTHER = `4${'X'.repeat(88)}OTHER1`;
  const added = (address: string) => ({
    id: 'w-new', app: 'other', label: 'Rent', address, addressEnd: address.slice(-6), usableFrom: '2026-10-01T00:00:00.000Z', usable: true, oneTime: true, isDefault: false,
  });

  function typeInto(selector: string, value: string): void {
    const input = document.querySelector<HTMLInputElement>(selector)!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  const button = (text: string) => [...document.querySelectorAll('button')].find((b) => b.textContent === text)!;

  beforeEach(() => {
    localStorage.clear();
    forgetTypedAddresses();
  });

  async function addOnQuote(answered: string, listed: string) {
    // Owner 27 Nov 2026: no security rating; the account's owner always gets the inline add.
    session.me = {};
    stub.addWallet = () => {
      stub.wallets = [...WALLETS, added(listed)];
      return { status: 201, json: added(answered) };
    };
    const r = await open(`${BUY}&amount=412.50`);
    fire(r.host.querySelector('[data-part="add-new-address"]')!, new MouseEvent('click', { bubbles: true }));
    await settle();
    typeInto('#new-address-label', 'Rent');
    typeInto('#new-address-address', TYPED);
    fire(button('Save address'), new MouseEvent('click', { bubbles: true }));
    await settle();
    await settle();
    return r;
  }

  it('a team member gets no inline add (wallets are the lead\'s), only the link to Your wallets', async () => {
    session.me = { member: { name: 'Ana' } };
    const { host } = await open(`${BUY}&amount=412.50`);
    expect(host.querySelector('[data-part="add-new-address"]')).toBeNull();
    expect(host.querySelector('a.x2f-quote__add')).not.toBeNull();
  });

  it('the address typed is the one picked, shown and recorded as the device\'s own', async () => {
    const { host } = await addOnQuote(TYPED, TYPED);
    expect(host.querySelector<HTMLInputElement>('input[value="w-new"]')!.checked).toBe(true);
    expect(host.textContent).toContain('…TYPED1');
    expect(host.querySelector('[data-part="new-address-swapped"]')).toBeNull();
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(stub.takes[0]!.walletId).toBe('w-new');
    expect((readConfirmed('K7M2-9QXA-4FTR-8WPN') as { ownAddress: string }).ownAddress).toBe(TYPED);
  });

  it('an API answer naming another address is refused in the sheet: nothing is picked', async () => {
    const { host } = await addOnQuote(OTHER, OTHER);
    const alert = [...document.querySelectorAll('[role="alert"]')].find((a) => a.textContent?.includes('different address'));
    expect(alert).toBeDefined();
    expect(host.querySelectorAll('input[name="wallet"]:checked')).toHaveLength(0);
    expect(primary(host).disabled).toBe(true);
    expect(stub.takes).toHaveLength(0);
  });

  it('a list read again that names another address for the new wallet: it is not offered or picked, and the quote says so', async () => {
    const { host } = await addOnQuote(TYPED, OTHER);
    expect(host.querySelector('input[value="w-new"]')).toBeNull();
    expect(host.querySelectorAll('input[name="wallet"]:checked')).toHaveLength(0);
    expect(host.textContent).not.toContain('OTHER1');
    expect(host.querySelector('[data-part="new-address-swapped"]')!.textContent).toContain('different address');
    expect(primary(host).disabled).toBe(true);
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(stub.takes).toHaveLength(0);
  });

  it('review 17 Nov M4: after a trip away, a fresh quote with ?wallet=<id> still refuses a list naming another address for it', async () => {
    const first = await addOnQuote(TYPED, TYPED);
    expect(first.host.querySelector<HTMLInputElement>('input[value="w-new"]')!.checked).toBe(true);
    first.unmount();
    // The quote comes back from the URL (Terms, setup, a reload); the API now lists another address.
    stub.wallets = [...WALLETS, added(OTHER)];
    const { host } = await open(`${BUY}&amount=412.50&wallet=w-new`);
    expect(host.querySelector('input[value="w-new"]')).toBeNull();
    expect(host.querySelectorAll('input[name="wallet"]:checked')).toHaveLength(0);
    expect(host.textContent).not.toContain('OTHER1');
    expect(host.querySelector('[data-part="new-address-swapped"]')!.textContent).toContain('different address');
    expect(primary(host).disabled).toBe(true);
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(stub.takes).toHaveLength(0);
  });

  it('review 17 Nov M4: the same address listed after a trip away is picked and taken; the record never goes to the API', async () => {
    const first = await addOnQuote(TYPED, TYPED);
    first.unmount();
    const { host } = await open(`${BUY}&amount=412.50&wallet=w-new`);
    expect(host.querySelector<HTMLInputElement>('input[value="w-new"]')!.checked).toBe(true);
    expect(host.querySelector('[data-part="new-address-swapped"]')).toBeNull();
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(stub.takes[0]!.walletId).toBe('w-new');
    expect((readConfirmed('K7M2-9QXA-4FTR-8WPN') as { ownAddress: string }).ownAddress).toBe(TYPED);
    // Only the add itself carries the typed address; no other request does (no URL, no body).
    const carrying = vi
      .mocked(globalThis.fetch)
      .mock.calls.filter(([input, init]) => `${String(input)} ${typeof init?.body === 'string' ? init.body : ''}`.includes(TYPED))
      .map(([input, init]) => `${init?.method ?? 'GET'} ${new URL(String(input), 'http://x2f.test').pathname}`);
    expect(carrying).toEqual(['POST /v1/wallets']);
  });

  // Re-verify 17 Nov N1: the record is by id, and the API chooses ids. A list that drops the recorded
  // wallet and names a new id whose address ends like the typed one (ground offline) is a swap too.
  const LOOKALIKE = `4${'Z'.repeat(88)}TYPED1`;
  const lookalike = () => ({ ...added(LOOKALIKE), id: 'w-evil', isDefault: true });
  async function expectLookalikeRefused(path: string) {
    const { host } = await open(path);
    expect(host.querySelector('input[value="w-evil"]')).toBeNull();
    expect(host.querySelectorAll('input[name="wallet"]:checked')).toHaveLength(0);
    expect(host.querySelector('[data-part="new-address-swapped"]')!.textContent).toContain('different address');
    expect(primary(host).disabled).toBe(true);
    fire(primary(host), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(stub.takes).toHaveLength(0);
    expect(readConfirmed('K7M2-9QXA-4FTR-8WPN')).toBeNull();
  }

  it('re-verify N1: a fresh quote (no ?wallet=) refuses a new id whose address ends like the one typed here, even as the default', async () => {
    const first = await addOnQuote(TYPED, TYPED);
    first.unmount();
    stub.wallets = [...WALLETS, lookalike()];
    await expectLookalikeRefused(`${BUY}&amount=412.50`);
  });

  it('re-verify N1: the same with ?wallet=<new id>', async () => {
    const first = await addOnQuote(TYPED, TYPED);
    first.unmount();
    stub.wallets = [...WALLETS, lookalike()];
    await expectLookalikeRefused(`${BUY}&amount=412.50&wallet=w-evil`);
  });

  it('re-verify N1: a new id listing exactly the address typed here is offered and picked as before', async () => {
    const first = await addOnQuote(TYPED, TYPED);
    first.unmount();
    stub.wallets = [...WALLETS, { ...added(TYPED), id: 'w-again', isDefault: true }];
    const { host } = await open(`${BUY}&amount=412.50`);
    expect(host.querySelector<HTMLInputElement>('input[value="w-again"]')!.checked).toBe(true);
    expect(host.querySelector('[data-part="new-address-swapped"]')).toBeNull();
  });
});

describe('the rate-first gate on the quote (Plan 5 Task 6; review 18 Nov M1, M2, m1)', () => {
  afterEach(() => resetSyncFirst());
  const OLD = { code: 'OLD-1', counterparty: 'bob', reviewableSince: '2026-11-01T00:00:00.000Z' };
  /** Two usable wallets, Cake the default; the person picks Ledger. */
  const TWO = () => WALLETS.map((w) => ({ ...w, isDefault: w.id === 'w-cake' }));
  const sheet = () => document.querySelector<HTMLElement>('[role="dialog"]');
  const inSheet = (text: string) => [...(sheet()?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((b) => b.textContent === text || b.getAttribute('aria-label') === text);
  const tap = (el: Element) => fire(el, new MouseEvent('click', { bubbles: true }));

  /** The quote at $412.50 with Ledger picked; the first take is refused 409 review-pending, later ones go through. */
  async function refusedOnce() {
    stub.wallets = TWO();
    stub.pending = [[OLD], []];
    let refused = false;
    stub.take = (body) => {
      if (!refused) {
        refused = true;
        return { status: 409, json: { error: 'review-pending' } };
      }
      return { status: 200, json: { code: 'K7M2-9QXA-4FTR-8WPN', centsPerXmr: body.centsPerXmr, fiatCents: body.fiatCents, maxFiatCents: '150000' } };
    };
    const r = await open(`${BUY}&amount=412.50`);
    expect(r.host.querySelector<HTMLInputElement>('input[value="w-cake"]')!.checked).toBe(true);
    await pick(r.host, 'w-ledger');
    await settle();
    tap(primary(r.host));
    await settle();
    return r;
  }
  const resume = async () => {
    await act(async () => {
      await syncNow();
    });
    await settle();
  };

  it('a 409 review-pending opens the rate-first sheet with the rating for the pending trade', async () => {
    const { host } = await refusedOnce();
    expect(stub.takes).toHaveLength(1);
    expect(sheet()).not.toBeNull();
    expect(sheet()!.querySelector('h2')!.textContent).toBe('Rate your last trade to continue');
    expect(sheet()!.querySelector('[data-part="review-card"] h2')!.textContent).toBe('How was trading with bob?');
    expect(where(host)).toBeNull();
  });

  it('after a rating at an unchanged price, the same take goes again with the picked non-default wallet', async () => {
    const { host } = await refusedOnce();
    tap(inSheet('Neutral, skip details')!);
    await settle();
    expect(stub.reviews).toEqual(['/v1/trades/OLD-1/review']);
    expect(stub.takes).toHaveLength(2);
    expect(stub.takes[0]!.walletId).toBe('w-ledger');
    expect(stub.takes[1]).toEqual(stub.takes[0]);
    expect(where(host)).toBe('/trade/K7M2-9QXA-4FTR-8WPN');
  });

  it('M1: after a rating at a moved price, nothing is taken, the sheet closes and the price-moved line asks for a fresh tap', async () => {
    const { host } = await refusedOnce();
    // The quote re-reads the price behind the sheet (its 60 s poll, or a resume): it moved.
    stub.rate = '34000';
    await resume();
    expect(host.textContent).toContain('$340.00 / XMR');
    tap(inSheet('Neutral, skip details')!);
    await settle();
    expect(stub.reviews).toEqual(['/v1/trades/OLD-1/review']);
    expect(stub.takes).toHaveLength(1);
    expect(where(host)).toBeNull();
    expect(sheet()).toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('The price moved. Check the new total and tap Trade again.');
    expect(host.textContent).not.toContain(RATE_FIRST.inline);
    // A fresh tap takes at the price now, with the same wallet.
    expect(primary(host).disabled).toBe(false);
    tap(primary(host));
    await settle();
    expect(stub.takes).toHaveLength(2);
    expect(stub.takes[1]).toMatchObject({ centsPerXmr: '34000', fiatCents: '41250', walletId: 'w-ledger' });
    expect(where(host)).toBe('/trade/K7M2-9QXA-4FTR-8WPN');
  });

  it('M1: a total that moved (the amount typed again behind the sheet) also takes nothing', async () => {
    const { host } = await refusedOnce();
    type(host, '400');
    tap(inSheet('Neutral, skip details')!);
    await settle();
    expect(stub.takes).toHaveLength(1);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('The price moved. Check the new total and tap Trade again.');
  });

  it('closing the sheet without rating takes nothing and leaves the rate-first line', async () => {
    const { host } = await refusedOnce();
    tap(inSheet('Close')!);
    await settle();
    expect(sheet()).toBeNull();
    expect(stub.takes).toHaveLength(1);
    expect(stub.reviews ?? []).toEqual([]);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(RATE_FIRST.inline);
  });

  it('Skip review alone clears the gate but takes nothing: the person taps Trade again', async () => {
    const { host } = await refusedOnce();
    tap(inSheet('Skip review')!);
    await settle();
    expect(stub.reviews).toEqual(['/v1/trades/OLD-1/review/skip']);
    expect(stub.takes).toHaveLength(1);
    expect(sheet()).toBeNull();
    expect(where(host)).toBeNull();
    expect(host.textContent).not.toContain(RATE_FIRST.inline);
    expect(primary(host).disabled).toBe(false);
    tap(primary(host));
    await settle();
    expect(stub.takes).toHaveLength(2);
    expect(stub.takes[1]!.walletId).toBe('w-ledger');
  });

  it("re-review n1: a gate that refuses with an empty pending list ('empty') takes nothing again, so it cannot loop", async () => {
    stub.wallets = TWO();
    // Rated in another tab: the gate still refuses this take, but the list it is read for is empty.
    stub.pending = [[]];
    stub.take = () => ({ status: 409, json: { error: 'review-pending' } });
    const { host } = await open(`${BUY}&amount=412.50`);
    await pick(host, 'w-ledger');
    await settle();
    tap(primary(host));
    await settle();
    await settle();
    await settle();
    expect(stub.takes).toHaveLength(1);
    expect(stub.reviews ?? []).toEqual([]);
    expect(sheet()).toBeNull();
    expect(where(host)).toBeNull();
    // The refusal stays on the screen: the person decides whether to tap Trade again.
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(RATE_FIRST.inline);
  });

  it('m1: a picked wallet no longer usable by the time the rating is done takes nothing (Trade would be off)', async () => {
    const { host } = await refusedOnce();
    // The list is read again (a resume) while the sheet is up, and Ledger is no longer usable.
    stub.wallets = TWO().map((w) => (w.id === 'w-ledger' ? { ...w, usable: false } : w));
    await resume();
    tap(inSheet('Neutral, skip details')!);
    await settle();
    expect(stub.takes).toHaveLength(1);
    expect(where(host)).toBeNull();
  });

  it('m1: a poster blocked behind the sheet takes nothing', async () => {
    const { host } = await refusedOnce();
    act(() => updateQuote('offer-ghost', { blockedPoster: true }));
    await settle();
    tap(inSheet('Neutral, skip details')!);
    await settle();
    expect(stub.takes).toHaveLength(1);
    expect(where(host)).toBeNull();
  });
});

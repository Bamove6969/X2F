// @vitest-environment happy-dom
// My trades (/trades; lead job, register D-005): the account's own trades from GET /v1/trades
// (apps/api/src/trades/list.ts `TradeListPage`), in an Open and a Completed tab, against a stubbed API.
import { act } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.js';
import { Trades, TRADES_PATH, appealRowAction, type RowAction } from '../src/screens/Trades.js';
import { parseTradeList, type TradeListItem } from '../src/screens/trades/api.js';
import { STATE_LABEL, lastActedLine, sideLine, whenLine } from '../src/screens/trades/model.js';
import { TRADE_STATES } from '../src/api/trade.js';
import { BottomNav } from '../src/ui/BottomNav.js';
import { DesktopRail, railPageName } from '../src/ui/DesktopShell.js';
import { teamCantDoText } from '../src/ui/cantDoCodes.js';
import { refreshSession } from '../src/session/useSession.js';
import { WELCOME_SEEN_KEY, resetWelcomeMemory } from '../src/tour/welcomeSeen.js';
import { fire, render } from './render.js';

const OPEN = {
  code: 'K7M2-9QXA-4FTR-8WPN', role: 'buyer', state: 'secured', amountAtomic: '1250000000000', fiatCents: '41250', currency: 'USD',
  counterparty: { displayName: 'satoshi_ghost' }, takenAt: '2026-11-10T09:30:00.000Z', closedAt: null,
};
const OPEN2 = { ...OPEN, code: 'AB2C-3DEF-4GHJ-5KMN', role: 'seller', state: 'paid', counterparty: { displayName: 'moneta' }, takenAt: '2026-11-09T08:00:00.000Z' };
const DONE = {
  ...OPEN, code: 'Z9Y8-X7W6-V5T4-S3R2', role: 'seller', state: 'released', fiatCents: '9900', currency: 'EUR', amountAtomic: '300000000000',
  counterparty: { displayName: 'oldfriend' }, takenAt: '2026-11-01T10:00:00.000Z', closedAt: '2026-11-01T12:15:00.000Z',
};

type Answer = { status: number; json: unknown };
let answer: (url: URL) => Answer;
let urls: URL[];

function json(a: Answer): Response {
  return new Response(JSON.stringify(a.json), { status: a.status, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
  urls = [];
  answer = (u) => {
    const status = u.searchParams.get('status');
    if (status === 'open') return { status: 200, json: { trades: [OPEN, OPEN2], next: null } };
    if (status === 'completed') return { status: 200, json: { trades: [DONE], next: null } };
    return { status: 400, json: { error: 'bad-request' } };
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      const u = new URL(String(input), 'https://x2f.test');
      if (u.pathname !== '/v1/trades') return json({ status: 404, json: { error: 'not-found' } });
      urls.push(u);
      return json(answer(u));
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
}

async function screen(path = TRADES_PATH, rowAction?: RowAction) {
  const r = render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/trades" element={<Trades {...(rowAction ? { rowAction } : {})} />} />
        <Route path="/trade/:code" element={<p data-at="room">room</p>} />
      </Routes>
    </MemoryRouter>,
  );
  await settle();
  return r;
}

const rows = (host: HTMLElement) => [...host.querySelectorAll('[data-part="trade-row"]')];
const tab = (host: HTMLElement, name: string) => [...host.querySelectorAll('[role="tab"]')].find((t) => t.textContent === name)!;

describe('parseTradeList', () => {
  it('reads the API page and refuses a renamed, missing or odd field', () => {
    const p = parseTradeList({ trades: [OPEN, DONE], next: 'abc' });
    expect(p.next).toBe('abc');
    expect(p.trades[0]).toEqual({ ...OPEN, amountAtomic: 1_250_000_000_000n, fiatCents: 41_250n });
    expect(p.trades[1]!.closedAt).toBe(DONE.closedAt);
    for (const bad of [
      null, [], { trades: [] }, { trades: {}, next: null },
      { trades: [{ ...OPEN, role: 'poster' }], next: null },
      { trades: [{ ...OPEN, state: 'gone' }], next: null },
      { trades: [{ ...OPEN, amountAtomic: '1.5' }], next: null },
      { trades: [{ ...OPEN, counterparty: {} }], next: null },
      { trades: [{ ...OPEN, takenAt: 'yesterday' }], next: null },
      { trades: [{ ...OPEN, closedAt: 5 }], next: null },
      { trades: [OPEN], next: 7 },
      // Review m2: only a trade code in its own form, so the row's link cannot lead elsewhere.
      { trades: [{ ...OPEN, code: '../settings' }], next: null },
      { trades: [{ ...OPEN, code: 'k7m2-9qxa-4ftr-8wpn' }], next: null },
      { trades: [{ ...OPEN, code: 'K7M29QXA4FTR8WPN' }], next: null },
      { trades: [{ ...OPEN, code: 'K7M2-9QXA-4FTR' }], next: null },
      { trades: [{ ...OPEN, code: 'K7M2-9QXA-4FTR-8WPN?x=1' }], next: null },
    ]) {
      expect(() => parseTradeList(bad), JSON.stringify(bad)).toThrow();
    }
  });

  it("Plan 3 Task 42: keeps the owner's lastActedBy (a member's name and when), only in its own form", () => {
    const by = { memberName: 'Aurora', at: '2026-11-10T09:41:00.000Z' };
    const p = parseTradeList({ trades: [{ ...OPEN, lastActedBy: by }, { ...OPEN2, lastActedBy: null }, DONE], next: null });
    expect(p.trades.map((t) => t.lastActedBy)).toEqual([by, null, undefined]);
    expect(p.trades[2]).not.toHaveProperty('lastActedBy');
    for (const bad of [{ memberName: '', at: by.at }, { memberName: 'Aurora', at: 'today' }, { memberName: 7, at: by.at }, 'Aurora', { at: by.at }]) {
      expect(() => parseTradeList({ trades: [{ ...OPEN, lastActedBy: bad }], next: null }), JSON.stringify(bad)).toThrow();
    }
    expect(lastActedLine(by)).toBe('Last action by Aurora, 10 Nov 2026, 09:41 UTC');
  });

  it('every trade state has words', () => {
    for (const s of TRADE_STATES) expect(STATE_LABEL[s].text.length, s).toBeGreaterThan(0);
    // Re-verify B2 (spec 6.6): the moderator look stays on the dispute screens; a disputed row says
    // "In dispute" in the caution tone with the alert icon.
    expect(STATE_LABEL.disputed).toEqual({ text: 'In dispute', tone: 'caution', icon: 'alert' });
    for (const s of TRADE_STATES) expect(STATE_LABEL[s].tone, s).not.toBe('mod');
  });
});

describe('My trades screen', () => {
  it('opens on Open: one row per trade with code, side, amount, the other side, state and date, each to its room', async () => {
    const { host } = await screen();
    expect(urls.map((u) => u.searchParams.get('status'))).toEqual(['open']);
    expect(host.querySelector('h1')!.textContent).toBe('My trades');
    expect(tab(host, 'Open').getAttribute('aria-selected')).toBe('true');
    expect(tab(host, 'Completed').getAttribute('aria-selected')).toBe('false');
    const [first, second] = rows(host);
    expect(rows(host)).toHaveLength(2);
    expect(first!.textContent).toContain('K7M2-9QXA-4FTR-8WPN');
    expect(first!.textContent).toContain(sideLine(parseTradeList({ trades: [OPEN], next: null }).trades[0]!));
    expect(first!.textContent).toContain('Buying 1.250000 XMR');
    expect(first!.textContent).toContain('$412.50');
    expect(first!.textContent).toContain('satoshi_ghost');
    expect(first!.textContent).toContain(STATE_LABEL.secured.text);
    expect(first!.textContent).toContain('Started 10 Nov 2026, 09:30 UTC');
    expect(second!.textContent).toContain('Selling 1.250000 XMR');
    expect(second!.textContent).toContain('moneta');
    expect(first!.querySelector('a')!.getAttribute('href')).toBe('/trade/K7M2-9QXA-4FTR-8WPN');
    // The other side by public name, in the kit's username style.
    expect(first!.querySelector('[data-username]')!.textContent).toBe('satoshi_ghost');
  });

  it('Completed shows the closed trades with their end date, and the tab is kept in the address', async () => {
    const { host } = await screen();
    fire(tab(host, 'Completed'), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(urls.map((u) => u.searchParams.get('status'))).toEqual(['open', 'completed']);
    expect(tab(host, 'Completed').getAttribute('aria-selected')).toBe('true');
    expect(rows(host)).toHaveLength(1);
    const row = rows(host)[0]!;
    expect(row.textContent).toContain('Selling 0.300000 XMR');
    expect(row.textContent).toContain('€99.00');
    expect(row.textContent).toContain(STATE_LABEL.released.text);
    expect(row.textContent).toContain(whenLine(parseTradeList({ trades: [DONE], next: null }).trades[0]!));
    expect(row.textContent).toContain('Ended 1 Nov 2026, 12:15 UTC');
    const direct = await screen('/trades?tab=completed');
    expect(rows(direct.host)[0]!.textContent).toContain('Z9Y8-X7W6-V5T4-S3R2');
  });

  it('Show more follows the cursor and adds the next page', async () => {
    answer = (u) =>
      u.searchParams.get('cursor') === 'p2'
        ? { status: 200, json: { trades: [OPEN2], next: null } }
        : { status: 200, json: { trades: [OPEN], next: 'p2' } };
    const { host } = await screen();
    expect(rows(host)).toHaveLength(1);
    const more = host.querySelector('[data-part="more"]')!;
    fire(more, new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(urls.at(-1)!.searchParams.get('cursor')).toBe('p2');
    expect(urls.at(-1)!.searchParams.get('status')).toBe('open');
    expect(rows(host)).toHaveLength(2);
    expect(host.querySelector('[data-part="more"]')).toBeNull();
  });

  it('an empty tab says so; a member without the box gets the team-role refusal; a failure can be retried', async () => {
    answer = () => ({ status: 200, json: { trades: [], next: null } });
    const empty = await screen();
    expect(empty.host.querySelector('[data-part="empty"]')!.textContent).toContain('No open trades');

    // A member with See trade history only: Open is refused in CantDoThat (the team-role words), OK goes to Completed.
    answer = (u) => (u.searchParams.get('status') === 'open' ? { status: 403, json: { error: 'forbidden' } } : { status: 200, json: { trades: [DONE], next: null } });
    const forbidden = await screen();
    const popup = document.querySelector('[data-part="cant-do-that"]')!;
    expect(popup.getAttribute('data-from')).toBe('forbidden');
    expect(popup.textContent).toContain(teamCantDoText('forbidden'));
    expect(rows(forbidden.host)).toEqual([]);
    fire([...popup.querySelectorAll('button')].find((b) => b.textContent === 'OK')!, new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(tab(forbidden.host, 'Completed').getAttribute('aria-selected')).toBe('true');
    expect(rows(forbidden.host)).toHaveLength(1);

    let fail = true;
    answer = () => (fail ? { status: 500, json: { error: 'internal' } } : { status: 200, json: { trades: [OPEN], next: null } });
    const broken = await screen();
    expect(broken.host.querySelector('[data-part="error"]')).not.toBeNull();
    fail = false;
    fire(broken.host.querySelector('[data-part="retry"]')!, new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(rows(broken.host)).toHaveLength(1);
  });

  it('each row has the seam for a row action, outside the room link', async () => {
    const { host } = await screen('/trades?tab=completed', (t) => <button type="button" data-part="appeal">Appeal {t.code}</button>);
    const row = rows(host)[0]!;
    expect(row.querySelector('[data-part="appeal"]')!.textContent).toBe('Appeal Z9Y8-X7W6-V5T4-S3R2');
    // Outside the room link, so pressing it never opens the trade.
    expect(row.querySelector('a [data-part="appeal"]')).toBeNull();
  });
});

describe('File appeal on a Completed row (D-005, MyTrades board)', () => {
  const H = 3_600_000;
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  const DONE2 = { ...DONE, code: 'AB2C-3DEF-4GHJ-5KMP', counterparty: { displayName: 'harbor_lin' } };
  const appealLinks = (el: Element) => [...el.querySelectorAll('a')].filter((a) => a.textContent === 'File appeal');

  it('parseTradeList keeps appealUntil and serverNow in their own form', () => {
    const until = '2026-11-08T14:05:00.000Z';
    const p = parseTradeList({ trades: [{ ...DONE, appealUntil: until }, { ...DONE2, appealUntil: null }, OPEN], next: null, serverNow: '2026-11-07T10:00:00.000Z' });
    expect(p.trades.map((t) => t.appealUntil)).toEqual([until, null, undefined]);
    expect(p.trades[2]).not.toHaveProperty('appealUntil');
    expect(p.serverNow).toBe('2026-11-07T10:00:00.000Z');
    expect(parseTradeList({ trades: [], next: null }).serverNow).toBeNull();
    for (const bad of [{ trades: [{ ...DONE, appealUntil: 'soon' }], next: null }, { trades: [{ ...DONE, appealUntil: 5 }], next: null }, { trades: [], next: null, serverNow: 'now' }]) {
      expect(() => parseTradeList(bad), JSON.stringify(bad)).toThrow();
    }
  });

  it('shows the deadline and File appeal (to the dispute page) only on a closed row whose window is open, on the server clock', async () => {
    // The server's clock runs two hours behind this device: a deadline one hour in the device's
    // past is still an hour away for the server, and one in the device's future is not yet passed either.
    const until = at(-H);
    answer = () => ({
      status: 200,
      json: {
        trades: [{ ...DONE, appealUntil: until }, { ...DONE2, appealUntil: null }, { ...OPEN, appealUntil: at(H) }],
        next: null,
        serverNow: at(-2 * H),
      },
    });
    const { host } = await screen('/trades?tab=completed', appealRowAction);
    const [open, none, notClosed] = rows(host);
    expect(appealLinks(open!).map((a) => a.getAttribute('href'))).toEqual([`/trade/${encodeURIComponent(DONE.code)}/dispute`]);
    const line = open!.querySelector('[data-part="file-appeal"]')!;
    expect(line.textContent).toMatch(/^You can appeal until \d{1,2} \w{3} \d{4}, \d{2}:\d{2} UTCFile appeal$/);
    expect(line.querySelector('time')!.getAttribute('datetime')).toBe(until);
    // Outside the room link.
    expect(open!.querySelector('a [data-part="file-appeal"]')).toBeNull();
    expect(none!.querySelector('[data-part="file-appeal"]')).toBeNull();
    // An open row never carries the button, whatever it holds.
    expect(notClosed!.querySelector('[data-part="file-appeal"]')).toBeNull();
  });

  it('is gone when the deadline has passed on the server clock, even if the device clock says otherwise', async () => {
    // The server's clock runs two hours ahead: a deadline an hour ahead of this device has passed.
    answer = () => ({ status: 200, json: { trades: [{ ...DONE, appealUntil: at(H) }], next: null, serverNow: at(2 * H) } });
    const { host } = await screen('/trades?tab=completed', appealRowAction);
    expect(rows(host)).toHaveLength(1);
    expect(host.querySelector('[data-part="file-appeal"]')).toBeNull();
  });

  it('App passes the File appeal action to My trades', async () => {
    window.localStorage.setItem(WELCOME_SEEN_KEY, '1');
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
    const FULL = { displayName: 'viewer_1', kind: 'trader', level: 'full', termsCurrent: true, methods: ['password'], hasBackup: true, suggestions: [], holdUntil: null };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const u = new URL(String(input), 'https://x2f.test');
        if (u.pathname === '/v1/account/me') return json({ status: 200, json: FULL });
        if (u.pathname === '/v1/site') return json({ status: 200, json: { maintenance: null } });
        if (u.pathname === '/v1/trades') return json({ status: 200, json: { trades: [{ ...DONE, appealUntil: at(H) }], next: null, serverNow: at(0) } });
        return json({ status: 404, json: { error: 'not-found' } });
      }),
    );
    refreshSession();
    try {
      const { host } = render(
        <MemoryRouter initialEntries={['/trades?tab=completed']}>
          <App />
        </MemoryRouter>,
      );
      for (let i = 0; i < 8; i++) {
        await act(async () => {
          await new Promise((r) => setTimeout(r, 0));
        });
      }
      expect(rows(host)).toHaveLength(1);
      expect(appealLinks(host)).toHaveLength(1);
    } finally {
      refreshSession();
      window.localStorage.clear();
      resetWelcomeMemory();
    }
  });
});

describe("the member who last acted (Plan 3 Task 42, the account owner's Open rows)", () => {
  it('shows the line on a row that has it, and nothing on the others', async () => {
    answer = (u) =>
      u.searchParams.get('status') === 'open'
        ? { status: 200, json: { trades: [{ ...OPEN, lastActedBy: { memberName: 'Aurora', at: '2026-11-10T09:41:00.000Z' } }, { ...OPEN2, lastActedBy: null }], next: null } }
        : { status: 200, json: { trades: [DONE], next: null } };
    const { host } = await screen();
    const [first, second] = rows(host);
    expect(first!.querySelector('[data-part="last-acted"]')!.textContent).toBe('Last action by Aurora, 10 Nov 2026, 09:41 UTC');
    expect(second!.querySelector('[data-part="last-acted"]')).toBeNull();
    fire(tab(host, 'Completed'), new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(host.querySelector('[data-part="last-acted"]')).toBeNull();
  });
});

describe('the disputed row (re-verify B2)', () => {
  it('draws "In dispute" as a caution chip with the alert icon, never the moderator tone', async () => {
    answer = () => ({ status: 200, json: { trades: [{ ...OPEN, state: 'disputed' }], next: null } });
    const { host } = await screen();
    const chip = rows(host)[0]!.querySelector('.x2f-chip')!;
    expect(chip.getAttribute('data-tone')).toBe('caution');
    expect(chip.textContent).toContain('In dispute');
    expect(host.querySelector('[data-tone="mod"]')).toBeNull();
  });
});

describe('My trades in the nav', () => {
  it('the phone tab bar and the wide rail lead to /trades, current there', () => {
    const phone = render(
      <MemoryRouter initialEntries={['/trades']}>
        <BottomNav />
      </MemoryRouter>,
    );
    const tabLink = [...phone.host.querySelectorAll('nav a')].find((a) => a.textContent === 'My trades')!;
    expect(tabLink.getAttribute('href')).toBe('/trades');
    expect(tabLink.getAttribute('aria-current')).toBe('page');
    const wide = render(
      <MemoryRouter initialEntries={['/trades']}>
        <DesktopRail />
      </MemoryRouter>,
    );
    const railLink = [...wide.host.querySelectorAll('a.x2f-rail__link')].find((a) => a.textContent === 'My trades')!;
    expect(railLink.getAttribute('href')).toBe('/trades');
    expect(railLink.getAttribute('aria-current')).toBe('page');
    expect(wide.host.querySelectorAll('a[aria-current="page"]')).toHaveLength(1);
    expect(railPageName('/trades')).toBe('My trades');
  });
});

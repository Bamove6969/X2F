// @vitest-environment happy-dom
// Owner notes (Jess, 28 Nov 2026), two on apps/web:
// - /trades: "Where did app the buttons across the bottom to or my way out of here". My trades is a
//   tab, and the MyTrades board keeps the phone tab bar there (design 12 Nov, D-005: "Phone: /trades
//   keeps the bottom tab bar"). App.tsx had the route in the nav={false} group.
// - /welcome: "Ditch the grey background, it will look better". The hero sits on the screen's own
//   ground, with no panel fill or outline of its own, in either theme.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.js';
import { refreshSession } from '../src/session/useSession.js';
import { WELCOME_SEEN_KEY, resetWelcomeMemory } from '../src/tour/welcomeSeen.js';
import { render } from './render.js';

const FULL = { displayName: 'viewer_1', kind: 'trader', level: 'full', termsCurrent: true, methods: ['password'], hasBackup: true, suggestions: [], holdUntil: null };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let opened: Array<{ unmount: () => void }> = [];

beforeEach(() => {
  opened = [];
  refreshSession();
  window.localStorage.clear();
  resetWelcomeMemory();
  // A phone: no media query matches (no panes, not wide), so the shell draws the bottom nav.
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      const url = String(input);
      if (url === '/v1/account/me') return json(200, FULL);
      if (url === '/v1/site') return json(200, { maintenance: null });
      if (url === '/v1/news') return json(200, { items: [], serverNow: '2026-11-08T12:00:00.000Z' });
      return json(404, { error: 'not-found' });
    }),
  );
});
afterEach(() => {
  for (const r of opened.splice(0)) r.unmount();
  vi.unstubAllGlobals();
  refreshSession();
});

async function open(path: string): Promise<HTMLElement> {
  const r = render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  );
  opened.push(r);
  for (let i = 0; i < 8; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
  return r.host;
}

const tabs = (host: HTMLElement) => [...host.querySelectorAll('nav[aria-label="Main"] a')];

describe('the phone bottom nav', () => {
  beforeEach(() => window.localStorage.setItem(WELCOME_SEEN_KEY, '1'));

  it('shows on /trades, with My trades the current tab, so there is a way out', async () => {
    const host = await open('/trades');
    expect(host.querySelector('[data-shell="phone"]')).not.toBeNull();
    expect(host.querySelector('[data-screen="trades"]')).not.toBeNull();
    expect(tabs(host).map((a) => a.textContent)).toEqual(['Trade', 'My trades', 'Post offer', 'Wallets', 'Profile']);
    const current = tabs(host).filter((a) => a.getAttribute('aria-current') === 'page');
    expect(current.map((a) => a.textContent)).toEqual(['My trades']);
  });

  it('shows on /trades?tab=completed too', async () => {
    const host = await open('/trades?tab=completed');
    expect(tabs(host).map((a) => a.getAttribute('href'))).toContain('/sell');
  });

  it('shows on the other tab screens that have it (Trade, Profile, Welcome)', async () => {
    for (const path of ['/sell', '/buy', '/profile', '/welcome']) {
      const host = await open(path);
      expect(tabs(host).length, path).toBeGreaterThan(0);
    }
  });
});

describe('the welcome hero (no grey background)', () => {
  it('renders with only its own class and no inline style', async () => {
    const host = await open('/welcome');
    const hero = host.querySelector('main[data-screen="welcome"].x2f-hello > div.x2f-hello__col > figure.x2f-hello__hero');
    expect(hero).not.toBeNull();
    expect([...hero!.classList]).toEqual(['x2f-hello__hero']);
    expect(hero!.getAttribute('style')).toBeNull();
  });

  it('has no fill or outline in welcome.css, in any rule for the hero', () => {
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../src/screens/welcome/welcome.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = [...css.matchAll(/\.x2f-hello__hero\s*\{([^}]*)\}/g)].map((m) => m[1]!);
    expect(rules.length).toBeGreaterThan(0);
    for (const body of rules) {
      for (const decl of body.split(';').map((d) => d.trim()).filter(Boolean)) {
        const [prop, ...rest] = decl.split(':');
        const value = rest.join(':').trim();
        if (/^background(-color|-image)?$/.test(prop!.trim())) expect(value, decl).toMatch(/^(none|transparent)$/);
        if (/^border(-color)?$/.test(prop!.trim())) expect(value, decl).toMatch(/^(0|none)$/);
        expect(value, decl).not.toMatch(/gradient|--x2f-surface/);
      }
    }
  });
});

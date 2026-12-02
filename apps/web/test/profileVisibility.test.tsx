// @vitest-environment happy-dom
// Settings → Profile visibility (ProfileVisibility board) against a stubbed API in the shape of
// apps/api/src/traders/tradedTotal.ts `tradedTotalRoutes`: load, toggle (applies straight away,
// shows what the server answered) and the errors (load fails with a retry; a failed change keeps
// the switch where it was).
import { act } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProfileVisibility, PROFILE_VISIBILITY_PATH, visibleLines } from '../src/screens/settings/ProfileVisibility.js';
import { parseTradedTotal, type TradedTotalSetting } from '../src/screens/profile/api.js';
import { refreshSession } from '../src/session/useSession.js';
import { fire, render } from './render.js';

interface Call {
  url: string;
  method: string;
  body: unknown;
}

const PATH = '/v1/account/profile/traded-total';
let calls: Call[];
let setting: TradedTotalSetting;
let failGet: boolean;
let failPut: boolean;
let member: boolean;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
  calls = [];
  setting = { show: false, tradedOverXmr: 40, imported: [{ site: 'LocalMonero', overUsd: 20_000 }] };
  failGet = false;
  failPut = false;
  member = false;
  refreshSession();
  vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url: input, method, body });
    if (input === '/v1/account/me')
      return json(200, { kind: 'trader', level: 'full', termsCurrent: true, displayName: 'mira.k', member: member ? { name: 'Aurora', roles: ['trades'] } : null });
    if (input === PATH && method === 'GET') return failGet ? json(500, { error: 'internal' }) : json(200, setting);
    if (input === PATH && method === 'PUT') {
      if (failPut) return json(500, { error: 'internal' });
      setting = { ...setting, show: (body as { show: boolean }).show };
      return json(200, setting);
    }
    return json(500, { error: 'internal' });
  });
});

const settle = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
const part = (host: HTMLElement, p: string) => host.querySelector(`[data-part="${p}"]`);
const click = (el: Element) => fire(el, new MouseEvent('click', { bubbles: true }));
const sw = (host: HTMLElement) => part(host, 'show-volume') as HTMLButtonElement;
const previewLines = (host: HTMLElement) => [...host.querySelectorAll('[data-part="preview-line"]')].map((e) => e.textContent);

function open() {
  return render(
    <MemoryRouter initialEntries={[PROFILE_VISIBILITY_PATH]}>
      <Routes>
        <Route path={PROFILE_VISIBILITY_PATH} element={<ProfileVisibility />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('ProfileVisibility', () => {
  it('loads my setting: the board title, the switch off by default, and nothing shown in the preview', async () => {
    const { host } = open();
    await settle();
    expect(calls.filter((c) => c.url === PATH).map((c) => c.method)).toEqual(['GET']);
    expect(host.querySelector('h1')?.textContent).toBe('Profile visibility');
    expect(host.textContent).toContain('Choose what other traders see on your profile and ads.');
    expect(part(host, 'visibility-back')?.querySelector('a')?.getAttribute('href')).toBe('/settings/account');
    const s = sw(host);
    expect(s.getAttribute('role')).toBe('switch');
    expect(s.getAttribute('aria-checked')).toBe('false');
    expect(document.getElementById(s.getAttribute('aria-labelledby')!)?.textContent).toBe('Show my trade volume');
    expect(part(host, 'preview')?.textContent).toContain('mira.k');
    expect(previewLines(host)).toEqual([]);
    expect(part(host, 'preview-none')?.textContent).toBe('Nothing about your trade volume is shown.');
  });

  it('toggling on PUTs { show: true } and shows the lines other traders will see, as the server answered', async () => {
    const { host } = open();
    await settle();
    click(sw(host));
    await settle();
    expect(calls.filter((c) => c.method === 'PUT')).toEqual([{ url: PATH, method: 'PUT', body: { show: true } }]);
    expect(sw(host).getAttribute('aria-checked')).toBe('true');
    expect(previewLines(host)).toEqual(['40+ XMR traded to date', '$20,000+ on LocalMonero, verified']);
    expect(part(host, 'preview-none')).toBeNull();
    // And back off.
    click(sw(host));
    await settle();
    expect(calls.filter((c) => c.method === 'PUT').map((c) => c.body)).toEqual([{ show: true }, { show: false }]);
    expect(sw(host).getAttribute('aria-checked')).toBe('false');
    expect(previewLines(host)).toEqual([]);
  });

  it('on with no bucket yet and no import: says when the line starts to show', async () => {
    setting = { show: true, tradedOverXmr: null, imported: [] };
    const { host } = open();
    await settle();
    expect(sw(host).getAttribute('aria-checked')).toBe('true');
    expect(part(host, 'preview-none')?.textContent).toBe('Shows once your X2F total is more than 10 XMR.');
  });

  it('a failed change keeps the switch where it was and says so', async () => {
    failPut = true;
    const { host } = open();
    await settle();
    click(sw(host));
    await settle();
    expect(sw(host).getAttribute('aria-checked')).toBe('false');
    expect(part(host, 'visibility-error')?.textContent).toBe("That change didn't save. Try again.");
    expect(part(host, 'visibility-error')?.getAttribute('role')).toBe('alert');
    expect(previewLines(host)).toEqual([]);
  });

  it('a failed load shows the error with a retry that loads again', async () => {
    failGet = true;
    const { host } = open();
    await settle();
    expect(part(host, 'visibility-load-failed')?.textContent).toContain("Your profile visibility couldn't be loaded.");
    expect(part(host, 'show-volume')).toBeNull();
    failGet = false;
    click(part(host, 'visibility-retry')!);
    await settle();
    expect(calls.filter((c) => c.url === PATH && c.method === 'GET')).toHaveLength(2);
    expect(part(host, 'visibility-load-failed')).toBeNull();
    expect(sw(host).getAttribute('aria-checked')).toBe('false');
  });

  it('a team member gets the owner-only refusal and no call', async () => {
    member = true;
    const { host } = open();
    await settle();
    expect(host.querySelector('[data-owner-only]')).not.toBeNull();
    expect(calls.filter((c) => c.url === PATH)).toEqual([]);
  });

  it('parses strictly and draws no line while the switch is off', () => {
    expect(() => parseTradedTotal({ show: 'yes', tradedOverXmr: null, imported: [] })).toThrow();
    expect(() => parseTradedTotal({ show: true, tradedOverXmr: null, imported: [{ site: 'LocalMonero' }] })).toThrow();
    expect(visibleLines({ show: false, tradedOverXmr: 40, imported: [{ site: 'LocalMonero', overUsd: 20_000 }] })).toEqual([]);
  });
});

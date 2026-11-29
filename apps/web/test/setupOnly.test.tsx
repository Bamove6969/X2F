// @vitest-environment happy-dom
// Security review of wip/lead-notes-all, M2 (owner 16 Nov 2026: a password alone does not finish
// sign-up). A setup-only session (me.setupOnly: the account's only login is a password) is told on
// Security to add a second way to log in, and sees none of the session screens it may not open;
// the sign-up's end (POST /v1/account/onboarding/end) is no longer ignored when it fails.
// Owner Jess, 28 Nov 2026 (at least two login methods): an account made without a password, with
// one login method, is setup-only too (the API's `second_method_owed`), told so in its own words.
import { act } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Security } from '../src/screens/settings/Security.js';
import { EndSignup } from '../src/screens/setup/SetupFlow.js';
import { TourProvider } from '../src/tour/TourProvider.js';
import { SECOND_METHOD_KEYS_MESSAGE, SECOND_METHOD_KEYS_SIGNUP, SECOND_METHOD_MESSAGE, SECOND_METHOD_SIGNUP } from '../src/ui/cantDoCodes.js';
import { refreshSession } from '../src/session/useSession.js';
import { fire, render, waitFor, waitUntil } from './render.js';

let setupOnly = true;
let methods: string[] = ['password'];
let endAnswer: () => Response = () => new Response(null, { status: 204 });
const ends: number[] = [];

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
  setupOnly = true;
  methods = ['password'];
  ends.length = 0;
  endAnswer = () => json(200, { ok: true });
  refreshSession();
  vi.stubGlobal('fetch', async (input: string) => {
    const url = String(input).split('?')[0]!;
    if (url === '/v1/account/me') {
      return json(200, { kind: 'trader', level: 'full', termsCurrent: true, displayName: 'Calcium', methods, hasBackup: false, suggestions: [], holdUntil: null, member: null, setupOnly });
    }
    if (url === '/v1/account/onboarding/end') {
      ends.push(1);
      return endAnswer();
    }
    if (url === '/v1/account/methods') return json(200, methods.map((type) => ({ type, id: type, label: '', createdAt: null, lastUsedAt: null })));
    if (url === '/v1/account/hold') return json(200, { level: 'none', count: 0, changes: [] });
    if (url === '/v1/wallets/rule') return json(200, { firstWallet: true, strongMethods: [], password: 'immediate', waitHours: 24 });
    return json(403, { error: 'second-method-required' });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  refreshSession();
});

/** Security once its session has loaded: the Login methods section is there for every session. */
async function security(): Promise<HTMLElement> {
  let host: HTMLElement = null!;
  await act(async () => {
    host = render(
      <MemoryRouter initialEntries={['/settings/security']}>
        <TourProvider>
          <Security />
        </TourProvider>
      </MemoryRouter>,
    ).host;
  });
  await waitFor(host, '[data-part="methods"]');
  return host;
}

describe('review M2: Security for a setup-only session', () => {
  it('says to add a second way to log in, keeps Login methods, and links to no session screen', async () => {
    const host = await security();
    const note = await waitFor(host, '[data-part="setup-only"]');
    expect(note.textContent).toContain('Add a second way to log in');
    expect(note.textContent).toContain(SECOND_METHOD_MESSAGE);
    expect(host.querySelector('[data-part="methods"]')).not.toBeNull();
    expect(host.querySelector('[data-part="devices-link"]')).toBeNull();
  });

  it('owner Jess, 28 Nov 2026: an account with one passkey and no password is told it owes a second login method', async () => {
    methods = ['passkey'];
    const host = await security();
    const note = await waitFor(host, '[data-part="setup-only"]');
    expect(note.textContent).toContain('Add a second way to log in');
    expect(note.textContent).toContain(SECOND_METHOD_KEYS_MESSAGE);
    expect(note.textContent).not.toContain('password');
    expect(host.querySelector('[data-part="methods"]')).not.toBeNull();
    expect(host.querySelector('[data-part="devices-link"]')).toBeNull();
  });

  it('a normal session sees no such notice', async () => {
    setupOnly = false;
    const host = await security();
    await waitFor(host, '[data-part="devices-link"]');
    expect(host.querySelector('[data-part="setup-only"]')).toBeNull();
  });
});

describe('review M2: the end of sign-up is not ignored', () => {
  function welcome() {
    return render(
      <MemoryRouter initialEntries={['/setup/welcome']}>
        <Routes>
          <Route
            path="/setup/welcome"
            element={
              <EndSignup registered>
                <p data-part="welcome-child">Welcome</p>
              </EndSignup>
            }
          />
          <Route path="/settings/security" element={<p data-part="went-security">Security</p>} />
        </Routes>
      </MemoryRouter>,
    ).host;
  }

  it('ends sign-up quietly when it works', async () => {
    const host = welcome();
    await waitUntil(() => ends.length === 1, 'the sign-up end request');
    await waitFor(host, '[data-part="welcome-child"]');
    expect(host.querySelector('[data-part="end-signup-failed"]')).toBeNull();
  });

  it('409 password-alone: says why, and goes on to Security to add a second way to log in', async () => {
    endAnswer = () => json(409, { error: 'password-alone' });
    const host = welcome();
    await waitUntil(() => (document.body.textContent ?? '').includes(SECOND_METHOD_SIGNUP), 'the password-alone message');
    expect(host.querySelector('[data-part="welcome-child"]')).toBeNull();
    const close = [...document.body.querySelectorAll('button')].find((b) => /close|ok|got it/i.test(b.textContent ?? ''));
    expect(close, 'a close button on the message').toBeDefined();
    fire(close!, new MouseEvent('click', { bubbles: true }));
    await waitFor(host, '[data-part="went-security"]');
  });

  it('owner Jess, 28 Nov 2026: 409 second-method-required says why in its own words, and goes on to Security', async () => {
    endAnswer = () => json(409, { error: 'second-method-required' });
    const host = welcome();
    await waitUntil(() => (document.body.textContent ?? '').includes(SECOND_METHOD_KEYS_SIGNUP), 'the second-method message');
    expect(host.querySelector('[data-part="welcome-child"]')).toBeNull();
    expect(host.querySelector('[data-part="end-signup-failed"]')).toBeNull();
    const close = [...document.body.querySelectorAll('button')].find((b) => /close|ok|got it/i.test(b.textContent ?? ''));
    expect(close, 'a close button on the message').toBeDefined();
    fire(close!, new MouseEvent('click', { bubbles: true }));
    await waitFor(host, '[data-part="went-security"]');
  });

  it('any other failure says so with Try again, which asks again', async () => {
    endAnswer = () => json(500, { error: 'internal' });
    const host = welcome();
    const failed = await waitFor(host, '[data-part="end-signup-failed"]');
    expect(failed.textContent).toContain('Could not finish your sign-up.');
    endAnswer = () => json(200, { ok: true });
    fire(await waitFor(host, '[data-part="end-signup-retry"]'), new MouseEvent('click', { bubbles: true }));
    await waitUntil(() => ends.length === 2, 'the second sign-up end request');
    await waitUntil(() => host.querySelector('[data-part="end-signup-failed"]') === null, 'the failure to clear');
    expect(ends).toHaveLength(2);
  });
});

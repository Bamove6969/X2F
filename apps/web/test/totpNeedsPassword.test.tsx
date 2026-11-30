// @vitest-environment happy-dom
// Owner decision, 16 Nov 2026 (to-lead.log 17:38): the authenticator app (TOTP) is the password
// login's second factor, so Settings offers it only on an account with a password, and the
// password cannot be removed while the authenticator app is on (the API answers 409
// `totp-needs-password` and `password-has-totp`). It reverses signup round 3 behaviour 1.
import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Methods } from '../src/screens/settings/Methods.js';
import { METHODS_MINIMUM_NOTE, PASSWORD_ALONE_MESSAGE, PASSWORD_HAS_TOTP_MESSAGE } from '../src/ui/cantDoCodes.js';
import { fire, render } from './render.js';

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** `pgp:dead` is a PGP key not usable now (the API's `usable: false`). */
const entry = (type: string) =>
  type === 'pgp:dead'
    ? { type: 'pgp', id: 'pgp-dead', label: '', createdAt: null, lastUsedAt: null, usable: false }
    : { type, id: ['password', 'totp', 'recovery-codes'].includes(type) ? type : `${type}-1`, label: '', createdAt: null, lastUsedAt: null };
let methods: ReturnType<typeof entry>[] = [];
const seen: string[] = [];

beforeEach(() => {
  seen.length = 0;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    seen.push(`${init.method ?? 'GET'} ${url}`);
    if (url === '/v1/account/methods') return json(200, methods);
    return json(500, { error: 'internal' });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const flush = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
const click = (el: Element | null) => fire(el!, new MouseEvent('click', { bubbles: true }));

async function shown(types: string[]) {
  methods = types.map(entry);
  const { host } = render(
    <MemoryRouter>
      <Methods prove={async () => 'tok'} />
    </MemoryRouter>,
  );
  await flush();
  return host;
}

describe('Settings: the authenticator app goes with a password (owner, 16 Nov 2026)', () => {
  it('without a password there is no "Add an authenticator app"', async () => {
    const host = await shown(['pgp', 'passkey']);
    expect(host.querySelector('[data-add="totp"]')).toBeNull();
  });

  it('with a password it is offered', async () => {
    const host = await shown(['pgp', 'password']);
    expect(host.querySelector('[data-add="totp"]')).not.toBeNull();
  });

  it('removing the password while the authenticator app is on is refused here, before any confirm or call', async () => {
    const host = await shown(['pgp', 'password', 'totp']);
    click(host.querySelector('[data-method="password"] [data-part="remove"]'));
    await flush();
    // CantDoThat opens as a sheet (a portal on the body).
    expect(document.body.textContent).toContain(PASSWORD_HAS_TOTP_MESSAGE);
    expect(seen.filter((s) => s.startsWith('DELETE'))).toEqual([]);
  });

  it('the refusal words are short and say what to do', () => {
    expect(PASSWORD_HAS_TOTP_MESSAGE).toMatch(/authenticator app/);
  });
});

// Owner decision, 16 Nov 2026 (comms to-lead.log 17:50:46): a password does not stand alone (409
// `password-alone` from the API); the client refuses the obvious case before any confirm.
describe('Settings: a password does not stand alone (owner, 16 Nov 2026)', () => {
  it('a password and the authenticator app are two login methods: neither can be removed (owner Jess, 28 Nov 2026); the app shows Replace instead (30 Nov)', async () => {
    const host = await shown(['password', 'totp']);
    expect(host.querySelector('[data-method="totp"] [data-part="remove"]')).toBeNull();
    expect(host.querySelector('[data-method="totp"] [data-part="replace"]')).not.toBeNull();
    expect((host.querySelector('[data-method="password"] [data-part="remove"]') as HTMLButtonElement).disabled).toBe(true);
    expect(host.querySelector('[data-part="keeps-two"]')!.textContent).toBe(METHODS_MINIMUM_NOTE);
  });

  it('removing the last PGP key next to a password without the authenticator app is refused here', async () => {
    // A key not usable now: the account holds one login method (made before the two-method rule).
    const host = await shown(['pgp:dead', 'password']);
    click(host.querySelector('[data-method="pgp"] [data-part="remove"]'));
    await flush();
    expect(document.body.textContent).toContain(PASSWORD_ALONE_MESSAGE);
    expect(seen.filter((s) => s.startsWith('DELETE'))).toEqual([]);
  });
});

// Owner Jess, 28 Nov 2026: passwords are no longer an option. Settings never offers a first one; an
// account made before keeps its password and can still change it.
describe('Settings: no new passwords (owner Jess, 28 Nov 2026)', () => {
  it('an account without a password is offered no way to set one', async () => {
    const host = await shown(['pgp', 'passkey']);
    expect(host.querySelector('[data-add="password"]')).toBeNull();
    expect(host.querySelector('[data-part="add-method"]')!.textContent).not.toMatch(/password/i);
    // The other ways are all still there.
    expect([...host.querySelectorAll('[data-add]')].map((b) => b.getAttribute('data-add'))).toEqual(['passkey', 'security-key', 'pgp', 'recovery-codes']);
  });

  it('an account that already has a password can still change it', async () => {
    const host = await shown(['pgp', 'password']);
    const change = host.querySelector('[data-add="password"]')!;
    expect(change.textContent).toBe('Change your password');
    click(change);
    await flush();
    expect(host.querySelector('[data-part="add-password"]')).not.toBeNull();
  });
});

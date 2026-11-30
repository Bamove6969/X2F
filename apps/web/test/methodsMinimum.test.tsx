// @vitest-environment happy-dom
// Owner Jess, 28 Nov 2026 (at least two login methods, counted as keys): a trader account holding
// two or more keeps two. Settings turns Remove off on a row whose removal would leave fewer, says
// why in one line, and shows the API's 409 `methods-minimum` in CantDoThat. An account holding
// fewer (made before the rule) keeps its old checks.
import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { belowMinimum, Methods } from '../src/screens/settings/Methods.js';
import { LAST_METHOD_MESSAGE, METHODS_MINIMUM_MESSAGE, METHODS_MINIMUM_NOTE } from '../src/ui/cantDoCodes.js';
import { fire, render } from './render.js';

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

type Entry = { type: string; id: string; label: string; createdAt: null; lastUsedAt: null; usable?: boolean };
/** `pgp:dead` is a PGP key not usable now (the API's `usable: false`); `pgp:old` one from an API build that sends no `usable`. */
function entry(t: string, i = 1): Entry {
  const base = { label: '', createdAt: null, lastUsedAt: null } as const;
  if (t === 'pgp:dead') return { ...base, type: 'pgp', id: `pgp-dead-${i}`, usable: false };
  if (t === 'pgp:old') return { ...base, type: 'pgp', id: `pgp-old-${i}` };
  if (t === 'pgp') return { ...base, type: 'pgp', id: `pgp-${i}`, usable: true };
  return { ...base, type: t, id: ['password', 'totp', 'recovery-codes'].includes(t) ? t : `${t}-${i}` };
}
const list = (types: string[]) => types.map((t, i) => entry(t, i));

let methods: Entry[] = [];
let deleteAnswer: Response | null = null;
const seen: string[] = [];

beforeEach(() => {
  seen.length = 0;
  deleteAnswer = null;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    seen.push(`${init.method ?? 'GET'} ${url}`);
    if (url === '/v1/account/methods') return json(200, methods);
    if (init.method === 'DELETE' && deleteAnswer !== null) return deleteAnswer;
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
  methods = list(types);
  const { host } = render(
    <MemoryRouter>
      <Methods prove={async () => 'tok'} />
    </MemoryRouter>,
  );
  await flush();
  return host;
}

/** The Remove buttons, in list order, as disabled flags. */
const disabledFlags = (host: HTMLElement) => [...host.querySelectorAll<HTMLButtonElement>('[data-part="remove"]')].map((b) => b.disabled);

describe('belowMinimum', () => {
  it('is true only for a counted method of an account holding exactly two', () => {
    const two = list(['passkey', 'security-key', 'recovery-codes']);
    expect(two.map((m) => belowMinimum(m as never, two as never))).toEqual([true, true, false]);
    const three = list(['pgp', 'passkey', 'security-key']);
    expect(three.map((m) => belowMinimum(m as never, three as never))).toEqual([false, false, false]);
    // Below the rule already (one login method): the old checks decide.
    const one = list(['passkey', 'recovery-codes']);
    expect(one.map((m) => belowMinimum(m as never, one as never))).toEqual([false, false]);
  });

  it('counts the password and the authenticator app, not recovery codes nor a PGP key not usable now', () => {
    const pw = list(['password', 'totp']);
    expect(pw.map((m) => belowMinimum(m as never, pw as never))).toEqual([true, true]);
    const dead = list(['pgp:dead', 'passkey', 'security-key']);
    expect(dead.map((m) => belowMinimum(m as never, dead as never))).toEqual([false, true, true]);
    // A PGP entry from an older API build (no `usable`) counts.
    const old = list(['pgp:old', 'passkey']);
    expect(old.map((m) => belowMinimum(m as never, old as never))).toEqual([true, true]);
  });
});

describe('Settings, Login methods: at least two (owner Jess, 28 Nov 2026)', () => {
  it('with two, the login methods show Replace, not Remove (owner Jess, 30 Nov 2026), and one line says why; recovery codes can still go', async () => {
    const host = await shown(['passkey', 'security-key', 'recovery-codes']);
    expect(disabledFlags(host)).toEqual([false]);
    expect(host.querySelector('[data-method="passkey"] [data-part="remove"]')).toBeNull();
    const note = host.querySelector('[data-part="keeps-two"]')!;
    expect(note.textContent).toBe(METHODS_MINIMUM_NOTE);
    expect(host.querySelector('[data-method="passkey"] [data-part="replace"]')!.getAttribute('aria-describedby')).toBe(note.id);
    expect(host.querySelector('[data-method="recovery-codes"] [data-part="remove"]')!.hasAttribute('aria-describedby')).toBe(false);
  });

  it('with two, a row kept that cannot be replaced (a password beside the app) keeps Remove, off, and removes nothing', async () => {
    const host = await shown(['password', 'totp']);
    const pw = host.querySelector<HTMLButtonElement>('[data-method="password"] [data-part="remove"]')!;
    expect(pw.disabled).toBe(true);
    expect(pw.getAttribute('aria-describedby')).toBe(host.querySelector('[data-part="keeps-two"]')!.id);
    click(pw);
    await flush();
    expect(seen.filter((s) => s.startsWith('DELETE'))).toEqual([]);
  });

  it('with three, every Remove is on and there is no line', async () => {
    const host = await shown(['pgp', 'passkey', 'security-key']);
    expect(disabledFlags(host)).toEqual([false, false, false]);
    expect(host.querySelector('[data-part="keeps-two"]')).toBeNull();
  });

  it('a PGP key not usable now does not count: it can go, the two keys beside it cannot', async () => {
    const host = await shown(['pgp:dead', 'passkey', 'security-key']);
    expect(disabledFlags(host)).toEqual([false]);
    expect(host.querySelector('[data-method="pgp"] [data-part="replace"]')).toBeNull();
    expect(host.querySelectorAll('[data-part="replace"]').length).toBe(2);
  });

  it('an account below the rule keeps the old check: its only login method is refused at once', async () => {
    const host = await shown(['passkey', 'recovery-codes']);
    expect(disabledFlags(host)).toEqual([false, false]);
    expect(host.querySelector('[data-part="keeps-two"]')).toBeNull();
    click(host.querySelector('[data-method="passkey"] [data-part="remove"]'));
    await flush();
    expect(document.body.textContent).toContain(LAST_METHOD_MESSAGE);
  });

  it('the API\'s 409 methods-minimum opens CantDoThat with its words', async () => {
    const host = await shown(['pgp:old', 'passkey', 'security-key']);
    deleteAnswer = json(409, { error: 'methods-minimum', min: 2 });
    click(host.querySelector('[data-method="passkey"] [data-part="remove"]'));
    await flush();
    expect(seen.filter((s) => s.startsWith('DELETE'))).toEqual(['DELETE /v1/account/methods/passkey/passkey-1']);
    const popup = document.body.querySelector('[data-part="cant-do-that"]');
    expect(popup?.textContent).toContain(METHODS_MINIMUM_MESSAGE);
    expect(popup?.querySelector('a[href="/feedback?from=methods-minimum"]')).not.toBeNull();
  });
});

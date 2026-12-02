// @vitest-environment happy-dom
// Owner, 26 Nov 2026 (restated 2 Dec 2026: at least two different kinds of login method, one of them
// a key, `enoughMethods`): Settings turns Remove off on a row whose removal would break the rule,
// says why in one line, and shows the API's 409 `methods-minimum` in CantDoThat. An account short of
// the rule keeps its old checks (the API refuses the removal all the same).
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
  return { ...base, type: t, id: ['totp', 'recovery-codes'].includes(t) ? t : `${t}-${i}` };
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
  it('is true only for a counted method whose removal would leave fewer than two kinds', () => {
    const two = list(['passkey', 'security-key', 'recovery-codes']);
    expect(two.map((m) => belowMinimum(m as never, two as never))).toEqual([true, true, false]);
    const three = list(['pgp', 'passkey', 'security-key']);
    expect(three.map((m) => belowMinimum(m as never, three as never))).toEqual([false, false, false]);
    // Below the rule already (one login method): the old checks decide.
    const one = list(['passkey', 'recovery-codes']);
    expect(one.map((m) => belowMinimum(m as never, one as never))).toEqual([false, false]);
  });

  it('counts the authenticator app, not recovery codes nor a PGP key not usable now', () => {
    const app = list(['passkey', 'totp', 'recovery-codes']);
    expect(app.map((m) => belowMinimum(m as never, app as never))).toEqual([true, true, false]);
    const dead = list(['pgp:dead', 'passkey', 'security-key']);
    expect(dead.map((m) => belowMinimum(m as never, dead as never))).toEqual([false, true, true]);
    // A PGP entry from an older API build (no `usable`) counts.
    const old = list(['pgp:old', 'passkey']);
    expect(old.map((m) => belowMinimum(m as never, old as never))).toEqual([true, true]);
  });

  it('counts kinds, not keys: a second key of one kind is no second kind', () => {
    // Two passkeys and a PGP key: either passkey can go, the PGP key cannot.
    const twoPasskeys = list(['passkey', 'passkey', 'pgp']);
    expect(twoPasskeys.map((m) => belowMinimum(m as never, twoPasskeys as never))).toEqual([false, false, true]);
    // Two security keys alone are one kind: short of the rule already, so the old checks decide.
    const sameKind = list(['security-key', 'security-key']);
    expect(sameKind.map((m) => belowMinimum(m as never, sameKind as never))).toEqual([false, false]);
  });
});

describe('Settings, Login methods: at least two kinds (owner, 26 Nov 2026)', () => {
  it('with two, the login methods show Replace, not Remove (owner Jess, 30 Nov 2026), and one line says why; recovery codes can still go', async () => {
    const host = await shown(['passkey', 'security-key', 'recovery-codes']);
    expect(disabledFlags(host)).toEqual([false]);
    expect(host.querySelector('[data-method="passkey"] [data-part="remove"]')).toBeNull();
    const note = host.querySelector('[data-part="keeps-two"]')!;
    expect(note.textContent).toBe(METHODS_MINIMUM_NOTE);
    expect(host.querySelector('[data-method="passkey"] [data-part="replace"]')!.getAttribute('aria-describedby')).toBe(note.id);
    expect(host.querySelector('[data-method="recovery-codes"] [data-part="remove"]')!.hasAttribute('aria-describedby')).toBe(false);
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

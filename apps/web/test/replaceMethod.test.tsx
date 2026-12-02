// @vitest-environment happy-dom
// Owner Jess, 28 Nov 2026 ("there has to be a way to replace them"): on a row whose Remove is off
// for the two-kinds rule (owner, 26 Nov 2026, restated 2 Dec 2026), Replace adds a new login method (any kind, the same kind first) through
// the confirm sheet, then removes the old one at once, confirming again (a token is good for one
// action only), and shows one result. Add OK but remove refused keeps both and says so. The
// WebAuthn ceremony is stubbed (addWebAuthnKeyWithId); its start and the removal go through fetch.
import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthApi, ConfirmAction } from '@x2f/auth-client';
import { addedEntry, Methods, methodName, REPLACE_COPY, replaceKinds, replaceable } from '../src/screens/settings/Methods.js';
import { fire, render } from './render.js';

type Entry = { type: string; id: string; label: string; createdAt: null; lastUsedAt: null; usable?: boolean };
const e = (type: string, id: string, label = ''): Entry => ({ type, id, label, createdAt: null, lastUsedAt: null, ...(type === 'pgp' ? { usable: true } : {}) });

let methods: Entry[] = [];
/** What the DELETE answers once it carries a token (the first try, without one, asks to confirm). */
let deleteAnswer: () => Response = () => json(200, { ok: true });
let addFails = false;
/** The list read fails once a key has been added (the result then names the kind). */
let listFailsAfterAdd = false;
const seen: string[] = [];
const proved: ConfirmAction[] = [];

vi.mock('@x2f/auth-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@x2f/auth-client')>()),
  // The browser ceremony stands in: the start goes to the API (which asks to confirm first); the
  // finish adds the key to the list as the API does, under the API's own default name.
  addWebAuthnKeyWithId: async (api: AuthApi, kind: 'passkey' | 'security-key', o: { confirmToken?: string }) => {
    await api.addWebAuthnStart({ kind, ...(o.confirmToken !== undefined ? { confirmToken: o.confirmToken } : {}) });
    if (addFails) throw new Error('NotAllowedError');
    const n = methods.filter((m) => m.type === kind).length + 1;
    methods = [...methods, e(kind, `${kind}-new`, `${kind === 'passkey' ? 'Passkey' : 'Security key'} ${n}`)];
    return { credentialId: `${kind}-new` };
  },
}));

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
  seen.length = 0;
  proved.length = 0;
  addFails = false;
  listFailsAfterAdd = false;
  deleteAnswer = () => json(200, { ok: true });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    const body = init.body !== undefined ? (JSON.parse(String(init.body)) as { confirmToken?: string }) : {};
    seen.push(`${method} ${url}${body.confirmToken !== undefined ? ` ${body.confirmToken}` : ''}`);
    if (url === '/v1/account/methods') {
      if (listFailsAfterAdd && methods.some((m) => m.id.endsWith('-new'))) return json(500, { error: 'internal' });
      return json(200, methods);
    }
    if (url === '/v1/account/webauthn/start') {
      if (body.confirmToken === undefined) return json(403, { error: 'confirm-required', action: 'add-method' });
      return json(200, { challengeId: 'c1', options: {} });
    }
    // The authenticator app: start asks to confirm first; finish adds it.
    if (url === '/v1/account/totp/start') {
      if (body.confirmToken === undefined) return json(403, { error: 'confirm-required', action: 'add-method' });
      return json(200, { challengeId: 't1', otpauthUri: 'otpauth://totp/X2F:nightowl?secret=JBSWY3DPEHPK3PXP', secret: 'JBSWY3DPEHPK3PXP' });
    }
    if (url === '/v1/account/totp/finish') {
      methods = [...methods, e('totp', 'totp', 'Authenticator app')];
      return new Response(null, { status: 204 });
    }
    if (method === 'DELETE') {
      if (body.confirmToken === undefined) return json(403, { error: 'confirm-required', action: 'remove-method' });
      const r = deleteAnswer();
      if (r.ok && r.status === 200) {
        const [, , , , type, id] = url.split('/');
        methods = methods.filter((m) => !(m.type === type && m.id === id));
      }
      return r;
    }
    return json(500, { error: 'internal' });
  });
});

afterEach(() => vi.unstubAllGlobals());

const flush = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
const click = (el: Element | null) => fire(el!, new MouseEvent('click', { bubbles: true }));

/** Every confirm is proved at once with a fresh token, recorded with its action. */
async function shown(list: Entry[]) {
  methods = list;
  const { host } = render(
    <MemoryRouter>
      <Methods
        prove={async (a) => {
          proved.push(a);
          return `tok${proved.length}`;
        }}
      />
    </MemoryRouter>,
  );
  await flush();
  return host;
}

const two = () => [e('passkey', 'k1', 'Passkey 1'), e('pgp', 'p1', 'ABCDEF0123456789')];

describe('replaceKinds, methodName, addedEntry', () => {
  it('offers the same kind first, then each kind that keeps two kinds; the authenticator app only while the account has none', () => {
    const pair = two();
    // Owner, 2 Dec 2026 (kinds): a passkey beside a PGP key is replaced by anything but a second PGP key.
    expect(replaceKinds(pair[0] as never, pair as never)).toEqual(['passkey', 'security-key', 'totp']);
    expect(replaceKinds(pair[1] as never, pair as never)).toEqual(['pgp', 'security-key', 'totp']);
    const three = [...pair, e('security-key', 's1')];
    expect(replaceKinds(three[0] as never, three as never)).toEqual(['passkey', 'security-key', 'pgp', 'totp']);
    expect(replaceKinds(three[2] as never, three as never)).toEqual(['security-key', 'passkey', 'pgp', 'totp']);
    const withTotp = [e('passkey', 'k1'), e('totp', 'totp')];
    // One authenticator app at most (owner 26 Nov 2026): never a second, and never the app for itself.
    expect(replaceKinds(withTotp[0] as never, withTotp as never)).toEqual(['passkey', 'security-key', 'pgp']);
    expect(replaceKinds(withTotp[1] as never, withTotp as never)).toEqual(['security-key', 'pgp']);
  });

  it('owner Jess, 30 Nov 2026: every login method of an account holding two or more; not recovery codes, a dead PGP key, nor an account below two', () => {
    const three = [e('passkey', 'k1'), e('pgp', 'p1'), e('security-key', 's1'), e('recovery-codes', 'recovery-codes')];
    expect(three.map((m) => replaceable(m as never, three as never))).toEqual([true, true, true, false]);
    const dead = [e('passkey', 'k1'), { ...e('pgp', 'p1'), usable: false }, e('security-key', 's1')];
    expect(dead.map((m) => replaceable(m as never, dead as never))).toEqual([true, false, true]);
    const one = [e('passkey', 'k1'), e('recovery-codes', 'recovery-codes')];
    expect(one.map((m) => replaceable(m as never, one as never))).toEqual([false, false]);
    const pt = [e('totp', 'totp'), e('passkey', 'k1')];
    expect(pt.map((m) => replaceable(m as never, pt as never))).toEqual([true, true]);
  });

  it('names a PGP key by its fingerprint end, the rest by label or kind', () => {
    expect(methodName(e('pgp', 'p1', 'ABCDEF0123456789') as never)).toBe('PGP key ABCDEF0123456789');
    expect(methodName(e('passkey', 'k1', 'Passkey 1') as never)).toBe('Passkey 1');
    expect(methodName(e('security-key', 's1') as never)).toBe('Security key');
  });

  it('finds the entry of the kind that was not there before', () => {
    const before = [e('passkey', 'k1')];
    const after = [e('passkey', 'k1'), e('pgp', 'p9'), e('passkey', 'k2')];
    expect(addedEntry(before as never, after as never, 'passkey')?.id).toBe('k2');
    expect(addedEntry(before as never, before as never, 'passkey')).toBeUndefined();
  });
});

describe('Settings, Login methods: Replace (owner Jess, 28 Nov 2026)', () => {
  // Owner Jess, 30 Nov 2026: "when there is only two ... replace appears. If they have 3 or more
  // then they can choose to remove or replace."
  const rows = (host: HTMLElement) => [...host.querySelectorAll('[data-part="method-list"] [data-method]')];
  const buttons = (host: HTMLElement) => rows(host).map((r) => [...r.querySelectorAll('[data-part="replace"], [data-part="remove"]')].map((b) => b.getAttribute('data-part')).join('+'));

  it('two login methods: each shows Replace only, no Remove; recovery codes keep Remove', async () => {
    const host = await shown([...two(), e('recovery-codes', 'recovery-codes', '3 left')]);
    expect(buttons(host)).toEqual(['replace', 'replace', 'remove']);
    const note = host.querySelector('[data-part="keeps-two"]')!;
    expect(host.querySelector('[data-method="passkey"] [data-part="replace"]')!.getAttribute('aria-describedby')).toBe(note.id);
  });

  it('three or more login methods: every login-method row offers Replace and Remove, both on; no line', async () => {
    const host = await shown([...two(), e('security-key', 's1', 'Security key 1'), e('recovery-codes', 'recovery-codes', '3 left')]);
    expect(buttons(host)).toEqual(['replace+remove', 'replace+remove', 'replace+remove', 'remove']);
    expect([...host.querySelectorAll<HTMLButtonElement>('[data-part="method-list"] button')].every((b) => !b.disabled)).toBe(true);
    expect(host.querySelector('[data-part="keeps-two"]')).toBeNull();
  });

  it('three: Remove removes after a confirm; Replace adds, then removes the old one, one result', async () => {
    let host = await shown([...two(), e('security-key', 's1', 'Security key 1')]);
    click(host.querySelector('[data-method="pgp"] [data-part="remove"]'));
    await flush();
    expect(proved).toEqual([{ kind: 'remove-method', method: 'pgp', id: 'p1' }]);
    expect(methods.map((m) => m.id)).toEqual(['k1', 's1']);
    document.body.innerHTML = '';
    proved.length = 0;
    host = await shown([...two(), e('security-key', 's1', 'Security key 1')]);
    click(host.querySelector('[data-method="security-key"] [data-part="replace"]'));
    await flush();
    click(host.querySelector('[data-replace-with="security-key"]'));
    await flush();
    expect(proved).toEqual([{ kind: 'add-method', method: 'security-key' }, { kind: 'remove-method', method: 'security-key', id: 's1' }]);
    expect(host.querySelector('[data-part="replace-result"]')!.textContent).toBe(REPLACE_COPY.replaced('Security key 1', 'Security key 2'));
    expect(methods.map((m) => m.id)).toEqual(['k1', 'p1', 'security-key-new']);
  });

  it('three: while a replace is under way, every Remove waits; Cancel ends it', async () => {
    const host = await shown([...two(), e('security-key', 's1', 'Security key 1')]);
    click(host.querySelector('[data-method="passkey"] [data-part="replace"]'));
    await flush();
    const removes = () => [...host.querySelectorAll<HTMLButtonElement>('[data-part="remove"]')].map((b) => b.disabled);
    expect(removes()).toEqual([true, true, true]);
    click([...host.querySelectorAll('[data-part="replace-chooser"] button')].find((b) => b.textContent === REPLACE_COPY.cancel)!);
    await flush();
    expect(removes()).toEqual([false, false, false]);
  });

  it('replaces a passkey with a passkey: add confirmed, then the old one removed with a second confirm, one result', async () => {
    const host = await shown(two());
    click(host.querySelector('[data-method="passkey"] [data-part="replace"]'));
    await flush();
    const chooser = host.querySelector('[data-part="replace-chooser"]')!;
    expect(chooser.textContent).toContain(REPLACE_COPY.title('Passkey 1'));
    const kinds = [...chooser.querySelectorAll('[data-replace-with]')].map((b) => b.getAttribute('data-replace-with'));
    // Owner, 2 Dec 2026: a second PGP key beside the PGP key left would be one kind, so it is not offered.
    expect(kinds).toEqual(['passkey', 'security-key', 'totp']);
    expect(chooser.querySelector('[data-replace-with="passkey"]')!.hasAttribute('data-primary')).toBe(true);
    click(chooser.querySelector('[data-replace-with="passkey"]'));
    await flush();
    await flush();
    // Two confirms, one per action: the add, then the removal of exactly the old passkey.
    expect(proved).toEqual([
      { kind: 'add-method', method: 'passkey' },
      { kind: 'remove-method', method: 'passkey', id: 'k1' },
    ]);
    expect(seen.filter((s) => s.startsWith('DELETE'))).toEqual(['DELETE /v1/account/methods/passkey/k1', 'DELETE /v1/account/methods/passkey/k1 tok2']);
    expect(host.querySelector('[data-part="replace-result"]')!.textContent).toBe('Replaced Passkey 1 with Passkey 2.');
    expect(host.querySelectorAll('[data-part="replace-result"]')).toHaveLength(1);
    // No naming step: Replace shows one result.
    expect(host.querySelector('[data-part="key-just-added"]')).toBeNull();
    expect(host.querySelector('[data-part="replace-chooser"]')).toBeNull();
    const rows = [...host.querySelectorAll('[data-part="method-list"] .x2f-list__label')].map((r) => r.textContent);
    expect(rows).toEqual(['ABCDEF0123456789', 'Passkey 2']);
  });

  it('lets the trader pick another kind: a passkey replaced with a security key', async () => {
    const host = await shown(two());
    click(host.querySelector('[data-method="passkey"] [data-part="replace"]'));
    await flush();
    click(host.querySelector('[data-replace-with="security-key"]'));
    await flush();
    await flush();
    expect(host.querySelector('[data-part="replace-result"]')!.textContent).toBe('Replaced Passkey 1 with Security key 1.');
  });

  it('add OK but the removal refused: both stay, and the result says so plainly', async () => {
    const host = await shown(two());
    deleteAnswer = () => json(409, { error: 'methods-minimum', min: 2 });
    click(host.querySelector('[data-method="passkey"] [data-part="replace"]'));
    await flush();
    click(host.querySelector('[data-replace-with="passkey"]'));
    await flush();
    await flush();
    const result = host.querySelector('[data-part="replace-result"]')!;
    expect(result.textContent).toBe(REPLACE_COPY.keptBoth('Passkey 1', 'Passkey 2'));
    expect(result.getAttribute('data-tone')).toBe('caution');
    const rows = [...host.querySelectorAll('[data-part="method-list"] .x2f-list__label')].map((r) => r.textContent);
    expect(rows).toEqual(['Passkey 1', 'ABCDEF0123456789', 'Passkey 2']);
    // Three now: the old one can be removed by hand.
    expect(host.querySelector<HTMLButtonElement>('[data-method="passkey"] [data-part="remove"]')!.disabled).toBe(false);
    // Nothing tried to undo the new key.
    expect(seen.filter((s) => s.startsWith('DELETE') && s.includes('passkey-new'))).toEqual([]);
  });

  it('the second confirm closed: both stay, said the same way', async () => {
    methods = two();
    let n = 0;
    const { host } = render(
      <MemoryRouter>
        <Methods
          prove={async (a) => {
            proved.push(a);
            n += 1;
            if (n === 2) throw new Error('confirm cancelled');
            return 'tok';
          }}
        />
      </MemoryRouter>,
    );
    await flush();
    click(host.querySelector('[data-method="passkey"] [data-part="replace"]'));
    await flush();
    click(host.querySelector('[data-replace-with="passkey"]'));
    await flush();
    await flush();
    expect(host.querySelector('[data-part="replace-result"]')!.textContent).toBe(REPLACE_COPY.keptBoth('Passkey 1', 'Passkey 2'));
    expect(methods.map((m) => m.id)).toEqual(['k1', 'p1', 'passkey-new']);
  });

  it('while one replace is under way, the other rows\' Replace waits; recovery codes end it', async () => {
    const host = await shown(two());
    click(host.querySelector('[data-method="passkey"] [data-part="replace"]'));
    await flush();
    expect(host.querySelector<HTMLButtonElement>('[data-method="pgp"] [data-part="replace"]')!.disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>('[data-method="passkey"] [data-part="replace"]')!.disabled).toBe(false);
    click(host.querySelector('[data-add="recovery-codes"]'));
    await flush();
    expect(host.querySelector('[data-part="replace-chooser"]')).toBeNull();
    expect(host.querySelector<HTMLButtonElement>('[data-method="pgp"] [data-part="replace"]')!.disabled).toBe(false);
  });

  it('a passkey replaced with the authenticator app: the app is added, then the passkey removed, one result', async () => {
    const host = await shown(two());
    click(host.querySelector('[data-method="passkey"] [data-part="replace"]'));
    await flush();
    click(host.querySelector('[data-replace-with="totp"]'));
    await flush();
    click(host.querySelector('[data-part="totp-start"]'));
    await flush();
    const input = host.querySelector<HTMLInputElement>('#totp-code')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '123456');
    fire(input, new Event('input', { bubbles: true }));
    await flush();
    click(host.querySelector('[data-part="totp-finish"]'));
    await flush();
    // The app's success state, then Continue finishes the replace.
    click(host.querySelector('[data-part="totp-continue"]'));
    await flush();
    await flush();
    expect(proved).toEqual([{ kind: 'add-method', method: 'totp' }, { kind: 'remove-method', method: 'passkey', id: 'k1' }]);
    expect(methods.map((m) => m.id)).toEqual(['p1', 'totp']);
  });

  it('the list unreadable after the add: the result names the new method by its kind', async () => {
    const host = await shown(two());
    listFailsAfterAdd = true;
    click(host.querySelector('[data-method="passkey"] [data-part="replace"]'));
    await flush();
    click(host.querySelector('[data-replace-with="security-key"]'));
    await flush();
    await flush();
    expect(host.querySelector('[data-part="replace-result"]')!.textContent).toBe('Replaced Passkey 1 with Security key.');
  });

  it('a failed add removes nothing and closes the chooser', async () => {
    const host = await shown(two());
    addFails = true;
    click(host.querySelector('[data-method="passkey"] [data-part="replace"]'));
    await flush();
    click(host.querySelector('[data-replace-with="passkey"]'));
    await flush();
    await flush();
    expect(seen.filter((s) => s.startsWith('DELETE'))).toEqual([]);
    expect(host.querySelector('[data-part="replace-result"]')).toBeNull();
    expect(host.querySelector('[data-part="replace-chooser"]')).toBeNull();
    expect(host.querySelector('[data-part="methods-error"]')).not.toBeNull();
  });

  it('Cancel in the chooser changes nothing', async () => {
    const host = await shown(two());
    click(host.querySelector('[data-method="passkey"] [data-part="replace"]'));
    await flush();
    click(host.querySelector('[data-part="replace-cancel"]'));
    await flush();
    expect(host.querySelector('[data-part="replace-chooser"]')).toBeNull();
    expect(proved).toEqual([]);
    expect(seen.filter((s) => !s.startsWith('GET'))).toEqual([]);
  });
});

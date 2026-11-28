// @vitest-environment happy-dom
// Sign-up v2 (owner demo notes, 12 Nov 2026, /setup/name, /setup/login, /setup/backup): the login
// methods are ticked (several at once) and set up one after another, the recovery code comes after
// all of them; the recovery code is one long code, shown with "I've written it down" and Next, then
// typed back without seeing it (red until it matches, green when it does), and Back shows the same
// code again. Against a stubbed API.
import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Backup } from '../src/screens/setup/Backup.js';
import { INITIAL, SIGNUP_ORDER, SetupContext, nextStep, type SetupApi, type SetupState } from '../src/screens/setup/kit.js';
import { Login, METHODS } from '../src/screens/setup/Login.js';
import { AuthenticatorStep } from '../src/screens/setup/MoreMethods.js';
import { PgpChallenge } from '../src/screens/setup/PgpChallenge.js';
import { Username } from '../src/screens/setup/Username.js';
import { fire, render } from './render.js';

/** A 64-symbol code as the server makes them (16 groups of four). */
const CODE = 'K7M2-9QXA-4FTR-8WPN-ABCD-EFGH-JKMN-PQRS-TVWX-YZ01-2345-6789-0ABC-DEFG-HJKM-NPQR';
const SIGNING = { fingerprint: '3f2a9c417b0ed5a261c80e4b92d71f6ac3b80d15', publicKey: '-----BEGIN PGP PUBLIC KEY BLOCK-----\n\nxjMEsigning\n-----END PGP PUBLIC KEY BLOCK-----\n' };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

let made = 0;

beforeEach(() => {
  made = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/v1/account/recovery-codes') {
      made += 1;
      return json(200, { codes: [CODE] });
    }
    if (url === '/v1/pgp/signing-key') return json(200, SIGNING);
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

const byPart = (host: ParentNode, part: string) => host.querySelector<HTMLElement>(`[data-part="${part}"]`);
const click = (el: Element | null) => fire(el!, new MouseEvent('click', { bubbles: true }));
const disabled = (el: Element | null) => el!.hasAttribute('disabled');

function type(input: HTMLInputElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  set.call(input, value);
  fire(input, new Event('input', { bubbles: true }));
}

function setup(state: Partial<SetupState> = {}): SetupApi {
  return {
    state: { ...INITIAL, terms: { version: 'v1' }, displayName: 'Lumen.K', loginName: 'juniper.oak', ...state },
    update: vi.fn(),
    returnTo: '/sell',
    go: vi.fn(),
    path: (s) => `/setup/${s}`,
  };
}

function show(el: React.ReactNode, api: SetupApi) {
  return render(
    <MemoryRouter>
      <SetupContext.Provider value={api}>{el}</SetupContext.Provider>
    </MemoryRouter>,
  ).host;
}

const box = (host: ParentNode, id: string) => host.querySelector<HTMLInputElement>(`[data-method="${id}"] input[type="checkbox"]`)!;

describe('/setup/name (owner, 12 Nov 2026)', () => {
  it('asks for a unique username and no longer says there is nothing else to give', () => {
    const host = show(<Username />, setup());
    expect(host.querySelector('h1')!.textContent).toBe('Create your private login ID');
    expect(host.textContent).not.toContain('Nothing else to give');
    expect(host.textContent).toContain('You\'ll use this private username to sign in—nobody else will ever see it.');
  });
});

describe('/setup/login: tick every way you want to log in (owner, 12 Nov 2026)', () => {
  it('offers PGP, security key, passkey, authenticator app and password as checkboxes, PGP ticked first', () => {
    const host = show(<Login />, setup());
    const ids = [...host.querySelectorAll('[data-method]')].map((e) => e.getAttribute('data-method'));
    expect(ids).toEqual(['pgp', 'security-key', 'passkey', 'totp', 'password']);
    expect(host.querySelector('[role="radio"]')).toBeNull();
    for (const id of ids) expect(box(host, id!)).not.toBeNull();
    expect(box(host, 'pgp').checked).toBe(true);
    expect(box(host, 'password').checked).toBe(false);
  });

  it('labels PGP, the security key and the passkey Recommended and Strong (#134), the authenticator app Medium, the password Weak with the owner\'s warning', () => {
    const host = show(<Login />, setup());
    const chip = (id: string) => host.querySelector(`[data-method="${id}"] [data-part="strength"]`)!;
    for (const id of ['pgp', 'security-key', 'passkey']) {
      expect(host.querySelector(`[data-method="${id}"] [data-part="recommended"]`)!.textContent).toBe('Recommended');
      expect(chip(id).textContent).toBe('RATED-STRONG');
      expect(chip(id).getAttribute('data-strength')).toBe('strong');
    }
    expect(chip('totp').textContent).toBe('RATED-MEDIUM');
    expect(chip('password').textContent).toBe('RATED-WEAK');
    expect(host.querySelector('[data-method="password"]')!.textContent).toContain(
      'It is strongly recommended you do not choose this as the only security method you use.',
    );
    // The authenticator app is there with its explanation.
    expect(host.querySelector('[data-method="totp"]')!.textContent).toMatch(/6-digit code/);
    expect(METHODS.find((m) => m.id === 'totp')!.strength).toBe('medium');
    // Owner demo note #137: his second paragraph under the authenticator app's explanation.
    expect(host.querySelector('[data-method="totp"] [data-part="method-more"]')!.textContent).toBe(
      'Security Level: Medium. We strongly recommend using an authenticator app alongside a strong password at a minimum, or opting for one of our stronger login methods (such as a PGP key, hardware security key, or passkey) for maximum account protection.',
    );
  });

  it('Learn About lists the five methods down the middle and opens one write-up at a time (owner demo note #221)', () => {
    const host = show(<Login />, setup());
    const learn = byPart(host, 'learn-about')!;
    expect(learn.querySelector('h2')!.textContent).toBe('Learn About');
    expect([...learn.querySelectorAll('li > button')].map((b) => b.textContent)).toEqual(['PGP', 'Security Key', 'Passkey', 'OTP', 'Password']);
    click(byPart(host, 'learn-passkey'));
    expect(byPart(host, 'learn-passkey-text')!.textContent).toMatch(/fingerprint, face or device PIN/);
    expect(byPart(host, 'learn-passkey')!.getAttribute('aria-expanded')).toBe('true');
    click(byPart(host, 'learn-otp'));
    expect(byPart(host, 'learn-passkey-text')).toBeNull();
    expect(byPart(host, 'learn-otp-text')!.textContent).toMatch(/six-digit code every 30 seconds/);
    click(byPart(host, 'learn-otp'));
    expect(byPart(host, 'learn-otp-text')).toBeNull();
  });

  it('recommends PGPony for PGP on Android', () => {
    const host = show(<Login />, setup());
    click(byPart(host, 'pgp-explain'));
    expect(byPart(host, 'pgp-explainer')!.textContent).toMatch(/Android/);
    // Owner 16 Nov 2026: PGPony is the recommendation for Android (it need not come first overall).
    const t = byPart(host, 'pgp-explainer')!.textContent!;
    expect(t).toContain('com.pgpony.android');
    expect(t).toContain('PGPony (com.pgpony.android on F-Droid, our top Android pick)');
  });

  // Owner decision, 16 Nov 2026 (to-lead.log 17:38): the authenticator app is the password login's
  // second factor, so it is offered only with a password. It reverses signup round 3 behaviour 1
  // (TOTP with PGP, a passkey or a security key and no password) and the M3 sentence that went with it.
  it('the authenticator app goes with a password: it can be ticked only with Password, and unticks with it', () => {
    const host = show(<Login />, setup());
    // PGP is ticked by default; PGP, a security key or a passkey alone never enable it.
    expect(box(host, 'totp').disabled).toBe(true);
    for (const other of ['security-key', 'passkey']) {
      click(box(host, other));
      expect(box(host, 'totp').disabled).toBe(true);
    }
    expect(host.querySelector('[data-method="totp"]')!.textContent).toMatch(/Goes with a password: tick Password to add it\./);
    click(box(host, 'password'));
    expect(box(host, 'totp').disabled).toBe(false);
    click(box(host, 'totp'));
    expect(box(host, 'totp').checked).toBe(true);
    click(box(host, 'password'));
    expect(box(host, 'totp').checked).toBe(false);
    expect(box(host, 'totp').disabled).toBe(true);
  });

  it('the authenticator card no longer says the code is asked for only with a password (M3 sentence removed)', () => {
    const host = show(<Login />, setup());
    expect(byPart(host, 'totp-no-password')).toBeNull();
    expect(host.textContent).not.toMatch(/only when you log in with a password/i);
  });

  it('PGP and the authenticator app, no password: the authenticator app is not stored', () => {
    const api = setup();
    const host = show(<Login />, api);
    click(box(host, 'totp'));
    click(byPart(host, 'method-continue'));
    expect(api.update).toHaveBeenCalledWith({ methods: ['pgp'], done: [], method: 'pgp' });
  });

  // Owner decision, 16 Nov 2026 (comms to-lead.log 17:50:46): a password does not stand alone; it
  // needs the authenticator app or another way to log in (the server refuses finishing sign-up
  // otherwise, 409 password-alone).
  it('Password alone cannot continue: it needs the authenticator app or another way to log in', () => {
    const api = setup();
    const host = show(<Login />, api);
    click(box(host, 'pgp'));
    click(box(host, 'password'));
    expect(disabled(byPart(host, 'method-continue'))).toBe(true);
    expect(byPart(host, 'password-partner')).not.toBeNull();
    click(box(host, 'totp'));
    expect(disabled(byPart(host, 'method-continue'))).toBe(false);
    expect(byPart(host, 'password-partner')).toBeNull();
    click(box(host, 'totp'));
    click(box(host, 'passkey'));
    expect(disabled(byPart(host, 'method-continue'))).toBe(false);
    expect(byPart(host, 'password-partner')).toBeNull();
  });

  it('Continue needs at least one way to log in, and stores every ticked one in setup order', () => {
    const api = setup();
    const host = show(<Login />, api);
    click(box(host, 'pgp'));
    expect(disabled(byPart(host, 'method-continue'))).toBe(true);
    click(box(host, 'password'));
    click(box(host, 'totp'));
    click(box(host, 'pgp'));
    expect(disabled(byPart(host, 'method-continue'))).toBe(false);
    click(byPart(host, 'method-continue'));
    expect(api.update).toHaveBeenCalledWith({ methods: ['pgp', 'password', 'totp'], done: [], method: 'pgp' });
    expect(api.go).toHaveBeenCalledWith('pgp-key');
  });

  it('after one is set up, the next ticked one comes; the recovery code comes after all of them', () => {
    expect(SIGNUP_ORDER).toEqual(['pgp', 'security-key', 'passkey', 'password', 'totp']);
    const s = { ...INITIAL, methods: ['pgp', 'security-key', 'password', 'totp'] as SetupState['methods'] };
    expect(nextStep({ ...s, done: [] })).toBe('pgp-key');
    expect(nextStep({ ...s, done: ['pgp'] })).toBe('security-key');
    expect(nextStep({ ...s, done: ['pgp', 'security-key'] })).toBe('password');
    expect(nextStep({ ...s, done: ['pgp', 'security-key', 'password'] })).toBe('authenticator');
    expect(nextStep({ ...s, done: ['pgp', 'security-key', 'password', 'totp'] })).toBe('backup');
    expect(nextStep({ ...INITIAL, methods: ['passkey'], done: ['passkey'] })).toBe('backup');
  });
});

describe('/setup/backup: one long recovery code, written down, then typed back unseen (owner, 12 Nov 2026)', () => {
  async function shown(api = setup({ registered: true })) {
    const host = show(<Backup />, api);
    expect(byPart(host, 'backup-skip')).toBeNull();
    click(byPart(host, 'recovery-make'));
    await flush();
    return { host, api };
  }

  it('speaks of one recovery code, never codes', async () => {
    const host = show(<Backup />, setup({ registered: true }));
    expect(host.textContent).toContain('recovery code');
    expect(host.textContent).not.toMatch(/recovery codes/i);
    click(byPart(host, 'recovery-make'));
    await flush();
    expect(host.textContent).not.toMatch(/recovery codes|these now|each works/i);
  });

  it('screen A shows the code with "I\'ve written it down" and Next, which waits for the tick; nothing to type yet', async () => {
    const { host } = await shown();
    expect((byPart(host, 'recovery-code') as HTMLTextAreaElement).value.replace(/\s/g, '')).toBe(CODE.replaceAll('-', ''));
    expect(host.querySelector('#recovery-typeback')).toBeNull();
    expect(disabled(byPart(host, 'recovery-next'))).toBe(true);
    click(byPart(host, 'recovery-written'));
    expect(disabled(byPart(host, 'recovery-next'))).toBe(false);
  });

  it('screen B hides the code, is red until the code matches and green when it does, then Next goes on', async () => {
    const { host, api } = await shown();
    click(byPart(host, 'recovery-written'));
    click(byPart(host, 'recovery-next'));
    expect(byPart(host, 'recovery-code')).toBeNull();
    expect(host.textContent).not.toContain(CODE.slice(5, 14));
    const input = host.querySelector<HTMLInputElement>('#recovery-typeback')!;
    const go = () => byPart(host, 'recovery-continue');
    expect(input.getAttribute('data-match')).toBe('empty');
    expect(disabled(go())).toBe(true);
    type(input, CODE.slice(0, 20));
    expect(input.getAttribute('data-match')).toBe('no');
    expect(disabled(go())).toBe(true);
    type(input, `${CODE.slice(0, -1)}0`);
    expect(input.getAttribute('data-match')).toBe('no');
    // Typed in lower case without dashes: the dashes go in by themselves, and it matches.
    type(input, CODE.toLowerCase().replaceAll('-', ''));
    expect(input.value).toBe(CODE);
    expect(input.getAttribute('data-match')).toBe('yes');
    expect(byPart(host, 'recovery-match')!.textContent).toBeTruthy();
    expect(disabled(go())).toBe(false);
    click(go());
    expect(api.update).toHaveBeenCalledWith({ backup: 'recovery-codes' });
    // Nothing is sent for the check: one call made the code, none checked it.
    expect(made).toBe(1);
  });

  it('dashes go in by themselves as the code is typed', async () => {
    const { host } = await shown();
    click(byPart(host, 'recovery-written'));
    click(byPart(host, 'recovery-next'));
    const input = host.querySelector<HTMLInputElement>('#recovery-typeback')!;
    type(input, 'k7m29');
    expect(input.value).toBe('K7M2-9');
  });

  it('Back returns to screen A with the same code; no new code is made', async () => {
    const { host } = await shown();
    click(byPart(host, 'recovery-written'));
    click(byPart(host, 'recovery-next'));
    type(host.querySelector<HTMLInputElement>('#recovery-typeback')!, 'WRONG');
    click(byPart(host, 'recovery-back'));
    expect((byPart(host, 'recovery-code') as HTMLTextAreaElement).value.replace(/\s/g, '')).toBe(CODE.replaceAll('-', ''));
    expect(made).toBe(1);
    // And forward again the box starts empty.
    expect(disabled(byPart(host, 'recovery-next'))).toBe(false);
    click(byPart(host, 'recovery-next'));
    expect(host.querySelector<HTMLInputElement>('#recovery-typeback')!.value).toBe('');
  });

  it('the code is kept in the flow\'s memory, so the step shown again shows the same code without making a new one', async () => {
    const api = setup({ registered: true });
    const { host } = await shown(api);
    expect(api.update).toHaveBeenCalledWith({ recoveryCode: CODE });
    host.remove();
    const again = show(<Backup />, setup({ registered: true, recoveryCode: CODE }));
    expect(byPart(again, 'recovery-make')).toBeNull();
    expect((byPart(again, 'recovery-code') as HTMLTextAreaElement).value.replace(/\s/g, '')).toBe(CODE.replaceAll('-', ''));
    expect(made).toBe(1);
  });
});

describe('lead calls, 12 Nov 2026', () => {
  it('no "Add another backup" step: the recovery code goes straight on to the wallet', async () => {
    const api = setup({ registered: true });
    const host = show(<Backup />, api);
    click(byPart(host, 'recovery-make'));
    await flush();
    click(byPart(host, 'recovery-written'));
    click(byPart(host, 'recovery-next'));
    type(host.querySelector<HTMLInputElement>('#recovery-typeback')!, CODE);
    click(byPart(host, 'recovery-continue'));
    expect(api.update).toHaveBeenCalledWith({ backup: 'recovery-codes' });
    expect(api.go).toHaveBeenCalledWith('wallet');
    expect(host.querySelector('[data-backup]')).toBeNull();
    expect(byPart(host, 'backup-skip')).toBeNull();
    expect(host.textContent).not.toContain('Add another backup');
  });

  it('a recovery code already saved in this flow opens on the wallet, never an extras step', () => {
    const api = setup({ registered: true, backup: 'recovery-codes' });
    const host = show(<Backup />, api);
    expect(host.querySelector('[data-backup]')).toBeNull();
    expect(api.go).toHaveBeenCalledWith('wallet', { replace: true });
  });

  it("the PGP code step offers X2F's signing key to import, with its fingerprint, so the message reads as signed by X2F", async () => {
    const host = show(
      <PgpChallenge />,
      setup({ challenge: { challengeId: 'c1', encryptedMessage: '-----BEGIN PGP MESSAGE-----', expiresAt: '2099-01-01T00:00:00.000Z', fingerprint: 'aa' } as SetupState['challenge'] }),
    );
    await flush();
    const part = byPart(host, 'signing-key')!;
    expect(part).not.toBeNull();
    expect(part.textContent).toContain('3F2A 9C41 7B0E D5A2 61C8  0E4B 92D7 1F6A C3B8 0D15');
    expect(part.querySelector('a')!.getAttribute('href')).toBe('/.well-known/x2f-signing-key.asc');
    expect(part.querySelector('a')!.hasAttribute('download')).toBe(true);
    expect(host.querySelector('[data-part="signing-key"] [data-primary]')).toBeNull();
  });
});

// Owner demo note #219 (25 Nov 2026): Verify stays disabled until a whole login code is pasted.
describe('note #219: the PGP code step waits for a whole code', () => {
  const challenge = { challengeId: 'c1', encryptedMessage: '-----BEGIN PGP MESSAGE-----', expiresAt: '2099-01-01T00:00:00.000Z', fingerprint: 'aa' } as SetupState['challenge'];

  it('keeps Verify disabled for an empty or short code, says why once the field is left, and enables it for a whole code', async () => {
    const api = setup({ challenge });
    const host = show(<PgpChallenge />, api);
    await flush();
    const input = host.querySelector<HTMLInputElement>('#phrase')!;
    expect(disabled(byPart(host, 'pgp-verify'))).toBe(true);
    type(input, 'ABCD-EFGH');
    expect(disabled(byPart(host, 'pgp-verify'))).toBe(true);
    expect(byPart(host, 'pgp-code-short')).toBeNull();
    fire(input, new FocusEvent('focusout', { bubbles: true }));
    expect(byPart(host, 'pgp-code-short')!.textContent).toBe('That code is not complete yet. Paste the whole code from inside the message.');
    expect(input.getAttribute('aria-describedby')).toBe('phrase-short');
    click(byPart(host, 'pgp-verify'));
    await flush();
    expect(api.update).not.toHaveBeenCalled();
    // 48 symbols, the new length, dashes or not; 12, the old length, also reads as whole.
    type(input, 'ABCD-EFGH-JKMN-PQRS-TVWX-YZ01-2345-6789-0ABC-DEFG-HJKM-NPQR');
    expect(disabled(byPart(host, 'pgp-verify'))).toBe(false);
    expect(byPart(host, 'pgp-code-short')).toBeNull();
    type(input, '1234-5678-9ABC');
    expect(disabled(byPart(host, 'pgp-verify'))).toBe(false);
  });
});

// Owner decision, 16 Nov 2026: the authenticator step follows the password; without one it is skipped
// (the server refuses the enrolment, 409 totp-needs-password), and the M3 sentence is gone.
describe('/setup/authenticator goes with a password (owner, 16 Nov 2026)', () => {
  it('with no password among the methods (a stale round-3 tab), it goes straight on and offers no enrolment', async () => {
    const api = setup({ registered: true, methods: ['pgp', 'totp'], done: ['pgp'] });
    const host = show(<AuthenticatorStep />, api);
    await flush();
    expect(byPart(host, 'totp-start')).toBeNull();
    expect(byPart(host, 'totp-no-password')).toBeNull();
    expect(api.update).toHaveBeenCalledWith({ done: ['pgp', 'totp'] });
    expect(api.go).toHaveBeenCalledWith('backup', { replace: true });
  });

  it('with a password as the only way to log in, the authenticator app cannot be left for later', async () => {
    const host = show(<AuthenticatorStep />, setup({ registered: true, methods: ['password', 'totp'], done: ['password'] }));
    await flush();
    expect(byPart(host, 'totp-start')).not.toBeNull();
    expect(byPart(host, 'method-later')).toBeNull();
  });

  it('with a password and another way to log in, it can be left for later', async () => {
    const host = show(<AuthenticatorStep />, setup({ registered: true, methods: ['pgp', 'password', 'totp'], done: ['pgp', 'password'] }));
    await flush();
    expect(byPart(host, 'method-later')).not.toBeNull();
  });

  it('with a password, it keeps the plain lead', async () => {
    const host = show(<AuthenticatorStep />, setup({ methods: ['pgp', 'password', 'totp'], done: ['pgp', 'password'] }));
    await flush();
    expect(byPart(host, 'totp-no-password')).toBeNull();
    expect(host.querySelector('h1')!.parentElement!.textContent).toMatch(/Each time you log in with your password/);
  });
});

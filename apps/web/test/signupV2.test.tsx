// @vitest-environment happy-dom
// Sign-up v2 (owner demo notes, 12 Nov 2026, /setup/name, /setup/login, /setup/backup): the login
// methods are ticked (several at once) and set up one after another, the recovery code comes after
// all of them; the recovery code is 16 words (owner proposal, 2 Dec 2026), shown numbered with
// "I've written it down" and Next, then two "Which is word #N?" questions with four words to tap,
// then "You passed". Against a stubbed API.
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
import { PHRASE, answer, listedWords, passQuiz, question } from './recoveryWordsHelper.js';
import { ordinal } from '../src/screens/settings/recoveryCopy.js';

/** A 64-symbol code as the server makes them (16 groups of four). */
/** The server's one code: 16 words (owner proposal, 2 Dec 2026). */
const CODE = PHRASE;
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
    state: { ...INITIAL, terms: { version: 'v1' }, tradeTag: 'Lumen.K', loginName: 'juniper.oak', ...state },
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
  it('offers PGP, security key, passkey and the authenticator app as checkboxes, no password; PGP and the passkey ticked', () => {
    const host = show(<Login />, setup());
    const ids = [...host.querySelectorAll('[data-method]')].map((e) => e.getAttribute('data-method'));
    expect(ids).toEqual(['pgp', 'security-key', 'passkey', 'totp']);
    expect(host.querySelector('[role="radio"]')).toBeNull();
    for (const id of ids) expect(box(host, id!)).not.toBeNull();
    expect(box(host, 'pgp').checked).toBe(true);
    expect(box(host, 'passkey').checked).toBe(true);
    expect(box(host, 'totp').checked).toBe(false);
    expect(host.querySelector('[data-method="password"]')).toBeNull();
    expect(host.textContent).not.toContain('RATED-WEAK');
  });

  it('labels PGP, the security key and the passkey Recommended, with no strength label on any method (owner, 2 Dec 2026)', () => {
    const host = show(<Login />, setup());
    for (const id of ['pgp', 'security-key', 'passkey']) {
      expect(host.querySelector(`[data-method="${id}"] [data-part="recommended"]`)!.textContent).toBe('Recommended');
    }
    expect(host.querySelector('[data-part="strength"]')).toBeNull();
    expect(host.textContent).not.toMatch(/RATED-/);
    expect(host.querySelector('[data-method="totp"] [data-part="recommended"]')).toBeNull();
    // The authenticator app is there with its explanation.
    expect(host.querySelector('[data-method="totp"]')!.textContent).toMatch(/6-digit code/);
    // Owner, 26 Nov 2026: it counts as one of the two; 27 Nov: it logs in with the username, but never
    // confirms, and no "Security Level" sentence (no low, medium and high security any more).
    expect(host.querySelector('[data-method="totp"] [data-part="method-more"]')!.textContent).not.toMatch(/Security Level/i);
    expect(host.querySelector('[data-method="totp"] [data-part="method-more"]')!.textContent).toBe(
      "It counts as one of your two ways in, and with your username it logs you in, but it can't confirm changes or unlock your trade keys, so tick a PGP key, security key or passkey with it. You can add one authenticator app.",
    );
  });

  it('Learn About lists the four methods down the middle and opens one write-up at a time (owner demo note #221)', () => {
    const host = show(<Login />, setup());
    const learn = byPart(host, 'learn-about')!;
    expect(learn.querySelector('h2')!.textContent).toBe('Learn About');
    expect([...learn.querySelectorAll('li > button')].map((b) => b.textContent)).toEqual(['PGP', 'Security Key', 'Passkey', 'OTP']);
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

  it('the authenticator card no longer says the code is asked for only with a password (M3 sentence removed)', () => {
    const host = show(<Login />, setup());
    expect(byPart(host, 'totp-no-password')).toBeNull();
    expect(host.textContent).not.toMatch(/only when you log in with a password/i);
  });

  // Owner, 26 Nov 2026 (no passwords): at least two kinds; the authenticator app counts as one, but
  // never alone, since it never confirms (the server refuses finishing sign-up otherwise, 409
  // two-methods-required).
  it('Continue needs two kinds: one key alone or the authenticator app alone cannot continue', () => {
    const host = show(<Login />, setup());
    expect(disabled(byPart(host, 'method-continue'))).toBe(false);
    click(box(host, 'passkey'));
    expect(disabled(byPart(host, 'method-continue'))).toBe(true);
    expect(byPart(host, 'method-none')!.textContent).toBe('Tick at least two ways to log in.');
    click(box(host, 'totp'));
    expect(disabled(byPart(host, 'method-continue'))).toBe(false);
    expect(byPart(host, 'method-none')).toBeNull();
    click(box(host, 'pgp'));
    expect(disabled(byPart(host, 'method-continue'))).toBe(true);
    click(box(host, 'security-key'));
    expect(disabled(byPart(host, 'method-continue'))).toBe(false);
    expect(byPart(host, 'method-continue')!.textContent).toBe('Continue with security key');
  });

  it('PGP and the authenticator app are stored together, in setup order', () => {
    const api = setup();
    const host = show(<Login />, api);
    click(box(host, 'passkey'));
    click(box(host, 'totp'));
    click(byPart(host, 'method-continue'));
    expect(api.update).toHaveBeenCalledWith({ methods: ['pgp', 'totp'], done: [], method: 'pgp' });
    expect(api.go).toHaveBeenCalledWith('pgp-key');
  });

  it('stores every ticked one in setup order', () => {
    const api = setup();
    const host = show(<Login />, api);
    click(box(host, 'totp'));
    click(box(host, 'security-key'));
    click(byPart(host, 'method-continue'));
    expect(api.update).toHaveBeenCalledWith({ methods: ['pgp', 'security-key', 'passkey', 'totp'], done: [], method: 'pgp' });
    expect(api.go).toHaveBeenCalledWith('pgp-key');
  });

  it('after one is set up, the next ticked one comes; the recovery code comes after all of them', () => {
    expect(SIGNUP_ORDER).toEqual(['pgp', 'security-key', 'passkey', 'totp']);
    const s = { ...INITIAL, methods: ['pgp', 'security-key', 'totp'] as SetupState['methods'] };
    expect(nextStep({ ...s, done: [] })).toBe('pgp-key');
    expect(nextStep({ ...s, done: ['pgp'] })).toBe('security-key');
    expect(nextStep({ ...s, done: ['pgp', 'security-key'] })).toBe('authenticator');
    expect(nextStep({ ...s, done: ['pgp', 'security-key', 'totp'] })).toBe('backup');
    expect(nextStep({ ...INITIAL, methods: ['passkey'], done: ['passkey'] })).toBe('backup');
  });
});

describe('/setup/backup: 16 words, written down, then two "Which is word #N?" questions (owner, 2 Dec 2026)', () => {
  async function shown(api = setup({ registered: true })) {
    const host = show(<Backup />, api);
    expect(byPart(host, 'backup-skip')).toBeNull();
    click(byPart(host, 'recovery-understood'));
    click(byPart(host, 'recovery-make'));
    await flush();
    return { host, api };
  }

  it('speaks of one recovery code, never codes', async () => {
    const host = show(<Backup />, setup({ registered: true }));
    expect(host.textContent).toContain('recovery code');
    expect(host.textContent).not.toMatch(/recovery codes/i);
    click(byPart(host, 'recovery-understood'));
    click(byPart(host, 'recovery-make'));
    await flush();
    expect(host.textContent).not.toMatch(/recovery codes|these now|each works/i);
  });

  it('the warning says it is not a wallet seed (owner, 2 Dec 2026)', () => {
    const host = show(<Backup />, setup({ registered: true }));
    expect(byPart(host, 'backup-warning')!.textContent).toContain('This is not a wallet seed. Never type it into a wallet.');
  });

  it('the words screen numbers the 16 words 1 to 16, with "I\'ve written it down" and Next, which waits for the tick', async () => {
    const { host } = await shown();
    expect(listedWords(host)).toEqual(CODE.split(' '));
    expect([...host.querySelectorAll('[data-part="recovery-code"] li')].map((li) => li.getAttribute('data-n'))).toEqual(
      Array.from({ length: 16 }, (_, i) => String(i + 1)),
    );
    expect(host.querySelector('[data-part="recovery-code"]')!.tagName).toBe('OL');
    expect(byPart(host, 'recovery-quiz')).toBeNull();
    expect(disabled(byPart(host, 'recovery-next'))).toBe(true);
    click(byPart(host, 'recovery-written'));
    expect(disabled(byPart(host, 'recovery-next'))).toBe(false);
  });

  it('two questions with four different words each, never the list; both right is "You passed", then Continue goes on', async () => {
    const { host, api } = await shown();
    click(byPart(host, 'recovery-written'));
    click(byPart(host, 'recovery-next'));
    const words = CODE.split(' ');
    const first = question(host);
    expect(first.round).toBe(1);
    expect(first.n).toBeGreaterThanOrEqual(1);
    expect(first.n).toBeLessThanOrEqual(16);
    expect(new Set(first.choices).size).toBe(6);
    expect(first.choices).toContain(words[first.n - 1]);
    expect(byPart(host, 'quiz-question')!.textContent).toBe(`What is the ${ordinal(first.n)} word of your recovery code?`);
    expect(byPart(host, 'quiz-progress')!.textContent).toBe('Question 1 of 2');
    // The words are never on a quiz screen, and neither is the page's warning.
    expect(byPart(host, 'recovery-code')).toBeNull();
    expect(byPart(host, 'backup-warning')).toBeNull();
    answer(host, CODE);
    const second = question(host);
    expect(second.round).toBe(2);
    expect(second.n).not.toBe(first.n);
    expect(byPart(host, 'quiz-progress')!.textContent).toBe('Question 2 of 2');
    expect(api.update).not.toHaveBeenCalledWith({ backup: 'recovery-codes' });
    answer(host, CODE);
    expect(byPart(host, 'quiz-passed')!.textContent).toContain('You passed');
    expect(api.update).not.toHaveBeenCalledWith({ backup: 'recovery-codes' });
    click(byPart(host, 'recovery-continue'));
    expect(api.update).toHaveBeenCalledWith({ backup: 'recovery-codes' });
    // Nothing is sent for the check: one call made the code, none checked it.
    expect(made).toBe(1);
  });

  it('a wrong word on either question goes back to the words with a plain message; Next asks again from question 1', async () => {
    for (const at of [1, 2]) {
      const { host, api } = await shown();
      click(byPart(host, 'recovery-written'));
      click(byPart(host, 'recovery-next'));
      if (at === 2) answer(host, CODE);
      const n = answer(host, CODE, { wrong: true });
      expect(byPart(host, 'recovery-quiz')).toBeNull();
      expect(byPart(host, 'quiz-wrong')!.textContent).toBe(
        `That was not the ${ordinal(n)} word. Check your words against what you wrote down, then answer two new questions.`,
      );
      expect(listedWords(host)).toEqual(CODE.split(' '));
      click(byPart(host, 'recovery-next'));
      expect(question(host).round).toBe(1);
      expect(byPart(host, 'quiz-wrong')).toBeNull();
      answer(host, CODE);
      answer(host, CODE);
      click(byPart(host, 'recovery-continue'));
      expect(api.update).toHaveBeenCalledWith({ backup: 'recovery-codes' });
      host.remove();
    }
    expect(made).toBe(2);
  });

  it('the code is kept in the flow\'s memory, so the step shown again shows the same words without making a new one', async () => {
    const api = setup({ registered: true });
    const { host } = await shown(api);
    expect(api.update).toHaveBeenCalledWith({ recoveryCode: CODE });
    host.remove();
    const again = show(<Backup />, setup({ registered: true, recoveryCode: CODE }));
    expect(byPart(again, 'recovery-make')).toBeNull();
    expect(listedWords(again)).toEqual(CODE.split(' '));
    expect(made).toBe(1);
  });
});

describe('lead calls, 12 Nov 2026', () => {
  it('no "Add another backup" step: the recovery code goes straight on to the wallet', async () => {
    const api = setup({ registered: true });
    const host = show(<Backup />, api);
    click(byPart(host, 'recovery-understood'));
    click(byPart(host, 'recovery-make'));
    await flush();
    passQuiz(host, CODE);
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

// Owner, 26 Nov 2026 (no passwords): the authenticator app counts as one of the two kinds, so its
// step can be left for later only when the other ticked methods are two kinds already.
describe('/setup/authenticator: one of the two kinds (owner, 26 Nov 2026)', () => {
  it('with one key besides it, the authenticator app cannot be left for later', async () => {
    const host = show(<AuthenticatorStep />, setup({ registered: true, methods: ['pgp', 'totp'], done: ['pgp'] }));
    await flush();
    expect(byPart(host, 'totp-start')).not.toBeNull();
    expect(byPart(host, 'method-later')).toBeNull();
  });

  it('with two other kinds, it can be left for later, and later drops it from the methods', async () => {
    const api = setup({ registered: true, methods: ['pgp', 'passkey', 'totp'], done: ['pgp', 'passkey'] });
    const host = show(<AuthenticatorStep />, api);
    await flush();
    click(byPart(host, 'method-later'));
    expect(api.update).toHaveBeenCalledWith({ methods: ['pgp', 'passkey'], done: ['pgp', 'passkey', 'totp'] });
    expect(api.go).toHaveBeenCalledWith('backup', { replace: true });
  });

  it('says it logs in with the username but never confirms (owner 27 Nov 2026), and nothing about a password', async () => {
    const host = show(<AuthenticatorStep />, setup({ methods: ['pgp', 'totp'], done: ['pgp'] }));
    await flush();
    const lead = host.querySelector('h1')!.parentElement!.textContent!;
    expect(lead).toContain("With your username it logs you in, but it can't confirm changes.");
    expect(lead).not.toMatch(/password/i);
  });
});

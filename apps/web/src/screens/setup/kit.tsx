/**
 * Shared parts of the Getting started screens (Task 28): the flow's in-memory state and its
 * context, the step paths, and the frame every setup board shares.
 */
import { createContext, useContext, type KeyboardEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { WalletApp } from '@x2f/auth-client';
import { Icon } from '../../ui/icons.js';
import type { RegisterPgpStart, SetupError, TermsAcceptance } from './register.js';
import './setup.css';

/**
 * The ways to log in that sign-up offers. Owner Jess, 28 Nov 2026 (her notes on /setup/login and
 * /setup/welcome): passwords are no longer an option, and a trader selects at least two login
 * methods. The authenticator app went with them: it is only ever a password's second step
 * (`@x2f/accounts` METHOD_PARTNERS, owner 16 Nov 2026), so with no password it cannot be set up.
 */
export type LoginMethod = 'pgp' | 'passkey' | 'security-key';
/** What can be ticked on the login step: the login methods themselves. */
export type SignupMethod = LoginMethod;
/**
 * The order the ticked methods are set up in, one after another (owner, 12 Nov 2026: "it will take
 * them to the next one of their selected security options"). PGP first, so the account is made with
 * it when ticked; a PGP key is added only as the account is made.
 */
export const SIGNUP_ORDER: readonly SignupMethod[] = ['pgp', 'security-key', 'passkey'];
/** Owner Jess, 28 Nov 2026: setup does not finish until this many login methods are set up. */
export const MIN_LOGIN_METHODS = 2;
/**
 * The methods a later step can add once the account exists (a PGP key is added only with the
 * account itself), in the order offered when one more is still owed.
 */
export const LATER_METHODS: readonly KeyKind[] = ['security-key', 'passkey'];
/** The two kinds of WebAuthn key. */
export type KeyKind = 'security-key' | 'passkey';
/** Which kinds of key this device can make (deviceKeys.ts); PGP needs nothing from the device. */
export type DeviceKeys = Readonly<Record<KeyKind, boolean>>;
/** No authenticator app: it is no backup login (design build gaps Job 1). */
export type BackupChoice = 'security-key' | 'pgp' | 'recovery-codes';
export type Step =
  | ''
  | 'name'
  | 'display-name'
  | 'login'
  | 'pgp-key'
  | 'pgp-code'
  | 'security-key'
  | 'passkey'
  | 'backup'
  | 'wallet'
  | 'welcome';

export interface SetupState {
  /**
   * The Terms version accepted on the first screen; sent as `acceptedTerms` with the register call
   * (no signature since owner demo note #187, 25 Nov 2026).
   */
  terms: TermsAcceptance | null;
  displayName: string;
  loginName: string;
  /** The method the account was made with (the first ticked one in SIGNUP_ORDER). */
  method: LoginMethod;
  /** Every method ticked on the login step, in SIGNUP_ORDER. */
  methods: SignupMethod[];
  /** The ticked methods set up so far (each kind once). */
  done: SignupMethod[];
  /**
   * Reviewer, 28 Nov 2026: the login methods are counted as credentials, not kinds. A second
   * security key, or a second passkey (another device), set up in this flow after one of its kind
   * is `done`, counts here.
   */
  extra: number;
  /**
   * One more key of a kind already `done` is still to be added ("Add another security key"), or
   * null: the way forward when the device cannot make the other kind.
   */
  again: KeyKind | null;
  publicKey: string;
  challenge: RegisterPgpStart | null;
  registered: boolean;
  backup: BackupChoice | null;
  /**
   * The recovery code made on the backup step, kept in this flow's memory only (never the URL,
   * storage or logs) so the step shows the same code again (owner, 12 Nov 2026: "If they hit back
   * their code will be the same"). The server keeps only its hash.
   */
  recoveryCode: string | null;
  wallet: { app: WalletApp; addressEnd: string } | null;
  /**
   * Owner 25 Nov security-key report: the passkey or security key the account was just made with,
   * while its "saved" screen asks for its name (memory only; a reload skips naming and the key keeps
   * the server's default name).
   */
  keySaved: { kind: 'security-key' | 'passkey'; credentialId: string } | null;
}

export const INITIAL: SetupState = {
  terms: null,
  displayName: '',
  loginName: '',
  method: 'pgp',
  methods: ['pgp'],
  done: [],
  extra: 0,
  again: null,
  publicKey: '',
  challenge: null,
  registered: false,
  backup: null,
  recoveryCode: null,
  wallet: null,
  keySaved: null,
};

/** The step that sets up `m`. */
export function stepOf(m: SignupMethod): Step {
  if (m === 'pgp') return 'pgp-key';
  return m;
}

/** The flow's counts: the kinds set up, the extra keys of a kind already set up, and what is still owed. */
type Counted = Pick<SetupState, 'done'> & Partial<Pick<SetupState, 'extra' | 'again'>>;
type Planned = Pick<SetupState, 'methods'> & Counted;

/** The login methods set up in this flow, counted as credentials (a second security key counts). */
export function methodCount(state: Counted): number {
  return new Set(state.done).size + (state.extra ?? 0);
}

/** True while fewer than MIN_LOGIN_METHODS login methods are set up (owner Jess, 28 Nov 2026). */
export function needsMoreMethods(state: Counted): boolean {
  return methodCount(state) < MIN_LOGIN_METHODS;
}

/**
 * The step after the ones done: the next ticked method not set up yet; once every ticked one is
 * done but fewer than MIN_LOGIN_METHODS are (a flow saved before the rule, or a key left for later),
 * the key asked for again ("Add another security key"), else the first later method not set up yet;
 * else the recovery code.
 */
export function nextStep(state: Planned): Step {
  const next = SIGNUP_ORDER.find((m) => state.methods.includes(m) && !state.done.includes(m));
  if (next !== undefined) return stepOf(next);
  if (needsMoreMethods(state)) {
    if (state.again != null) return stepOf(state.again);
    const owed = LATER_METHODS.find((m) => !state.done.includes(m));
    if (owed !== undefined) return stepOf(owed);
  }
  return 'backup';
}

/** Whether `m` is still to be set up: ticked and not done, or asked for again. */
function pending(state: Planned, m: SignupMethod): boolean {
  return state.again === m || (state.methods.includes(m) && !state.done.includes(m));
}

/**
 * The login methods this flow will have once everything still to come is set up: those set up, plus
 * the ticked ones not done yet, plus a key asked for again.
 */
function planned(state: Planned): number {
  return methodCount(state) + state.methods.filter((m) => !state.done.includes(m)).length + (state.again != null ? 1 : 0);
}

/**
 * Whether "Set up later" may leave `m` for Settings: only when the methods set up and the others
 * still to come make MIN_LOGIN_METHODS without it (owner Jess, 28 Nov 2026).
 */
export function canLeaveForLater(state: Planned, m: SignupMethod): boolean {
  return planned(state) - (pending(state, m) ? 1 : 0) >= MIN_LOGIN_METHODS;
}

/**
 * Marks `m` set up and goes on to the next ticked method or the recovery code, with `replace`
 * (Back never offers a step that is done). The key asked for again (`again`) counts as one more (`extra`).
 */
export function finishMethod(api: Pick<SetupApi, 'state' | 'update' | 'go'>, m: SignupMethod, patch: Partial<SetupState> = {}): void {
  const s = api.state;
  const again = s.again === m ? null : (s.again ?? null);
  // Only a key asked for again is one more: a step that marks its method done before Continue
  // (the PGP code) must not count it twice.
  const twice = s.again === m && s.done.includes(m);
  const done = s.done.includes(m) ? s.done : [...s.done, m];
  const extra = (s.extra ?? 0) + (twice ? 1 : 0);
  api.update({ ...patch, done, extra, again });
  api.go(nextStep({ methods: s.methods, done, extra, again }), { replace: true });
}

/**
 * Takes `m` off the methods still to set up (Settings can add it later) and goes on, with `replace`.
 * The steps offer it only while `canLeaveForLater`.
 */
export function leaveForLater(api: Pick<SetupApi, 'state' | 'update' | 'go'>, m: SignupMethod): void {
  const s = api.state;
  const methods = s.methods.filter((x) => x !== m || s.done.includes(x));
  const again = s.again === m ? null : (s.again ?? null);
  api.update({ methods, again });
  api.go(nextStep({ methods, done: s.done, extra: s.extra, again }), { replace: true });
}

/** Another way forward from a key step: the other kind of key, or one more of a kind already set up. */
export interface Alternative {
  kind: KeyKind;
  /** True: one more key of a kind already set up ("Add another security key"). */
  another: boolean;
}

/**
 * Reviewer, 28 Nov 2026 (no dead end once the account exists): the other ways forward from the
 * step for `m`, each a kind of key this device can make (`device`; null while unknown counts as
 * able): the other kind not set up yet (unless it is still to come anyway), or one more of a kind
 * already set up.
 */
export function alternatives(state: Planned, m: KeyKind, device: DeviceKeys | null): Alternative[] {
  return LATER_METHODS.filter((k) => k !== m && (device === null || device[k]) && !(pending(state, k) && !state.done.includes(k))).map((k) => ({
    kind: k,
    another: state.done.includes(k),
  }));
}

/**
 * Takes `alt` instead of `m`, still to set up, and goes on, with `replace`: the other kind is ticked
 * in `m`'s place, or one more key of a kind already set up is asked for (`again`).
 */
export function takeAlternative(api: Pick<SetupApi, 'state' | 'update' | 'go'>, m: KeyKind, alt: Alternative): void {
  const s = api.state;
  const kept = s.methods.filter((x) => x !== m || s.done.includes(x));
  const methods = alt.another ? kept : SIGNUP_ORDER.filter((x) => x === alt.kind || kept.includes(x));
  const again = alt.another ? alt.kind : s.again === m ? null : (s.again ?? null);
  api.update({ methods, again });
  api.go(nextStep({ methods, done: s.done, extra: s.extra, again }), { replace: true });
}

export interface SetupApi {
  state: SetupState;
  update: (patch: Partial<SetupState>) => void;
  returnTo: string;
  /** Goes to a step, keeping `returnTo`; `replace` for the step after a sign-up (Back never returns to it). */
  go: (step: Step, o?: { replace?: boolean }) => void;
  path: (step: Step) => string;
}

export const SetupContext = createContext<SetupApi | null>(null);

export function useSetup(): SetupApi {
  const api = useContext(SetupContext);
  if (api === null) throw new Error('useSetup outside SetupFlow');
  return api;
}

/** `/setup/<step>?returnTo=…`; `returnTo` has already been through safeReturnTo. */
export function stepPath(step: Step, returnTo: string): string {
  return `/setup${step === '' ? '' : `/${step}`}?returnTo=${encodeURIComponent(returnTo)}`;
}

/**
 * The frame every setup board shares: the back arrow, "Set up your account", "Step N of 5", the
 * five-part progress bar and "Takes about 2 minutes.", then the screen, then its buttons at the
 * bottom. `fit` keeps the whole frame in the viewport (the middle scrolls; the Terms have no box of their own since owner demo note #187).
 * `footerInline` (owner demo note #199, the display-name step only for now) puts the buttons in the
 * flow, right under the screen's last part, instead of in the bar pinned to the bottom.
 */
export function SetupFrame({
  screen,
  step,
  back,
  title = 'Set up your account',
  fit = false,
  footerInline = false,
  footer,
  children,
}: {
  screen: string;
  step?: 1 | 2 | 3 | 4 | 5;
  back?: string;
  title?: string;
  fit?: boolean;
  footerInline?: boolean;
  footer: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className={fit ? 'x2f-start x2f-start--fit' : 'x2f-start'} data-screen={screen}>
      <header className="x2f-start__head">
        <div className="x2f-start__bar">
          {back !== undefined ? (
            <Link className="x2f-icon-button x2f-start__back" to={back} aria-label="Back">
              <Icon name="chevron-left" />
            </Link>
          ) : (
            <span className="x2f-start__nobar" aria-hidden="true" />
          )}
          <span className="x2f-start__title">{title}</span>
          {step !== undefined ? <span className="x2f-start__step">Step {step} of 5</span> : null}
        </div>
        {step !== undefined ? (
          <>
            <div className="x2f-start__progress" role="progressbar" aria-label="Setup progress" aria-valuemin={1} aria-valuemax={5} aria-valuenow={step}>
              {[1, 2, 3, 4, 5].map((i) => (
                <span key={i} className="x2f-start__seg" data-on={i <= step ? 'true' : 'false'} />
              ))}
            </div>
            <span className="x2f-start__time">Takes about 2 minutes.</span>
          </>
        ) : null}
      </header>
      <main className="x2f-start__main">
        {children}
        {footerInline ? <footer className="x2f-start__foot x2f-start__foot--inline">{footer}</footer> : null}
      </main>
      {footerInline ? null : <footer className="x2f-start__foot">{footer}</footer>}
    </div>
  );
}

/** The screen's heading and the sentence under it. */
export function SetupIntro({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <section className="x2f-start__intro">
      <h1 className="x2f-start__h1">{title}</h1>
      {children !== undefined ? <p className="x2f-start__lead">{children}</p> : null}
    </section>
  );
}

/**
 * A refused register call. A name problem links back to the screen of the name to change (review
 * F8: a display-name refusal to the display-name screen, any other to the username; what they typed is kept);
 * a key already on another account links back to the key screen and to Log in (review I1); a
 * refused key (key-unavailable) links back to the key screen only.
 */
export function RegisterError({ error }: { error: SetupError | null }) {
  const { path, returnTo } = useSetup();
  if (error === null) return null;
  return (
    <p className="x2f-error" role="alert" data-part="register-error">
      {error.text}
      {error.names ? (
        <>
          {' '}
          <Link className="x2f-link" to={path(error.names)} data-part="change-names">
            Change your names
          </Link>
        </>
      ) : null}
      {error.keyRefused ? (
        <>
          {' '}
          <Link className="x2f-link" to={path('pgp-key')} replace data-part="other-key">
            Use a different key
          </Link>
        </>
      ) : null}
      {error.keyInUse ? (
        <>
          {' '}
          <Link className="x2f-link" to={path('pgp-key')} replace data-part="other-key">
            Use a different key
          </Link>{' '}
          <Link className="x2f-link" to={`/login?returnTo=${encodeURIComponent(returnTo)}`} data-part="key-login">
            Log in
          </Link>
        </>
      ) : null}
    </p>
  );
}

/**
 * The props of option `i` in a group of `role="radio"` buttons (review M8, the ARIA radio pattern):
 * only the picked option is a tab stop, and the arrow keys move the pick and the focus, wrapping.
 */
export function radioProps<T>(ids: readonly T[], value: T, set: (v: T) => void, i: number) {
  const id = ids[i]!;
  return {
    role: 'radio' as const,
    'aria-checked': id === value,
    tabIndex: id === value ? 0 : -1,
    onClick: () => set(id),
    onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
      const d = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0;
      if (d === 0) return;
      e.preventDefault();
      const n = (i + d + ids.length) % ids.length;
      set(ids[n]!);
      const group = e.currentTarget.closest('[role="radiogroup"]');
      group?.querySelectorAll<HTMLElement>('[role="radio"]')[n]?.focus();
    },
  };
}

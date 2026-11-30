/**
 * Login methods (Task 30): the list, adding one, and removing one. Adding a method needs
 * confirm-it's-you outside the sign-up window, so every add goes through `withConfirm` and the
 * shared `ConfirmSheet` (passed in as `prove`). The server refuses removing the last way to log in
 * with `last-login-method`; the screen shows that plainly rather than letting someone lock
 * themselves out. TOTP enrolment and recovery codes are their own screens.
 *
 * Owner, 16 Nov 2026: the authenticator app goes only with a password (`@x2f/accounts`
 * METHOD_PARTNERS), so it is offered only on an account with a password, and the password is not
 * removed while it is on (the API refuses both: 409 `totp-needs-password`, `password-has-totp`).
 *
 * Owner Jess, 28 Nov 2026: passwords are no longer an option, so this screen never offers to set a
 * first one. An account that already has a password keeps it and can still change it ("Change your
 * password", with S-110's recovery code); whether those accounts move off passwords is open.
 *
 * Owner Jess, 28 Nov 2026 (at least two login methods, counted as keys): an account holding two or
 * more keeps two. Remove is off on a row whose removal would leave fewer, with one line saying why;
 * the server decides (409 `methods-minimum`, shown in CantDoThat). An account holding fewer (made
 * before the rule) keeps the checks above.
 *
 * Owner Jess, 28 Nov 2026 ("there has to be a way to replace them"): a row whose Remove is off for
 * that rule offers Replace. It runs the usual add (any kind; the same kind as the old one first),
 * through the confirm sheet, then removes the old one at once. A confirm token is single-use and
 * bound to one action, so the removal asks to confirm again; any login method left does, the new
 * one included, never only the one being replaced. One result says what happened; when the add
 * worked and the removal did not, both stay and the result says so.
 *
 * Owner Jess, 30 Nov 2026 ("when there is only two ... replace appears. If they have 3 or more then
 * they can choose to remove or replace"): with exactly two login methods a row shows Replace and no
 * Remove; with three or more every login-method row shows both, and the trader chooses. A row that
 * cannot be replaced (a password beside the authenticator app) keeps its Remove as before.
 */
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import {
  AuthApiError,
  addWebAuthnKeyWithId,
  checkPassword,
  defaultKeyName,
  normalizeLoginCode,
  isStaged,
  partnerMissing,
  partnerNeededBy,
  passwordAlone,
  withConfirm,
  type ConfirmAction,
  type Staged,
  type MethodEntry,
  type MethodType,
  type WebAuthnKind,
} from '@x2f/auth-client';
import { Button } from '../../ui/Button.js';
import { KeySaved } from '../auth/KeySaved.js';
import { Notice, type NoticeTone } from '../../ui/Notice.js';
import { CantDoThat } from '../../ui/CantDoThat.js';
import {
  CANT_DO_TITLE, LAST_METHOD_CODE, LAST_METHOD_MESSAGE, METHODS_MINIMUM_CODE, METHODS_MINIMUM_MESSAGE, METHODS_MINIMUM_NOTE, PASSWORD_ALONE_CODE, PASSWORD_ALONE_MESSAGE, PASSWORD_HAS_TOTP_CODE, PASSWORD_HAS_TOTP_MESSAGE, RECOVERY_SESSION_CODE,
} from '../../ui/cantDoCodes.js';
import { isConfirmAbort, usePrimaryVariant } from '../auth/ConfirmSheet.js';
import { authApi } from '../auth/authApi.js';
import { keyErrorText } from '../auth/keyErrors.js';
import { refusalText } from '../auth/refusals.js';
import { StagedNote, notifyHoldChanged, reportChangesCap } from './HoldChanges.js';
import { CHANGES_PATH, HOLD_COPY } from './holdCopy.js';
import { BURNED_CODE_COPY as BURNED } from './holdCopy.js';
import { RecoveryCodes } from './RecoveryCodes.js';
import { Totp } from './Totp.js';
import { PasswordInput } from '../../ui/PasswordInput.js';
import { MessageBox } from '../../ui/MessageBox.js';
import { hasPasswordSpace, spaceProblem } from '../setup/names.js';
import { KeyEmailNote, useKeyCheck } from '../setup/PgpKey.js';
import { RetryLine } from '../../ui/RetryButton.js';
import { MIN_LOGIN_METHODS } from '../setup/kit.js';

const METHODS_LOAD_FAILED = 'Could not load your login methods.';

const LABELS: Record<MethodType, string> = {
  pgp: 'PGP key',
  passkey: 'Passkey',
  'security-key': 'Security key',
  password: 'Password',
  totp: 'Authenticator app',
  // COPY-UNSIGNED (singular: owner demo note #28, 12 Nov 2026)
  'recovery-codes': 'Recovery code',
};


/** The methods that log in on their own; an authenticator app and recovery codes only back them up. */
const LOGIN_METHODS: readonly MethodType[] = ['pgp', 'passkey', 'security-key', 'password'];

/**
 * True when `m` is the account's only way to log in, so removing it is refused at once, before any
 * confirm round-trip. The server still decides every other case (staff minimums, for one).
 */
export function isOnlyLogin(m: MethodEntry, all: readonly MethodEntry[]): boolean {
  return LOGIN_METHODS.includes(m.type) && all.filter((x) => LOGIN_METHODS.includes(x.type)).length === 1;
}

/**
 * True when removing `m` would leave a password with neither the authenticator app nor a PGP key,
 * passkey or security key (owner, 16 Nov 2026). The server decides the rest.
 */
export function leavesPasswordAlone(m: MethodEntry, all: readonly MethodEntry[]): boolean {
  const i = all.indexOf(m);
  return passwordAlone(all.filter((_, j) => j !== i).map((x) => x.type));
}

/**
 * Whether `m` counts as a login method, as the API's `loginMethodCount` counts them: each passkey and
 * security key, each PGP key usable now, the password and the authenticator app. Recovery codes are
 * a backup. A PGP entry without `usable` (an older API build) counts.
 */
function countsAsMethod(m: MethodEntry): boolean {
  if (m.type === 'recovery-codes') return false;
  return m.type !== 'pgp' || m.usable !== false;
}

/**
 * True when removing `m` would take an account holding MIN_LOGIN_METHODS or more login methods
 * below that (owner Jess, 28 Nov 2026), so it shows Replace in place of Remove (Remove off where it cannot be replaced). An account below keeps its
 * other checks.
 */
export function belowMinimum(m: MethodEntry, all: readonly MethodEntry[]): boolean {
  const n = all.filter(countsAsMethod).length;
  return countsAsMethod(m) && n >= MIN_LOGIN_METHODS && n - 1 < MIN_LOGIN_METHODS;
}

type Adding = 'none' | 'password' | 'pgp' | 'totp' | 'recovery-codes';

/** The kinds a method can be replaced with: those whose add makes a new login method here. */
export type ReplaceKind = 'passkey' | 'security-key' | 'pgp' | 'totp';

/** How a method is named in Replace's words: its row label, a PGP key's fingerprint end after "PGP key". */
export function methodName(m: MethodEntry): string {
  if (m.type === 'pgp' && m.label !== '') return `${LABELS.pgp} ${m.label}`;
  return m.label || LABELS[m.type];
}

// COPY-UNSIGNED (owner Jess, 28 Nov 2026, "there has to be a way to replace them"): every string below.
export const REPLACE_COPY = {
  button: 'Replace',
  title: (old: string) => `Replace ${old}`,
  how: (old: string) => `Add the new login method first. Then confirm it's you once more and ${old} is removed. Any of your login methods confirms, the new one too.`,
  with: { passkey: 'With a passkey', 'security-key': 'With a security key', pgp: 'With a PGP key', totp: 'With an authenticator app' } satisfies Record<ReplaceKind, string>,
  cancel: 'Cancel',
  /** In a backup (recovery-code) login, which adds without a confirm but removes nothing (403 `recovery-session`). */
  howBackup: (old: string) => `You're logged in with a recovery code: add the new login method now. ${old} stays until you log in with the new one; then remove ${old} here.`,
  replaced: (old: string, now: string) => `Replaced ${old} with ${now}.`,
  keptBoth: (old: string, now: string) => `${now} was added, but ${old} was not removed. Both are on your account now. Remove ${old} below when you are ready.`,
  /** In place of "Add an authenticator app" in a backup (recovery-code) login. COPY-UNSIGNED */
  totpBackup: 'An authenticator app is added after a login with your password, not with a recovery code.',
  /** The add worked in a backup (recovery-code) login: the old one stays until a full login. */
  addedBackup: (old: string, now: string) => `${now} was added. ${old} stays for now: log in with ${now}, then remove ${old} here.`,
  /** The add was staged (hold model v3): nothing removes the old one later by itself. */
  staged: (old: string) => `Your new login method is saved as a draft with your other changes. ${old} stays: remove it here once the new one is active.`,
  /** The add worked but the removal was staged (hold model v3). */
  removeStaged: (old: string, now: string) => `${now} was added. Removing ${old} is saved as a draft with your other changes.`,
} as const;

/**
 * The kinds offered to replace `old` with, the same kind first: a passkey, a security key and a PGP
 * key always; the authenticator app while the account has a password and no app yet.
 * A backup (recovery-code) login never gets the app: its enrolment refuses that session (403
 * `recovery-session`, apps/api/src/auth/totp.ts).
 */
export function replaceKinds(old: MethodEntry, all: readonly MethodEntry[], backupLogin = false): ReplaceKind[] {
  const types = all.map((x) => x.type);
  const kinds: ReplaceKind[] = ['passkey', 'security-key', 'pgp'];
  // Never for the password: with the app on, the password stays (409 `password-has-totp`).
  if (!backupLogin && old.type !== 'password' && !types.includes('totp') && partnerMissing('totp', types) === null) kinds.push('totp');
  const same = kinds.indexOf(old.type as ReplaceKind);
  return same > 0 ? [kinds[same]!, ...kinds.filter((_, i) => i !== same)] : kinds;
}

/**
 * Whether a row offers Replace (owner Jess, 30 Nov 2026): every login method of an account holding
 * MIN_LOGIN_METHODS or more (two: Replace instead of Remove; three or more: beside Remove), but a
 * password beside the authenticator app, which stays while the app is on (409 `password-has-totp`).
 * Recovery codes and a PGP key not usable now are no login method, so they get Remove only; an
 * account below the rule (made before it) keeps its old checks.
 */
export function replaceable(m: MethodEntry, all: readonly MethodEntry[]): boolean {
  return countsAsMethod(m) && all.filter(countsAsMethod).length >= MIN_LOGIN_METHODS && partnerNeededBy(m.type, all.map((x) => x.type)) === null;
}

/** The entry of `kind` in `after` that was not in `before`: the method a replace just added. */
export function addedEntry(before: readonly MethodEntry[], after: readonly MethodEntry[], kind: MethodType): MethodEntry | undefined {
  return after.find((m) => m.type === kind && !before.some((b) => b.type === m.type && b.id === m.id));
}

/** A replace under way: the method being replaced and the list when it started. */
type Replacing = { old: MethodEntry; before: MethodEntry[] };

/** Replace's one result; `staged` adds the link to the account's changes. */
type ReplaceResult = { tone: NoticeTone; text: string; staged?: boolean };

/**
 * `backupLogin`: this session is a backup (recovery-code) login, `me.level === 'recovery'`. It adds
 * a method without a confirm, but the API refuses it every removal (403 `recovery-session`), so
 * Replace there adds only and says the old one goes after a full login.
 */
export function Methods({ prove, backupLogin = false }: { prove: (action: ConfirmAction) => Promise<string>; backupLogin?: boolean }) {
  const [methods, setMethods] = useState<MethodEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 409 `last-login-method` (or the same check here first): CantDoThat until closed (Plan 5 Task 21).
  const [lastMethod, setLastMethod] = useState(false);
  // 409 `password-has-totp` (or the same check here first): the password stays while TOTP is on.
  const [keepsPassword, setKeepsPassword] = useState(false);
  // 409 `password-alone` (or the same check here first): a password does not stand alone.
  const [leavesAlone, setLeavesAlone] = useState(false);
  // 409 `methods-minimum`: the server counted fewer than this list (Remove is off where it can tell).
  const [keepsTwo, setKeepsTwo] = useState(false);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState<Adding>('none');
  // Replace: the method being replaced (its chooser shows until a kind is picked), and the one result.
  const [replacing, setReplacing] = useState<Replacing | null>(null);
  const [replaceResult, setReplaceResult] = useState<ReplaceResult | null>(null);
  // Hold model v3: a change made from a username-and-password login is staged as a draft (202).
  // The count makes each new draft announce itself again.
  const [staged, setStaged] = useState(0);
  const noteStaged = useCallback((h: Staged | undefined) => {
    if (h !== undefined) setStaged((n) => n + 1);
  }, []);
  const done = (h?: Staged) => {
    noteStaged(h);
    void refresh().finally(() => setAdding('none'));
  };

  const refresh = useCallback(async () => {
    setMethods(await authApi.listMethods());
  }, []);

  useEffect(() => {
    void refresh().catch(() => setError(METHODS_LOAD_FAILED));
  }, [refresh]);

  /**
   * The passkey or security key just added here: acknowledged and named (owner 25 Nov
   * security-key report), a security key then offered for a test (owner demo note #94); null otherwise.
   */
  const [justAdded, setJustAdded] = useState<{ kind: WebAuthnKind; credentialId: string; defaultName: string } | null>(null);

  /**
   * The second half of Replace, once the new method is added: removes `r.old` at once (confirming
   * again: a token is good for one action only) and shows one result. When the add was staged
   * (hold model v3) the new method is not there yet, so the old one stays. When the removal fails
   * or the confirm is closed, both stay and the result says so; the new method is never undone.
   */
  const finishReplace = async (r: Replacing, kind: ReplaceKind, h: Staged | undefined) => {
    setBusy(true);
    setReplacing(null);
    const oldName = methodName(r.old);
    try {
      if (h !== undefined && isStaged(h)) {
        // One message, not StagedNote beside it: this one links to the changes too.
        notifyHoldChanged();
        setReplaceResult({ tone: 'info', text: REPLACE_COPY.staged(oldName), staged: true });
        return;
      }
      let after: MethodEntry[] | null = null;
      try {
        after = await authApi.listMethods();
        setMethods(after);
      } catch {
        // The list stays as it was; the result then names the new method by its kind.
      }
      const added = after !== null ? addedEntry(r.before, after, kind) : undefined;
      const newName = added !== undefined ? methodName(added) : LABELS[kind];
      if (backupLogin) {
        // A backup login removes nothing (403 `recovery-session`): no removal is tried.
        setReplaceResult({ tone: 'info', text: REPLACE_COPY.addedBackup(oldName, newName) });
        return;
      }
      try {
        const removed = await withConfirm(
          { kind: 'remove-method', method: r.old.type, id: r.old.id },
          (t) => authApi.removeMethod(r.old.type, r.old.id, t !== undefined ? { confirmToken: t } : {}),
          prove,
        );
        if (removed !== undefined && isStaged(removed)) {
          notifyHoldChanged();
          setReplaceResult({ tone: 'info', text: REPLACE_COPY.removeStaged(oldName, newName), staged: true });
        } else setReplaceResult({ tone: 'plain', text: REPLACE_COPY.replaced(oldName, newName) });
      } catch (e) {
        if (e instanceof AuthApiError && e.code === RECOVERY_SESSION_CODE) setReplaceResult({ tone: 'info', text: REPLACE_COPY.addedBackup(oldName, newName) });
        else {
          reportChangesCap(e);
          setReplaceResult({ tone: 'caution', text: REPLACE_COPY.keptBoth(oldName, newName) });
        }
      }
    } finally {
      await refresh().catch(() => undefined);
      setBusy(false);
    }
  };

  const startReplace = (m: MethodEntry) => {
    setJustAdded(null);
    setError(null);
    setReplaceResult(null);
    setAdding('none');
    setReplacing({ old: m, before: methods ?? [] });
  };

  const replaceWith = (kind: ReplaceKind) => {
    if (replacing === null) return;
    if (kind === 'passkey' || kind === 'security-key') void addWebAuthn(kind, replacing);
    else setAdding(kind);
  };

  /** What an add form's `onDone` does: finishes the replace under way, if any, else the usual. */
  const doneAdding = (kind: ReplaceKind) => (h?: Staged) => {
    const r = replacing;
    if (r === null) return done(h);
    setAdding('none');
    void finishReplace(r, kind, h);
  };

  const cancelAdding = () => {
    setAdding('none');
    setReplacing(null);
  };

  const addWebAuthn = async (kind: WebAuthnKind, replace: Replacing | null = null) => {
    setBusy(true);
    setError(null);
    setJustAdded(null);
    if (replace === null) {
      setReplacing(null);
      setReplaceResult(null);
    }
    try {
      const { staged: h, credentialId } = await withConfirm(
        { kind: 'add-method', method: kind },
        (t) => addWebAuthnKeyWithId(authApi, kind, t !== undefined ? { confirmToken: t } : {}),
        prove,
      );
      if (replace !== null) {
        // Replace shows one result, so the new key keeps the name the API gave it ("Passkey 2").
        await finishReplace(replace, kind, h);
        return;
      }
      noteStaged(h);
      // A staged key (hold model v3) is not a login method yet (no key row), so only a key added now is named and tested.
      // Security review of wip/lead-seckey-fix: the key is saved even when the list cannot be read
      // now, so it is still acknowledged and named (never added twice); its number is then a guess.
      let count = 1;
      try {
        const list = await authApi.listMethods();
        setMethods(list);
        count = list.filter((m) => m.type === kind).length;
      } catch {
        // The list stays as it was; the name step still shows.
      }
      if (!(h !== undefined && isStaged(h))) setJustAdded({ kind, credentialId, defaultName: defaultKeyName(kind, count) });
    } catch (e) {
      // A failed add of a replace changes nothing: the old method stays and the chooser closes.
      setReplacing(null);
      if (!isConfirmAbort(e) && !reportChangesCap(e)) setError(keyErrorText(e, kind));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (m: MethodEntry) => {
    setJustAdded(null);
    setReplacing(null);
    setReplaceResult(null);
    if (methods !== null && belowMinimum(m, methods)) {
      setKeepsTwo(true);
      return;
    }
    if (methods !== null && isOnlyLogin(m, methods)) {
      setLastMethod(true);
      return;
    }
    if (methods !== null && partnerNeededBy(m.type, methods.map((x) => x.type)) !== null) {
      setKeepsPassword(true);
      return;
    }
    if (methods !== null && leavesPasswordAlone(m, methods)) {
      setLeavesAlone(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      noteStaged(await withConfirm(
        { kind: 'remove-method', method: m.type, id: m.id },
        (t) => authApi.removeMethod(m.type, m.id, t !== undefined ? { confirmToken: t } : {}),
        prove,
      ));
      await refresh();
    } catch (e) {
      if (e instanceof AuthApiError && e.code === LAST_METHOD_CODE) setLastMethod(true);
      else if (e instanceof AuthApiError && e.code === PASSWORD_HAS_TOTP_CODE) setKeepsPassword(true);
      else if (e instanceof AuthApiError && e.code === PASSWORD_ALONE_CODE) setLeavesAlone(true);
      else if (e instanceof AuthApiError && e.code === METHODS_MINIMUM_CODE) setKeepsTwo(true);
      else if (!isConfirmAbort(e) && !reportChangesCap(e)) setError(refusalText(e, 'Could not remove that method. Try again.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="x2f-card" data-part="methods" aria-labelledby="methods-h">
      <h2 className="x2f-card__title" id="methods-h">
        Login methods
      </h2>
      {error !== null ? (
        <p className="x2f-error" role="alert" data-part="methods-error">
          {/* DESIGN: owner 17 Nov black+orange rule: the load error's orange retry (reloads the page). */}
          {error === METHODS_LOAD_FAILED ? <RetryLine text={error} data-part="methods-retry" /> : error}
        </p>
      ) : null}
      {staged > 0 ? <StagedNote key={staged} /> : null}
      {replaceResult !== null ? (
        <Notice tone={replaceResult.tone} data-part="replace-result">
          {replaceResult.text}
          {replaceResult.staged === true ? (
            <>
              {' '}
              <Link className="x2f-link" to={CHANGES_PATH}>
                {HOLD_COPY.stagedLink}
              </Link>
            </>
          ) : null}
        </Notice>
      ) : null}
      {justAdded !== null ? (
        <div data-part="key-just-added">
          <KeySaved
            key={justAdded.credentialId}
            kind={justAdded.kind}
            credentialId={justAdded.credentialId}
            defaultName={justAdded.defaultName}
            continueLabel="Done"
            onNamed={() => void refresh()}
            onContinue={() => setJustAdded(null)}
          />
        </div>
      ) : null}
      {lastMethod ? <CantDoThat title={CANT_DO_TITLE.methods} body={LAST_METHOD_MESSAGE} from={LAST_METHOD_CODE} onClose={() => setLastMethod(false)} /> : null}
      {leavesAlone ? <CantDoThat title={CANT_DO_TITLE.methods} body={PASSWORD_ALONE_MESSAGE} from={PASSWORD_ALONE_CODE} onClose={() => setLeavesAlone(false)} /> : null}
      {keepsTwo ? <CantDoThat title={CANT_DO_TITLE.methods} body={METHODS_MINIMUM_MESSAGE} from={METHODS_MINIMUM_CODE} onClose={() => setKeepsTwo(false)} /> : null}
      {keepsPassword ? (
        <CantDoThat title={CANT_DO_TITLE.methods} body={PASSWORD_HAS_TOTP_MESSAGE} from={PASSWORD_HAS_TOTP_CODE} onClose={() => setKeepsPassword(false)} />
      ) : null}

      <ul className="x2f-list" data-part="method-list">
        {(methods ?? []).map((m) => {
          const kept = belowMinimum(m, methods ?? []);
          const canReplace = replaceable(m, methods ?? []);
          return (
            <li className="x2f-list__row" key={`${m.type}:${m.id}`} data-method={m.type}>
              <span className="x2f-list__label">{m.label || LABELS[m.type]}</span>
              <span className="x2f-row x2f-methods__actions">
                {/* Owner Jess, 30 Nov 2026: two login methods, Replace only; three or more, Replace and Remove. DESIGNER-REVIEW: not on the board yet. */}
                {canReplace ? (
                  // While a replace is under way, the other rows' Replace waits (one at a time).
                  <Button
                    variant="secondary"
                    disabled={busy || (replacing !== null && !(replacing.old.type === m.type && replacing.old.id === m.id))}
                    onClick={() => startReplace(m)}
                    data-part="replace"
                    {...(kept ? { 'aria-describedby': 'keeps-two-note' } : {})}
                  >
                    {REPLACE_COPY.button}
                  </Button>
                ) : null}
                {kept && canReplace ? null : (
                  // A row kept for the two-method rule that cannot be replaced keeps its Remove, off.
                  // While a replace is under way, Remove waits too: Cancel in the chooser ends it.
                  <Button
                    variant="danger"
                    disabled={busy || kept || replacing !== null}
                    onClick={() => void remove(m)}
                    data-part="remove"
                    {...(kept ? { 'aria-describedby': 'keeps-two-note' } : {})}
                  >
                    Remove
                  </Button>
                )}
              </span>
            </li>
          );
        })}
      </ul>
      {methods !== null && methods.some((m) => belowMinimum(m, methods)) ? (
        <p className="x2f-note" id="keeps-two-note" data-part="keeps-two">
          {METHODS_MINIMUM_NOTE}
        </p>
      ) : null}

      {replacing !== null && adding === 'none' ? (
        <ReplaceChooser
          old={replacing.old}
          kinds={replaceKinds(replacing.old, methods ?? [], backupLogin)}
          backupLogin={backupLogin}
          busy={busy}
          onPick={replaceWith}
          onCancel={() => setReplacing(null)}
        />
      ) : null}

      <div className="x2f-stack" data-part="add-method">
        <Button variant="secondary" disabled={busy} onClick={() => void addWebAuthn('passkey')} data-add="passkey">
          Add a passkey
        </Button>
        <Button variant="secondary" disabled={busy} onClick={() => void addWebAuthn('security-key')} data-add="security-key">
          Add a security key
        </Button>
        <Button variant="secondary" disabled={busy} onClick={() => { setReplacing(null); setAdding('pgp'); }} data-add="pgp">
          Add a PGP key
        </Button>
        {methods !== null && methods.some((x) => x.type === 'password') ? (
          // COPY-UNSIGNED (owner Jess, 28 Nov 2026: no new passwords; an existing one can still be changed)
          <Button variant="secondary" disabled={busy} onClick={() => { setReplacing(null); setAdding('password'); }} data-add="password">
            Change your password
          </Button>
        ) : null}
        {methods !== null && partnerMissing('totp', methods.map((x) => x.type)) === null && backupLogin ? (
          // A backup (recovery-code) login: the app's enrolment refuses this session (403 `recovery-session`).
          <p className="x2f-note" data-part="totp-after-full-login">
            {REPLACE_COPY.totpBackup}
          </p>
        ) : methods !== null && partnerMissing('totp', methods.map((x) => x.type)) === null ? (
          <Button variant="secondary" disabled={busy} onClick={() => { setReplacing(null); setAdding('totp'); }} data-add="totp">
            Add an authenticator app
          </Button>
        ) : null}
        {/* COPY-UNSIGNED (singular: owner demo note #28, 12 Nov 2026) */}
        <Button variant="secondary" disabled={busy} onClick={() => { setReplacing(null); setAdding('recovery-codes'); }} data-add="recovery-codes">
          Create recovery code
        </Button>
      </div>

      {adding === 'password' ? (
        <AddPassword prove={prove} onDone={done} onCancel={() => setAdding('none')} />
      ) : null}
      {adding === 'pgp' ? (
        <AddPgpKey prove={prove} onDone={doneAdding('pgp')} onCancel={cancelAdding} />
      ) : null}
      {adding === 'totp' ? <Totp prove={prove} onDone={doneAdding('totp')} onCancel={cancelAdding} /> : null}
      {adding === 'recovery-codes' ? <RecoveryCodes prove={prove} onDone={() => setAdding('none')} /> : null}
    </section>
  );
}

/**
 * Replace's chooser: which kind of login method takes the old one's place, the old one's own kind
 * first (and the one primary). DESIGNER-REVIEW: not on the Settings board yet.
 */
function ReplaceChooser({
  old, kinds, busy, backupLogin, onPick, onCancel,
}: { old: MethodEntry; kinds: ReplaceKind[]; busy: boolean; backupLogin: boolean; onPick: (k: ReplaceKind) => void; onCancel: () => void }) {
  const primary = usePrimaryVariant();
  const name = methodName(old);
  return (
    <div className="x2f-field" data-part="replace-chooser" role="group" aria-labelledby="replace-h">
      <h3 className="x2f-label" id="replace-h">
        {REPLACE_COPY.title(name)}
      </h3>
      <p className="x2f-note" data-part="replace-how">{backupLogin ? REPLACE_COPY.howBackup(name) : REPLACE_COPY.how(name)}</p>
      <div className="x2f-stack">
        {kinds.map((k, i) => (
          <Button key={k} variant={i === 0 ? primary : 'secondary'} disabled={busy} onClick={() => onPick(k)} data-replace-with={k}>
            {REPLACE_COPY.with[k]}
          </Button>
        ))}
        <Button variant="quiet" disabled={busy} onClick={onCancel} data-part="replace-cancel">
          {REPLACE_COPY.cancel}
        </Button>
      </div>
    </div>
  );
}

export function AddPassword({ prove, onDone, onCancel }: { prove: (a: ConfirmAction) => Promise<string>; onDone: (staged?: Staged) => void; onCancel: () => void }) {
  const primary = usePrimaryVariant();
  const [password, setPassword] = useState('');
  // Owner S-110 (p11-35): the recovery code, optional, makes the change apply at once.
  const [recoveryCode, setRecoveryCode] = useState('');
  const [burned, setBurned] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const spaced = hasPasswordSpace(password);
  // Owner demo note #219 (25 Nov 2026): Save is disabled until the password meets the rules
  // (`checkPassword`, the server's own shape rule); the leaked list stays the server's to check.
  const shaped = checkPassword(password).ok;
  const short = password !== '' && !spaced && !shaped;

  const save = async () => {
    if (!shaped) return;
    setBusy(true);
    setError(null);
    const code = recoveryCode.trim();
    try {
      const staged = await withConfirm(
        { kind: 'set-password' },
        (t) => authApi.setPassword({ password, ...(code !== '' ? { recoveryCode: code } : {}), ...(t !== undefined ? { confirmToken: t } : {}) }),
        prove,
      );
      // Owner S-111 (p11-36): a code that was used is burned; say so before closing the form.
      if (code !== '' && staged === undefined) setBurned(true);
      else onDone(staged);
    } catch (e) {
      if (e instanceof AuthApiError && e.code === 'password-weak') setError('That password is too weak: use at least 10 characters with upper and lower case, a number and a symbol, and no spaces.');
      else if (e instanceof AuthApiError && e.code === 'password-leaked') setError('That password has been seen in a breach. Pick another.');
      else if (code !== '' && e instanceof AuthApiError && e.code === 'credentials-invalid') setError(BURNED.passwordCodeWrong);
      else if (!isConfirmAbort(e) && !reportChangesCap(e)) setError(refusalText(e, 'Could not change your password. Try again.'));
    } finally {
      setBusy(false);
    }
  };

  if (burned) {
    return (
      <div className="x2f-field" data-part="add-password">
        <Notice tone="caution" title={BURNED.title} data-part="code-burned">
          {BURNED.body}
        </Notice>
        <div className="x2f-row">
          <Button variant={primary} onClick={() => onDone()} data-part="code-burned-done">
            {BURNED.done}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="x2f-field" data-part="add-password">
      {error !== null ? (
        <p className="x2f-error" role="alert">
          {error}
        </p>
      ) : null}
      <label className="x2f-label" htmlFor="new-password">
        New password
      </label>
      <PasswordInput
        id="new-password"
        autoComplete="new-password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        {...(short ? { 'aria-describedby': 'new-password-rules' } : {})}
      />
      {/* Owner demo note #219: why Save is still dimmed, as quiet help once something is typed. COPY-UNSIGNED */}
      {short ? (
        <p className="x2f-note" id="new-password-rules" data-part="password-rules">
          Use at least 10 characters, with upper and lower case letters, a number and a symbol.
        </p>
      ) : null}
      {/* Owner demo note #108: a new password holds no spaces; said as soon as one is typed. */}
      {spaced ? (
        <p className="x2f-error" data-part="password-space">
          {spaceProblem('password')}
        </p>
      ) : null}
      <label className="x2f-label" htmlFor="password-recovery-code">
        {BURNED.passwordCodeLabel}
      </label>
      <input
        className="x2f-input"
        id="password-recovery-code"
        inputMode="text"
        autoComplete="off"
        value={recoveryCode}
        onChange={(e) => setRecoveryCode(e.target.value)}
        data-part="password-recovery-code"
      />
      <p className="x2f-note">{BURNED.passwordCodeHint}</p>
      <div className="x2f-row">
        <Button variant={primary} disabled={busy || !shaped} onClick={() => void save()}>
          Save
        </Button>
        <Button variant="quiet" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** Exported for its tests (owner demo note #144). */
export function AddPgpKey({ prove, onDone, onCancel }: { prove: (a: ConfirmAction) => Promise<string>; onDone: (staged?: Staged) => void; onCancel: () => void }) {
  const primary = usePrimaryVariant();
  const [publicKey, setPublicKey] = useState('');
  const [message, setMessage] = useState<{ challengeId: string; encryptedMessage: string } | null>(null);
  // Owner demo note #225 (25 Nov): a Copy message button, as on the login screen.
  const [copied, setCopied] = useState(false);
  const copyMessage = () => {
    void navigator.clipboard?.writeText(message?.encryptedMessage ?? '').then(
      () => setCopied(true),
      () => undefined,
    );
  };
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Owner demo note #144: the same check as setup, on the device as the key is pasted (the server
  // checks again and is the one that decides). Add key waits for the result of the text shown.
  const { check, checking } = useKeyCheck(publicKey);

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const challenge = await withConfirm(
        { kind: 'add-method', method: 'pgp' },
        (t) => authApi.addPgpKeyStart({ publicKey: publicKey.trim(), ...(t !== undefined ? { confirmToken: t } : {}) }),
        prove,
      );
      setMessage({ challengeId: challenge.challengeId, encryptedMessage: challenge.encryptedMessage });
      setCopied(false);
    } catch (e) {
      if (!isConfirmAbort(e)) setError(refusalText(e, 'Could not add that key. Check it and try again.'));
    } finally {
      setBusy(false);
    }
  };

  const finish = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await authApi.addPgpKeyFinish({ challengeId: message!.challengeId, code: code.trim() });
      onDone(isStaged(r) ? r : undefined);
    } catch (e) {
      if (!reportChangesCap(e)) setError(refusalText(e, 'That code did not work. It may have expired.', { expired: 'That message has expired. Start again for a new one.' }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="x2f-field" data-part="add-pgp">
      {error !== null ? (
        <p className="x2f-error" role="alert">
          {error}
        </p>
      ) : null}
      {message === null ? (
        <>
          <label className="x2f-label" htmlFor="add-pgp-key">
            Your PGP public key
          </label>
          <textarea className="x2f-input x2f-textarea" id="add-pgp-key" rows={6} spellCheck={false} value={publicKey} onChange={(e) => setPublicKey(e.target.value)} />
          {check !== null && !check.ok ? (
            <p className="x2f-error" role="alert" data-part="key-refused">
              {check.detail}
            </p>
          ) : null}
          <KeyEmailNote check={check} />
          <div className="x2f-row">
            <Button variant={primary} disabled={busy || publicKey.trim() === '' || checking || (check !== null && !check.ok)} onClick={() => void start()}>
              Add key
            </Button>
            <Button variant="quiet" disabled={busy} onClick={onCancel}>
              Cancel
            </Button>
          </div>
        </>
      ) : (
        <>
          <label className="x2f-label" htmlFor="add-pgp-message">
            Decrypt this message and paste the code
          </label>
          <MessageBox id="add-pgp-message">
            {message.encryptedMessage}
          </MessageBox>
          {/* COPY-UNSIGNED (owner demo note #225): the same words as the login screen's button. */}
          <Button variant="secondary" onClick={copyMessage} data-part="copy">
            {copied ? 'Copied' : 'Copy message'}
          </Button>
          <input className="x2f-input" aria-label="Login code" value={code} onChange={(e) => setCode(e.target.value)} />
          {/* Owner demo note #219: Confirm key waits for a whole login code (the server's normalizeLoginCode). */}
          <Button variant={primary} disabled={busy || normalizeLoginCode(code) === null} onClick={() => void finish()}>
            Confirm key
          </Button>
        </>
      )}
    </div>
  );
}

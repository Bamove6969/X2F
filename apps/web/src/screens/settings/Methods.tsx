/**
 * Login methods (Task 30): the list, adding one, and removing one. Adding a method needs
 * confirm-it's-you outside the sign-up window, so every add goes through `withConfirm` and the
 * shared `ConfirmSheet` (passed in as `prove`). The server refuses removing the last way to log in
 * with `last-login-method`; the screen shows that plainly rather than letting someone lock
 * themselves out. TOTP enrolment and recovery codes are their own screens.
 *
 * Owner, 26 Nov 2026: no passwords. One authenticator app at most.
 *
 * Owner, 26 Nov 2026 (restated 2 Dec 2026): a trader account keeps at least two different kinds of
 * login method, one of them a key (`enoughMethods`, @x2f/accounts loginRule.ts). Remove is off on a
 * row whose removal would leave fewer, with one line saying why; the server decides (409
 * `methods-minimum`, shown in CantDoThat). A second key of a kind already held is no new kind.
 *
 * Owner Jess, 28 Nov 2026 ("there has to be a way to replace them"): a row whose Remove is off for
 * that rule offers Replace. It runs the usual add (any kind that keeps the rule; the same kind as
 * the old one first),
 * through the confirm sheet, then removes the old one at once. A confirm token is single-use and
 * bound to one action, so the removal asks to confirm again; any login method left does, the new
 * one included, never only the one being replaced. One result says what happened; when the add
 * worked and the removal did not, both stay and the result says so.
 *
 * Owner Jess, 30 Nov 2026 ("when there is only two ... replace appears. If they have 3 or more then
 * they can choose to remove or replace"), counted in kinds: a row whose removal would break the
 * rule shows Replace and no Remove; every other login-method row of an account meeting the rule
 * shows both, and the trader chooses.
 */
import { useCallback, useEffect, useState } from 'react';
import {
  AuthApiError,
  addWebAuthnKeyWithId,
  defaultKeyName,
  enoughMethods,
  normalizeLoginCode,
  withConfirm,
  type ConfirmAction,
  type MethodEntry,
  type MethodType,
  type WebAuthnKind,
} from '@x2f/auth-client';
import { Button } from '../../ui/Button.js';
import { KeySaved } from '../auth/KeySaved.js';
import { Notice, type NoticeTone } from '../../ui/Notice.js';
import { CantDoThat } from '../../ui/CantDoThat.js';
import { CANT_DO_TITLE, LAST_METHOD_CODE, LAST_METHOD_MESSAGE, METHODS_MINIMUM_CODE, METHODS_MINIMUM_MESSAGE, METHODS_MINIMUM_NOTE } from '../../ui/cantDoCodes.js';
import { isConfirmAbort, usePrimaryVariant } from '../auth/ConfirmSheet.js';
import { authApi } from '../auth/authApi.js';
import { keyErrorText } from '../auth/keyErrors.js';
import { refusalText } from '../auth/refusals.js';
import { RecoveryCodes } from './RecoveryCodes.js';
import { Totp } from './Totp.js';
import { MessageBox } from '../../ui/MessageBox.js';
import { KeyEmailNote, useKeyCheck } from '../setup/PgpKey.js';
import { RetryLine } from '../../ui/RetryButton.js';

const METHODS_LOAD_FAILED = 'Could not load your login methods.';

const LABELS: Record<MethodType, string> = {
  pgp: 'PGP key',
  passkey: 'Passkey',
  'security-key': 'Security key',
  totp: 'Authenticator app',
  // COPY-UNSIGNED (singular: owner demo note #28, 12 Nov 2026)
  'recovery-codes': 'Recovery code',
};


/** The methods that log in on their own; an authenticator app and recovery codes only back them up. */
const LOGIN_METHODS: readonly MethodType[] = ['pgp', 'passkey', 'security-key'];

/**
 * True when `m` is the account's only way to log in, so removing it is refused at once, before any
 * confirm round-trip. The server still decides every other case (staff minimums, for one).
 */
export function isOnlyLogin(m: MethodEntry, all: readonly MethodEntry[]): boolean {
  return LOGIN_METHODS.includes(m.type) && all.filter((x) => LOGIN_METHODS.includes(x.type)).length === 1;
}

/**
 * Whether `m` counts toward the rule, as the API's methods.ts `removable` counts: a passkey, a
 * security key, a PGP key usable now and the authenticator app. Recovery codes are a backup. A PGP
 * entry without `usable` (an older API build) counts.
 */
function countsAsMethod(m: MethodEntry): boolean {
  if (m.type === 'recovery-codes') return false;
  return m.type !== 'pgp' || m.usable !== false;
}

/** The kinds `all` holds that count toward the rule, leaving out `without` (one entry). */
function kindsOf(all: readonly MethodEntry[], without?: MethodEntry): MethodType[] {
  return all.filter((x) => x !== without && countsAsMethod(x)).map((x) => x.type);
}

/** True when removing `m` would leave the account short of the rule (`enoughMethods`; owner, 26 Nov 2026). */
export function leavesShort(m: MethodEntry, all: readonly MethodEntry[]): boolean {
  return countsAsMethod(m) && !enoughMethods(kindsOf(all, m));
}

/**
 * True when the account meets the rule now and removing `m` would break it, so the row shows
 * Replace in place of Remove. An account already short of the rule keeps its other checks (the
 * server refuses the removal all the same, 409 `methods-minimum`).
 */
export function belowMinimum(m: MethodEntry, all: readonly MethodEntry[]): boolean {
  return enoughMethods(kindsOf(all)) && leavesShort(m, all);
}

type Adding = 'none' | 'pgp' | 'totp' | 'recovery-codes';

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
  replaced: (old: string, now: string) => `Replaced ${old} with ${now}.`,
  keptBoth: (old: string, now: string) => `${now} was added, but ${old} was not removed. Both are on your account now. Remove ${old} below when you are ready.`,
} as const;

/**
 * The kinds offered to replace `old` with, the same kind first: each of a passkey, a security key
 * and a PGP key, and the authenticator app while the account has none (one at most, owner 26 Nov
 * 2026; an app being replaced is removed before a new one could be added), that leaves the account
 * meeting the rule once `old` is gone (`enoughMethods`).
 */
export function replaceKinds(old: MethodEntry, all: readonly MethodEntry[]): ReplaceKind[] {
  const left = kindsOf(all, old);
  const kinds: ReplaceKind[] = (['passkey', 'security-key', 'pgp'] as ReplaceKind[]).filter((k) => enoughMethods([...left, k]));
  if (old.type !== 'totp' && !all.some((x) => x.type === 'totp') && enoughMethods([...left, 'totp'])) kinds.push('totp');
  const same = kinds.indexOf(old.type as ReplaceKind);
  return same > 0 ? [kinds[same]!, ...kinds.filter((_, i) => i !== same)] : kinds;
}

/**
 * Whether a row offers Replace (owner Jess, 30 Nov 2026, counted in kinds): every login method of an
 * account meeting the rule (`enoughMethods`): in place of Remove where removing it would break the
 * rule, beside Remove elsewhere. Recovery codes and a PGP key not usable now are no login method, so
 * they get Remove only; an account short of the rule keeps its other checks. The authenticator app
 * is replaced only by another kind (it is removed before a new app could be added).
 */
export function replaceable(m: MethodEntry, all: readonly MethodEntry[]): boolean {
  return countsAsMethod(m) && enoughMethods(kindsOf(all)) && replaceKinds(m, all).length > 0;
}

/** The entry of `kind` in `after` that was not in `before`: the method a replace just added. */
export function addedEntry(before: readonly MethodEntry[], after: readonly MethodEntry[], kind: MethodType): MethodEntry | undefined {
  return after.find((m) => m.type === kind && !before.some((b) => b.type === m.type && b.id === m.id));
}

/** A replace under way: the method being replaced and the list when it started. */
type Replacing = { old: MethodEntry; before: MethodEntry[] };

/** Replace's one result. */
type ReplaceResult = { tone: NoticeTone; text: string };

export function Methods({ prove }: { prove: (action: ConfirmAction) => Promise<string> }) {
  const [methods, setMethods] = useState<MethodEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 409 `last-login-method` (or the same check here first): CantDoThat until closed (Plan 5 Task 21).
  const [lastMethod, setLastMethod] = useState(false);
  // 409 `methods-minimum`: the server counted fewer than this list (Remove is off where it can tell).
  const [keepsTwo, setKeepsTwo] = useState(false);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState<Adding>('none');
  // Replace: the method being replaced (its chooser shows until a kind is picked), and the one result.
  const [replacing, setReplacing] = useState<Replacing | null>(null);
  const [replaceResult, setReplaceResult] = useState<ReplaceResult | null>(null);
  const done = () => {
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
   * again: a token is good for one action only) and shows one result. When the removal fails or the
   * confirm is closed, both stay and the result says so; the new method is never undone.
   */
  const finishReplace = async (r: Replacing, kind: ReplaceKind) => {
    setBusy(true);
    setReplacing(null);
    const oldName = methodName(r.old);
    try {
      let after: MethodEntry[] | null = null;
      try {
        after = await authApi.listMethods();
        setMethods(after);
      } catch {
        // The list stays as it was; the result then names the new method by its kind.
      }
      const added = after !== null ? addedEntry(r.before, after, kind) : undefined;
      const newName = added !== undefined ? methodName(added) : LABELS[kind];
      try {
        await withConfirm(
          { kind: 'remove-method', method: r.old.type, id: r.old.id },
          (t) => authApi.removeMethod(r.old.type, r.old.id, t !== undefined ? { confirmToken: t } : {}),
          prove,
        );
        setReplaceResult({ tone: 'plain', text: REPLACE_COPY.replaced(oldName, newName) });
      } catch {
        setReplaceResult({ tone: 'caution', text: REPLACE_COPY.keptBoth(oldName, newName) });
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
  const doneAdding = (kind: ReplaceKind) => () => {
    const r = replacing;
    if (r === null) return done();
    setAdding('none');
    void finishReplace(r, kind);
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
      const { credentialId } = await withConfirm(
        { kind: 'add-method', method: kind },
        (t) => addWebAuthnKeyWithId(authApi, kind, t !== undefined ? { confirmToken: t } : {}),
        prove,
      );
      if (replace !== null) {
        // Replace shows one result, so the new key keeps the name the API gave it ("Passkey 2").
        await finishReplace(replace, kind);
        return;
      }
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
      setJustAdded({ kind, credentialId, defaultName: defaultKeyName(kind, count) });
    } catch (e) {
      // A failed add of a replace changes nothing: the old method stays and the chooser closes.
      setReplacing(null);
      if (!isConfirmAbort(e)) setError(keyErrorText(e, kind));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (m: MethodEntry) => {
    setJustAdded(null);
    setReplacing(null);
    setReplaceResult(null);
    if (methods !== null && isOnlyLogin(m, methods)) {
      setLastMethod(true);
      return;
    }
    if (methods !== null && leavesShort(m, methods)) {
      setKeepsTwo(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await withConfirm(
        { kind: 'remove-method', method: m.type, id: m.id },
        (t) => authApi.removeMethod(m.type, m.id, t !== undefined ? { confirmToken: t } : {}),
        prove,
      );
      await refresh();
    } catch (e) {
      if (e instanceof AuthApiError && e.code === LAST_METHOD_CODE) setLastMethod(true);
      else if (e instanceof AuthApiError && e.code === METHODS_MINIMUM_CODE) setKeepsTwo(true);
      else if (!isConfirmAbort(e)) setError(refusalText(e, 'Could not remove that method. Try again.'));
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
      {replaceResult !== null ? (
        <Notice tone={replaceResult.tone} data-part="replace-result">
          {replaceResult.text}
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
      {keepsTwo ? <CantDoThat title={CANT_DO_TITLE.methods} body={METHODS_MINIMUM_MESSAGE} from={METHODS_MINIMUM_CODE} onClose={() => setKeepsTwo(false)} /> : null}

      <ul className="x2f-list" data-part="method-list">
        {(methods ?? []).map((m) => {
          const kept = belowMinimum(m, methods ?? []);
          const canReplace = replaceable(m, methods ?? []);
          return (
            <li className="x2f-list__row" key={`${m.type}:${m.id}`} data-method={m.type}>
              <span className="x2f-list__label">{m.label || LABELS[m.type]}</span>
              <span className="x2f-row x2f-methods__actions">
                {/* Owner Jess, 30 Nov 2026, in kinds: a row whose removal breaks the rule, Replace only; otherwise Replace and Remove. DESIGNER-REVIEW: not on the board yet. */}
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
          kinds={replaceKinds(replacing.old, methods ?? [])}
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
        {/* Owner, 26 Nov 2026: one authenticator app at most. */}
        {methods !== null && !methods.some((x) => x.type === 'totp') ? (
          <Button variant="secondary" disabled={busy} onClick={() => { setReplacing(null); setAdding('totp'); }} data-add="totp">
            Add an authenticator app
          </Button>
        ) : null}
        {/* COPY-UNSIGNED (singular: owner demo note #28, 12 Nov 2026) */}
        <Button variant="secondary" disabled={busy} onClick={() => { setReplacing(null); setAdding('recovery-codes'); }} data-add="recovery-codes">
          Create recovery code
        </Button>
      </div>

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
  old, kinds, busy, onPick, onCancel,
}: { old: MethodEntry; kinds: ReplaceKind[]; busy: boolean; onPick: (k: ReplaceKind) => void; onCancel: () => void }) {
  const primary = usePrimaryVariant();
  const name = methodName(old);
  return (
    <div className="x2f-field" data-part="replace-chooser" role="group" aria-labelledby="replace-h">
      <h3 className="x2f-label" id="replace-h">
        {REPLACE_COPY.title(name)}
      </h3>
      <p className="x2f-note" data-part="replace-how">{REPLACE_COPY.how(name)}</p>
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

/** Exported for its tests (owner demo note #144). */
export function AddPgpKey({ prove, onDone, onCancel }: { prove: (a: ConfirmAction) => Promise<string>; onDone: () => void; onCancel: () => void }) {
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
      await authApi.addPgpKeyFinish({ challengeId: message!.challengeId, code: code.trim() });
      onDone();
    } catch (e) {
      setError(refusalText(e, 'That code did not work. It may have expired.', { expired: 'That message has expired. Start again for a new one.' }));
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

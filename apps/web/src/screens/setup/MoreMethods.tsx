/**
 * Setup step 3 for a method ticked after the first one (owner demo notes, 12 Nov 2026: after the
 * first chosen method is set up, the next chosen one follows): a security key or a passkey
 * (`/setup/security-key`, `/setup/passkey`), or the authenticator app (`/setup/authenticator`).
 * The account exists by now, so these use the account's own add-method calls. While the sign-up
 * window is open the server asks no confirm-it's-you for them; the confirm sheet is wired in anyway,
 * as on the backup step, so someone who comes back later is asked to confirm rather than refused.
 *
 * Owner, 26 Nov 2026 (restated 2 Dec 2026): setup does not finish until two different kinds of
 * login method are set up (`enoughMethods`). "Set up later" (Settings can add it) is offered only
 * while two kinds are set up or still to come without this one; otherwise the step offers another
 * kind instead, so a device that cannot make one kind is not a dead end.
 *
 * Reviewer, 28 Nov 2026 (no dead end once the account exists): the step offers every other kind
 * not set up yet that this device can take ("Use a security key instead", "Use the authenticator
 * app instead"); a second key of a kind already set up is no new kind and is not offered. If adding
 * a key fails, or the device cannot make this kind, "Finish on another device" explains the way
 * out: log out with the account kept safe behind the login method already set up, log in on a
 * device that can add a key, and add the second kind and the recovery code in Settings, Security.
 */
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { browserPushEnv, logOut } from '../../push/usePush.js';
import { refreshSession } from '../../session/useSession.js';
import { addWebAuthnKeyWithId, defaultKeyName, withConfirm } from '@x2f/auth-client';
import { Button } from '../../ui/Button.js';
import { ConfirmOpenProvider, isConfirmAbort, useConfirm, usePrimaryVariant } from '../auth/ConfirmSheet.js';
import { authApi } from '../auth/authApi.js';
import { keyErrorText } from '../auth/keyErrors.js';
import { KEY_SAVED_COPY, KeySaved } from '../auth/KeySaved.js';
import { Totp } from '../settings/Totp.js';
import { DEVICE_CANT, useDeviceKeys } from './deviceKeys.js';
import { SetupFrame, SetupIntro, alternatives, canLeaveForLater, finishMethod, leaveForLater, nextStep, takeAlternative, useSetup, type Alternative, type KeyKind, type SignupMethod } from './kit.js';
import { clearPendingSignup } from './signupPending.js';
import { SecurityKeyArt } from './SecurityKeyArt.js';

/** `done` once the method is set up; `later` for "Set up later" (null when it cannot be left). */
function useFinish(m: SignupMethod) {
  const api = useSetup();
  return {
    done: () => finishMethod(api, m),
    /** "Set up later": offered only while two kinds are still reached without this one. */
    later: canLeaveForLater(api.state, m) ? () => leaveForLater(api, m) : null,
  };
}

/** A key step's ways forward: `useFinish` plus the other keys this device can make. */
function useKeyFinish(m: KeyKind) {
  const api = useSetup();
  const device = useDeviceKeys();
  return {
    ...useFinish(m),
    /** Every other way forward this device can take (kit.ts `alternatives`). */
    instead: alternatives(api.state, m, device).map((alt) => ({ ...alt, go: () => takeAlternative(api, m, alt) })),
    /** Whether this device can make this step's kind of key (null while the browser is asked). */
    able: device === null ? null : device[m],
  };
}

// COPY-UNSIGNED (owner, 26 Nov 2026: at least two kinds of login method)
export function insteadWords(alt: Alternative): string {
  if (alt.kind === 'totp') return 'Use the authenticator app instead';
  return alt.kind === 'security-key' ? 'Use a security key instead' : 'Use a passkey instead';
}

// COPY-UNSIGNED (reviewer, 28 Nov 2026: a clear way out when no key can be added here)
export const ELSEWHERE_COPY = {
  open: 'Finish on another device',
  note: 'Your account stays safe behind the login method you set up. Log out, then log in with it on a phone or computer that can add a security key or a passkey, and add your second kind of login method and your recovery code in Settings, Security.',
  go: 'Log out',
} as const;

/** "Finish on another device": what happens, then Log out (logOut(env), the L2 tripwire). */
function Elsewhere() {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [leaving, setLeaving] = useState(false);
  if (!open) {
    return (
      <Button variant="quiet" onClick={() => setOpen(true)} data-part="method-elsewhere">
        {ELSEWHERE_COPY.open}
      </Button>
    );
  }
  return (
    <>
      <p className="x2f-note" role="status" data-part="method-elsewhere-note">
        {ELSEWHERE_COPY.note}
      </p>
      <Button
        variant="secondary"
        disabled={leaving}
        onClick={() => {
          setLeaving(true);
          clearPendingSignup();
          void logOut(browserPushEnv())
            .catch(() => undefined)
            .then(() => {
              refreshSession();
              void navigate('/login', { replace: true });
            });
        }}
        data-part="method-elsewhere-go"
      >
        {ELSEWHERE_COPY.go}
      </Button>
    </>
  );
}

function Later({ onClick }: { onClick: () => void }) {
  return (
    // COPY-UNSIGNED
    <Button variant="quiet" onClick={onClick} data-part="method-later">
      Set up later
    </Button>
  );
}

// COPY-UNSIGNED: the headings and leads of these steps (the security key's lead: owner 25 Nov security-key report).
const KEY_WORDS = {
  'security-key': { title: 'Add your security key', lead: 'Plug in your security key or hold it near your phone, then enter its PIN and touch it when asked.', cta: 'Add security key' },
  passkey: { title: 'Add a passkey', lead: 'Your phone or computer asks for your face, fingerprint or PIN to make the passkey.', cta: 'Add passkey' },
} as const;

/**
 * The suggested name of a key just added: "Security key N" / "Passkey N", N the account's count of
 * that kind now (the new one included); 1 when the list cannot be read.
 */
export async function suggestedKeyName(kind: 'security-key' | 'passkey'): Promise<string> {
  try {
    const n = (await authApi.listMethods()).filter((m) => m.type === kind).length;
    return defaultKeyName(kind, n);
  } catch {
    return defaultKeyName(kind, 1);
  }
}

/**
 * Owner 16 Nov 2026 (demo: the key was added, but the step went straight on, so he could not
 * tell) and his 25 Nov security-key report ("some sort of acknowledgement of it saved, and I name
 * it"): while the browser's sheet is open the step says to enter the PIN and touch the key; once
 * saved it says so (KeySaved), asks for the key's name, offers the test (note #94) and moves on
 * only on Continue.
 */
export function KeyStep({ kind }: { kind: 'security-key' | 'passkey' }) {
  const { prove, confirmUi, open } = useConfirm();
  const finish = useKeyFinish(kind);
  const primary = open ? 'secondary' : 'primary';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The added key's credential id and suggested name; null until a key is added. */
  const [added, setAdded] = useState<{ credentialId: string; defaultName: string } | null>(null);
  const words = KEY_WORDS[kind];

  const add = async () => {
    setBusy(true);
    setError(null);
    try {
      const { credentialId } = await withConfirm(
        { kind: 'add-method', method: kind },
        (t) => addWebAuthnKeyWithId(authApi, kind, t !== undefined ? { confirmToken: t } : {}),
        prove,
      );
      // A key added says so and is named (owner 25 Nov).
      setAdded({ credentialId, defaultName: await suggestedKeyName(kind) });
    } catch (e) {
      // Why it failed, when the browser or the server says (owner demo 13 Nov).
      if (!isConfirmAbort(e)) setError(keyErrorText(e, kind));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ConfirmOpenProvider value={open}>
      <SetupFrame
        screen={`setup-${kind}`}
        step={3}
        footer={
          added !== null ? null : (
            <div className="x2f-start__buttons">
              <Button variant={primary} disabled={busy} onClick={() => void add()} data-part="key-add">
                {words.cta}
              </Button>
              {finish.later !== null ? <Later onClick={finish.later} /> : null}
              {finish.instead.map((alt) => (
                <Button key={alt.kind} variant="quiet" onClick={alt.go} data-part="method-instead" data-kind={alt.kind}>
                  {insteadWords(alt)}
                </Button>
              ))}
              {finish.later === null && (error !== null || finish.able === false) ? <Elsewhere /> : null}
            </div>
          )
        }
      >
        <SetupIntro title={words.title}>{words.lead}</SetupIntro>
        {finish.able === false ? (
          <p className="x2f-error" role="alert" data-part="method-cant">
            {DEVICE_CANT[kind]}
          </p>
        ) : null}
        {finish.later === null && added === null ? (
          // COPY-UNSIGNED (owner, 26 Nov 2026)
          <p className="x2f-start__help" role="status" data-part="method-second">
            Every X2F account sets up at least two different kinds of login method, so this one comes before your recovery code.
          </p>
        ) : null}
        {kind === 'security-key' && added === null ? <SecurityKeyArt /> : null}
        {busy ? (
          <p className="x2f-note" role="status" data-part="key-waiting">
            {KEY_SAVED_COPY.waiting(kind)}
          </p>
        ) : null}
        {added !== null ? <KeySaved kind={kind} credentialId={added.credentialId} defaultName={added.defaultName} onContinue={finish.done} /> : null}
        {error !== null ? (
          <p className="x2f-error" role="alert" data-part="key-error">
            {error}
          </p>
        ) : null}
        {confirmUi}
      </SetupFrame>
    </ConfirmOpenProvider>
  );
}

/**
 * Owner 25 Nov security-key report: the passkey or security key the account was just made with
 * (the login step's first method) is acknowledged and named here, in that step's place, before
 * the next ticked method. Its "Security key 1" / "Passkey 1" is the account's first.
 */
export function FirstKeySaved() {
  const api = useSetup();
  const saved = api.state.keySaved;
  if (saved === null) return null;
  return (
    <SetupFrame screen="setup-key-saved" step={3} footer={null}>
      <SetupIntro title={KEY_SAVED_COPY.title(saved.kind)} />
      <KeySaved
        kind={saved.kind}
        credentialId={saved.credentialId}
        defaultName={defaultKeyName(saved.kind, 1)}
        onContinue={() => {
          api.update({ keySaved: null });
          api.go(nextStep(api.state), { replace: true });
        }}
      />
    </SetupFrame>
  );
}

export function AuthenticatorStep() {
  const { prove, confirmUi, open } = useConfirm();
  const finish = useFinish('totp');

  return (
    <ConfirmOpenProvider value={open}>
      <SetupFrame screen="setup-authenticator" step={3} footer={finish.later !== null ? <Later onClick={finish.later} /> : null}>
        {/* COPY-UNSIGNED (owner, 26 Nov 2026: no passwords; the app counts as one of the two; 27 Nov: it logs in with the username). not-a-refusal: explains what the app does on X2F */}
        <SetupIntro title="Add your authenticator app">
          Your authenticator app shows a new 6-digit code every 30 seconds. It counts as one of your two ways in. With your username it logs you in, but it can&apos;t confirm changes.
        </SetupIntro>
        <Totp prove={prove} onDone={finish.done} onCancel={finish.later ?? undefined} />
        {confirmUi}
      </SetupFrame>
    </ConfirmOpenProvider>
  );
}

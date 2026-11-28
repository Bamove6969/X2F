/**
 * Setup step 3 for a method ticked after the first one (owner demo notes, 12 Nov 2026: after the
 * first chosen method is set up, the next chosen one follows): a security key or a passkey
 * (`/setup/security-key`, `/setup/passkey`). The account exists by now, so these use the account's
 * own add-method calls. While the sign-up window is open the server asks no confirm-it's-you for
 * them; the confirm sheet is wired in anyway, as on the backup step, so someone who comes back later
 * is asked to confirm rather than refused.
 *
 * Owner Jess, 28 Nov 2026: setup does not finish until two login methods are set up. "Set up later"
 * (Settings can add it) is offered only while two are set up or still to come without this one;
 * otherwise the step offers the other kind of key instead, so a device that cannot make one kind
 * is not a dead end.
 *
 * Reviewer, 28 Nov 2026 (no dead end once the account exists): the methods are counted as keys, not
 * kinds, so a second security key or a second passkey counts; the step offers every other way this
 * device can still take ("Use a security key instead", "Add another security key"). If adding a key
 * fails, or the device cannot make this kind, "Finish on another device" explains the way out: log
 * out with the account kept safe behind the login method already set up, log in on a device that
 * can add a key, and add the second method and the recovery code in Settings, Security. Nothing is
 * finished here and no weaker method is offered.
 */
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { browserPushEnv, logOut } from '../../push/usePush.js';
import { refreshSession } from '../../session/useSession.js';
import { addWebAuthnKeyWithId, defaultKeyName, isStaged, withConfirm, type Staged } from '@x2f/auth-client';
import { Button } from '../../ui/Button.js';
import { ConfirmOpenProvider, isConfirmAbort, useConfirm, usePrimaryVariant } from '../auth/ConfirmSheet.js';
import { authApi } from '../auth/authApi.js';
import { keyErrorText } from '../auth/keyErrors.js';
import { KEY_SAVED_COPY, KeySaved } from '../auth/KeySaved.js';
import { HOLD_COPY } from '../settings/holdCopy.js';
import { DEVICE_CANT, useDeviceKeys } from './deviceKeys.js';
import { SetupFrame, SetupIntro, alternatives, canLeaveForLater, finishMethod, leaveForLater, nextStep, takeAlternative, useSetup, type Alternative, type KeyKind } from './kit.js';
import { clearPendingSignup } from './signupPending.js';
import { SecurityKeyArt } from './SecurityKeyArt.js';

/** A staged addition (hold model v3) says so before going on; nothing staged goes straight on. */
function useFinish(m: KeyKind) {
  const api = useSetup();
  const device = useDeviceKeys();
  const [held, setHeld] = useState(false);
  return {
    held,
    done: (staged?: Staged | undefined) => {
      if (staged !== undefined && isStaged(staged)) setHeld(true);
      else finishMethod(api, m);
    },
    next: () => finishMethod(api, m),
    /** "Set up later": offered only while two login methods are still reached without this one. */
    later: canLeaveForLater(api.state, m) ? () => leaveForLater(api, m) : null,
    /** Every other way forward this device can take (kit.ts `alternatives`). */
    instead: alternatives(api.state, m, device).map((alt) => ({ ...alt, go: () => takeAlternative(api, m, alt) })),
    /** Whether this device can make this step's kind of key (null while the browser is asked). */
    able: device === null ? null : device[m],
  };
}

// COPY-UNSIGNED (owner Jess, 28 Nov 2026: at least two login methods; reviewer 28 Nov: a second key counts)
export function insteadWords(alt: Alternative): string {
  if (alt.another) return alt.kind === 'security-key' ? 'Add another security key' : 'Add another passkey';
  return alt.kind === 'security-key' ? 'Use a security key instead' : 'Use a passkey instead';
}

// COPY-UNSIGNED (reviewer, 28 Nov 2026: a clear way out when no key can be added here)
export const ELSEWHERE_COPY = {
  open: 'Finish on another device',
  note: 'Your account stays safe behind the login method you set up. Log out, then log in with it on a phone or computer that can add a security key or a passkey, and add your second login method and your recovery code in Settings, Security.',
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

function Held({ onNext }: { onNext: () => void }) {
  return (
    <>
      <p className="x2f-note" role="status" data-part="held-note">
        {HOLD_COPY.staged}
      </p>
      <Button variant="primary" onClick={onNext} data-part="method-next">
        Continue
      </Button>
    </>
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
  const finish = useFinish(kind);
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
      const { staged, credentialId } = await withConfirm(
        { kind: 'add-method', method: kind },
        (t) => addWebAuthnKeyWithId(authApi, kind, t !== undefined ? { confirmToken: t } : {}),
        prove,
      );
      // A key added now says so and is named (owner 25 Nov); a staged one (no key row yet) says it is waiting.
      if (!(staged !== undefined && isStaged(staged))) setAdded({ credentialId, defaultName: await suggestedKeyName(kind) });
      else finish.done(staged);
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
          finish.held || added !== null ? null : (
            <div className="x2f-start__buttons">
              <Button variant={primary} disabled={busy} onClick={() => void add()} data-part="key-add">
                {words.cta}
              </Button>
              {finish.later !== null ? <Later onClick={finish.later} /> : null}
              {finish.instead.map((alt) => (
                <Button key={alt.kind} variant="quiet" onClick={alt.go} data-part="method-instead" data-kind={alt.kind} data-another={alt.another ? 'true' : 'false'}>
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
        {finish.later === null && added === null && !finish.held ? (
          // COPY-UNSIGNED (owner Jess, 28 Nov 2026)
          <p className="x2f-start__help" role="status" data-part="method-second">
            Every X2F account sets up at least two login methods, so this one comes before your recovery code.
          </p>
        ) : null}
        {kind === 'security-key' && added === null ? <SecurityKeyArt /> : null}
        {busy ? (
          <p className="x2f-note" role="status" data-part="key-waiting">
            {KEY_SAVED_COPY.waiting(kind)}
          </p>
        ) : null}
        {added !== null ? <KeySaved kind={kind} credentialId={added.credentialId} defaultName={added.defaultName} onContinue={finish.next} /> : null}
        {error !== null ? (
          <p className="x2f-error" role="alert" data-part="key-error">
            {error}
          </p>
        ) : null}
        {finish.held ? <Held onNext={finish.next} /> : null}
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

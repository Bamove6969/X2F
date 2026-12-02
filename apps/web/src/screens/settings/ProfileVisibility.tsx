/**
 * Settings → Profile visibility (ProfileVisibility board), on `GET`/`PUT
 * /v1/account/profile/traded-total` (apps/api/src/traders/tradedTotal.ts). Opened from Settings →
 * Account ("Profile visibility"), as the Settings board draws it.
 *
 * One switch, off by default (opt-in). It applies straight away, so there is no Save footer: the
 * screen shows what the server answered, and a failed change leaves the switch where it was with an
 * error line. The preview under it is live (aria-live): the lines other traders will see, with the
 * profile's own words (PROFILE_COPY.traded / .imported), or a muted row when nothing shows.
 *
 * Not drawn, on purpose: the board's totals block ("Your X2F total so far" with the exact figure)
 * and its two stat tiles. The API never sends the exact total (owner Q63: only a rounded-down
 * bucket leaves the server), and the stat tiles belong to the Profile screen.
 * The account owner's alone: the setting is the account's public line (OwnerOnly for a member).
 */
import { useCallback, useEffect, useId, useState } from 'react';
import { Link } from 'react-router';
import { displayNameOf, useSession } from '../../session/useSession.js';
import { Icon } from '../../ui/icons.js';
import { RetryButton } from '../../ui/RetryButton.js';
import { Switch } from '../../ui/Switch.js';
import { fetchTradedTotal, setTradedTotalShown, type TradedTotalSetting } from '../profile/api.js';
import { PROFILE_COPY } from '../profile/profileCopy.js';
import { OwnerOnly } from './OwnerOnly.js';
import { PROFILE_VISIBILITY_COPY as C } from './profileVisibilityCopy.js';
import { ACCOUNT_PATH } from './settingsCopy.js';
import '../screens.css';

export { PROFILE_VISIBILITY_PATH } from './profileVisibilityCopy.js';

/** The lines other traders see for this setting: none while the switch is off (as the API's summary). */
export function visibleLines(s: TradedTotalSetting): string[] {
  if (!s.show) return [];
  return [...(s.tradedOverXmr !== null ? [PROFILE_COPY.traded(s.tradedOverXmr)] : []), ...s.imported.map((l) => PROFILE_COPY.imported(l))];
}

function ProfileVisibilityScreen() {
  const session = useSession();
  const name = session.status === 'signed-in' ? displayNameOf(session.me) : '';
  const [setting, setSetting] = useState<TradedTotalSetting | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const label = useId();
  const note = useId();

  useEffect(() => {
    if (session.status !== 'signed-in') return;
    const ctl = new AbortController();
    setLoadFailed(false);
    fetchTradedTotal(ctl.signal).then(setSetting, () => {
      if (!ctl.signal.aborted) setLoadFailed(true);
    });
    return () => ctl.abort();
  }, [session.status, attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  const toggle = async () => {
    if (setting === null || busy) return;
    setBusy(true);
    setError(null);
    try {
      setSetting(await setTradedTotalShown(!setting.show));
    } catch {
      setError(C.failed);
    } finally {
      setBusy(false);
    }
  };

  const lines = setting === null ? [] : visibleLines(setting);
  return (
    <main className="x2f-screen" data-screen="profile-visibility">
      {/* DESIGN: owner 17 Nov black+orange rule: no button of its own besides the switch, so the orange accent is the way back, a link. */}
      <p className="x2f-note" data-part="visibility-back">
        <Link className="x2f-link" to={ACCOUNT_PATH}>
          {C.back}
        </Link>
      </p>
      <h1 className="x2f-screen__title">{C.title}</h1>
      <p className="x2f-note">{C.intro}</p>

      {loadFailed ? (
        <p className="x2f-error" role="alert" data-part="visibility-load-failed">
          {C.loadFailed} <RetryButton onClick={retry} data-part="visibility-retry" />
        </p>
      ) : null}
      {setting === null && !loadFailed ? (
        <p className="x2f-note" role="status" data-part="visibility-loading">
          {C.loading}
        </p>
      ) : null}

      {setting === null ? null : (
        <>
          <section className="x2f-card x2f-stack" aria-labelledby="pv-vol" data-part="volume">
            <h2 className="x2f-card__title" id="pv-vol">
              {C.volumeTitle}
            </h2>
            <span className="x2f-row">
              <Icon name="bands" size={20} />
              <span id={label}>{C.volumeLabel}</span>
              <Switch checked={setting.show} aria-disabled={busy} aria-labelledby={label} aria-describedby={note} onClick={() => void toggle()} data-part="show-volume" />
            </span>
            <p className="x2f-note" id={note}>
              {C.volumeNote}
            </p>
            {error !== null ? (
              <p className="x2f-error" role="alert" data-part="visibility-error">
                {error}
              </p>
            ) : null}
          </section>

          <section className="x2f-card x2f-stack" aria-labelledby="pv-prev" data-part="preview">
            <h2 className="x2f-card__title" id="pv-prev">
              {C.previewTitle}
            </h2>
            <div aria-live="polite" className="x2f-stack">
              <span data-username>{name}</span>
              {lines.map((l) => (
                <p key={l} className="x2f-note" data-part="preview-line">
                  {l}
                </p>
              ))}
              {lines.length === 0 ? (
                <p className="x2f-note" data-part="preview-none">
                  {setting.show ? C.notYet : C.nothingShown}
                </p>
              ) : null}
            </div>
          </section>
        </>
      )}
    </main>
  );
}

export function ProfileVisibility() {
  return (
    <OwnerOnly screen="profile-visibility">
      <ProfileVisibilityScreen />
    </OwnerOnly>
  );
}

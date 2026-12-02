/**
 * Settings > Account > Delete my account (Plan 7 Task 18; owner Q7, 2026-10-29; board
 * DeleteAccount). Three states, as the board draws them:
 * - blocked: the API's check (`GET /v1/account/delete`) names a refusal (an open trade or dispute,
 *   an appeal window, a lien, the window to dispute a refund, a team), shown with its words and the
 *   way to the open trades; nothing can be typed or confirmed;
 * - ready: what happens, then the danger confirm: the person types their username (their public
 *   display name, exactly), and only then "Delete my account forever" turns on; it asks
 *   confirm-it's-you for `delete-account`;
 * - done: the account is gone and every device is logged out.
 *
 * Kit parts and existing classes only. The account owner's only (OwnerOnly; the API refuses a team
 * member too). Every API refusal at the delete itself goes through CantDoThat.
 */
import { useCallback, useEffect, useId, useState } from 'react';
import { Link } from 'react-router';
import { AuthApiError, deleteAccountAction, withConfirm, type AccountOverview } from '@x2f/auth-client';
import { refreshSession } from '../../session/useSession.js';
import { Button } from '../../ui/Button.js';
import { CantDoThat, isCantDoCode, type CantDoCode } from '../../ui/CantDoThat.js';
import { DELETE_ACCOUNT_REFUSALS, HOLD_CODE, deleteAccountCantDoText, deleteAccountCantDoTitle } from '../../ui/cantDoCodes.js';
import { ConfirmOpenProvider, isConfirmAbort, useConfirm } from '../auth/ConfirmSheet.js';
import { authApi } from '../auth/authApi.js';
import { holdSentence } from '../auth/refusals.js';
import { DELETE_ACCOUNT_COPY as C, DELETE_ACCOUNT_PATH } from './deleteAccountCopy.js';
import { LIENS_PATH } from '../liens/Liens.js';
import { OwnerOnly } from './OwnerOnly.js';
import { ACCOUNT_PATH as SETTINGS_ACCOUNT_PATH } from './settingsCopy.js';
import { TEAM_PATH } from './teamCopy.js';
import '../screens.css';

/** Where a refusal is settled: the blocked card's one way out (lead review 59395550). */
function blockedWay(code: CantDoCode): { to: string; label: string; part: string } {
  switch (code) {
    case 'lien': // not-a-refusal: picks the link out of a refusal CantDoThat already words (deleteAccountCantDoText)
      return { to: LIENS_PATH, label: C.seeLiens, part: 'see-liens' };
    case 'team-not-empty': // not-a-refusal: picks the link out of a refusal CantDoThat already words (deleteAccountCantDoText)
      return { to: TEAM_PATH, label: C.seeTeam, part: 'see-team' };
    case 'appeal-window': // not-a-refusal: picks the link out of a refusal CantDoThat already words (deleteAccountCantDoText)
    case 'refund-dispute-window': // not-a-refusal: picks the link out of a refusal CantDoThat already words (deleteAccountCantDoText)
      return { to: '/trades', label: C.seeAllTrades, part: 'see-trades' };
    default:
      // An open trade or dispute, and a refusal the web does not know (shown as an open trade).
      return { to: '/trades', label: C.seeTrades, part: 'see-trades' };
  }
}

export { DELETE_ACCOUNT_PATH } from './deleteAccountCopy.js';

const isDeleteRefusal = (code: string | null): code is CantDoCode => code !== null && (DELETE_ACCOUNT_REFUSALS as readonly string[]).includes(code);

function DeleteAccountScreen() {
  const { prove, confirmUi, open } = useConfirm();
  const inputId = useId();
  const [me, setMe] = useState<AccountOverview | null>(null);
  const [blocked, setBlocked] = useState<CantDoCode | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'load-failed' | 'signed-out' | 'done'>('loading');
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cantDo, setCantDo] = useState<CantDoCode | null>(null);

  const load = useCallback(async () => {
    try {
      const [m, check] = await Promise.all([authApi.me(), authApi.deleteAccountCheck()]);
      setMe(m);
      // Fail closed: a refusal the web does not know still blocks (with the general words).
      setBlocked(check.refusal === null ? null : isDeleteRefusal(check.refusal) ? check.refusal : DELETE_ACCOUNT_REFUSALS[0]);
      setState('ready');
    } catch (e) {
      setState(e instanceof AuthApiError && e.status === 401 ? 'signed-out' : 'load-failed');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const matches = me !== null && typed === me.displayName;

  const deleteNow = async () => {
    if (busy || !matches) return;
    setBusy(true);
    setError(null);
    try {
      await withConfirm(deleteAccountAction(), (confirmToken) => authApi.deleteAccount({ confirmToken }), prove);
      setState('done');
    } catch (e) {
      if (isConfirmAbort(e)) return;
      if (e instanceof AuthApiError && e.code === HOLD_CODE) setError(holdSentence(e.holdUntil));
      else if (e instanceof AuthApiError && isCantDoCode(e.code)) {
        setCantDo(e.code);
        if (isDeleteRefusal(e.code)) setBlocked(e.code);
      } else setError(C.failed);
    } finally {
      setBusy(false);
    }
  };

  if (state === 'done') {
    return (
      <main className="x2f-screen" data-screen="delete-account">
        <section className="x2f-card" data-part="deleted" role="status">
          <h1 className="x2f-screen__title">{C.doneTitle}</h1>
          <p className="x2f-note">{C.doneBody}</p>
          {/* The session ended with the account; the next page load finds no session. */}
          <Link className="x2f-button x2f-button--secondary" to="/" onClick={() => refreshSession()} data-part="home">
            {C.home}
          </Link>
        </section>
      </main>
    );
  }

  return (
    <ConfirmOpenProvider value={open}>
      <main className="x2f-screen" data-screen="delete-account">
        <h1 className="x2f-screen__title">{C.title}</h1>
        {state === 'signed-out' ? (
          <section className="x2f-card">
            <p className="x2f-note">{C.signedOut}</p>
            <Link className="x2f-button x2f-button--secondary" to={`/login?returnTo=${encodeURIComponent(DELETE_ACCOUNT_PATH)}`}>
              Log in
            </Link>
          </section>
        ) : null}
        {state === 'load-failed' ? (
          <p className="x2f-error" role="alert">
            {C.loadFailed}
          </p>
        ) : null}
        {error !== null ? (
          <p className="x2f-error" role="alert">
            {error}
          </p>
        ) : null}

        {state === 'ready' && blocked !== null ? (
          <section className="x2f-card" data-part="blocked" data-refusal={blocked} aria-labelledby="delete-blocked-h">
            <h2 className="x2f-card__title" id="delete-blocked-h">
              {deleteAccountCantDoTitle(blocked)}
            </h2>
            <p className="x2f-sheet__body">{deleteAccountCantDoText(blocked)}</p>
            <Link className="x2f-button x2f-button--primary" to={blockedWay(blocked).to} data-primary="" data-part={blockedWay(blocked).part}>
              {blockedWay(blocked).label}
            </Link>
            <Link className="x2f-button x2f-button--quiet" to={SETTINGS_ACCOUNT_PATH} data-part="back">
              {C.back}
            </Link>
          </section>
        ) : null}

        {state === 'ready' && blocked === null && me !== null ? (
          <>
            <p className="x2f-note" data-part="permanent">
              {C.permanent}
            </p>
            <section className="x2f-card" data-part="what" aria-labelledby="delete-what-h">
              <h2 className="x2f-card__title" id="delete-what-h">
                {C.whatTitle}
              </h2>
              {C.what.map((t) => (
                <p className="x2f-sheet__body" key={t}>
                  {t}
                </p>
              ))}
            </section>
            <section className="x2f-card x2f-field" data-part="confirm" aria-labelledby="delete-how-h">
              <h2 className="x2f-card__title" id="delete-how-h">
                {C.howTitle}
              </h2>
              <label className="x2f-label" htmlFor={inputId}>
                {C.typeLabel} <strong data-part="name">{me.displayName}</strong>
              </label>
              <input
                className="x2f-input"
                id={inputId}
                autoComplete="off"
                spellCheck={false}
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                data-part="typed"
              />
              <p className="x2f-note">{C.next}</p>
              {/* The danger confirm (board: rose outline), off until the username is typed exactly. */}
              <Button variant="danger-outline" disabled={!matches || busy || open} onClick={() => void deleteNow()} data-part="delete">
                {C.deleteButton}
              </Button>
              <Link className="x2f-button x2f-button--quiet" to={SETTINGS_ACCOUNT_PATH} data-part="keep">
                {C.keep}
              </Link>
            </section>
          </>
        ) : null}

        {cantDo !== null ? (
          <CantDoThat title={deleteAccountCantDoTitle(cantDo)} body={deleteAccountCantDoText(cantDo)} from={cantDo} onClose={() => setCantDo(null)} />
        ) : null}
        {confirmUi}
      </main>
    </ConfirmOpenProvider>
  );
}

export function DeleteAccount() {
  return (
    <OwnerOnly screen="delete-account">
      <DeleteAccountScreen />
    </OwnerOnly>
  );
}

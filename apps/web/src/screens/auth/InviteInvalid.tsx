/**
 * An invite link that does not work (board InviteInvalid(+Wide); flow map 2026-11-08 §5): what
 * `/team/join` shows when the link's code is unreadable or `POST /v1/team/invite` refuses it.
 * Display only: the join steps (MemberInvite.tsx) are unchanged.
 *
 * - Logged out (`session=out`, the board's default; owner 8 Nov, comment #9): one message for every
 *   reason, naming nobody, with Log in and Create account. The same words for an expired, used,
 *   cancelled, full or unreadable link, so the page never confirms that a team or account exists.
 * - Logged in (`session=in`): the board names the reason, the team account, its Vendor tag, the
 *   time and the member count. The API answers every refused code with the same 404 and never names
 *   the team account to the person invited (review 2026-11-08 F3), so only the reason this device
 *   can see by itself is named: a link whose code is cut short (`incomplete`, which names nobody on
 *   the board either). Every other refusal keeps the logged-out words, with the logged-in "Go to
 *   Trade" (lead default; the named expired / used / revoked / full variants wait for an API that
 *   says why, which would have to decide who may learn it).
 *
 * All wording is the board's draft copy. COPY-UNSIGNED
 */
import { useNavigate } from 'react-router';
import { Button } from '../../ui/Button.js';
import { Hero, ResultHeadline } from '../../ui/Hero.js';
import { Notice } from '../../ui/Notice.js';
import { StatusChip } from '../../ui/StatusChip.js';
import '../screens.css';

/** COPY-UNSIGNED: the board InviteInvalid's draft copy. */
export const INVITE_INVALID_COPY = {
  title: "This invite link doesn't work",
  // session=out: one message for every reason (owner 8 Nov, comment #9).
  // not-a-refusal: the board's status chip on a dead invite link, not an action X2F refused
  outChip: "Can't be used",
  outLead: 'This invite link has expired or was already used. Ask the person who sent it for a new one.',
  logIn: 'Log in',
  createAccount: 'Create account',
  // session=in, reason=incomplete.
  incompleteChip: 'Link incomplete',
  // not-a-refusal: the link's code is cut short (read on this device), not an action X2F refused
  incompleteHeadline: "We can't read this link.",
  incompleteBody: 'Part of it may be missing. Check that you copied all of it.',
  incompleteAskTitle: 'Ask the account owner for a new link',
  incompleteAskBody: 'Ask them to send it again in one piece, for example in an encrypted chat.',
  goToTrade: 'Go to Trade',
} as const;

/** Why the link does not work, as far as this device can tell: its code is cut short, or the API refused it (reason unknown here). */
export type InviteInvalidReason = 'incomplete' | 'refused';

export function InviteInvalid({ signedIn, reason }: { signedIn: boolean; reason: InviteInvalidReason }) {
  const navigate = useNavigate();
  const C = INVITE_INVALID_COPY;
  const named = signedIn && reason === 'incomplete';
  return (
    <main className="x2f-screen" data-screen="invite-invalid" data-session={signedIn ? 'in' : 'out'} data-reason={named ? reason : 'any'}>
      <Hero tone="neutral" kind="result" labelledBy="invite-invalid-title" part="invite-gone" chip={<StatusChip tone="neutral" look="tint" icon="close" label={named ? C.incompleteChip : C.outChip} />}>
        {named ? (
          <ResultHeadline
            id="invite-invalid-title"
            title={C.title}
            lead={
              <>
                <strong data-part="invite-invalid-headline">{C.incompleteHeadline}</strong> {C.incompleteBody}
              </>
            }
          />
        ) : (
          <ResultHeadline id="invite-invalid-title" title={C.title} lead={C.outLead} />
        )}
      </Hero>
      {named ? (
        <Notice tone="info" title={C.incompleteAskTitle} data-part="invite-invalid-ask">
          {C.incompleteAskBody}
        </Notice>
      ) : null}
      <div className="x2f-stack" data-part="invite-invalid-actions">
        {signedIn ? (
          <Button variant="primary" onClick={() => void navigate('/')} data-part="invite-invalid-trade">
            {C.goToTrade}
          </Button>
        ) : (
          <>
            <Button variant="primary" onClick={() => void navigate('/login')} data-part="invite-invalid-login">
              {C.logIn}
            </Button>
            <Button variant="secondary" onClick={() => void navigate('/setup')} data-part="invite-invalid-create">
              {C.createAccount}
            </Button>
          </>
        )}
      </div>
    </main>
  );
}

import { useId } from 'react';
import { Link } from 'react-router';
import { Button } from './Button.js';
import { Icon } from './icons.js';
import { MonoDigits } from './Identity.js';
import { BAN_NOTICE_PATH, CANT_DO_TITLE, TRADE_BAN_CODE, TRADE_BAN_NOTICE_LINE, feedbackHref } from './cantDoCodes.js';
import { Sheet } from './Sheet.js';

/**
 * The one popup that tells a user they can't do something (Plan 5 Task 21; owner, 2026-10-29,
 * spec 5.2). It ends with the owner's line "If you feel this feature can be improved please leave
 * feedback", with "feedback" linking to the form at `/feedback?from=<refusal code>` (a trade ban
 * excepted: see below).
 *
 * Every refusal in the app goes through here: `tools/copy-lint.ts` (rule `refusal`) fails a file
 * that words a refusal, or names one of CANT_DO_CODES (cantDoCodes.ts), without importing this
 * module or cantDoCodes.ts, unless the line (or the one above) says `// not-a-refusal: <why>`.
 *
 * The body is the dialog's `aria-describedby`, so a screen reader hears it with the title when the
 * popup opens (not also `role="alert"`: review N1, it would be read twice).
 *
 * Boards CantDoThat / CantDoThat-Wide (design v2 batch 2, wip/design-brief 0955ab95; supersede the
 * review's X2 note): the one shared refusal dialog. Phone: a bottom sheet with a grab handle;
 * Desktop: a centred dialog (`wide="dialog"`). An info tile above the title, the title defaulting
 * to the board's "You can't do that yet", the message as the dialog's description, the feedback
 * line in an info block led by an 18 px chat icon, and OK the one orange button. No X: OK, a tap on
 * the scrim, a swipe down and Escape close it. Digits in the message are set in mono (the boards'
 * craft pass, 7 Nov). Built from the kit's Sheet, Button and classes only. The boards are in
 * docs/design-boards/CantDoThat*.dc.html but not in design/x2f-app yet, so there is no parity entry
 * (tripwire NEEDS_DESIGN_CANTDOTHAT in test/cantDoThat-lint.test.ts).
 *
 * Design 12 Nov (the boards' `example` tweak = trade-ban): a `trade-ban` refusal on take or on post
 * (the screens pass `banNotice`) is titled "You can't trade right now" whatever title the screen
 * passed, and its feedback line is swapped for "Think this is a mistake? See your ban notice to
 * reach a moderator.", with "ban notice" linking to the ban notice. OK stays. Elsewhere (My offers'
 * bulk popup) a trade ban keeps the screen's title and the feedback line: no board draws it.
 */

/** The owner's sentence, split around the linked word. */
export const FEEDBACK_LINE = { before: 'If you feel this feature can be improved please leave ', link: 'feedback', after: '' } as const;

/** The board's title, used when a refusal gives none. */
export const CANT_DO_DEFAULT_TITLE = "You can't do that yet";

export { CANT_DO_CODES, feedbackHref, isCantDoCode, type CantDoCode } from './cantDoCodes.js';

export function CantDoThat({
  open = true,
  title,
  body,
  from,
  items,
  banNotice = false,
  onClose,
}: {
  open?: boolean;
  title?: string;
  body: string;
  /** The refusal code, passed on to the form (`/feedback?from=`). */
  from: string;
  /** Which things were refused and why, one line each, under the body (My offers' mixed case). */
  items?: readonly string[] | undefined;
  /** Take and post only (design 12 Nov): a `trade-ban` refusal gets the ban's title and the ban-notice line. */
  banNotice?: boolean;
  onClose: () => void;
}) {
  const msgId = useId();
  const tradeBan = banNotice && from === TRADE_BAN_CODE;
  return (
    <Sheet
      open={open}
      title={tradeBan ? CANT_DO_TITLE.tradeBan : (title ?? CANT_DO_DEFAULT_TITLE)}
      lead={
        <span className="x2f-icon-tile" data-part="cant-do-tile" aria-hidden="true">
          <Icon name="info" size={20} />
        </span>
      }
      describedBy={msgId}
      closeButton={false}
      handle
      wide="dialog"
      onClose={onClose}
    >
      <div className="x2f-stack" data-part="cant-do-that" data-from={from}>
        {/* Review N1: the dialog's description, read with the title when it opens; not also an
            alert, or a screen reader reads it twice. */}
        <p id={msgId} data-part="cant-do-message">
          <MonoDigits text={body} />
        </p>
        {items && items.length > 0 ? (
          <ul className="x2f-list" data-part="cant-do-items">
            {items.map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ul>
        ) : null}
        {tradeBan ? (
          <p className="x2f-info-block x2f-info-block--icon" data-part="ban-notice-line">
            <Icon name="chat" size={18} />
            <span>
              {TRADE_BAN_NOTICE_LINE.before}
              <Link className="x2f-link" to={BAN_NOTICE_PATH}>
                {TRADE_BAN_NOTICE_LINE.link}
              </Link>
              {TRADE_BAN_NOTICE_LINE.after}
            </span>
          </p>
        ) : (
          <p className="x2f-info-block x2f-info-block--icon" data-part="feedback-line">
            <Icon name="chat" size={18} />
            <span>
              {FEEDBACK_LINE.before}
              <Link className="x2f-link" to={feedbackHref(from)}>
                {FEEDBACK_LINE.link}
              </Link>
              {FEEDBACK_LINE.after}
            </span>
          </p>
        )}
        <Button variant="primary" onClick={onClose}>
          OK
        </Button>
      </div>
    </Sheet>
  );
}


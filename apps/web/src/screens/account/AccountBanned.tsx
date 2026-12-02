/**
 * AccountBanned (Plan 4 Task 27, Revision 2026-10-29b; D-020, owner G39): the notice a banned trader
 * sees. The API sends any 403 `banned` here (api/client.ts); the screen reads GET /v1/account/ban:
 * the bans in force (the general reason only, never the rule or the staff note), the exact end or
 * none (lifetime), and the moderator contact links from the owner's Settings.
 *
 * Every string is COPY-UNSIGNED: the lead is the owner's draft of G39 ("We're sorry, but your
 * account has been banned. If you feel this has been done in error, please reach out to a moderator
 * at [Matrix Channel] [Telegram Channel] and ask to speak to a moderator for further details."), with
 * the two channels shown as links under it; design words it (register D-020). The end line is
 * Task 27's ("will be fully operational again on <exact date and time>"). No board yet: laid out with
 * the frozen notice's classes. Review S1: under a site ban, each unfinished trade (or its dispute)
 * is a link, the one way back into a trade the person may still finish.
 *
 * Owner, 28 Nov 2026: three tiers (api/ban.ts `banTier`). A Trade ban says new trades are blocked
 * and what is already started finishes; a Suspension says the account is suspended, the general
 * reason, when it was implemented and when it is lifted automatically; a Lifetime ban says it is
 * permanent. Dates are `formatDateTime`'s.
 */
import { useEffect, useState } from 'react';
import { Link, Navigate } from 'react-router';
import {
  BAN_END_UNKNOWN,
  BAN_NOTICE_LEAD,
  BAN_REASON_LABEL,
  BAN_REASON_TEXT,
  BAN_REASON_UNKNOWN,
  BAN_TIER_COPY,
  SUSPENSION_NOTICE_LEAD,
  banEndLabel,
  banEndText,
  banReasonText,
  type BanReasonCode,
} from '@x2f/trade';
import { banTier, fetchBanNotice, type BanNotice } from '../../api/ban.js';
import { formatDateTime, isMoment } from '../../ui/dates.js';
import { Hero, ResultHeadline } from '../../ui/Hero.js';
import { StatusChip } from '../../ui/StatusChip.js';
import './frozen.css';

export const BANNED_PATH = '/account/banned';

/**
 * The notice's words (the leads, each tier's title and meaning, the reason and end lines) live in
 * @x2f/trade (banNotice.ts), so the staff app's ban form previews exactly them (backlog 12 Nov §6).
 */
export { BAN_END_UNKNOWN, BAN_NOTICE_LEAD, BAN_REASON_TEXT, BAN_REASON_UNKNOWN, BAN_TIER_COPY, SUSPENSION_NOTICE_LEAD, type BanNotice, type BanReasonCode };

/**
 * A trade ban that outlasts the suspension shown (review, 28 Nov): it carries on after the
 * suspension is lifted. COPY-UNSIGNED, DESIGNER-REVIEW
 */
export function tradeBanAfterText(until: string | null): string {
  return until === null
    ? 'After the suspension is lifted, your trade ban continues for good, so new trades stay off.'
    : `After the suspension is lifted, your trade ban continues until ${formatDateTime(until)}, so new trades stay off until then.`;
}

/** Review S1: above the links to what is still open. COPY-UNSIGNED, DESIGNER-REVIEW (no board) */
export const BAN_UNFINISHED_LEAD = 'You can still finish these:';

export function AccountBanned({ notice }: { notice: BanNotice }) {
  // A site ban says more than a trade ban: show it when there is one.
  const ban = notice.bans.find((b) => b.kind === 'site') ?? notice.bans[0]!;
  const site = ban.kind === 'site';
  const tier = banTier(ban);
  const copy = BAN_TIER_COPY[tier];
  // A trade ban standing with a suspension, and ending later (or never): it outlasts the suspension.
  // An end not known on either side says nothing either way.
  const trade = site ? notice.bans.find((b) => b.kind === 'trade') : undefined;
  const tradeAfter =
    tier === 'suspension' && trade !== undefined && ban.until !== null && (trade.permanent || (trade.until !== null && Date.parse(trade.until) > Date.parse(ban.until))) ? trade : null;
  const c = notice.contacts;
  const links = [
    ...(c.matrixUrl ? [{ label: 'Matrix', href: c.matrixUrl }] : []),
    ...(c.telegramUrl ? [{ label: 'Telegram', href: c.telegramUrl }] : []),
    ...(!c.matrixUrl && !c.telegramUrl && c.moderatorUrl ? [{ label: 'Contact a moderator', href: c.moderatorUrl }] : []),
  ];
  return (
    <main className="x2f-frozen" data-screen="account-banned" aria-labelledby="banned-title">
      <header className="x2f-frozen__header">
        <span className="x2f-frozen__page">{copy.page}</span>
      </header>
      <Hero tone="danger" kind="result" label={copy.page} chip={<StatusChip tone="danger" icon="shield-x" label={copy.chip} />}>
        <ResultHeadline id="banned-title" title={copy.title} lead={copy.lead} />
        <dl className="x2f-frozen__facts" data-tier={tier}>
          <div>
            <dt>{BAN_REASON_LABEL}</dt>
            <dd data-part="ban-reason">{banReasonText(ban.reasonCode)}</dd>
          </div>
          {isMoment(ban.implementedAt) ? (
            <div>
              <dt>Implemented</dt>
              <dd data-part="ban-implemented">{formatDateTime(ban.implementedAt)}</dd>
            </div>
          ) : null}
          <div>
            <dt>{banEndLabel(tier)}</dt>
            <dd data-part="ban-end">{banEndText(ban)}</dd>
          </div>
        </dl>
      </Hero>
      <section className="x2f-frozen__card" aria-label="What this means" data-part="ban-means">
        <p>{copy.means}</p>
        {tradeAfter !== null ? <p data-part="ban-trade-after">{tradeBanAfterText(tradeAfter.until)}</p> : null}
      </section>
      {site && notice.unfinished && notice.unfinished.length > 0 && (
        <section className="x2f-frozen__card" aria-label="Still to finish" data-part="ban-unfinished">
          <p>{BAN_UNFINISHED_LEAD}</p>
          <ul className="x2f-frozen__list">
            {notice.unfinished.map((u) => (
              <li key={u.code}>
                <Link to={u.dispute ? `/trade/${u.code}/dispute` : `/trade/${u.code}`}>{u.dispute ? `Dispute on trade ${u.code}` : `Trade ${u.code}`}</Link>
              </li>
            ))}
          </ul>
        </section>
      )}
      {links.length > 0 && (
        <section className="x2f-frozen__card" aria-label="Contact a moderator">
          <ul className="x2f-frozen__list">
            {links.map((l) => (
              <li key={l.label}>
                <a data-part="ban-contact" href={l.href} rel="noopener noreferrer" target="_blank">
                  {l.label}
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}

/** BANNED_PATH: the notice for the bans the API reports; home when there are none (ended or lifted). */
export function AccountBannedRoute() {
  const [notice, setNotice] = useState<BanNotice | null | 'none'>(null);
  useEffect(() => {
    let live = true;
    fetchBanNotice().then(
      (n) => live && setNotice(n.bans.length > 0 ? n : 'none'),
      () => live && setNotice('none'),
    );
    return () => {
      live = false;
    };
  }, []);
  if (notice === null) return null;
  return notice === 'none' ? <Navigate to="/" replace /> : <AccountBanned notice={notice} />;
}

import { formatDateTime } from '@x2f/core';

/**
 * What a banned trader is shown (Plan 4 Task 27, Revision 2026-10-29b; D-020, owner G39; owner
 * 28 Nov 2026 for the three tiers): the words of the trader app's ban notice (apps/web
 * screens/account/AccountBanned.tsx) and the general reasons. Here, not in apps/web, so that the
 * staff app's ban form previews exactly these words ("What <name> will see", backlog 12 Nov §6
 * StaffBan) instead of a copy of them. Moved from apps/web ui/cantDoCodes.ts, api/ban.ts and
 * AccountBanned.tsx, which re-export them.
 *
 * Every string is COPY-UNSIGNED: the lead is the owner's draft of G39 ("We're sorry, but your
 * account has been banned. If you feel this has been done in error, please reach out to a moderator
 * at [Matrix Channel] [Telegram Channel] and ask to speak to a moderator for further details."),
 * with the two channels shown as links under it; design words it (register D-020).
 */

/** The general reasons a ban shows (Revision 2026-10-29b, lead default list). COPY-UNSIGNED */
export const BAN_REASON_TEXT = {
  terms: 'Breaking the Terms of Service',
  'trade-problems': 'Problems in trades',
  abuse: 'Abuse of other traders',
  'account-security': 'Account security',
} as const;
export type BanReasonCode = keyof typeof BAN_REASON_TEXT;

/**
 * Owner, 28 Nov 2026: three ban tiers, read from the ban's kind and end (no field of their own).
 * A Trade ban (kind `trade`, timed or not); a Suspension (kind `site` with an end); a Lifetime ban
 * (kind `site`, no end).
 */
export type BanTier = 'trade' | 'suspension' | 'lifetime';

/** The tier of a ban; a site ban with an end not known here (`permanent` false) is a suspension. */
export function banTier(b: { kind: 'trade' | 'site'; until: string | null; permanent?: boolean }): BanTier {
  if (b.kind === 'trade') return 'trade';
  return b.until === null && b.permanent !== false ? 'lifetime' : 'suspension';
}

/** D-020, the owner's draft without its channel placeholders (the links follow it). COPY-UNSIGNED */
export const BAN_NOTICE_LEAD =
  // not-a-refusal: the ban notice itself (owner G39 draft), a full screen, not a refused action
  "We're sorry, but your account has been banned. If you feel this has been done in error, please reach out to a moderator and ask to speak to a moderator for further details.";

/** Owner, 28 Nov 2026: the Suspension's lead, the owner's draft with "suspended". COPY-UNSIGNED */
export const SUSPENSION_NOTICE_LEAD =
  // not-a-refusal: the suspension notice itself, a full screen, not a refused action
  "We're sorry, but your account has been suspended. If you feel this has been done in error, please reach out to a moderator and ask to speak to a moderator for further details.";

/** Owner, 28 Nov 2026: each tier's words on the notice. COPY-UNSIGNED, DESIGNER-REVIEW */
export const BAN_TIER_COPY: Readonly<Record<BanTier, { page: string; chip: string; title: string; lead: string; means: string }>> = {
  trade: {
    page: 'Trade ban',
    chip: 'Trade ban',
    title: 'Your account has been banned from trading',
    lead: BAN_NOTICE_LEAD,
    // not-a-refusal: says what the trade ban means, on its own notice
    means: "You can't start or accept new trades. Trades you already started carry on, and you can still log in, look at offers and use your wallets.",
  },
  suspension: {
    page: 'Account suspended',
    chip: 'Suspension',
    title: 'Your account has been suspended',
    lead: SUSPENSION_NOTICE_LEAD,
    // not-a-refusal: says what the suspension means, on its own notice
    means: "You can't use X2F until the suspension is lifted. You can still finish trades and disputes that are already under way.",
  },
  lifetime: {
    page: 'Account banned',
    chip: 'Lifetime ban',
    title: 'Your account has been permanently banned',
    lead: BAN_NOTICE_LEAD,
    // not-a-refusal: says what the lifetime ban means, on its own notice
    means: "This ban is permanent: you can't use X2F again. You can still finish trades and disputes that are already under way.",
  },
};

/** The reason line for a reason code the trader app does not know (a newer API): never an empty notice. COPY-UNSIGNED */
export const BAN_REASON_UNKNOWN = 'Ask a moderator for the details';

/**
 * The end line for a ban whose end the trader app could not read (review follow-up): no date, and
 * never "Permanent". The Ban-Notice board has no such state. COPY-UNSIGNED, DESIGNER-REVIEW
 */
export const BAN_END_UNKNOWN = 'Ask a moderator for the end date';

/** The notice's labels: the reason, and the end ("Lifted automatically" for a suspension). COPY-UNSIGNED */
export const BAN_REASON_LABEL = 'Reason';
export function banEndLabel(tier: BanTier): 'Lifted automatically' | 'Ends' {
  return tier === 'suspension' ? 'Lifted automatically' : 'Ends';
}

/** The notice's reason line. COPY-UNSIGNED */
export function banReasonText(reasonCode: BanReasonCode | null): string {
  return reasonCode !== null ? BAN_REASON_TEXT[reasonCode] : BAN_REASON_UNKNOWN;
}

/** The notice's end line: "Permanent", the end not known here, or the exact end. COPY-UNSIGNED */
export function banEndText(b: { kind: 'trade' | 'site'; until: string | null; permanent: boolean }): string {
  if (b.until === null) return b.permanent ? 'Permanent' : BAN_END_UNKNOWN;
  return banTier(b) === 'suspension'
    ? `Your suspension will be lifted automatically on ${formatDateTime(b.until)}.`
    : `Your trade ban ends on ${formatDateTime(b.until)}.`;
}

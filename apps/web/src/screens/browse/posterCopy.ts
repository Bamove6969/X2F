/**
 * The offer card's words for a poster that the sign-up's trader card preview also shows (review of
 * wip/lead-note-196, owner demo note #199): the amber New badge a member wears until Graduated, and
 * the trade count. In their own module so the setup screens take them without OfferCard's CSS.
 */
import { BADGES as REP_BADGES } from '@x2f/reputation';
import type { IconName } from '../../ui/icons.js';

export interface BadgeInfo {
  label: string;
  icon: IconName;
  tone: 'escrow' | 'caution';
  meaning: string;
}

/**
 * A catalogue meaning from @x2f/reputation as it reads after "Label · " in the card's badge list:
 * the first letter in lower case ("Trading on X2F for 1+ year" reads "trading on X2F for 1+ year").
 */
export function midSentence(meaning: string): string {
  return meaning.charAt(0).toLowerCase() + meaning.slice(1);
}

/** The label, tone and meaning are @x2f/reputation's `new` entry; only the web icon is this app's. */
export const NEW_BADGE: BadgeInfo = { label: REP_BADGES.new.label, icon: 'sprout', tone: REP_BADGES.new.tone, meaning: midSentence(REP_BADGES.new.meaning) };

/** The word after a completed-trade count on the card: "1 trade", "0 trades", "212 trades". */
export function tradesWord(n: number): 'trade' | 'trades' {
  return n === 1 ? 'trade' : 'trades';
}

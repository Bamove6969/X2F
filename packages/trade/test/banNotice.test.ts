// Backlog 12 Nov §6 (StaffBan): the ban notice's words, shared by the trader app's notice (apps/web
// AccountBanned) and the staff app's ban preview (apps/staff-web AccountActions). COPY-UNSIGNED
import { describe, expect, it } from 'vitest';
import { BAN_END_UNKNOWN, BAN_REASON_TEXT, BAN_REASON_UNKNOWN, BAN_TIER_COPY, banEndLabel, banEndText, banReasonText, banTier } from '../src/index.js';

describe('banNotice', () => {
  it('reads the tier from the kind and the end (owner, 28 Nov 2026)', () => {
    expect(banTier({ kind: 'trade', until: null })).toBe('trade');
    expect(banTier({ kind: 'trade', until: '2026-11-19T12:00:00.000Z' })).toBe('trade');
    expect(banTier({ kind: 'site', until: '2026-11-19T12:00:00.000Z' })).toBe('suspension');
    expect(banTier({ kind: 'site', until: null })).toBe('lifetime');
    // An end not known here (not permanent) is never read as a lifetime ban.
    expect(banTier({ kind: 'site', until: null, permanent: false })).toBe('suspension');
  });
  it('words the end line as the notice shows it, with the one date format', () => {
    expect(banEndText({ kind: 'site', until: '2026-11-19T12:00:00.000Z', permanent: false })).toBe('Your suspension will be lifted automatically on 19 Nov 2026, 12:00 UTC.');
    expect(banEndText({ kind: 'trade', until: '2026-11-14T14:05:00.000Z', permanent: false })).toBe('Your trade ban ends on 14 Nov 2026, 14:05 UTC.');
    expect(banEndText({ kind: 'site', until: null, permanent: true })).toBe('Permanent');
    expect(banEndText({ kind: 'trade', until: null, permanent: true })).toBe('Permanent');
    expect(banEndText({ kind: 'site', until: null, permanent: false })).toBe(BAN_END_UNKNOWN);
    expect(banEndLabel('suspension')).toBe('Lifted automatically');
    expect(banEndLabel('trade')).toBe('Ends');
    expect(banEndLabel('lifetime')).toBe('Ends');
  });
  it('has the four general reasons (w11-102) and a line for an unknown one', () => {
    expect(BAN_REASON_TEXT).toEqual({
      terms: 'Breaking the Terms of Service',
      'trade-problems': 'Problems in trades',
      abuse: 'Abuse of other traders',
      'account-security': 'Account security',
    });
    expect(banReasonText('abuse')).toBe('Abuse of other traders');
    expect(banReasonText(null)).toBe(BAN_REASON_UNKNOWN);
    expect(Object.keys(BAN_TIER_COPY).sort()).toEqual(['lifetime', 'suspension', 'trade']);
  });
});

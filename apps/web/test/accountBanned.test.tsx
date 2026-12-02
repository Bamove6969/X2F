// @vitest-environment happy-dom
// Plan 4 Task 27 (2026-10-29b) and D-020 (owner G39): the ban notice. Every string is COPY-UNSIGNED
// (the owner's draft; design words it).
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { banTier, parseBanNotice } from '../src/api/ban.js';
import {
  AccountBanned, BAN_END_UNKNOWN, BAN_NOTICE_LEAD, BAN_REASON_TEXT, BAN_REASON_UNKNOWN, BAN_TIER_COPY, BAN_UNFINISHED_LEAD, SUSPENSION_NOTICE_LEAD, type BanNotice,
} from '../src/screens/account/AccountBanned.js';
import { render } from './render.js';

const CONTACTS = { moderatorUrl: null, matrixUrl: 'https://matrix.to/#/#x2f-mods:matrix.org', telegramUrl: 'https://t.me/x2f_mods' };

function mount(n: BanNotice) {
  return render(
    <MemoryRouter>
      <AccountBanned notice={n} />
    </MemoryRouter>,
  );
}

describe('AccountBanned (Task 27, D-020)', () => {
  it("owner, 28 Nov 2026: a Suspension (timed site ban) says suspended, the general reason, the implemented date, the auto-lift date, and the moderator links", () => {
    const { host } = mount({
      bans: [{ kind: 'site', reasonCode: 'trade-problems', until: '2026-11-19T12:00:00.000Z', permanent: false, implementedAt: '2026-11-12T09:30:00.000Z' }],
      contacts: CONTACTS,
    });
    expect(host.querySelector('.x2f-frozen__page')?.textContent).toBe('Account suspended');
    expect(host.querySelector('h1')?.textContent).toBe('Your account has been suspended');
    expect(host.textContent).toContain('Suspension');
    expect(host.textContent).toContain(SUSPENSION_NOTICE_LEAD);
    expect(SUSPENSION_NOTICE_LEAD).toBe("We're sorry, but your account has been suspended. If you feel this has been done in error, please reach out to a moderator and ask to speak to a moderator for further details.");
    expect(host.querySelector('[data-part="ban-reason"]')?.textContent).toBe(BAN_REASON_TEXT['trade-problems']);
    expect(host.querySelector('[data-part="ban-implemented"]')?.textContent).toBe('12 Nov 2026, 09:30 UTC');
    expect(host.querySelector('[data-part="ban-end"]')?.textContent).toBe('Your suspension will be lifted automatically on 19 Nov 2026, 12:00 UTC.');
    expect(host.querySelector('[data-part="ban-end"]')?.previousElementSibling?.textContent).toBe('Lifted automatically');
    expect(host.querySelector('[data-part="ban-means"]')?.textContent).toBe(BAN_TIER_COPY.suspension.means);
    expect(BAN_TIER_COPY.suspension.means).toBe("You can't use X2F until the suspension is lifted. You can still finish trades and disputes that are already under way.");
    // A site-banned person does log in (that is how they reach this notice): never "can't log in".
    for (const t of Object.values(BAN_TIER_COPY)) expect(t.means).not.toContain('log in to X2F');
    const links = [...host.querySelectorAll('a[data-part="ban-contact"]')].map((a) => [a.textContent, a.getAttribute('href')]);
    expect(links).toEqual([['Matrix', CONTACTS.matrixUrl], ['Telegram', CONTACTS.telegramUrl]]);
  });

  it('owner, 28 Nov 2026: a Lifetime ban (site ban, no end) says it is permanent, with its implemented date; no links when none are set', () => {
    const { host } = mount({
      bans: [{ kind: 'site', reasonCode: 'abuse', until: null, permanent: true, implementedAt: '2026-11-01T08:00:00.000Z' }],
      contacts: { moderatorUrl: null, matrixUrl: null, telegramUrl: null },
    });
    expect(host.querySelector('.x2f-frozen__page')?.textContent).toBe('Account banned');
    expect(host.querySelector('h1')?.textContent).toBe('Your account has been permanently banned');
    expect(host.textContent).toContain('Lifetime ban');
    expect(host.textContent).toContain(BAN_NOTICE_LEAD);
    expect(BAN_NOTICE_LEAD).toBe("We're sorry, but your account has been banned. If you feel this has been done in error, please reach out to a moderator and ask to speak to a moderator for further details.");
    expect(host.querySelector('[data-part="ban-implemented"]')?.textContent).toBe('1 Nov 2026, 08:00 UTC');
    expect(host.querySelector('[data-part="ban-end"]')?.textContent).toBe('Permanent');
    expect(host.querySelector('[data-part="ban-means"]')?.textContent).toBe("This ban is permanent: you can't use X2F again. You can still finish trades and disputes that are already under way.");
    expect(host.textContent).not.toContain('suspended');
    expect(host.querySelectorAll('a[data-part="ban-contact"]')).toHaveLength(0);
  });

  it('owner, 28 Nov 2026: a Trade ban says new trades are blocked and what is already started can be finished', () => {
    const { host } = mount({
      bans: [{ kind: 'trade', reasonCode: 'terms', until: '2026-11-19T12:00:00.000Z', permanent: false, implementedAt: '2026-11-12T09:30:00.000Z' }],
      contacts: CONTACTS,
    });
    expect(host.querySelector('.x2f-frozen__page')?.textContent).toBe('Trade ban');
    expect(host.querySelector('h1')?.textContent).toBe('Your account has been banned from trading');
    expect(host.querySelector('[data-part="ban-reason"]')?.textContent).toBe(BAN_REASON_TEXT.terms);
    expect(host.querySelector('[data-part="ban-implemented"]')?.textContent).toBe('12 Nov 2026, 09:30 UTC');
    expect(host.querySelector('[data-part="ban-end"]')?.textContent).toBe('Your trade ban ends on 19 Nov 2026, 12:00 UTC.');
    expect(host.querySelector('[data-part="ban-means"]')?.textContent).toBe(
      "You can't start or accept new trades. Trades you already started carry on, and you can still log in, look at offers and use your wallets.",
    );
    expect(host.textContent).not.toContain('suspended');
    // A trade ban for good says Permanent.
    expect(mount({ bans: [{ kind: 'trade', reasonCode: 'terms', until: null, permanent: true }], contacts: CONTACTS }).host.querySelector('[data-part="ban-end"]')?.textContent).toBe('Permanent');
  });

  it('a trade ban and a site ban together: the site ban (it says more) is shown', () => {
    const { host } = mount({
      bans: [
        { kind: 'trade', reasonCode: 'terms', until: null, permanent: true, implementedAt: '2026-11-01T08:00:00.000Z' },
        { kind: 'site', reasonCode: 'abuse', until: '2026-11-19T12:00:00.000Z', permanent: false, implementedAt: '2026-11-12T09:30:00.000Z' },
      ],
      contacts: CONTACTS,
    });
    expect(host.querySelector('h1')?.textContent).toBe('Your account has been suspended');
    expect(host.querySelector('[data-part="ban-implemented"]')?.textContent).toBe('12 Nov 2026, 09:30 UTC');
  });

  it('review: an unknown reason code keeps the ban (never an empty notice, which would loop through the 403 redirect) and shows a generic reason', () => {
    const n = parseBanNotice({
      bans: [{ kind: 'site', reasonCode: 'some-new-reason', until: '2026-11-19T12:00:00.000Z', permanent: false, implementedAt: '2026-11-12T09:30:00.000Z' }],
      contacts: CONTACTS,
    });
    expect(n.bans).toEqual([{ kind: 'site', reasonCode: null, until: '2026-11-19T12:00:00.000Z', permanent: false, implementedAt: '2026-11-12T09:30:00.000Z' }]);
    expect(parseBanNotice({ bans: [{ kind: 'trade', reasonCode: 42, until: null }], contacts: CONTACTS }).bans).toEqual([{ kind: 'trade', reasonCode: null, until: null, permanent: true }]);
    const { host } = mount(n);
    expect(host.querySelector('h1')?.textContent).toBe('Your account has been suspended');
    expect(host.querySelector('[data-part="ban-reason"]')?.textContent).toBe(BAN_REASON_UNKNOWN);
    expect(host.querySelector('[data-part="ban-end"]')?.textContent).toBe('Your suspension will be lifted automatically on 19 Nov 2026, 12:00 UTC.');
  });

  it('review: a trade ban that outlasts the suspension says it continues until its date, or for good; one that ends first says nothing', () => {
    const SUSP = { kind: 'site', reasonCode: 'abuse', until: '2026-11-19T12:00:00.000Z', permanent: false, implementedAt: '2026-11-12T09:30:00.000Z' } as const;
    const after = (trade: BanNotice['bans'][number]) => mount({ bans: [trade, SUSP], contacts: CONTACTS }).host.querySelector('[data-part="ban-trade-after"]')?.textContent ?? null;
    expect(after({ kind: 'trade', reasonCode: 'terms', until: '2026-12-19T12:00:00.000Z', permanent: false })).toBe(
      'After the suspension is lifted, your trade ban continues until 19 Dec 2026, 12:00 UTC, so new trades stay off until then.',
    );
    expect(after({ kind: 'trade', reasonCode: 'terms', until: null, permanent: true })).toBe('After the suspension is lifted, your trade ban continues for good, so new trades stay off.');
    expect(after({ kind: 'trade', reasonCode: 'terms', until: '2026-11-15T12:00:00.000Z', permanent: false })).toBeNull();
    expect(after({ kind: 'trade', reasonCode: 'terms', until: SUSP.until, permanent: false })).toBeNull();
    // A suspension alone, or a lifetime ban with a trade ban (the site ban never ends): no such line.
    expect(mount({ bans: [SUSP], contacts: CONTACTS }).host.querySelector('[data-part="ban-trade-after"]')).toBeNull();
    expect(
      mount({ bans: [{ kind: 'trade', reasonCode: 'terms', until: null, permanent: true }, { kind: 'site', reasonCode: 'abuse', until: null, permanent: true }], contacts: CONTACTS })
        .host.querySelector('[data-part="ban-trade-after"]'),
    ).toBeNull();
  });

  it('an older API without implementedAt: no implemented line, the rest as before', () => {
    const { host } = mount({ bans: [{ kind: 'site', reasonCode: 'abuse', until: '2026-11-19T12:00:00.000Z', permanent: false }], contacts: CONTACTS });
    expect(host.querySelector('[data-part="ban-implemented"]')).toBeNull();
    expect(host.querySelector('h1')?.textContent).toBe('Your account has been suspended');
  });

  it('the tiers: a trade ban (timed or not), a timed site ban is a suspension, a site ban with no end a lifetime ban', () => {
    expect(banTier({ kind: 'trade', until: '2026-11-19T12:00:00.000Z' })).toBe('trade');
    expect(banTier({ kind: 'trade', until: null })).toBe('trade');
    expect(banTier({ kind: 'site', until: '2026-11-19T12:00:00.000Z' })).toBe('suspension');
    expect(banTier({ kind: 'site', until: null })).toBe('lifetime');
    expect(banTier({ kind: 'site', until: null, permanent: true })).toBe('lifetime');
    // An end the app could not read: a suspension, never a lifetime ban.
    expect(banTier({ kind: 'site', until: null, permanent: false })).toBe('suspension');
  });

  it('api/ban.ts reads the notice: implementedAt kept when it is a moment, dropped otherwise; an unknown kind is a site ban, an unreadable end is not known', () => {
    const n = parseBanNotice({
      bans: [
        { kind: 'site', reasonCode: 'abuse', until: '2026-11-19T12:00:00.000Z', permanent: false, implementedAt: '2026-11-12T09:30:00.000Z' },
        { kind: 'trade', reasonCode: 'terms', until: null, permanent: true, implementedAt: 'yesterday' },
        { kind: 'other', reasonCode: 'abuse', until: null, permanent: true },
        { kind: 'site', reasonCode: 'abuse', until: 'soon', permanent: false },
      ],
      unfinished: [{ code: 'K7M2-9QXA-4FTR-8WPN', dispute: true }],
      contacts: { moderatorUrl: 'https://example.org/mods', matrixUrl: null },
    });
    expect(n).toEqual({
      bans: [
        { kind: 'site', reasonCode: 'abuse', until: '2026-11-19T12:00:00.000Z', permanent: false, implementedAt: '2026-11-12T09:30:00.000Z' },
        { kind: 'trade', reasonCode: 'terms', until: null, permanent: true },
        { kind: 'site', reasonCode: 'abuse', until: null, permanent: true },
        { kind: 'site', reasonCode: 'abuse', until: null, permanent: false },
      ],
      unfinished: [{ code: 'K7M2-9QXA-4FTR-8WPN', dispute: true }],
      contacts: { moderatorUrl: 'https://example.org/mods', matrixUrl: null, telegramUrl: null },
    });
    expect(parseBanNotice(null)).toEqual({ bans: [], contacts: { moderatorUrl: null, matrixUrl: null, telegramUrl: null } });
  });

  it('review follow-up: bans the app cannot fully read never empty the notice (an empty one loops through the 403 redirect)', () => {
    // Every ban with an unknown kind or an unreadable end: all kept.
    const n = parseBanNotice({
      bans: [
        { kind: 'account-freeze', reasonCode: 'abuse', until: null },
        { reasonCode: 'terms', until: '2026-11-19T12:00:00.000Z' },
        { kind: 'trade', reasonCode: 'terms', until: 'next Tuesday' },
        { kind: 'site', reasonCode: 'abuse', until: 1763553600000 },
        { kind: 'site', reasonCode: 'abuse' },
      ],
      contacts: CONTACTS,
    });
    expect(n.bans).toEqual([
      { kind: 'site', reasonCode: 'abuse', until: null, permanent: true },
      { kind: 'site', reasonCode: 'terms', until: '2026-11-19T12:00:00.000Z', permanent: false },
      { kind: 'trade', reasonCode: 'terms', until: null, permanent: false },
      { kind: 'site', reasonCode: 'abuse', until: null, permanent: false },
      { kind: 'site', reasonCode: 'abuse', until: null, permanent: false },
    ]);
    // An unknown kind alone: shown as a site ban (a notice, the safe reading).
    const unknownKind = parseBanNotice({ bans: [{ kind: 'newer-kind', reasonCode: 'abuse', until: '2026-11-19T12:00:00.000Z' }], contacts: CONTACTS });
    expect(unknownKind.bans).toHaveLength(1);
    expect(mount(unknownKind).host.querySelector('h1')?.textContent).toBe('Your account has been suspended');
  });

  it('follow-up: a bans entry that is not an object is a generic site ban with no end shown, never dropped and never "Permanent"', () => {
    const generic = { kind: 'site', reasonCode: null, until: null, permanent: false };
    const n = parseBanNotice({ bans: [null, 'site', 42, ['trade'], true], contacts: CONTACTS });
    expect(n.bans).toEqual([generic, generic, generic, generic, generic]);
    // Kept beside a readable ban, in place.
    const mixed = parseBanNotice({ bans: [{ kind: 'trade', reasonCode: 'terms', until: null }, null], contacts: CONTACTS });
    expect(mixed.bans).toEqual([{ kind: 'trade', reasonCode: 'terms', until: null, permanent: true }, generic]);
    // Alone: a notice (never empty, so the 403 redirect cannot loop), a suspension with no end date.
    const alone = parseBanNotice({ bans: [null], contacts: CONTACTS });
    expect(banTier(alone.bans[0]!)).toBe('suspension');
    const host = mount(alone).host;
    expect(host.querySelector('h1')?.textContent).toBe('Your account has been suspended');
    expect(host.querySelector('[data-part="ban-end"]')?.textContent).toBe(BAN_END_UNKNOWN);
    expect(host.textContent).not.toMatch(/permanent/i);
  });

  it('review follow-up: an end the app cannot read shows no date and a generic line, never "Permanent"', () => {
    expect(BAN_END_UNKNOWN).toBe('Ask a moderator for the end date');
    const susp = parseBanNotice({ bans: [{ kind: 'site', reasonCode: 'abuse', until: 'soon' }], contacts: CONTACTS });
    expect(banTier(susp.bans[0]!)).toBe('suspension');
    const s1 = mount(susp).host;
    expect(s1.querySelector('h1')?.textContent).toBe('Your account has been suspended');
    expect(s1.querySelector('[data-part="ban-end"]')?.textContent).toBe(BAN_END_UNKNOWN);
    expect(s1.textContent).not.toMatch(/permanent/i);
    const trade = parseBanNotice({ bans: [{ kind: 'trade', reasonCode: 'terms', until: 'soon' }], contacts: CONTACTS });
    const t1 = mount(trade).host;
    expect(t1.querySelector('[data-part="ban-end"]')?.textContent).toBe(BAN_END_UNKNOWN);
    expect(t1.textContent).not.toMatch(/permanent/i);
    // A trade ban with an end not known, beside a suspension: no "continues for good" line.
    const both = parseBanNotice({
      bans: [{ kind: 'trade', reasonCode: 'terms', until: 'soon' }, { kind: 'site', reasonCode: 'abuse', until: '2026-11-19T12:00:00.000Z' }],
      contacts: CONTACTS,
    });
    expect(mount(both).host.querySelector('[data-part="ban-trade-after"]')).toBeNull();
  });

  it('review S1: a site ban with unfinished trades lists each with a link to its room, or its dispute', () => {
    const { host } = mount({
      bans: [{ kind: 'site', reasonCode: 'abuse', until: null, permanent: true }],
      unfinished: [{ code: 'K7M2-9QXA-4FTR-8WPN', dispute: false }, { code: 'AB2C-3DEF-4GHJ-5KMN', dispute: true }],
      contacts: CONTACTS,
    });
    const section = host.querySelector('[data-part="ban-unfinished"]')!;
    expect(section.textContent).toContain(BAN_UNFINISHED_LEAD);
    const links = [...section.querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href')]);
    expect(links).toEqual([
      ['Trade K7M2-9QXA-4FTR-8WPN', '/trade/K7M2-9QXA-4FTR-8WPN'],
      ['Dispute on trade AB2C-3DEF-4GHJ-5KMN', '/trade/AB2C-3DEF-4GHJ-5KMN/dispute'],
    ]);
    // Nothing unfinished (or an older API without the field): no list.
    expect(mount({ bans: [{ kind: 'site', reasonCode: 'abuse', until: null, permanent: true }], unfinished: [], contacts: CONTACTS }).host.querySelector('[data-part="ban-unfinished"]')).toBeNull();
    expect(mount({ bans: [{ kind: 'site', reasonCode: 'abuse', until: null, permanent: true }], contacts: CONTACTS }).host.querySelector('[data-part="ban-unfinished"]')).toBeNull();
  });

  it('the four general reasons have their words, and only those', () => {
    expect(Object.keys(BAN_REASON_TEXT).sort()).toEqual(['abuse', 'account-security', 'terms', 'trade-problems']);
  });
});

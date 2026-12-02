// @vitest-environment happy-dom
// The offer card's badges are @x2f/reputation's catalogue (Plan 5 Task 2), not a hand copy. This
// replaces the Task 16 tripwire that waited for an `apps/api/src/traders/badges.ts` that was never
// going to land: the API earns badges from `packages/reputation/src/badges.ts` (traders/summary.ts).
import { BADGES, earnedBadges, type BadgeFacts, type CatalogueId } from '@x2f/reputation';
import { describe, expect, it } from 'vitest';
import { MemoryRouter } from 'react-router';
import { boardBuyOffers, boardSellOffers } from '../src/fixtures/boards.js';
import { parseOffers, type Offer } from '../src/screens/browse/api.js';
import { CARD_BADGES, OfferCard } from '../src/screens/browse/OfferCard.js';
import { midSentence, NEW_BADGE } from '../src/screens/browse/posterCopy.js';
import { SELL_COPY } from '../src/screens/browse/SellCopy.js';
import { badgeFromApi } from '../src/ui/Badges.js';
import { fire, render } from './render.js';

const NOW = new Date('2026-10-24T12:00:00Z');
const CATALOGUE = Object.keys(BADGES) as CatalogueId[];

/** Facts that earn every catalogue badge the facts can earn at once (the top milestone and veteran step). */
const ALL_FACTS: BadgeFacts = {
  stage: 'starter',
  completedTrades: 1000,
  positivePct: 100,
  ratedReviews: 1000,
  fastPayments: 1000,
  lostDisputes: 0,
  accountCreatedAt: new Date('2020-01-01T00:00:00Z'),
  hasPgp: true,
  hasSecurityKey: true,
  pastRep: [{ id: 'c1', site: 'LocalMonero', trades: 1240 }],
};

describe('the web badge list and @x2f/reputation stay in sync', () => {
  it('the card knows exactly the catalogue ids, New aside (the card shows New from the stage)', () => {
    expect(Object.keys(CARD_BADGES).sort()).toEqual(CATALOGUE.filter((id) => id !== 'new').sort());
  });

  it("every card badge has the catalogue's label and tone, and its meaning mid-sentence", () => {
    for (const id of CATALOGUE.filter((i) => i !== 'new')) {
      const web = CARD_BADGES[id]!;
      expect({ id, label: web.label, tone: web.tone, meaning: web.meaning }).toEqual({ id, label: BADGES[id].label, tone: BADGES[id].tone, meaning: midSentence(BADGES[id].meaning) });
    }
  });

  it("New is the catalogue's New", () => {
    expect(NEW_BADGE).toMatchObject({ label: BADGES.new.label, tone: BADGES.new.tone, meaning: midSentence(BADGES.new.meaning) });
  });

  it('every id the API can earn is either on the card or a past-rep claim', () => {
    const earned = earnedBadges(ALL_FACTS, NOW);
    const off = earned.filter((id) => id !== 'new' && !Object.hasOwn(CARD_BADGES, id));
    expect(off).toEqual(['past-rep:c1']);
  });

  it('the kit badge set (ui/Badges.tsx) maps every catalogue id', () => {
    expect(CATALOGUE.filter((id) => badgeFromApi(id) === null)).toEqual([]);
  });

  it("the boards' example badges (and so the Playwright stubs) use catalogue ids only", () => {
    const ids = [...boardSellOffers(NOW), ...boardBuyOffers(NOW)].flatMap((o) => (o as { poster: { badges: string[] } }).poster.badges);
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.filter((id) => !(CATALOGUE as string[]).includes(id))).toEqual([]);
  });
});

describe('past-rep:<id> on the card: left off (the summary has no site or trade count to word it, spec 5.5)', () => {
  const mira = (): Offer => parseOffers(boardSellOffers(NOW)).find((o) => o.poster.displayName === 'mira.k')!;
  const card = (offer: Offer) =>
    render(
      <MemoryRouter>
        <OfferCard offer={offer} currency="USD" copy={SELL_COPY} primary={false} now={NOW} />
      </MemoryRouter>,
    );
  const labels = (host: HTMLElement) => [...host.querySelectorAll('.x2f-badge')].map((b) => b.textContent);

  it('a featured past-rep claim is not shown, does not count, and frees its place instead of promoting an On hover badge', () => {
    const m = mira();
    const { host } = card({ ...m, poster: { ...m.poster, badges: ['past-rep:c1', 'trusted', 'fast', 'pgp'], featuredBadges: 2 } });
    expect(labels(host)).toEqual(['Trusted']);
    const more = host.querySelector<HTMLButtonElement>('button[aria-label="Show all 3 badges"]')!;
    expect(more.textContent).toBe('+2');
    fire(more, new MouseEvent('click', { bubbles: true }));
    const rows = [...host.querySelector('[role="tooltip"]')!.querySelectorAll('strong')].map((b) => b.textContent);
    expect(rows).toEqual(['Trusted', 'Fast', 'PGP verified']);
  });

  it('a past-rep claim in More is not shown either', () => {
    const m = mira();
    const { host } = card({ ...m, poster: { ...m.poster, badges: ['trusted', 'fast', 'past-rep:c1'], featuredBadges: 2 } });
    expect(labels(host)).toEqual(['Trusted', 'Fast']);
    expect(host.querySelector('button[aria-label^="Show all"]')).toBeNull();
  });
});

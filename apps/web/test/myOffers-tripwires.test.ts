// TRIPWIRES for My offers (Plan 3 Task 36), local tree only. Each fails once what it waits for is
// in this tree: then do what its message says and delete that tripwire.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const has = (p: string): boolean => existsSync(ROOT + p);

/**
 * Claude Design's board (2026-10-29) is in docs/design-boards/MyOffers.dc.html (the design record,
 * merged onto main from wip/design-brief on 26 Nov 2026 as an archive). Like the other design
 * tripwires, this waits for the board to be taken onto the line: the parity boards in design/x2f-app/.
 */
const BOARDS = ['design/x2f-app/MyOffers.dc.html'];

describe('My offers waits for its board', () => {
  it('NEEDS_DESIGN_MYOFFERS: the MyOffers board is not on the main line yet', () => {
    // Built to the boards from kit parts (design review 1 Nov 2026, shots 31-35): real switches,
    // 24 px tick boxes on one grid, the selection bar in the footer above the tab bar, the hold in
    // caution, the three stat tiles (on, selling, buying); on Desktop (MyOffers-Wide) the count
    // over the title, Post an offer in the header row, the selection bar above the table, and the
    // table (myoffers/OfferTable.tsx: tick box, On switch, side tile with title and methods, Price,
    // Per trade, Status). Not built: the per-offer Edit link and column (no edit screen until Task
    // 35); the currency chips (flag and code) and the no-rate states (struck chip, "Can't go live");
    // the "N payment types" drop-down with each method's price change; the phone cards' side tiles;
    // the hold notice's "Open your dispute" link (MY_OFFERS_HOLD keeps the build's words). Review
    // M4's hidden-reason lines ("On, hidden while trading is paused") are still not on the board:
    // ask Claude Design. When the board is in design/x2f-app: add expectParity for MyOffers and
    // MyOffers-Wide to e2e/myOffers.spec.ts and delete this tripwire.
    for (const b of BOARDS) expect(has(b), `The My offers board landed at ${b}: build MyOffers.tsx to it and add parity`).toBe(false);
  });
  // NEEDS_CANTDOTHAT_MYOFFERS retired 2026-10-29: Plan 5 Task 21 landed; trading-hold and
  // too-many-offers open CantDoThat (MyOffers.tsx, cantDoCodes.ts myOffersCantDoText).
});

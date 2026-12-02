// TRIPWIRES for Task 37's web side (the trader-to-trader block). They read the local tree only:
// each fails when what it waits for lands, then build that part and delete the check.
// (NEEDS_TASK_20_BLOCK_UI is retired 2026-10-30: ChatPanel shows BlockAction under its notice,
// test/chatPanel.test.tsx "ChatPanel: block (Task 37)".)
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

describe('Task 37 web still waits for its design', () => {
  it('NEEDS_DESIGN_BLOCK: the Block board is not in the app canvas (design/x2f-app) yet (brief item 14)', () => {
    // Claude Design's boards are in docs/design-boards/Block.dc.html and Block-Wide.dc.html (the
    // design record, merged onto main 26 Nov 2026; views: profile, chat, settings; the confirm
    // sheet). Built to them with kit parts: settings/Blocked.tsx (/settings/blocked, "Blocked users",
    // the owner's p7-6 rename; each row's date and time, Add a note / Edit note and Save, Unblock
    // with Undo), settings/BlockAction.tsx (the confirm Sheet with its optional "Note (only you see
    // it)"), on the quote and in the trade chat. Not built: the profile view (Plan 5's profile), the
    // More menu on the profile and the chat header (BlockAction is a plain "Block <name>" button), the
    // Blocked chip with Unblock on a blocked trader's profile and chat, and the What-blocking-does
    // line "open their profile or your trade chat with them and tap More" (kept as "open one of
    // their offers and tap Block" until the More menu exists). When the board lands in
    // design/x2f-app/ with a reference: build those, add expectParity to e2e/block.spec.ts, have the
    // owner sign off blockCopy.ts (COPY-UNSIGNED), link Blocked users from the Profile tab, and
    // delete this check.
    const boards = readdirSync(`${ROOT}design/x2f-app`).filter((f) => /block/i.test(f));
    expect(boards, 'a block board landed: build to it').toEqual([]);
  });
});

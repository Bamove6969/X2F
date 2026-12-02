// TRIPWIRE for Plan 4 Task 28 (News): the owner's rule of 2026-10-29 is that Claude Design owns all
// aesthetics. The News boards are in docs/design-boards/News.dc.html and News-Wide.dc.html (the
// design record, merged onto main 26 Nov 2026), and News.tsx / NewsPost.tsx are built to them from
// UI-kit parts: Close News, "3 new · 4 posts", Mark all as read, "Newest first", collapsible posts
// (new on surface with "New", read outlined with "Read"), "Don't show me this again" after a login,
// Continue, and Site news (ui/NewsBell.tsx, the bell with its dot). Not built: the board's 40 px
// icon tile per post, whose glyph says what the post is about (a post has no topic to pick it from).
// Like the other design tripwires, this waits for the board to be taken onto the line (the parity
// boards in design/x2f-app/): then add `expectParity(page, 'News')` at PHONE_VIEWPORTS to
// e2e/news.spec.ts, restyle to the board's pixels if parity says so, and delete this test.
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const BOARDS = `${ROOT}design/x2f-app/`;

describe('Task 28 stand-ins', () => {
  it('NEEDS_DESIGN_NEWS: the News board is not in design/x2f-app yet, so News.tsx carries no styling of its own', () => {
    const canvas = JSON.parse(readFileSync(`${BOARDS}canvas.json`, 'utf8')) as { boards: Record<string, unknown> };
    const board = Object.keys(canvas.boards).some((b) => /^News/i.test(b)) || existsSync(`${BOARDS}News.dc.html`);
    expect(board, 'The News board landed in design/x2f-app: add parity for News.tsx (see this test)').toBe(false);
    // Until then: no News stylesheet and no inline styles.
    expect(existsSync(`${ROOT}apps/web/src/screens/news.css`) || existsSync(`${ROOT}apps/web/src/screens/News.css`)).toBe(false);
    expect(readFileSync(`${ROOT}apps/web/src/screens/News.tsx`, 'utf8')).not.toMatch(/style=\{/);
    // The post itself lives in NewsPost.tsx (shared with the staff NewsEditor's preview, design 10 Nov 2026).
    expect(readFileSync(`${ROOT}apps/web/src/screens/NewsPost.tsx`, 'utf8')).not.toMatch(/style=\{/);
  });
});

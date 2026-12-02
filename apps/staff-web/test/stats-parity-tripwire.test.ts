// TRIPWIRE for Plan 7 Task 14 (StatsPanel): no board in design/x2f-app/ draws StatsPanel yet
// (StatsPanel.tsx: "DESIGN: needs drawing", reusing StaffPerformance's chart classes and StaffLog's
// table), so apps/staff-web/e2e/stats.spec.ts currently checks only the non-board parity invariants
// via expectStatsParity. Once a StatsPanel / StaffStats board lands in design/x2f-app/, this test
// fails until apps/staff-web/e2e/stats.spec.ts swaps in expectParity(page, 'StatsPanel') (or the
// delivered board name) and its parity reference is captured.
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const BOARDS = `${ROOT}design/x2f-app/`;
const STATS_SPEC = `${ROOT}apps/staff-web/e2e/stats.spec.ts`;
const STATS_SCREEN = `${ROOT}apps/staff-web/src/screens/StatsPanel.tsx`;

const STATS_BOARD_RE = /stats/i;

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

describe('Plan 7 Task 14 stand-ins (StatsPanel)', () => {
  it('NEEDS_PARITY_STATS_PANEL: once a StatsPanel board lands in design/x2f-app/, stats.spec.ts must call expectParity', () => {
    const canvas = JSON.parse(readFileSync(`${BOARDS}canvas.json`, 'utf8')) as { boards: Record<string, unknown> };
    const boardFiles = readdirSync(BOARDS).filter((f) => /\.dc\.html$/i.test(f) && STATS_BOARD_RE.test(f));
    const canvasBoards = Object.keys(canvas.boards).filter((b) => STATS_BOARD_RE.test(b));
    const found = [...new Set([...boardFiles, ...canvasBoards])].sort();

    if (found.length > 0) {
      const specCode = stripComments(readFileSync(STATS_SPEC, 'utf8'));
      const callsExpectParity = /\bexpectParity\s*\(/.test(specCode);
      expect(
        callsExpectParity,
        `Stats board landed in design/x2f-app/ (${found.join(', ')}): swap expectStatsParity in apps/staff-web/e2e/stats.spec.ts for expectParity(page, 'StatsPanel') (matching the board name) and capture its parity reference.`,
      ).toBe(true);
    } else {
      // Until a board lands, StatsPanel carries no inline styles and no stylesheet of its own.
      const src = readFileSync(STATS_SCREEN, 'utf8');
      expect(src, 'StatsPanel.tsx').not.toMatch(/style=\{/);
      expect(src, 'StatsPanel.tsx').not.toMatch(/import '\.\/[^']+\.css'/);
    }
  });
});

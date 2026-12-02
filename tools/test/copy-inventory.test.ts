import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PARTLY_MARK, PAYMENT_PROFILES, REPO_ROOT, collectUnsignedCopy, renderUnsignedMarkdown, scanHtmlPage, scanPaymentProfiles, scanUnsignedSource, screenForFile } from '../copy-inventory.js';

describe('copy-inventory (owner p5-1)', () => {
  it('extracts COPY-UNSIGNED strings from declarations, JSX, same-line comments, and across intermediate pragmas', () => {
    const src = [
      'export const OTHER = "Signed line";',
      '// COPY-UNSIGNED: setup welcome copy',
      'export const COPY = {',
      '  heading: "Welcome to X2F",',
      '  // COPY-UNSIGNED: owner note',
      '  // not-a-refusal: explanation only',
      '  hint: "You cannot undo a release.",',
      '};',
      'export function View() {',
      '  return (',
      '    <div>',
      '      {/* COPY-UNSIGNED */}',
      '      <button title="Start tour">Take the tour</button>',
      '      <span>{" Inline unsigned "}</span> {/* COPY-UNSIGNED */}',
      '    </div>',
      '  );',
      '}',
    ].join('\n');

    const items = scanUnsignedSource(src, 'apps/web/src/screens/welcome/WelcomeScreen.tsx');
    expect(items.map((i) => ({ line: i.line, text: i.text }))).toEqual([
      { line: 4, text: 'Welcome to X2F' },
      { line: 7, text: 'You cannot undo a release.' },
      { line: 13, text: 'Start tour' },
      { line: 13, text: 'Take the tour' },
      { line: 14, text: 'Inline unsigned' },
    ]);
    expect(items.every((i) => i.screen.id === 'welcome')).toBe(true);
  });

  it('maps files to their screen/route group', () => {
    expect(screenForFile('apps/web/src/screens/welcome/WelcomeScreen.tsx').route).toContain('/welcome');
    expect(screenForFile('apps/web/src/screens/setup/Backup.tsx').route).toContain('/setup/backup');
    expect(screenForFile('apps/web/src/screens/trade/BuyerPay.tsx').route).toContain('/trade/:id');
    expect(screenForFile('apps/staff-web/src/screens/Login.tsx').id).toBe('staff-web');
    // /verify is its own Profile screen; the rest of screens/profile stays with the trade room.
    expect(screenForFile('apps/web/src/screens/profile/verifyCopy.ts')).toMatchObject({ id: 'profile-verify', route: '`/verify`' });
    expect(screenForFile('apps/web/src/screens/profile/VerifyRecord.tsx').id).toBe('profile-verify');
    expect(screenForFile('apps/web/src/screens/profile/profileCopy.ts').id).toBe('trade-room');
  });

  it('finds known COPY-UNSIGNED lines in the repository across different screens', () => {
    const items = collectUnsignedCopy();
    expect(items.length).toBeGreaterThan(200);

    // Known lines across different screens (matched by file and text, without pinning line numbers):
    expect(
      items.some(
        (i) => i.file === 'apps/web/src/screens/welcome/WelcomeScreen.tsx' && i.text === 'Welcome to X2F',
      ),
    ).toBe(true);
    expect(
      items.some(
        (i) => i.file === 'apps/web/src/screens/setup/Backup.tsx' && i.text === 'Save your recovery code',
      ),
    ).toBe(true);
    expect(
      items.some(
        (i) =>
          i.file === 'apps/web/src/screens/setup/Terms.tsx' &&
          i.text === 'Full Terms of Service',
      ),
    ).toBe(true);
    expect(
      items.some(
        (i) =>
          i.file === 'apps/web/src/screens/auth/sessionCopy.ts' &&
          i.text === 'How long should this session stay logged in?',
      ),
    ).toBe(true);
  });

  it('lists each branch of conditional JSX on its own and never prints code or JSX comments', () => {
    const src = [
      'export function View({ ok }: { ok: boolean }) {',
      '  return (',
      '    // COPY-UNSIGNED: conditional sentence',
      '    <p>',
      "      {/* The board's step 3 note */}",
      '      Your trade {ok ? <>is open</> : <>is closed</>} now.',
      '    </p>',
      '  );',
      '}',
      '// COPY-UNSIGNED: date',
      "export const when = (d: Date) => d.toLocaleString('en-US', { month: 'short' });",
      "export const count = (n: number) => `${n.toLocaleString('en-US')} payment methods`;",
      '// COPY-UNSIGNED: notes',
      'export const NOTE = { a: "research 2026-11-10 (medium): see the docs", b: "See https://example.com" };',
    ].join('\n');
    const items = scanUnsignedSource(src, 'apps/web/src/screens/trade/View.tsx');
    const texts = items.map((i) => i.text);
    expect(texts).toEqual(expect.arrayContaining(['is open', 'is closed', '${n} payment methods']));
    for (const t of texts) {
      expect(t).not.toContain('<');
      expect(t).not.toContain('?(');
      expect(t).not.toContain('/*');
      expect(t).not.toContain('en-US');
      expect(t).not.toMatch(/https?:|^research /);
    }
  });

  // Plan 6 Task 13: the app page's <noscript> notice is copy too, outside apps/web/src.
  it('lists the COPY-UNSIGNED text of apps/web/index.html (the noscript notice), with its line and note', () => {
    const items = collectUnsignedCopy().filter((i) => i.file === 'apps/web/index.html');
    expect(items.map((i) => i.text)).toEqual(['X2F needs JavaScript. In Tor Browser, choose the Safer security level, not Safest.']);
    const lines = readFileSync(join(REPO_ROOT, 'apps/web/index.html'), 'utf8').split('\n');
    expect(lines[items[0]!.line - 1]).toContain('<noscript>');
    expect(lines[items[0]!.commentLine - 1]).toContain('COPY-UNSIGNED');
    expect(items[0]!.screen.id).toBe('shared-shell');
  });

  it('scanHtmlPage: a marker covers the text up to the next comment, never other markup, and must mark something', () => {
    const page = ['<body>', '<!-- Shown first. COPY-UNSIGNED -->', '<p>One <b>bold</b>', 'line.</p>', '<!-- not copy -->', '<p>Signed text</p>', '<script type="module" src="/x.js"></script>', '</body>'].join('\n');
    expect(scanHtmlPage(page, 'apps/web/index.html').map((i) => [i.text, i.line, i.commentLine, i.note])).toEqual([['One bold line.', 3, 2, 'Shown first. COPY-UNSIGNED']]);
    expect(scanHtmlPage(page.replace('COPY-UNSIGNED', 'signed'), 'apps/web/index.html')).toEqual([]);
    expect(() => scanHtmlPage('<body><!-- COPY-UNSIGNED --><script src="/x.js"></script></body>', 'a.html')).toThrow(/marks no text/);
  });

  it('prints each marker note once and flags notes that sign only part of their scope', () => {
    const note = `COPY-UNSIGNED: all of this is unsigned except the slogan; ${'long note '.repeat(30).trim()}`;
    const src = [`// ${note}`, 'export const COPY = {', '  a: "First line",', '  b: "Second line",', '  c: "Third line",', '};'].join('\n');
    const items = scanUnsignedSource(src, 'apps/web/src/screens/auth/Landing.tsx');
    expect(items).toHaveLength(3);
    const md = renderUnsignedMarkdown(items);
    expect(md.split(note).length - 1).toBe(1);
    expect(md.split(PARTLY_MARK).length - 1).toBe(4);
  });

  it('lists each payment profile\'s checkPlace and checkPlaceMine while the note marks them COPY-UNSIGNED', () => {
    const src = [
      '{',
      ' "note": "Profiles (checkPlace \\"your bank account\\"; COPY-UNSIGNED, pending the owner) and more.",',
      ' "profiles": [',
      '  { "id": "ZELLE", "landsIn": "not listed",',
      '   "checkPlace": "your bank account",',
      '   "checkPlaceMine": "my bank account" }',
      ' ]',
      '}',
    ].join('\n');
    const items = scanPaymentProfiles(src);
    expect(items.map((i) => [i.line, i.text, i.commentLine])).toEqual([
      [5, 'your bank account', 2],
      [6, 'my bank account', 2],
    ]);
    expect(items[0]!.note).toBe('checkPlace "your bank account"; COPY-UNSIGNED, pending the owner');
    expect(items.every((i) => i.screen.id === 'trade-room' && i.file === PAYMENT_PROFILES)).toBe(true);
    // Signed (marker gone from the note): nothing listed.
    expect(scanPaymentProfiles(src.replace('COPY-UNSIGNED', 'signed'))).toEqual([]);

    // The repository's file: both places for every profile.
    const repo = collectUnsignedCopy().filter((i) => i.file === PAYMENT_PROFILES);
    const profiles = (JSON.parse(readFileSync(join(REPO_ROOT, PAYMENT_PROFILES), 'utf8')) as { profiles: { checkPlace: string; checkPlaceMine: string }[] }).profiles;
    expect(repo.map((i) => i.text)).toEqual(profiles.flatMap((p) => [p.checkPlace, p.checkPlaceMine]));
  });

  it('lists payment profile places only when the COPY-UNSIGNED parenthetical also mentions checkPlace', () => {
    const profileBlock = [
      ' "profiles": [',
      '  { "id": "ZELLE",',
      '   "checkPlace": "your bank account",',
      '   "checkPlaceMine": "my bank account" }',
      ' ]',
    ].join('\n');

    // COPY-UNSIGNED in a parenthetical about another field, even though checkPlace appears elsewhere in note:
    const otherParen = `{\n "note": "checkPlace is signed; (payWindowMin; COPY-UNSIGNED, pending the owner).",\n${profileBlock}\n}`;
    expect(scanPaymentProfiles(otherParen)).toEqual([]);

    // COPY-UNSIGNED outside any parenthetical:
    const bareMarker = `{\n "note": "checkPlace is COPY-UNSIGNED outside parens.",\n${profileBlock}\n}`;
    expect(scanPaymentProfiles(bareMarker)).toEqual([]);

    // Multiple parentheticals: earlier one has COPY-UNSIGNED for another field, later one has checkPlace + COPY-UNSIGNED:
    const twoParens = `{\n "note": "(payWindowMin; COPY-UNSIGNED) and (checkPlace \\"your bank account\\"; COPY-UNSIGNED).",\n${profileBlock}\n}`;
    const items = scanPaymentProfiles(twoParens);
    expect(items).toHaveLength(2);
    expect(items[0]!.note).toBe('checkPlace "your bank account"; COPY-UNSIGNED');
  });

  it('fails if the number of scanned place entries does not equal parsed profiles × 2', () => {
    // Both keys on the same line as id -> line scan misses them (0 scanned vs 2 expected):
    const inlineProfile = [
      '{',
      ' "note": "Profiles (checkPlace \\"your bank account\\"; COPY-UNSIGNED).",',
      ' "profiles": [',
      '  { "id": "ZELLE", "checkPlace": "your bank account", "checkPlaceMine": "my bank account" }',
      ' ]',
      '}',
    ].join('\n');
    expect(() => scanPaymentProfiles(inlineProfile)).toThrow(/scanned 0 .*expected 2/i);

    // Missing checkPlaceMine (1 scanned vs 2 expected):
    const missingMine = [
      '{',
      ' "note": "Profiles (checkPlace \\"your bank account\\"; COPY-UNSIGNED).",',
      ' "profiles": [',
      '  { "id": "ZELLE",',
      '   "checkPlace": "your bank account" }',
      ' ]',
      '}',
    ].join('\n');
    expect(() => scanPaymentProfiles(missingMine)).toThrow(/scanned 1 .*expected 2/i);
  });

  it('fails instead of returning line 0 when the "note" line is not found', () => {
    // Valid JSON with "note" sharing line 1 with "{", while place keys are on their own lines:
    const sameLineNote = [
      '{ "note": "Profiles (checkPlace \\"your bank account\\"; COPY-UNSIGNED).",',
      ' "profiles": [',
      '  { "id": "ZELLE",',
      '   "checkPlace": "your bank account",',
      '   "checkPlaceMine": "my bank account" }',
      ' ]',
      '}',
    ].join('\n');
    expect(() => scanPaymentProfiles(sameLineNote)).toThrow(/could not find "note" line/i);
  });
});

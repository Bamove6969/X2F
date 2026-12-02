// The staff stylesheet's block structure (disputes-stack review 2026-11-16: merge 3c63c18e left the
// ModCase `@media (max-width: 900px)` block unclosed, so every rule after it, the owner's unread
// badge (O-040) first, applied only below 900 px). Braces must balance, and each top-level rule the
// file means for every width must sit outside any at-rule.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../src/ui/staff.css', import.meta.url), 'utf8');

/** The selector heads of the rules nested inside an at-rule (depth > 0), comments and strings removed. */
function blocks(src: string): { balanced: boolean; nested: string[] } {
  const text = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/'[^']*'|"[^"]*"/g, '""');
  let depth = 0;
  let head = '';
  let balanced = true;
  const nested: string[] = [];
  for (const ch of text) {
    if (ch === '{') {
      if (depth > 0 && !head.trim().startsWith('@')) nested.push(head.trim());
      depth += 1;
      head = '';
    } else if (ch === '}') {
      depth -= 1;
      if (depth < 0) balanced = false;
      head = '';
    } else if (ch === ';') {
      head = '';
    } else {
      head += ch;
    }
  }
  return { balanced: balanced && depth === 0, nested };
}

describe('staff.css', () => {
  it('every block is closed, and the owner\'s unread badge is styled at every width (outside any @media)', () => {
    const { balanced, nested } = blocks(css);
    expect(balanced).toBe(true);
    expect(nested.some((s) => s.includes('.x2f-staff__badge'))).toBe(false);
    // The ModCase stack below 900 px stays inside its @media.
    expect(nested).toContain('.x2f-staff-case');
  });

  it('.x2f-outcome__body .x2f-check has top spacing inside a Notice warning at every width without duplicating setup.css .x2f-check', () => {
    const { balanced, nested } = blocks(css);
    expect(balanced).toBe(true);
    expect(nested.some((s) => s.includes('.x2f-check'))).toBe(false);
    expect(css).toMatch(/\.x2f-outcome__body\s+\.x2f-check\s*\{[^}]*margin-top:/s);
    expect(css).not.toMatch(/(?:^|\n)\.x2f-check\s*\{/);
    expect(css).not.toMatch(/(?:^|\n)\.x2f-check\s+input\s*\{/);
  });

  it('the Recommend limits card breaks long trader names in its own scoped rule, at every width', () => {
    const { balanced, nested } = blocks(css);
    expect(balanced).toBe(true);
    expect(css).toMatch(/\.x2f-modcase-limits\s+\.x2f-choice__label\s*\{[^}]*overflow-wrap:\s*anywhere/s);
    expect(nested.some((s) => s.includes('.x2f-modcase-limits'))).toBe(false);
    // The kit's ChoiceGroup classes are never restyled bare from the staff stylesheet.
    expect(css).not.toMatch(/(?:^|\n|,)\s*\.x2f-choices?(?:__[a-z]+)?(?:\[[^\]]*\])?\s*[{,]/);
  });

  // Review follow-up: staff.css used `var(--x2f-moderator)`, which no stylesheet defines (the token
  // is `--x2f-mod`), so the eyebrow and brand tag lost their colour. Every --x2f-* custom property
  // the staff stylesheets read must be set by a stylesheet the app can load (apps/web's tokens and
  // kit CSS, or staff-web's own) or inline from a component.
  it('every var(--x2f-*) in staff-web CSS is defined somewhere the staff app loads', () => {
    const files = (dir: URL, ext: RegExp) =>
      (readdirSync(dir, { recursive: true }) as string[]).filter((f) => ext.test(f)).map((f) => readFileSync(new URL(f, dir), 'utf8').replace(/\/\*[\s\S]*?\*\//g, ''));
    const webSrc = new URL('../../web/src/', import.meta.url);
    const staffSrc = new URL('../src/', import.meta.url);
    const defined = new Set<string>();
    for (const text of [...files(webSrc, /\.css$/), ...files(staffSrc, /\.css$/)]) for (const m of text.matchAll(/(--x2f-[\w-]+)\s*:/g)) defined.add(m[1]!);
    // Set inline by a component (style={{ '--x2f-…': … }}).
    for (const text of [...files(webSrc, /\.tsx?$/), ...files(staffSrc, /\.tsx?$/)]) for (const m of text.matchAll(/['"](--x2f-[\w-]+)['"]\s*:/g)) defined.add(m[1]!);
    // Known gap, left as found (open question for design): the staff page titles read --x2f-title-*,
    // which no stylesheet sets (the boards draw them 28/32 px bold display). Remove a name here once it is defined.
    const KNOWN_UNDEFINED = ['--x2f-title-family', '--x2f-title-line', '--x2f-title-size', '--x2f-title-weight'];
    for (const k of KNOWN_UNDEFINED) expect(defined.has(k), `${k} is defined now: take it off KNOWN_UNDEFINED`).toBe(false);
    const undefinedUses: string[] = [];
    const used = new Set<string>();
    let scanned = 0;
    for (const f of (readdirSync(staffSrc, { recursive: true }) as string[]).filter((x) => x.endsWith('.css'))) {
      const text = readFileSync(new URL(f, staffSrc), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      for (const m of text.matchAll(/var\(\s*(--x2f-[\w-]+)/g)) {
        scanned += 1;
        used.add(m[1]!);
        if (!defined.has(m[1]!) && !KNOWN_UNDEFINED.includes(m[1]!)) undefinedUses.push(`${f}: ${m[1]}`);
      }
    }
    // The scan saw the stylesheet (a broken path or pattern would pass vacuously).
    expect(scanned).toBeGreaterThan(0);
    // A known gap no stylesheet reads any more is stale: take it off the list.
    for (const k of KNOWN_UNDEFINED) expect(used.has(k), `${k} is no longer used: take it off KNOWN_UNDEFINED`).toBe(true);
    expect(undefinedUses).toEqual([]);
    expect(defined.has('--x2f-mod')).toBe(true);
  });
});

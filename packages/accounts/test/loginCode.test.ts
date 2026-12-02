import { describe, expect, test } from 'vitest';
import { newLoginCode, normalizeLoginCode } from '@x2f/accounts';

// Owner demo notes, 12 Nov 2026: the PGP login code is 4 times as long (48 symbols, 12 groups;
// it was 12). The recovery code is 16 words since 2 Dec 2026 (recoveryPhrase.test.ts).
const LOGIN_RE = /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){11}$/;
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

describe('login codes', () => {
  test('newLoginCode format', () => {
    for (let i = 0; i < 100; i++) expect(newLoginCode()).toMatch(LOGIN_RE);
  });

  test('newLoginCode codes are distinct and already normalized', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const c = newLoginCode();
      expect(normalizeLoginCode(c)).toBe(c);
      seen.add(c);
    }
    expect(seen.size).toBe(1000);
  });

  test('all 32 symbols occur over 2,000 codes', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i++) for (const ch of newLoginCode().replaceAll('-', '')) seen.add(ch);
    expect([...seen].sort().join('')).toBe(ALPHABET);
  });

  test('a code issued before 12 Nov (12 symbols) still normalizes in its own form', () => {
    expect(normalizeLoginCode(' k7m2 9qxa-4ftr ')).toBe('K7M2-9QXA-4FTR');
  });

  test('a 48-symbol code normalizes from any spacing and case', () => {
    const c = newLoginCode();
    expect(normalizeLoginCode(c.toLowerCase().replaceAll('-', ' '))).toBe(c);
    expect(normalizeLoginCode(c.replaceAll('-', ''))).toBe(c);
    // One symbol short or long of either length is refused.
    expect(normalizeLoginCode(c.replaceAll('-', '').slice(1))).toBeNull();
    expect(normalizeLoginCode(`${c}X`)).toBeNull();
  });

  test('normalizeLoginCode maps like trade codes', () => {
    expect(normalizeLoginCode(' k7m2 9qxa-4ftr ')).toBe('K7M2-9QXA-4FTR');
    expect(normalizeLoginCode('o1il-0000-0000')).toBe('0111-0000-0000');
  });

  test('normalizeLoginCode rejects wrong length and bad characters', () => {
    expect(normalizeLoginCode('K7M29QXA4FT')).toBeNull();
    expect(normalizeLoginCode('K7M29QXA4FTRX')).toBeNull();
    expect(normalizeLoginCode('')).toBeNull();
    expect(normalizeLoginCode('K7M2-9QXA-4FTU')).toBeNull();
    expect(normalizeLoginCode('K7M2-9QXA-4FTß')).toBeNull();
    expect(normalizeLoginCode('K7M2-9QXA-4FTK')).toBeNull();
    expect(normalizeLoginCode('x'.repeat(65))).toBeNull();
    expect(normalizeLoginCode('0'.repeat(201))).toBeNull();
  });
});

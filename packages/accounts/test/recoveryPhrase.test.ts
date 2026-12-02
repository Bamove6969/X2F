import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import {
  BIP39_ENGLISH,
  newRecoveryCode,
  normalizeRecoveryCode,
  RECOVERY_WORD_COUNT,
  recoveryTokens,
  recoveryWord,
  recoveryWords,
  recoveryWordSuggestions,
} from '@x2f/accounts';

// Owner proposal, 2 Dec 2026: the recovery code is 16 words from the BIP39 English list (176 bits).
const PHRASE_RE = /^[a-z]{3,8}( [a-z]{3,8}){15}$/;

describe('the BIP39 English list', () => {
  test('is the published list, byte for byte', () => {
    expect(BIP39_ENGLISH).toHaveLength(2048);
    const txt = `${BIP39_ENGLISH.join('\n')}\n`;
    expect(createHash('sha256').update(txt, 'utf8').digest('hex')).toBe('2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda');
  });

  test('every word is told apart by its first four letters', () => {
    expect(new Set(BIP39_ENGLISH.map((w) => w.slice(0, 4))).size).toBe(2048);
  });
});

describe('recovery phrases', () => {
  test('newRecoveryCode makes 16 list words, distinct and already normalized', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const c = newRecoveryCode();
      expect(c).toMatch(PHRASE_RE);
      expect(recoveryWords(c)).toHaveLength(RECOVERY_WORD_COUNT);
      for (const w of recoveryWords(c)) expect(BIP39_ENGLISH).toContain(w);
      expect(normalizeRecoveryCode(c)).toBe(c);
      seen.add(c);
    }
    expect(seen.size).toBe(200);
  });

  test('every word of the list can come up (11 bits each, bias-free)', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 4000 && seen.size < 2048; i++) for (const w of recoveryWords(newRecoveryCode())) seen.add(w);
    expect(seen.size).toBe(2048);
  });

  test('normalizeRecoveryCode reads case, spacing, commas, new lines, numbers and 4-letter starts', () => {
    const c = newRecoveryCode();
    const words = recoveryWords(c);
    expect(normalizeRecoveryCode(c.toUpperCase())).toBe(c);
    expect(normalizeRecoveryCode(`  ${words.join(',\n ')}  `)).toBe(c);
    expect(normalizeRecoveryCode(words.join('\t\t'))).toBe(c);
    expect(normalizeRecoveryCode(words.map((w, i) => `${i + 1}. ${w}`).join('\n'))).toBe(c);
    expect(normalizeRecoveryCode(words.map((w, i) => `${i + 1}) ${w}`).join(' '))).toBe(c);
    expect(normalizeRecoveryCode(words.map((w) => (w.length > 4 ? w.slice(0, 4) : w)).join(' '))).toBe(c);
    const fixed = 'abandon ability able about above absent absorb abstract absurd abuse access accident account accuse achieve acid';
    expect(normalizeRecoveryCode('aban abil able abou abov abse abso abst absu abus acce acci acco accu achi acid')).toBe(fixed);
    expect(normalizeRecoveryCode('ABANDO abilit able about above absent absorb abstract absurd abuse access accident account accuse achieve acid')).toBe(fixed);
  });

  test('normalizeRecoveryCode refuses the wrong count, unknown words, short starts, non-ASCII and over-long input', () => {
    const words = recoveryWords(newRecoveryCode());
    expect(normalizeRecoveryCode(words.slice(1).join(' '))).toBeNull();
    expect(normalizeRecoveryCode([...words, 'acid'].join(' '))).toBeNull();
    expect(normalizeRecoveryCode(['zzzz', ...words.slice(1)].join(' '))).toBeNull();
    // Three letters are a start only when they are a whole word ("act"); "aba" is not.
    expect(normalizeRecoveryCode(['aba', ...words.slice(1)].join(' '))).toBeNull();
    expect(normalizeRecoveryCode(['abandonx', ...words.slice(1)].join(' '))).toBeNull();
    expect(normalizeRecoveryCode(['abandón', ...words.slice(1)].join(' '))).toBeNull();
    expect(normalizeRecoveryCode(`${' '.repeat(600)}${words.join(' ')}`)).toBeNull();
    expect(normalizeRecoveryCode('')).toBeNull();
    // The 64-symbol format of 12 Nov 2026 is gone (nothing launched with it).
    expect(normalizeRecoveryCode('K7M2-9QXA-4FTR-8WPN-K7M2-9QXA-4FTR-8WPN-K7M2-9QXA-4FTR-8WPN-K7M2-9QXA-4FTR-8WPN')).toBeNull();
  });

  test('recoveryWord, recoveryTokens and recoveryWordSuggestions', () => {
    expect(recoveryWord('act')).toBe('act');
    expect(recoveryWord('acti')).toBe('action');
    expect(recoveryWord('ac')).toBeNull();
    expect(recoveryTokens('1. abandon, 2) ability\nable')).toEqual(['abandon', 'ability', 'able']);
    expect(recoveryWordSuggestions('aba')).toEqual(['abandon']);
    expect(recoveryWordSuggestions('ab', 3)).toEqual(['abandon', 'ability', 'able']);
    expect(recoveryWordSuggestions('')).toEqual([]);
    expect(recoveryWordSuggestions('a1')).toEqual([]);
  });
});

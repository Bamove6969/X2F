/**
 * The recovery code as a phrase of 16 words (owner proposal, 2 Dec 2026: "a 16-word seed-style
 * recovery phrase" in place of the 64-symbol code of 12 Nov 2026).
 *
 * - 16 words from the BIP39 English list (bip39English.ts, 2048 = 2^11 words), so 176 bits. Each
 *   word is one 16-bit random value masked with `& 0x7ff`: bias-free, since 65536 = 32 × 2048. The
 *   words come from `getRandomValues` where the code was made before (the API, recovery.ts).
 * - This is not a wallet seed: there is no BIP39 checksum and 16 is not a BIP39 length, so no
 *   wallet would take it, and nothing is derived from it but the account's login check.
 * - The normalized form, the one hashed and compared, is the 16 words in lower case joined by
 *   single spaces. Input is read leniently: case and surrounding space do not matter, words may be
 *   split by any run of spaces, new lines or commas, a bare number before a word (as copied from the
 *   numbered list, "1." or "1)" too) is dropped, and a word may be cut to any start of four letters
 *   or more that only one word of the list has (BIP39 tells every word apart by its first four).
 * - The 64-symbol format is dropped (nothing has launched): an old code no longer normalizes.
 */
import { BIP39_ENGLISH } from './bip39English.js';

export const RECOVERY_WORD_COUNT = 16;
/** Longest raw input considered: 16 words of up to 8 letters with generous separators and numbers. */
const MAX_INPUT_LENGTH = 600;

const BY_PREFIX = new Map<string, string>();
const WORD_SET = new Set(BIP39_ENGLISH);
for (const w of BIP39_ENGLISH) {
  // Every start of 4+ letters belongs to exactly one word (BIP39), so this map never collides.
  for (let n = 4; n <= w.length; n++) BY_PREFIX.set(w.slice(0, n), w);
}

/** The list word `token` stands for (the word itself, or a start of 4+ letters), else null. */
export function recoveryWord(token: string): string | null {
  const t = token.trim().toLowerCase();
  if (WORD_SET.has(t)) return t;
  return BY_PREFIX.get(t) ?? null;
}

/** The pieces of `input` that should be words: split on spaces, new lines and commas, numbers dropped. */
export function recoveryTokens(input: string): string[] {
  if (typeof input !== 'string') return [];
  return input
    .toLowerCase()
    .split(/[\s,]+/)
    .filter((t) => t !== '' && !/^\d+[.):]?$/.test(t));
}

export function newRecoveryCode(): string {
  const r = new Uint16Array(RECOVERY_WORD_COUNT);
  globalThis.crypto.getRandomValues(r);
  return Array.from(r, (v) => BIP39_ENGLISH[v & 0x7ff]!).join(' ');
}

/** The 16 list words of `input` joined by single spaces, or null (wrong count, unknown word, non-ASCII, over-long). */
export function normalizeRecoveryCode(input: string): string | null {
  if (typeof input !== 'string' || input.length > MAX_INPUT_LENGTH) return null;
  if (/[^\x00-\x7f]/.test(input)) return null;
  const tokens = recoveryTokens(input);
  if (tokens.length !== RECOVERY_WORD_COUNT) return null;
  const words: string[] = [];
  for (const t of tokens) {
    const w = recoveryWord(t);
    if (w === null) return null;
    words.push(w);
  }
  return words.join(' ');
}

/** The words of a phrase, in order (for the numbered list and the quiz). */
export function recoveryWords(phrase: string): string[] {
  return recoveryTokens(phrase);
}

/** Up to `limit` list words starting with `prefix` (lower case), for suggestions while typing. */
export function recoveryWordSuggestions(prefix: string, limit = 4): string[] {
  const p = prefix.trim().toLowerCase();
  if (p === '' || !/^[a-z]+$/.test(p)) return [];
  const out: string[] = [];
  for (const w of BIP39_ENGLISH) {
    if (w.startsWith(p)) {
      out.push(w);
      if (out.length >= limit) break;
    }
  }
  return out;
}

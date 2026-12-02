/**
 * PGP login codes, Crockford base32 in groups of four. (The recovery code was the same format, 64
 * symbols, until the owner's proposal of 2 Dec 2026 made it 16 words: recoveryPhrase.ts.)
 *
 * - Login codes (owner demo note, 12 Nov 2026, /setup/pgp-code: "4 times as long"): 48 symbols,
 *   XXXX-…-XXXX in 12 groups, 240 bits. They were 12 symbols (60 bits); a 12-symbol input still
 *   normalizes, so a challenge issued before the change (5 minutes) and the owner setup code
 *   (staff/ownerSetup.ts derives a 12-symbol code) keep working. Only the hash of the issued code
 *   is stored, so a 12-symbol input can never match a 48-symbol challenge.
 *
 * Each random byte is masked with `& 0x1f`; bias-free since 256 = 8 × 32.
 */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const VALID = new Set(ALPHABET);
export const LOGIN_CODE_LENGTH = 48;
/** The login code's length before 12 Nov 2026 (still accepted, see above). */
const OLD_LOGIN_CODE_LENGTH = 12;
/** Longest raw input considered: the longest code with generous separators. */
const MAX_INPUT_LENGTH = 200;

/** `raw` in groups of four joined by dashes. */
function group(raw: string): string {
  return (raw.match(/.{1,4}/g) ?? []).join('-');
}

function randomSymbols(n: number): string {
  const bytes = new Uint8Array(n);
  globalThis.crypto.getRandomValues(bytes);
  let raw = '';
  for (const b of bytes) raw += ALPHABET[b & 0x1f];
  return raw;
}

/**
 * The symbols of `input` (ASCII only, upper-cased, whitespace and dashes removed, O → 0, I/L → 1),
 * or null for anything outside the alphabet or an over-long input.
 */
function symbols(input: string): string | null {
  if (typeof input !== 'string') return null;
  if (input.length > MAX_INPUT_LENGTH) return null;
  if (/[^\x00-\x7f]/.test(input)) return null;
  let cleaned = '';
  for (const ch of input.toUpperCase().replace(/[\s-]/g, '')) {
    const mapped = ch === 'O' ? '0' : ch === 'I' || ch === 'L' ? '1' : ch;
    if (!VALID.has(mapped)) return null;
    cleaned += mapped;
  }
  return cleaned;
}

export function newLoginCode(): string {
  return group(randomSymbols(LOGIN_CODE_LENGTH));
}

/**
 * Same mapping rules as `normalizeTradeCode`: ASCII only, upper-cased, whitespace and dashes
 * removed, O → 0, I/L → 1; exactly 48 symbols (or 12, the old length).
 */
export function normalizeLoginCode(input: string): string | null {
  const s = symbols(input);
  if (s === null || (s.length !== LOGIN_CODE_LENGTH && s.length !== OLD_LOGIN_CODE_LENGTH)) return null;
  return group(s);
}

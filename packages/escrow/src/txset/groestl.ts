// Grøstl-256 (the final, tweaked Grøstl), as Monero's src/crypto/groestl.c computes it for
// byte-aligned input: one of the four final hashes of CryptoNight v0 (cnSlowHashV0).
// Byte-wise and slow; it runs once per key derivation.
import { SBOX, gmul } from './aes.js';

const MIX = [2, 2, 3, 4, 5, 3, 5, 7];
const SHIFT_P = [0, 1, 2, 3, 4, 5, 6, 7];
const SHIFT_Q = [1, 3, 5, 7, 0, 2, 4, 6];
const MUL = MIX.map((c) => Uint8Array.from({ length: 256 }, (_, x) => gmul(x, c)));

/** The 8x8 state is 64 bytes, column by column: byte (row i, column j) is s[8 * j + i]. */
function permute(input: Uint8Array, q: boolean): Uint8Array {
  let s: Uint8Array = Uint8Array.from(input);
  const shift = q ? SHIFT_Q : SHIFT_P;
  for (let r = 0; r < 10; r++) {
    // AddRoundConstant
    if (q) {
      for (let k = 0; k < 64; k++) s[k] = s[k]! ^ 0xff;
      for (let j = 0; j < 8; j++) s[8 * j + 7] = s[8 * j + 7]! ^ (j << 4) ^ r;
    } else {
      for (let j = 0; j < 8; j++) s[8 * j] = s[8 * j]! ^ (j << 4) ^ r;
    }
    // SubBytes + ShiftBytes
    const t = new Uint8Array(64);
    for (let i = 0; i < 8; i++) for (let j = 0; j < 8; j++) t[8 * j + i] = SBOX[s[8 * ((j + shift[i]!) % 8) + i]!]!;
    // MixBytes: circulant (2, 2, 3, 4, 5, 3, 5, 7)
    const u = new Uint8Array(64);
    for (let j = 0; j < 8; j++) {
      for (let i = 0; i < 8; i++) {
        let v = 0;
        for (let k = 0; k < 8; k++) v ^= MUL[(k - i + 8) % 8]![t[8 * j + k]!]!;
        u[8 * j + i] = v;
      }
    }
    s = u;
  }
  return s;
}

function xor(a: Uint8Array, b: Uint8Array): Uint8Array {
  return a.map((v, i) => v ^ b[i]!);
}

/** Grøstl-256 of byte-aligned `data`. */
export function groestl256(data: Uint8Array): Uint8Array {
  const blocks = Math.floor((data.length + 8) / 64) + 1;
  const padded = new Uint8Array(64 * blocks);
  padded.set(data);
  padded[data.length] = 0x80;
  let n = blocks;
  for (let i = 63; i >= 56 && n > 0; i--) {
    padded[64 * (blocks - 1) + i] = n & 0xff;
    n = Math.floor(n / 256);
  }
  let h: Uint8Array = new Uint8Array(64);
  h[62] = 0x01; // IV: the output length, 256, as a 64-bit big-endian number
  for (let b = 0; b < blocks; b++) {
    const m = padded.subarray(64 * b, 64 * b + 64);
    h = xor(xor(permute(xor(h, m), false), permute(m, true)), h);
  }
  return xor(permute(h, false), h).subarray(32);
}

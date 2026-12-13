// CryptoNight v0 (Monero's cn_slow_hash with variant 0, the portable path of
// src/crypto/slow-hash.c). wallet2 derives the key that encrypts a multisig tx set from the
// wallet's view secret key with it (crypto::generate_chacha_key, one KDF round).
import { blake256 } from '@noble/hashes/blake1.js';
import { keccakP } from '@noble/hashes/sha3.js';
import { aesRound, expandKey10 } from './aes.js';
import { groestl256 } from './groestl.js';
import { jh256 } from './jh.js';
import { skein512_256 } from './skein.js';

const MEMORY = 1 << 21; // 2 MiB scratchpad
const ITER = 1 << 20;
const RATE = 136;

if (new Uint8Array(new Uint32Array([1]).buffer)[0] !== 1) throw new Error('cryptonight: little-endian host required');

/** Monero's keccak1600: the whole 200-byte Keccak-f state after absorbing `data` (rate 136, pad 0x01..0x80). */
export function keccak1600(data: Uint8Array): Uint8Array {
  const state = new Uint8Array(200);
  const s32 = new Uint32Array(state.buffer);
  let off = 0;
  for (; data.length - off >= RATE; off += RATE) {
    for (let i = 0; i < RATE; i++) state[i]! ^= data[off + i]!;
    keccakP(s32, 24);
  }
  const rest = data.length - off;
  for (let i = 0; i < rest; i++) state[i]! ^= data[off + i]!;
  state[rest]! ^= 0x01;
  state[RATE - 1]! ^= 0x80;
  keccakP(s32, 24);
  return state;
}

/** 10 AES rounds with the 10 round keys of `keys`, in place on the block at word `o` of `s`. */
function pseudoRound(s: Uint32Array, o: number, keys: Uint32Array, tmp: Uint32Array): void {
  for (let r = 0; r < 10; r += 2) {
    aesRound(s, o, keys, 4 * r, tmp, 0);
    aesRound(tmp, 0, keys, 4 * r + 4, s, o);
  }
}

/** a (two 64-bit words as 4 little-endian u32 at a[ao..]) += the 128-bit product lo64(x) * lo64(y), as (hi, lo). */
function mulAdd(x0: number, x1: number, y0: number, y1: number, a: Uint32Array): void {
  // 16-bit limbs, least significant first.
  const xs = [x0 & 0xffff, x0 >>> 16, x1 & 0xffff, x1 >>> 16];
  const ys = [y0 & 0xffff, y0 >>> 16, y1 & 0xffff, y1 >>> 16];
  const r = [0, 0, 0, 0, 0, 0, 0, 0];
  for (let i = 0; i < 4; i++) {
    let carry = 0;
    for (let j = 0; j < 4; j++) {
      const t = r[i + j]! + xs[i]! * ys[j]! + carry;
      r[i + j] = t % 65536;
      carry = Math.floor(t / 65536);
    }
    r[i + 4] = r[i + 4]! + carry;
  }
  const lo0 = r[0]! + r[1]! * 65536;
  const lo1 = r[2]! + r[3]! * 65536;
  const hi0 = r[4]! + r[5]! * 65536;
  const hi1 = r[6]! + r[7]! * 65536;
  // first 64-bit half of a += hi; second += lo (mod 2^64 each)
  let t = a[0]! + hi0;
  a[0] = t >>> 0;
  a[1] = (a[1]! + hi1 + (t > 0xffffffff ? 1 : 0)) >>> 0;
  t = a[2]! + lo0;
  a[2] = t >>> 0;
  a[3] = (a[3]! + lo1 + (t > 0xffffffff ? 1 : 0)) >>> 0;
}

/** cn_slow_hash(data, length, hash, variant 0, not prehashed). */
export function cnSlowHashV0(data: Uint8Array): Uint8Array {
  const state = keccak1600(data);
  const st32 = new Uint32Array(state.buffer);
  const tmp = new Uint32Array(4);

  // Fill the scratchpad: the 128 bytes at state[64..192], 10 AES rounds per 16-byte block, repeatedly.
  const pad = new Uint32Array(MEMORY / 4);
  const text = st32.slice(16, 48);
  let keys = expandKey10(state.subarray(0, 32));
  for (let i = 0; i < MEMORY / 128; i++) {
    for (let j = 0; j < 8; j++) pseudoRound(text, 4 * j, keys, tmp);
    pad.set(text, 32 * i);
  }

  const a = new Uint32Array(4);
  const b = new Uint32Array(4);
  for (let i = 0; i < 4; i++) {
    a[i] = (st32[i]! ^ st32[8 + i]!) >>> 0;
    b[i] = (st32[4 + i]! ^ st32[12 + i]!) >>> 0;
  }
  const c = new Uint32Array(4);
  for (let i = 0; i < ITER / 2; i++) {
    // Iteration 1: c = AES round of the block at a, keyed by a; store c ^ b there.
    let j = (a[0]! & 0x1ffff0) >>> 2;
    aesRound(pad, j, a, 0, c, 0);
    for (let k = 0; k < 4; k++) pad[j + k] = (c[k]! ^ b[k]!) >>> 0;
    // Iteration 2: at c, a += mul(c, block); store a; a ^= old block; b = c.
    j = (c[0]! & 0x1ffff0) >>> 2;
    const d0 = pad[j]!, d1 = pad[j + 1]!, d2 = pad[j + 2]!, d3 = pad[j + 3]!;
    mulAdd(c[0]!, c[1]!, d0, d1, a);
    pad[j] = a[0]!;
    pad[j + 1] = a[1]!;
    pad[j + 2] = a[2]!;
    pad[j + 3] = a[3]!;
    a[0] = (a[0]! ^ d0) >>> 0;
    a[1] = (a[1]! ^ d1) >>> 0;
    a[2] = (a[2]! ^ d2) >>> 0;
    a[3] = (a[3]! ^ d3) >>> 0;
    b.set(c);
  }

  // Fold the scratchpad back into state[64..192] with the second key, then Keccak-f again.
  text.set(st32.subarray(16, 48));
  keys = expandKey10(state.subarray(32, 64));
  for (let i = 0; i < MEMORY / 128; i++) {
    for (let j = 0; j < 32; j++) text[j] = (text[j]! ^ pad[32 * i + j]!) >>> 0;
    for (let j = 0; j < 8; j++) pseudoRound(text, 4 * j, keys, tmp);
  }
  st32.set(text, 16);
  keccakP(st32, 24);
  switch (state[0]! & 3) {
    case 0:
      return blake256(state);
    case 1:
      return groestl256(state);
    case 2:
      return jh256(state);
    default:
      return skein512_256(state);
  }
}

// The AES S-box and round tables shared by CryptoNight v0 (cnSlowHashV0) and Grøstl.

export const SBOX = new Uint8Array(256);
{
  // Build the S-box from GF(2^8) inverses and the AES affine map (FIPS-197 5.1.1).
  let p = 1;
  let q = 1;
  do {
    p = p ^ ((p << 1) & 0xff) ^ (p & 0x80 ? 0x1b : 0);
    q ^= q << 1;
    q ^= q << 2;
    q ^= q << 4;
    q &= 0xff;
    if (q & 0x80) q ^= 0x09;
    const x = q ^ ((q << 1) | (q >> 7)) ^ ((q << 2) | (q >> 6)) ^ ((q << 3) | (q >> 5)) ^ ((q << 4) | (q >> 4));
    SBOX[p] = (x ^ 0x63) & 0xff;
  } while (p !== 1);
  SBOX[0] = 0x63;
}

/** Multiplication in GF(2^8) with the AES polynomial. */
export function gmul(a: number, b: number): number {
  let r = 0;
  while (b) {
    if (b & 1) r ^= a;
    a = (a << 1) ^ (a & 0x80 ? 0x11b : 0);
    b >>= 1;
  }
  return r & 0xff;
}

/** T0[x] = (2S, S, S, 3S) as a little-endian word; T1..T3 its byte rotations. */
export const T0 = new Uint32Array(256);
export const T1 = new Uint32Array(256);
export const T2 = new Uint32Array(256);
export const T3 = new Uint32Array(256);
for (let x = 0; x < 256; x++) {
  const s = SBOX[x]!;
  const w = (gmul(s, 2) | (s << 8) | (s << 16) | (gmul(s, 3) << 24)) >>> 0;
  T0[x] = w;
  T1[x] = ((w << 8) | (w >>> 24)) >>> 0;
  T2[x] = ((w << 16) | (w >>> 16)) >>> 0;
  T3[x] = ((w << 24) | (w >>> 8)) >>> 0;
}

/**
 * One AES encryption round (SubBytes, ShiftRows, MixColumns, AddRoundKey) on the 16-byte block of
 * 4 little-endian words at `s[o..o+4]`, key words `k[ko..ko+4]`, written to `out[oo..oo+4]`.
 * `out` must not overlap the input.
 */
export function aesRound(s: Uint32Array, o: number, k: Uint32Array, ko: number, out: Uint32Array, oo: number): void {
  const s0 = s[o]!, s1 = s[o + 1]!, s2 = s[o + 2]!, s3 = s[o + 3]!;
  out[oo] = (T0[s0 & 0xff]! ^ T1[(s1 >>> 8) & 0xff]! ^ T2[(s2 >>> 16) & 0xff]! ^ T3[s3 >>> 24]! ^ k[ko]!) >>> 0;
  out[oo + 1] = (T0[s1 & 0xff]! ^ T1[(s2 >>> 8) & 0xff]! ^ T2[(s3 >>> 16) & 0xff]! ^ T3[s0 >>> 24]! ^ k[ko + 1]!) >>> 0;
  out[oo + 2] = (T0[s2 & 0xff]! ^ T1[(s3 >>> 8) & 0xff]! ^ T2[(s0 >>> 16) & 0xff]! ^ T3[s1 >>> 24]! ^ k[ko + 2]!) >>> 0;
  out[oo + 3] = (T0[s3 & 0xff]! ^ T1[(s0 >>> 8) & 0xff]! ^ T2[(s1 >>> 16) & 0xff]! ^ T3[s2 >>> 24]! ^ k[ko + 3]!) >>> 0;
}

/**
 * The first 10 round keys (40 little-endian words) of the AES-256 key schedule of a 32-byte key,
 * as oaes_key_expand makes them for CryptoNight.
 */
export function expandKey10(key: Uint8Array): Uint32Array {
  const w = new Uint32Array(40);
  const dv = new DataView(key.buffer, key.byteOffset, 32);
  for (let i = 0; i < 8; i++) w[i] = dv.getUint32(4 * i, true);
  let rcon = 1;
  for (let i = 8; i < 40; i++) {
    let t = w[i - 1]!;
    if (i % 8 === 0) {
      t = (t >>> 8) | (t << 24); // RotWord on little-endian bytes
      t = SBOX[t & 0xff]! | (SBOX[(t >>> 8) & 0xff]! << 8) | (SBOX[(t >>> 16) & 0xff]! << 16) | (SBOX[t >>> 24]! << 24);
      t ^= rcon;
      rcon = gmul(rcon, 2);
    } else if (i % 8 === 4) {
      t = SBOX[t & 0xff]! | (SBOX[(t >>> 8) & 0xff]! << 8) | (SBOX[(t >>> 16) & 0xff]! << 16) | (SBOX[t >>> 24]! << 24);
    }
    w[i] = (w[i - 8]! ^ t) >>> 0;
  }
  return w;
}

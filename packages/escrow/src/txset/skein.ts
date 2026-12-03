// Skein-512-256 (Skein 1.3), as Monero's src/crypto/skein.c computes skein_hash(256, ...) for
// byte-aligned input: one of the four final hashes of CryptoNight v0 (cnSlowHashV0).

const MASK = (1n << 64n) - 1n;
const C240 = 0x1bd11bdaa9fc1a22n;
const R512: number[][] = [
  [46, 36, 19, 37],
  [33, 27, 14, 42],
  [17, 49, 36, 39],
  [44, 9, 54, 56],
  [39, 30, 34, 24],
  [13, 50, 10, 17],
  [25, 29, 39, 43],
  [8, 35, 56, 22],
];
const PERMUTE = [2, 1, 4, 7, 6, 5, 0, 3];

const TYPE_CFG = 4n;
const TYPE_MSG = 48n;
const TYPE_OUT = 63n;
const FIRST = 1n << 62n;
const FINAL = 1n << 63n;

function rotl(x: bigint, n: number): bigint {
  const b = BigInt(n);
  return ((x << b) | (x >> (64n - b))) & MASK;
}

function readU64(b: Uint8Array, off: number): bigint {
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[off + i]!);
  return v;
}

/** Threefish-512 of `block` under key `k` and tweak (t0, t1), XORed with the block (UBI). */
function ubiBlock(k: bigint[], t0: bigint, t1: bigint, block: Uint8Array): bigint[] {
  const m = Array.from({ length: 8 }, (_, i) => readU64(block, 8 * i));
  const key = [...k, k.reduce((a, b) => a ^ b, C240)];
  const t = [t0, t1, t0 ^ t1];
  const inject = (x: bigint[], s: number): void => {
    for (let i = 0; i < 8; i++) {
      let v = key[(s + i) % 9]!;
      if (i === 5) v += t[s % 3]!;
      if (i === 6) v += t[(s + 1) % 3]!;
      if (i === 7) v += BigInt(s);
      x[i] = (x[i]! + v) & MASK;
    }
  };
  let x = [...m];
  for (let d = 0; d < 72; d++) {
    if (d % 4 === 0) inject(x, d / 4);
    const r = R512[d % 8]!;
    for (let j = 0; j < 4; j++) {
      const a = (x[2 * j]! + x[2 * j + 1]!) & MASK;
      x[2 * j + 1] = rotl(x[2 * j + 1]!, r[j]!) ^ a;
      x[2 * j] = a;
    }
    x = PERMUTE.map((p) => x[p]!);
  }
  inject(x, 18);
  return x.map((v, i) => v ^ m[i]!);
}

function u64Bytes(words: bigint[]): Uint8Array {
  const out = new Uint8Array(8 * words.length);
  words.forEach((v, w) => {
    for (let i = 0; i < 8; i++) out[8 * w + i] = Number((v >> BigInt(8 * i)) & 0xffn);
  });
  return out;
}

/** Skein-512 with a 256-bit output of byte-aligned `data`. */
export function skein512_256(data: Uint8Array): Uint8Array {
  // Config block: schema "SHA3", version 1, output length 256 bits, no tree.
  const cfg = new Uint8Array(64);
  cfg.set([0x53, 0x48, 0x41, 0x33, 1, 0, 0, 0]);
  cfg[8] = 0x00;
  cfg[9] = 0x01; // 256 = 0x0100, little-endian
  let h = ubiBlock(new Array<bigint>(8).fill(0n), 32n, (TYPE_CFG << 56n) | FIRST | FINAL, cfg);

  const blocks = Math.max(1, Math.ceil(data.length / 64));
  for (let b = 0; b < blocks; b++) {
    const block = new Uint8Array(64);
    block.set(data.subarray(64 * b, 64 * b + 64));
    const last = b === blocks - 1;
    const pos = BigInt(last ? data.length : 64 * (b + 1));
    h = ubiBlock(h, pos, (TYPE_MSG << 56n) | (b === 0 ? FIRST : 0n) | (last ? FINAL : 0n), block);
  }
  const out = ubiBlock(h, 8n, (TYPE_OUT << 56n) | FIRST | FINAL, new Uint8Array(64));
  return u64Bytes(out).subarray(0, 32);
}

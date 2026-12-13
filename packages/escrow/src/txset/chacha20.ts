// ChaCha20 as Monero's src/crypto/chacha.c has it: the original construction, a 64-bit block
// counter from 0 and an 8-byte IV. Encrypting and decrypting are the same operation.

const SIGMA = [0x61707865, 0x3320646e, 0x79622d32, 0x6b206574]; // "expand 32-byte k"

function rotl(x: number, n: number): number {
  return ((x << n) | (x >>> (32 - n))) >>> 0;
}

export function chacha20(data: Uint8Array, key: Uint8Array, iv: Uint8Array): Uint8Array {
  if (key.length !== 32 || iv.length !== 8) throw new Error('chacha20: bad key or iv length');
  const kv = new DataView(key.buffer, key.byteOffset, 32);
  const ivv = new DataView(iv.buffer, iv.byteOffset, 8);
  const j = new Uint32Array(16);
  j.set(SIGMA, 0);
  for (let i = 0; i < 8; i++) j[4 + i] = kv.getUint32(4 * i, true);
  j[14] = ivv.getUint32(0, true);
  j[15] = ivv.getUint32(4, true);
  const out = new Uint8Array(data.length);
  const x = new Uint32Array(16);
  const block = new Uint8Array(64);
  const bv = new DataView(block.buffer);
  const qr = (a: number, b: number, c: number, d: number): void => {
    x[a] = (x[a]! + x[b]!) >>> 0; x[d] = rotl(x[d]! ^ x[a]!, 16);
    x[c] = (x[c]! + x[d]!) >>> 0; x[b] = rotl(x[b]! ^ x[c]!, 12);
    x[a] = (x[a]! + x[b]!) >>> 0; x[d] = rotl(x[d]! ^ x[a]!, 8);
    x[c] = (x[c]! + x[d]!) >>> 0; x[b] = rotl(x[b]! ^ x[c]!, 7);
  };
  for (let off = 0; off < data.length; off += 64) {
    x.set(j);
    for (let r = 0; r < 20; r += 2) {
      qr(0, 4, 8, 12); qr(1, 5, 9, 13); qr(2, 6, 10, 14); qr(3, 7, 11, 15);
      qr(0, 5, 10, 15); qr(1, 6, 11, 12); qr(2, 7, 8, 13); qr(3, 4, 9, 14);
    }
    for (let i = 0; i < 16; i++) bv.setUint32(4 * i, (x[i]! + j[i]!) >>> 0, true);
    const n = Math.min(64, data.length - off);
    for (let i = 0; i < n; i++) out[off + i] = data[off + i]! ^ block[i]!;
    j[12] = (j[12]! + 1) >>> 0;
    if (j[12] === 0) j[13] = (j[13]! + 1) >>> 0;
  }
  return out;
}

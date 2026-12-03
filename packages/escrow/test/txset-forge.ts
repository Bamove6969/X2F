// Test helpers (not a test file): build and forge multisig tx sets in wallet2's v0.18 format.
import { keccak_256 } from '@noble/hashes/sha3.js';
import { encryptMultisigTxSet } from '../src/txset/multisigTxSet.js';

// --- ed25519 just far enough for crypto::generate_signature (Monero's Schnorr over its keys) ---
const P = 2n ** 255n - 19n;
const L = 2n ** 252n + 27742317777372353535851937790883648493n;
const mod = (a: bigint, m = P): bigint => ((a % m) + m) % m;
function inv(a: bigint): bigint {
  let r = 1n, b = mod(a), e = P - 2n;
  for (; e > 0n; e >>= 1n, b = (b * b) % P) if (e & 1n) r = (r * b) % P;
  return r;
}
const D = mod(-121665n * inv(121666n));
type Pt = [bigint, bigint, bigint, bigint];
const G: Pt = [
  15112221349535400772501151409588531511454012693041857206046113283949847762202n,
  46316835694926478169428394003475163141307993866256225615783033603165251855960n,
  1n,
  mod(15112221349535400772501151409588531511454012693041857206046113283949847762202n * 46316835694926478169428394003475163141307993866256225615783033603165251855960n),
];
function add([x1, y1, z1, t1]: Pt, [x2, y2, z2, t2]: Pt): Pt {
  const a = mod((y1 - x1) * (y2 - x2)), b = mod((y1 + x1) * (y2 + x2));
  const c = mod(2n * D * t1 * t2), d = mod(2n * z1 * z2);
  const e = b - a, f = d - c, g = d + c, h = b + a;
  return [mod(e * f), mod(g * h), mod(f * g), mod(e * h)];
}
function mul(k: bigint, p: Pt): Pt {
  let r: Pt = [0n, 1n, 1n, 0n];
  for (let q = p; k > 0n; k >>= 1n, q = add(q, q)) if (k & 1n) r = add(r, q);
  return r;
}
function encode([x, y, z]: Pt): Uint8Array {
  const zi = inv(z), ax = mod(x * zi), ay = mod(y * zi);
  const out = leBytes(ay, 32);
  if (ax & 1n) out[31]! |= 0x80;
  return out;
}
function leBytes(v: bigint, n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++, v >>= 8n) out[i] = Number(v & 0xffn);
  return out;
}
function leNum(b: Uint8Array): bigint {
  let v = 0n;
  for (let i = b.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[i]!);
  return v;
}

/** wallet2's authenticated encryption: the signature over keccak(iv || ciphertext) with the view key. */
export function signTxSet(txSetHex: string, viewSecretHex: string): string {
  const raw = Buffer.from(txSetHex, 'hex');
  const magic = 'Monero multisig unsigned tx set\u0001'.length;
  const body = raw.subarray(magic, raw.length - 64);
  const sec = mod(leNum(Buffer.from(viewSecretHex, 'hex')), L);
  const pub = encode(mul(sec, G));
  const k = mod(leNum(keccak_256(Buffer.concat([body, Buffer.from('nonce')]))), L) || 1n;
  const c = mod(leNum(keccak_256(Buffer.concat([keccak_256(body), pub, encode(mul(k, G))]))), L);
  const r = mod(k - c * sec, L);
  return Buffer.concat([raw.subarray(0, raw.length - 64), leBytes(c, 32), leBytes(r, 32)]).toString('hex');
}

// --- a minimal multisig_tx_set (one pending_tx, one input, RCTTypeBulletproofPlus) ---
class Writer {
  parts: number[] = [];
  bytes(b: Uint8Array | number[]): this {
    for (const x of b) this.parts.push(x);
    return this;
  }
  varint(v: bigint | number): this {
    let x = BigInt(v);
    do {
      const byte = Number(x & 0x7fn);
      x >>= 7n;
      this.parts.push(x > 0n ? byte | 0x80 : byte);
    } while (x > 0n);
    return this;
  }
  uint(v: bigint | number, n: number): this {
    return this.bytes(leBytes(BigInt(v), n));
  }
  fill(n: number, b = 0x11): this {
    return this.bytes(new Array<number>(n).fill(b));
  }
}

export interface Dest {
  amount: bigint;
  spend: number; // the key is 32 bytes of this value
  view: number;
}

function dest(w: Writer, d: Dest): void {
  w.varint(0).varint(d.amount).fill(32, d.spend).fill(32, d.view).bytes([1, 0]);
}

/** The plaintext of a set paying `outs` from one input of `input`, with the given change destinations. */
export function plainSet(o: { input: bigint; outs: Dest[]; change?: Dest; constructionChange?: Dest; unlockTime?: bigint }): Uint8Array {
  const ring = 16;
  const zero: Dest = { amount: 0n, spend: 0, view: 0 };
  const w = new Writer();
  w.varint(1); // m_ptx count
  w.varint(1); // pending_tx version
  // transaction
  w.varint(2).varint(0).varint(1);
  w.bytes([0x02]).varint(0).varint(ring);
  for (let i = 0; i < ring; i++) w.varint(1000 + i);
  w.fill(32, 0x22);
  w.varint(o.outs.length);
  for (let i = 0; i < o.outs.length; i++) w.varint(0).bytes([0x03]).fill(32, 0x33).bytes([i]);
  w.varint(3).bytes([1, 2, 3]); // extra
  w.bytes([6]).varint(30_000_000n).fill(8 * o.outs.length).fill(32 * o.outs.length);
  w.varint(1).fill(32 * 6).varint(7).fill(32 * 7).varint(7).fill(32 * 7);
  w.fill(32 * ring + 64).fill(32);
  // pending_tx fields
  w.uint(0, 8).uint(30_000_000n, 8).bytes([0]);
  dest(w, o.change ?? zero);
  w.varint(1).varint(0); // selected_transfers
  w.varint(2).bytes([0xaa, 0xbb]); // key_images
  w.fill(32); // tx_key
  w.varint(0); // additional_tx_keys
  w.varint(o.outs.length);
  for (const d of o.outs) dest(w, d);
  // construction_data
  w.varint(1).varint(ring);
  for (let i = 0; i < ring; i++) w.varint(2).varint(1000 + i).fill(64);
  w.uint(3, 8).fill(32).varint(0).uint(0, 8).uint(o.input, 8).bytes([1]).fill(32).fill(128);
  dest(w, o.constructionChange ?? zero);
  w.varint(o.outs.length);
  for (const d of o.outs) dest(w, d);
  w.varint(1).varint(0); // selected_transfers
  w.varint(3).bytes([1, 2, 3]); // extra
  w.uint(o.unlockTime ?? 0n, 8).bytes([3]).varint(0).varint(0).varint(4);
  w.varint(o.outs.length);
  for (const d of o.outs) dest(w, d);
  w.uint(0, 4).varint(1).varint(0);
  // multisig_sigs (empty here), entropy, m_signers
  w.varint(0).fill(32).varint(0);
  return Uint8Array.from(w.parts);
}

export function encrypted(plain: Uint8Array, key: Uint8Array): string {
  return encryptMultisigTxSet(plain, key, Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]));
}

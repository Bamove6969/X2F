// Reads what monero-ts's describeMultisigTxSet leaves out of a multisig tx set: the change
// destination wallet2 signs with (review B1 on the Android escrow, 3 Dec).
//
// wallet2 builds every output whose address equals the construction data's change_dts.addr as
// change: its key is derived from the escrow's own view key (a*R), not from the payee's, so the
// payee's wallet never finds it. describe_transfer (and monero-ts's describe_tx_set) only looks at
// the change address when the change amount is above 0, so a builder that sets
// change_dts = { addr: a payee's address, amount: 0 } gets a set whose described destinations are
// exactly the agreed payouts while that payee is never paid in a way their wallet can see.
//
// A multisig tx set is "Monero multisig unsigned tx set\001" + ChaCha20(binary_archive(multisig_tx_set))
// under generate_chacha_key(view secret key) (CryptoNight v0, one KDF round), with an 8-byte IV
// in front and a 64-byte signature at the end (wallet2::save_multisig_tx, v0.18). The parse
// below follows the v0.18 binary_archive layout up to the end of each pending_tx's
// construction_data and refuses anything else (fail closed).
import { chacha20 } from './chacha20.js';
import { cnSlowHashV0 } from './cryptonight.js';

const MAGIC = new TextEncoder().encode('Monero multisig unsigned tx set\u0001');
const IV_BYTES = 8;
const SIGNATURE_BYTES = 64;
const RCT_TYPE_BULLETPROOF_PLUS = 6;
/** Caps against a hostile set (all well above anything wallet2 builds for an escrow sweep). */
const MAX_ITEMS = 4096;
const MAX_RING = 64;

/** A tx_destination_entry, as read. Keys are lowercase hex. */
export interface TxDestination {
  amount: bigint;
  spendKey: string;
  viewKey: string;
  isSubaddress: boolean;
  /** Byte offset of the address (spend key, then view key) in the decrypted set; tests forge sets with it. */
  addrAt: number;
}

/** One pending_tx of a multisig tx set: what the change check and its cross-checks need. */
export interface PendingTxInfo {
  /** pending_tx.change_dts */
  change: TxDestination;
  /** construction_data.change_dts: the change address wallet2's sign_multisig_tx builds with. */
  constructionChange: TxDestination;
  /** construction_data.splitted_dsts: every output wallet2 builds, change included. */
  splittedDsts: TxDestination[];
  /** Sum of construction_data.sources[].amount. */
  inputSum: bigint;
  unlockTime: bigint;
  /** The built tx's output count. */
  outputCount: number;
}

export class TxSetReadError extends Error {}

function fail(detail: string): never {
  throw new TxSetReadError(detail);
}

function hex(b: Uint8Array): string {
  let s = '';
  for (const x of b) s += x.toString(16).padStart(2, '0');
  return s;
}

export function hexToBytes(h: string): Uint8Array {
  if (h.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(h)) fail('not hex');
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(2 * i, 2 * i + 2), 16);
  return out;
}

/** wallet2's chacha key for data encrypted to the wallet's view secret key (kdf_rounds = 1). */
export function txSetKey(viewSecretHex: string): Uint8Array {
  const sk = hexToBytes(viewSecretHex);
  if (sk.length !== 32) fail('view key must be 32 bytes');
  return cnSlowHashV0(sk);
}

/** The binary_archive plaintext of a multisig tx set (the signature is not checked: wallet2 checks it before it signs). */
export function decryptMultisigTxSet(txSetHex: string, key: Uint8Array): Uint8Array {
  const raw = hexToBytes(txSetHex);
  if (raw.length < MAGIC.length + IV_BYTES + SIGNATURE_BYTES) fail('tx set too short');
  for (let i = 0; i < MAGIC.length; i++) if (raw[i] !== MAGIC[i]) fail('not a multisig unsigned tx set');
  const body = raw.subarray(MAGIC.length);
  return chacha20(body.subarray(IV_BYTES, body.length - SIGNATURE_BYTES), key, body.subarray(0, IV_BYTES));
}

/** The inverse of decryptMultisigTxSet with a zero signature, for tests that forge a set. */
export function encryptMultisigTxSet(plain: Uint8Array, key: Uint8Array, iv: Uint8Array): string {
  const out = new Uint8Array(MAGIC.length + IV_BYTES + plain.length + SIGNATURE_BYTES);
  out.set(MAGIC);
  out.set(iv, MAGIC.length);
  out.set(chacha20(plain, key, iv), MAGIC.length + IV_BYTES);
  return hex(out);
}

class Reader {
  pos = 0;
  constructor(private readonly b: Uint8Array) {}

  bytes(n: number): Uint8Array {
    if (n < 0 || this.pos + n > this.b.length) fail('truncated tx set');
    const out = this.b.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  u8(): number {
    return this.bytes(1)[0]!;
  }

  bool(): boolean {
    const v = this.u8();
    if (v > 1) fail('bad bool');
    return v === 1;
  }

  /** A fixed-width little-endian unsigned integer (binary_archive serialize_int). */
  uint(n: number): bigint {
    const b = this.bytes(n);
    let v = 0n;
    for (let i = n - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[i]!);
    return v;
  }

  /** A LEB128 varint of at most 64 bits, in its shortest form (as epee's read_varint requires). */
  varint(): bigint {
    let v = 0n;
    for (let shift = 0n; ; shift += 7n) {
      if (shift > 63n) fail('varint too long');
      const byte = this.u8();
      if (byte === 0 && shift > 0n) fail('varint not canonical');
      v |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) break;
    }
    if (v >= 1n << 64n) fail('varint overflow');
    return v;
  }

  count(max = MAX_ITEMS): number {
    const n = this.varint();
    if (n > BigInt(max)) fail('count too large');
    return Number(n);
  }

  key(): Uint8Array {
    return this.bytes(32);
  }

  keys(): void {
    this.bytes(32 * this.count());
  }

  /** std::vector<integral> / std::set<integral>: count, then each as a varint. */
  varints(): bigint[] {
    return Array.from({ length: this.count() }, () => this.varint());
  }
}

function readDestination(r: Reader): TxDestination {
  r.bytes(r.count()); // original (std::string)
  const amount = r.varint();
  const addrAt = r.pos;
  const spendKey = hex(r.key());
  const viewKey = hex(r.key());
  const isSubaddress = r.bool();
  r.bool(); // is_integrated
  return { amount, spendKey, viewKey, isSubaddress, addrAt };
}

/** cryptonote::transaction (v2, RCTTypeBulletproofPlus). Returns its output count. */
function readTransaction(r: Reader): number {
  if (r.varint() !== 2n) fail('unexpected tx version');
  r.varint(); // unlock_time
  const inputs = r.count();
  if (inputs < 1) fail('tx without inputs');
  let ring = -1;
  for (let i = 0; i < inputs; i++) {
    if (r.u8() !== 0x02) fail('unexpected input type');
    r.varint(); // amount
    const offsets = r.count(MAX_RING);
    if (offsets < 1 || (ring !== -1 && offsets !== ring)) fail('bad ring');
    for (let k = 0; k < offsets; k++) r.varint();
    ring = offsets;
    r.key(); // key image
  }
  const outputs = r.count(16);
  if (outputs < 1) fail('tx without outputs');
  for (let i = 0; i < outputs; i++) {
    r.varint(); // amount
    const tag = r.u8();
    if (tag === 0x02) r.key();
    else if (tag === 0x03) {
      r.key();
      r.u8(); // view tag
    } else fail('unexpected output type');
  }
  r.bytes(r.count()); // extra
  // rct_signatures: base
  if (r.u8() !== RCT_TYPE_BULLETPROOF_PLUS) fail('unexpected rct type');
  r.varint(); // txnFee
  r.bytes(8 * outputs); // ecdhInfo (truncated amounts)
  r.bytes(32 * outputs); // outPk masks
  // prunable: Bulletproofs+, CLSAGs, pseudoOuts
  const nbp = r.count(outputs);
  if (nbp < 1) fail('no range proof');
  for (let i = 0; i < nbp; i++) {
    r.bytes(32 * 6); // A, A1, B, r1, s1, d1
    const l = r.count(64);
    r.bytes(32 * l);
    if (r.count(64) !== l) fail('bad range proof');
    r.bytes(32 * l);
  }
  for (let i = 0; i < inputs; i++) r.bytes(32 * ring + 64); // s[ring], c1, D
  r.bytes(32 * inputs); // pseudoOuts
  return outputs;
}

/** tx_construction_data, up to and including subaddr_indices. */
function readConstruction(r: Reader): Omit<PendingTxInfo, 'change' | 'outputCount'> {
  const sources = r.count();
  if (sources < 1) fail('no sources');
  let inputSum = 0n;
  for (let i = 0; i < sources; i++) {
    const outs = r.count(MAX_RING);
    for (let k = 0; k < outs; k++) {
      if (r.count(2) !== 2) fail('bad output entry');
      r.varint(); // global index
      r.bytes(64); // ctkey
    }
    if (r.uint(8) >= BigInt(outs)) fail('bad real output'); // real_output
    r.key(); // real_out_tx_key
    r.keys(); // real_out_additional_tx_keys
    r.uint(8); // real_output_in_tx_index
    inputSum += r.uint(8); // amount
    r.bool(); // rct
    r.key(); // mask
    r.bytes(128); // multisig_kLRki
  }
  const constructionChange = readDestination(r);
  const splittedDsts = Array.from({ length: r.count(16) }, () => readDestination(r));
  r.varints(); // selected_transfers
  r.bytes(r.count()); // extra
  const unlockTime = r.uint(8);
  if (r.u8() > 3) fail('unknown construction flags');
  r.varint(); // rct_config version
  r.varint(); // range_proof_type
  r.varint(); // bp_version
  const dests = r.count(16);
  for (let i = 0; i < dests; i++) readDestination(r);
  r.uint(4); // subaddr_account
  r.varints(); // subaddr_indices
  return { constructionChange, splittedDsts, inputSum, unlockTime };
}

/** Each pending_tx of a decrypted multisig_tx_set, read up to the end of its construction_data. */
export function parseMultisigTxSet(plain: Uint8Array): PendingTxInfo[] {
  const r = new Reader(plain);
  const n = r.count(16);
  const out: PendingTxInfo[] = [];
  for (let i = 0; i < n; i++) {
    if (r.varint() !== 1n) fail('unexpected pending_tx version');
    const outputCount = readTransaction(r);
    r.uint(8); // dust
    r.uint(8); // fee
    r.bool(); // dust_added_to_fee
    const change = readDestination(r);
    r.varints(); // selected_transfers
    r.bytes(r.count()); // key_images
    r.key(); // tx_key
    r.keys(); // additional_tx_keys
    const dests = r.count(16);
    for (let k = 0; k < dests; k++) readDestination(r);
    const cd = readConstruction(r);
    out.push({ change, outputCount, ...cd });
    // multisig_sigs and multisig_tx_key_entropy follow; a set of more than one pending_tx is
    // refused by the caller, so nothing after the first pending_tx is read.
    if (n > 1) break;
  }
  return out;
}

/**
 * True when any output wallet2 would build pays a positive amount to the change address (either
 * pending_tx.change_dts or construction_data.change_dts): that output would be keyed to the escrow's
 * view key, not the payee's.
 */
export function paysChangeAddress(info: PendingTxInfo): boolean {
  return info.splittedDsts.some(
    (d) => d.amount > 0n && [info.change, info.constructionChange].some((c) => c.spendKey === d.spendKey || c.viewKey === d.viewKey),
  );
}

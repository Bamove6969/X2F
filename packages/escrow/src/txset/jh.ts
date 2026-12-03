// JH-256 as Monero's src/crypto/jh.c computes it (the reference bitslice implementation), for
// byte-aligned input: one of the four final hashes of CryptoNight v0 (cnSlowHashV0).

const MASK = (1n << 64n) - 1n;

/** JH256_H0 from jh.c: the initial 1024-bit state for a 256-bit digest. */
const H0_HEX =
  'eb98a3412c20d3eb92cdbe7b9cb245c11c93519160d4c7fa260082d67e508a03a4239e267726b945e0fb1a48d41a9477' +
  'cdb5ab26026b177a56f024420fff2fa871a396897f2e4d751d144908f77de262277695f776248f9487d5b6574780296c' +
  '5c5e272dac8e0d6c518450c657057a0f7be4d367702412ea89e3ab13d31cd769';

/** E8_bitslice_roundconstant[42][32] from jh.c. */
const RC_HEX =
  '72d5dea2df15f8677b84150ab723155781abd6904d5a87f64e9f4fc5c3d12b40ea983ae05c45fa9c03c5d29966b2999a' +
  '660296b4f2bb538ab556141a88dba23103a35a5c9a190edb403fb20a87c144101c051980849e951d6f33ebad5ee7cddc' +
  '10ba139202bf6b41dc786515f7bb27d00a2c813937aa78503f1abfd2410091d3422d5a0df6cc7e90dd629f9c92c097ce' +
  '185ca70bc72b44acd1df65d663c6fc23976e6c039ee0b81a2105457e446ceca8eef103bb5d8e61fafd9697b294838197' +
  '4a8e8537db03302f2a678d2dfb9f6a958afe7381f8b8696c8ac77246c07f4214c5f4158fbdc75ec475446fa78f11bb80' +
  '52de75b7aee488bc82b8001e98a6a3f48ef48f33a9a36315aa5f5624d5b7f989b6f1ed207c5ae0fd36cae95a06422c36' +
  'ce2935434efe983d533af974739a4ba7d0f51f596f4e81860e9dad81afd85a9fa7050667ee34626a8b0b28be6eb91727' +
  '47740726c680103fe0a07e6fc67e487b0d550aa54af8a4c091e3e79f978ef19e8676728150608dd47e9e5a41f3e5b062' +
  'fc9f1fec4054207ae3e41a00cef4c9844fd794f59dfa95d8552e7e1124c354a55bdf7228bdfe6e2878f57fe20fa5c4b2' +
  '05897cefee49d32e447e9385eb28597f705f6937b324314a5e8628f11dd6e465c71b770451b920e774fe43e823d4878a' +
  '7d29e8a3927694f2ddcb7a099b30d9c11d1b30fb5bdc1be0da24494ff29c82bfa4e7ba31b470bfff0d324405def8bc48' +
  '3baefc3253bbd339459fc3c1e0298ba0e5c905fdf7ae090f947034124290f134a271b701e344ed95e93b8e364f2f984a' +
  '88401d63a06cf61547c1444b8752afff7ebb4af1e20ac6304670b6c5cc6e8ce6a4d5a456bd4fca00da9d844bc83e18ae' +
  '7357ce453064d1ade8a6ce68145c2567a3da8cf2cb0ee11633e906589a94999a1f60b220c26f847bd1ceac7fa0d18518' +
  '32595ba18ddd19d3509a1cc0aaa5b4469f3d6367e4046bbaf6ca19ab0b56ee7e1fb179eaa9282174e9bdf7353b3651ee' +
  '1d57ac5a7550d3763a46c2fea37d7001f735c1af98a4d84278edec209e6b677941836315ea3adba8fac33b4d32832c83' +
  'a7403b1f1c2747f35940f034b72d769ae73e4e6cd2214ffdb8fd8d39dc5759ef8d9b0c492b49ebda5ba2d74968f3700d' +
  '7d3baed07a8d5584f5a5e9f0e4f88e65a0b8a2f436103b530ca8079e753eec5a9168949256e8884f5bb05c55f8babc4c' +
  'e3bb3b99f387947b75daf4d6726b1c5d64aeac28dc34b36d6c34a550b828db71f861e2f2108d512ae3db643359dd75fc' +
  '1cacbcf143ce3fa267bbd13c02e843b0330a5bca8829a1757f34194db416535c923b94c30e794d1e797475d7b6eeaf3f' +
  'eaa8d4f7be1a39215cf47e094c23275126a32453ba323cd244a3174a6da6d5adb51d3ea6aff2c90883593d98916b3c56' +
  '4cf87ca17286604d46e23ecc086ec7f62f9833b3b1bc765e2bd666a5efc4e62a06f4b6e8bec1d43674ee8215bcef2163' +
  'fdc14e0df453c969a77d5ac4065858267ec1141606e0fa167e90af3d28639d3fd2c9f2e3009bd20c5faace30b7d40c30' +
  '742a5116f2e032980deb30d8e3cef89a4bc59e7bb5f17992ff51e66e048668d39b234d57e6966731cce6a6f3170a7505' +
  'b17681d913326cce3c175284f805a262f42bcbb378471547ff46548223936a4838df58074e5e6565f2fc7c89fc86508e' +
  '31702e44d00bca86f04009a23078474e65a0ee39d1f73883f75ee937e42c3abd2197b2260113f86fa344edd1ef9fdee7' +
  '8ba0df15762592d93c85f7f612dc42bed8a7ec7cab27b07e538d7ddaaa3ea8deaa25ce93bd0269d85af643fd1a7308f9' +
  'c05fefda174a19a5974d66334cfd216a35b49831db411570ea1e0fbbedcd549b9ad063a151974072f6759dbf91476fe2';

function hexBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

function readU64(b: Uint8Array, off: number): bigint {
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[off + i]!);
  return v;
}

const H0 = hexBytes(H0_HEX);
const RC_BYTES = hexBytes(RC_HEX);
/** RC[r] = the 4 little-endian 64-bit words of round constant r. */
const RC: bigint[][] = Array.from({ length: 42 }, (_, r) => [0, 1, 2, 3].map((i) => readU64(RC_BYTES, 32 * r + 8 * i)));

const SWAP_MASKS: [bigint, bigint, bigint][] = [
  [0x5555555555555555n, 0xaaaaaaaaaaaaaaaan, 1n],
  [0x3333333333333333n, 0xccccccccccccccccn, 2n],
  [0x0f0f0f0f0f0f0f0fn, 0xf0f0f0f0f0f0f0f0n, 4n],
  [0x00ff00ff00ff00ffn, 0xff00ff00ff00ff00n, 8n],
  [0x0000ffff0000ffffn, 0xffff0000ffff0000n, 16n],
];

function swap(x: bigint, k: number): bigint {
  if (k === 5) return ((x << 32n) | (x >> 32n)) & MASK;
  const [lo, hi, s] = SWAP_MASKS[k]!;
  return (((x & lo) << s) | ((x & hi) >> s)) & MASK;
}

/** x[i][j] of jh.c is s[2 * i + j]. */
function e8(s: bigint[]): void {
  for (let round = 0; round < 42; round++) {
    const rc = RC[round]!;
    for (let i = 0; i < 2; i++) {
      // SS(x0, x2, x4, x6, x1, x3, x5, x7, cc0, cc1)
      let m0 = s[0 + i]!, m1 = s[4 + i]!, m2 = s[8 + i]!, m3 = s[12 + i]!;
      let m4 = s[2 + i]!, m5 = s[6 + i]!, m6 = s[10 + i]!, m7 = s[14 + i]!;
      const cc0 = rc[i]!, cc1 = rc[i + 2]!;
      m3 = ~m3 & MASK;
      m7 = ~m7 & MASK;
      m0 ^= ~m2 & MASK & cc0;
      m4 ^= ~m6 & MASK & cc1;
      const t0 = cc0 ^ (m0 & m1);
      const t1 = cc1 ^ (m4 & m5);
      m0 ^= m2 & m3;
      m4 ^= m6 & m7;
      m3 ^= ~m1 & MASK & m2;
      m7 ^= ~m5 & MASK & m6;
      m1 ^= m0 & m2;
      m5 ^= m4 & m6;
      m2 ^= m0 & ~m3 & MASK;
      m6 ^= m4 & ~m7 & MASK;
      m0 ^= m1 | m3;
      m4 ^= m5 | m7;
      m3 ^= m1 & m2;
      m7 ^= m5 & m6;
      m1 ^= t0 & m0;
      m5 ^= t1 & m4;
      m2 ^= t0;
      m6 ^= t1;
      // L(m0..m7)
      m4 ^= m1;
      m5 ^= m2;
      m6 ^= m0 ^ m3;
      m7 ^= m0;
      m0 ^= m5;
      m1 ^= m6;
      m2 ^= m4 ^ m7;
      m3 ^= m4;
      s[0 + i] = m0; s[4 + i] = m1; s[8 + i] = m2; s[12 + i] = m3;
      s[2 + i] = m4; s[6 + i] = m5; s[10 + i] = m6; s[14 + i] = m7;
      const k = round % 7;
      if (k < 6) for (const w of [2, 6, 10, 14]) s[w + i] = swap(s[w + i]!, k);
    }
    if (round % 7 === 6) {
      for (const w of [2, 6, 10, 14]) {
        const t = s[w]!;
        s[w] = s[w + 1]!;
        s[w + 1] = t;
      }
    }
  }
}

function f8(s: bigint[], block: Uint8Array): void {
  for (let i = 0; i < 8; i++) s[i] = s[i]! ^ readU64(block, 8 * i);
  e8(s);
  for (let i = 0; i < 8; i++) s[i + 8] = s[i + 8]! ^ readU64(block, 8 * i);
}

/** JH-256 of byte-aligned `data` (jh_hash(256, data, 8 * length) in Monero). */
export function jh256(data: Uint8Array): Uint8Array {
  const s = Array.from({ length: 16 }, (_, i) => readU64(H0, 8 * i));
  const full = Math.floor(data.length / 64);
  for (let b = 0; b < full; b++) f8(s, data.subarray(64 * b, 64 * b + 64));
  const rest = data.length % 64;
  const bits = BigInt(data.length) * 8n;
  const lengthBlock = new Uint8Array(64);
  for (let i = 0; i < 8; i++) lengthBlock[63 - i] = Number((bits >> BigInt(8 * i)) & 0xffn);
  if (rest === 0) {
    lengthBlock[0] = 0x80;
    f8(s, lengthBlock);
  } else {
    const last = new Uint8Array(64);
    last.set(data.subarray(64 * full));
    last[rest] = 0x80;
    f8(s, last);
    f8(s, lengthBlock);
  }
  const out = new Uint8Array(32);
  for (let w = 0; w < 4; w++) {
    const v = s[12 + w]!;
    for (let i = 0; i < 8; i++) out[8 * w + i] = Number((v >> BigInt(8 * i)) & 0xffn);
  }
  return out;
}

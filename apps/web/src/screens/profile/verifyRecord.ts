/**
 * Plan 5 Task 12: checking a pasted portable reputation record (apps/api/src/reputation/record.ts)
 * in the browser. A record passes only when ALL of these hold, and anything else (a parse error
 * included) is the one "changed or not signed" answer:
 *
 * - the build pinned X2F's key fingerprint (`VITE_X2F_PGP_FINGERPRINT`, 40 or 64 hex digits, spaces
 *   allowed). Without it nothing is checked at all: the screen says checking is unavailable, and
 *   never says "Signed by X2F" (fail closed: the key the API serves alone is not trusted);
 * - the key from `GET /v1/pgp/signing-key` has exactly that primary fingerprint;
 * - the text is an OpenPGP cleartext message whose every signature verifies with that key;
 * - every signature names its purpose `purpose@x2f=reputation-record-v1` (review m3: the same key
 *   signs login challenges, which carry `login-challenge`);
 * - the signed text starts with the fixed header line (review 2026-10-24).
 *
 * What the screen shows afterwards is the text as signed, never the pasted text around it.
 * openpgp is imported with `import()`, but that does not split it out: it is already in the main
 * chunk through @x2f/auth-client.
 */

/** apps/api/src/reputation/record.ts RECORD_HEADER (test/verifyRecord.test.ts keeps them equal). */
export const RECORD_HEADER = 'X2F portable reputation record v1';
/** apps/api/src/reputation/record.ts PURPOSE_NOTATION and RECORD_PURPOSE. */
export const PURPOSE_NOTATION = 'purpose@x2f';
export const RECORD_PURPOSE = 'reputation-record-v1';

/** A fingerprint as hex in upper case, or null when `raw` is not a 40- or 64-digit one. */
export function normalizeFingerprint(raw: string | undefined | null): string | null {
  if (typeof raw !== 'string') return null;
  const f = raw.replace(/\s+/g, '').toUpperCase();
  return /^(?:[0-9A-F]{40}|[0-9A-F]{64})$/.test(f) ? f : null;
}

/** The fingerprint pinned at build time, or null when the build left it out (or it is malformed). */
export function pinnedFingerprint(): string | null {
  // The literal `import.meta.env.VITE_...`, so Vite and Vitest replace it (see proof/flag.ts).
  return normalizeFingerprint(import.meta.env.VITE_X2F_PGP_FINGERPRINT as string | undefined);
}

export interface RecordField {
  key: string;
  value: string;
}

export type RecordCheck = { ok: true; text: string; fields: RecordField[] } | { ok: false };

const BAD: RecordCheck = { ok: false };

/** The "Key: value" lines between the header and the review list. */
export function recordFields(text: string): RecordField[] {
  const out: RecordField[] = [];
  for (const line of text.split('\n').slice(1)) {
    if (line === '') {
      if (out.length > 0) break;
      continue;
    }
    const at = line.indexOf(': ');
    if (at <= 0) break;
    out.push({ key: line.slice(0, at), value: line.slice(at + 2) });
  }
  return out;
}

/**
 * Checks `armored` (a pasted record) against `publicKeyArmored` (from the API) and `pinned` (the
 * build's fingerprint, already normalized). Never throws.
 */
export async function checkRecord(armored: string, publicKeyArmored: string, pinned: string): Promise<RecordCheck> {
  try {
    if (normalizeFingerprint(pinned) !== pinned) return BAD;
    const pgp = await import('openpgp');
    const key = await pgp.readKey({ armoredKey: publicKeyArmored });
    if (key.getFingerprint().toUpperCase() !== pinned) return BAD;
    const message = await pgp.readCleartextMessage({ cleartextMessage: armored.trim() });
    const { data, signatures } = await pgp.verify({ message, verificationKeys: key, expectSigned: true });
    if (signatures.length === 0) return BAD;
    const decoder = new TextDecoder();
    for (const s of signatures) {
      if ((await s.verified) !== true) return BAD;
      const purposes = (await s.signature).packets.flatMap((p) => p.rawNotations).filter((n) => n.name === PURPOSE_NOTATION);
      if (purposes.length !== 1 || decoder.decode(purposes[0]!.value) !== RECORD_PURPOSE) return BAD;
    }
    if (typeof data !== 'string' || !data.startsWith(`${RECORD_HEADER}\n`)) return BAD;
    return { ok: true, text: data, fields: recordFields(data) };
  } catch {
    return BAD;
  }
}

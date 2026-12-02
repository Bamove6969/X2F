// @vitest-environment happy-dom
// Plan 5 Task 12: VerifyRecord (`/verify`) checks a pasted signed record against X2F's key pinned at
// build time (VITE_X2F_PGP_FINGERPRINT). Records are signed here exactly as
// apps/api/src/reputation/record.ts signRecord signs them (cleartext, purpose@x2f notation).
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as openpgp from 'openpgp';
import { act } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { VerifyRecord } from '../src/screens/profile/VerifyRecord.js';
import { VERIFY_COPY } from '../src/screens/profile/profileCopy.js';
import { PURPOSE_NOTATION, RECORD_HEADER, RECORD_PURPOSE, checkRecord, normalizeFingerprint, pinnedFingerprint } from '../src/screens/profile/verifyRecord.js';
import { fire, render } from './render.js';

const RECORD = [
  RECORD_HEADER,
  '',
  'Display name: mira.k',
  'Member since: Mar 2025',
  'Issued: 2026-11-18',
  'Completed trades: 1,212',
  'Positive: 99% of 198 rated reviews',
  'Reviews: 205',
  '',
  'Reviews received, newest first (month, role, rating, phrases):',
  'Nov 2026 · seller · 5 stars · Fast payment',
  '',
].join('\n');

interface Keys {
  privateKey: openpgp.PrivateKey;
  publicArmored: string;
  fingerprint: string;
}

async function makeKey(name: string): Promise<Keys> {
  const { privateKey, publicKey } = await openpgp.generateKey({ type: 'ecc', curve: 'curve25519Legacy', userIDs: [{ name }], format: 'object' });
  return { privateKey, publicArmored: publicKey.armor(), fingerprint: privateKey.getFingerprint().toUpperCase() };
}

async function sign(k: Keys, text: string, purpose: string | null = RECORD_PURPOSE): Promise<string> {
  return openpgp.sign({
    message: await openpgp.createCleartextMessage({ text }),
    signingKeys: k.privateKey,
    ...(purpose === null ? {} : { signatureNotations: [{ name: PURPOSE_NOTATION, value: new TextEncoder().encode(purpose), humanReadable: true, critical: false }] }),
  });
}

let x2f: Keys;
let other: Keys;
let served: () => Response;
let fetches: string[];

beforeAll(async () => {
  [x2f, other] = await Promise.all([makeKey('X2F'), makeKey('Not X2F')]);
});

beforeEach(() => {
  fetches = [];
  served = () => new Response(JSON.stringify({ fingerprint: x2f.fingerprint.toLowerCase(), publicKey: x2f.publicArmored }), { status: 200, headers: { 'content-type': 'application/json' } });
  vi.stubGlobal('fetch', async (input: string) => {
    fetches.push(input);
    if (input === '/v1/pgp/signing-key') return served();
    return new Response('{"error":"internal"}', { status: 500, headers: { 'content-type': 'application/json' } });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('checkRecord', () => {
  it('the constants match the API that signs the record', () => {
    const api = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../api/src/reputation/record.ts'), 'utf8');
    expect(api).toContain(`export const RECORD_HEADER = '${RECORD_HEADER}';`);
    expect(api).toContain(`export const RECORD_PURPOSE = '${RECORD_PURPOSE}';`);
    expect(api).toContain(`export const PURPOSE_NOTATION = '${PURPOSE_NOTATION}';`);
  });

  it('a record X2F signed passes, with its fields and the text as signed', async () => {
    const got = await checkRecord(`Some words pasted above it\n${await sign(x2f, RECORD)}\n`, x2f.publicArmored, x2f.fingerprint);
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    expect(got.text).not.toContain('Some words pasted above it');
    expect(got.text.startsWith(RECORD_HEADER)).toBe(true);
    expect(got.fields).toEqual([
      { key: 'Display name', value: 'mira.k' },
      { key: 'Member since', value: 'Mar 2025' },
      { key: 'Issued', value: '2026-11-18' },
      { key: 'Completed trades', value: '1,212' },
      { key: 'Positive', value: '99% of 198 rated reviews' },
      { key: 'Reviews', value: '205' },
    ]);
  });

  it('one changed character fails', async () => {
    const armored = await sign(x2f, RECORD);
    const tampered = armored.replace('Completed trades: 1,212', 'Completed trades: 9,212');
    expect(tampered).not.toBe(armored);
    expect(await checkRecord(tampered, x2f.publicArmored, x2f.fingerprint)).toEqual({ ok: false });
  });

  it('the right-looking text signed by another key fails', async () => {
    expect(await checkRecord(await sign(other, RECORD), x2f.publicArmored, x2f.fingerprint)).toEqual({ ok: false });
  });

  it('every signature must be X2F\'s: one by X2F beside one by another key fails', async () => {
    const both = await openpgp.sign({
      message: await openpgp.createCleartextMessage({ text: RECORD }),
      signingKeys: [x2f.privateKey, other.privateKey],
      signatureNotations: [{ name: PURPOSE_NOTATION, value: new TextEncoder().encode(RECORD_PURPOSE), humanReadable: true, critical: false }],
    });
    expect(await checkRecord(both, x2f.publicArmored, x2f.fingerprint)).toEqual({ ok: false });
  });

  it('a key the API serves that is not the pinned one fails, even when it signed the record', async () => {
    expect(await checkRecord(await sign(other, RECORD), other.publicArmored, x2f.fingerprint)).toEqual({ ok: false });
  });

  it('an X2F-signed login challenge fails (purpose and header)', async () => {
    const challenge = await sign(x2f, 'X2F login challenge\nNonce: 1234\n', 'login-challenge');
    expect(await checkRecord(challenge, x2f.publicArmored, x2f.fingerprint)).toEqual({ ok: false });
    // The record's text under a challenge's purpose, and a record signature with no purpose at all.
    expect(await checkRecord(await sign(x2f, RECORD, 'login-challenge'), x2f.publicArmored, x2f.fingerprint)).toEqual({ ok: false });
    expect(await checkRecord(await sign(x2f, RECORD, null), x2f.publicArmored, x2f.fingerprint)).toEqual({ ok: false });
    // The record purpose on text without the header.
    expect(await checkRecord(await sign(x2f, RECORD.replace(`${RECORD_HEADER}\n`, '')), x2f.publicArmored, x2f.fingerprint)).toEqual({ ok: false });
  });

  it('text that is not a signed message fails instead of throwing', async () => {
    expect(await checkRecord(RECORD, x2f.publicArmored, x2f.fingerprint)).toEqual({ ok: false });
    expect(await checkRecord(await sign(x2f, RECORD), 'not a key', x2f.fingerprint)).toEqual({ ok: false });
  });

  it('the pin is read from the build, and anything but 40 or 64 hex digits is no pin', () => {
    expect(pinnedFingerprint()).toBeNull();
    vi.stubEnv('VITE_X2F_PGP_FINGERPRINT', x2f.fingerprint.toLowerCase().replace(/(.{4})/g, '$1 '));
    expect(pinnedFingerprint()).toBe(x2f.fingerprint);
    vi.stubEnv('VITE_X2F_PGP_FINGERPRINT', '');
    expect(pinnedFingerprint()).toBeNull();
    for (const bad of [undefined, null, '', 'ABCD', 'G'.repeat(40), 'A'.repeat(41)]) expect(normalizeFingerprint(bad)).toBeNull();
    expect(normalizeFingerprint('a'.repeat(64))).toBe('A'.repeat(64));
  });
});

const part = (host: HTMLElement, p: string) => host.querySelector(`[data-part="${p}"]`);

function type(el: HTMLTextAreaElement, value: string): void {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function until(host: HTMLElement, parts: string[]): Promise<string> {
  for (let i = 0; i < 400; i++) {
    const hit = parts.find((p) => part(host, p) !== null);
    if (hit !== undefined) return hit;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
  }
  throw new Error('no answer');
}

const ANSWERS = ['verify-ok', 'verify-bad', 'verify-failed'];

async function checkOnScreen(pasted: string, pinned: string | null = x2f.fingerprint) {
  const { host } = render(<VerifyRecord pinned={pinned} />);
  type(part(host, 'verify-input') as HTMLTextAreaElement, pasted);
  fire(part(host, 'verify-check')!, new MouseEvent('click', { bubbles: true }));
  return { host, answer: await until(host, ANSWERS) };
}

describe('VerifyRecord', () => {
  it('shows "Signed by X2F" with the fields for a record X2F signed', async () => {
    const { host, answer } = await checkOnScreen(await sign(x2f, RECORD));
    expect(answer).toBe('verify-ok');
    expect(fetches).toEqual(['/v1/pgp/signing-key']);
    expect(part(host, 'verify-ok')?.textContent).toContain(VERIFY_COPY.signed);
    expect(part(host, 'verify-fields')?.textContent).toContain('Display namemira.k');
    expect(part(host, 'verify-text')?.textContent).toBe(RECORD);
  });

  it('a tampered record gets the changed-or-not-signed answer', async () => {
    const tampered = (await sign(x2f, RECORD)).replace('mira.k', 'mira.x');
    const { host, answer } = await checkOnScreen(tampered);
    expect(answer).toBe('verify-bad');
    expect(part(host, 'verify-bad')?.textContent).toBe(VERIFY_COPY.bad);
    expect(host.textContent).not.toContain(VERIFY_COPY.signed);
  });

  it('a record signed by another key gets the changed-or-not-signed answer', async () => {
    const { host, answer } = await checkOnScreen(await sign(other, RECORD));
    expect(answer).toBe('verify-bad');
    expect(host.textContent).not.toContain(VERIFY_COPY.signed);
  });

  it('when the API serves a key other than the pinned one, its record does not pass', async () => {
    served = () => new Response(JSON.stringify({ fingerprint: other.fingerprint, publicKey: other.publicArmored }), { status: 200, headers: { 'content-type': 'application/json' } });
    const { host, answer } = await checkOnScreen(await sign(other, RECORD));
    expect(answer).toBe('verify-bad');
    expect(host.textContent).not.toContain(VERIFY_COPY.signed);
  });

  it('with no pinned fingerprint it says checking is unavailable and checks nothing', async () => {
    const { host } = render(<VerifyRecord pinned={null} />);
    expect(part(host, 'verify-unavailable')?.textContent).toBe(VERIFY_COPY.unavailable);
    expect(part(host, 'verify-input')).toBeNull();
    expect(part(host, 'verify-check')).toBeNull();
    expect(host.textContent).not.toContain(VERIFY_COPY.signed);
    expect(fetches).toEqual([]);
  });

  it('by default it reads the build: unset means unavailable', () => {
    const { host } = render(<VerifyRecord />);
    expect(part(host, 'verify-unavailable')).not.toBeNull();
  });

  it('a fault fetching the key is a fault, never "Signed by X2F"', async () => {
    served = () => new Response('{"error":"internal"}', { status: 500, headers: { 'content-type': 'application/json' } });
    const { host, answer } = await checkOnScreen(await sign(x2f, RECORD));
    expect(answer).toBe('verify-failed');
    expect(part(host, 'verify-failed')?.textContent).toBe(VERIFY_COPY.failed);
    expect(host.textContent).not.toContain(VERIFY_COPY.signed);
  });

  it('editing the pasted text clears the answer', async () => {
    const { host } = await checkOnScreen(await sign(x2f, RECORD));
    type(part(host, 'verify-input') as HTMLTextAreaElement, 'something else');
    for (const p of ANSWERS) expect(part(host, p)).toBeNull();
  });
});

/**
 * Reviewer, 28 Nov 2026 (no dead end in sign-up): which kinds of key this browser can make, known
 * before /setup/login makes the account, so a trader is never left owing a second login method the
 * device cannot add. A security key needs WebAuthn (`window.PublicKeyCredential`); a passkey also
 * needs the device's own fingerprint, face or PIN check
 * (`PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable`). A PGP key needs nothing
 * from the device.
 */
import { useEffect, useState } from 'react';
import type { DeviceKeys } from './kit.js';

// COPY-UNSIGNED (reviewer, 28 Nov 2026: a kind of key this device cannot make is not offered)
export const DEVICE_CANT: Record<'security-key' | 'passkey', string> = {
  'security-key': "Your device can't make a security key here.",
  passkey: "Your device can't make a passkey here.",
};
// COPY-UNSIGNED (reviewer, 28 Nov 2026: said before any account is made)
export const DEVICE_CANT_TWO =
  "Your device can't make a passkey or a security key, so it can't set up the two ways to log in every X2F account needs. Sign up on a phone or computer with an up-to-date browser instead.";

type Pkc = { isUserVerifyingPlatformAuthenticatorAvailable?: () => Promise<boolean> };

/** What this browser can make; never throws (a failed check counts as "cannot"). */
export async function detectDeviceKeys(w: { PublicKeyCredential?: unknown } = globalThis as { PublicKeyCredential?: unknown }): Promise<DeviceKeys> {
  const pkc = w.PublicKeyCredential as Pkc | undefined;
  if (pkc === undefined || pkc === null) return { 'security-key': false, passkey: false };
  let platform = false;
  try {
    platform = typeof pkc.isUserVerifyingPlatformAuthenticatorAvailable === 'function' && (await pkc.isUserVerifyingPlatformAuthenticatorAvailable()) === true;
  } catch {
    platform = false;
  }
  return { 'security-key': true, passkey: platform };
}

/** The device's keys, or null while the check runs. */
export function useDeviceKeys(): DeviceKeys | null {
  const [keys, setKeys] = useState<DeviceKeys | null>(null);
  useEffect(() => {
    let live = true;
    void detectDeviceKeys().then((k) => live && setKeys(k));
    return () => {
      live = false;
    };
  }, []);
  return keys;
}

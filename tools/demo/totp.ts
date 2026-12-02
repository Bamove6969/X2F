/**
 * DEMO ONLY: authenticator codes for the demo accounts (RFC 6238: SHA-1, 6 digits, 30 s). Each demo
 * account's authenticator app is its second kind of login method (owner, 26 Nov 2026: at least two
 * kinds; an authenticator app never logs in alone). The secrets are the throwaway ones the seeder
 * enrolled, in .demo/secrets/totp.json.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SECRETS_DIR } from './config.js';

export { stepOf, totpCode } from '../regtest/totp.js';

export const TOTP_FILE = join(SECRETS_DIR, 'totp.json');

/** login name → base32 secret, as the seeder wrote it. */
export function readTotpSecrets(): Record<string, string> {
  if (!existsSync(TOTP_FILE)) return {};
  return JSON.parse(readFileSync(TOTP_FILE, 'utf8')) as Record<string, string>;
}

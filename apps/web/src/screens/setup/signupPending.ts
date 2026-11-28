/**
 * The m-2 blocking fix (owner's demo notes, 13 Nov 2026: swiping Back from the recovery-code step
 * left sign-up and reached the app without the code being saved). From the moment this tab's
 * sign-up makes the account until the recovery code is saved, a small marker in sessionStorage
 * remembers it, so leaving `/setup` (Back, a typed address, a reload) leads back to the
 * recovery-code step. It holds only the public display name and the ticked methods: never the
 * code, the login name or anything secret. Storage that fails or is blocked simply holds nothing.
 */
import { LATER_METHODS, SIGNUP_ORDER, type KeyKind, type LoginMethod, type SignupMethod } from './kit.js';

const KEY = 'x2f.signup.backup-pending';

export interface PendingSignup {
  displayName: string;
  method: LoginMethod;
  methods: SignupMethod[];
  done: SignupMethod[];
  /** Keys set up beyond the first of their kind (kit.ts `extra`); left out when 0. */
  extra?: number;
  /** A key asked for again (kit.ts `again`); left out when none. */
  again?: KeyKind | null;
}

const isMethod = (m: unknown): m is SignupMethod => typeof m === 'string' && (SIGNUP_ORDER as readonly string[]).includes(m);
/**
 * The methods sign-up still offers, from a stored list. A marker written before passwords went
 * (owner Jess, 28 Nov 2026) may also name `password` or `totp`: those are dropped, not the marker.
 */
const methodsOf = (v: unknown): SignupMethod[] | null =>
  Array.isArray(v) && v.every((m) => typeof m === 'string') ? SIGNUP_ORDER.filter((m) => v.includes(m)) : null;

export function readPendingSignup(): PendingSignup | null {
  try {
    const raw = window.sessionStorage.getItem(KEY);
    if (raw === null) return null;
    const v = JSON.parse(raw) as Partial<PendingSignup>;
    // An account made with a password (before 28 Nov 2026) has no marker any more: that is the
    // migration question for existing password accounts, not this tab's sign-up.
    if (typeof v.displayName !== 'string' || !isMethod(v.method)) return null;
    const methods = methodsOf(v.methods);
    const done = methodsOf(v.done);
    if (methods === null || done === null) return null;
    const extra = typeof v.extra === 'number' && Number.isInteger(v.extra) && v.extra > 0 ? v.extra : 0;
    const again = (LATER_METHODS as readonly unknown[]).includes(v.again) ? (v.again as KeyKind) : null;
    return { displayName: v.displayName, method: v.method, methods, done, ...(extra > 0 ? { extra } : {}), ...(again !== null ? { again } : {}) };
  } catch {
    return null;
  }
}

export function writePendingSignup(p: PendingSignup): void {
  try {
    const { extra, again, ...rest } = p;
    window.sessionStorage.setItem(KEY, JSON.stringify({ ...rest, ...(extra !== undefined && extra > 0 ? { extra } : {}), ...(again != null ? { again } : {}) }));
  } catch {
    // Blocked storage: the in-flow gate (`needsBackup`) still holds while the flow is open.
  }
}

export function clearPendingSignup(): void {
  try {
    window.sessionStorage.removeItem(KEY);
  } catch {
    // Nothing to clear.
  }
}

/**
 * Where a signed-in page should send this tab instead, or null: the recovery-code step while this
 * tab's own sign-up (same display name) still owes it, on any path outside `/setup`.
 */
export function backupRedirect(pathname: string, me: { displayName?: string } | null): string | null {
  if (me === null || pathname === '/setup' || pathname.startsWith('/setup/')) return null;
  const p = readPendingSignup();
  if (p === null || p.displayName !== (me.displayName ?? '')) return null;
  return '/setup/backup';
}

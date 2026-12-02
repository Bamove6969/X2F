// @vitest-environment happy-dom
// The m-2 blocking fix (owner's demo notes, 13 Nov 2026): swiping Back from the recovery-code step
// left sign-up for the app. A marker in sessionStorage keeps the owed step until the code is saved.
import { afterEach, describe, expect, it } from 'vitest';
import { needsBackup, owesMethods, restoredState } from '../src/screens/setup/SetupFlow.js';
import { INITIAL } from '../src/screens/setup/kit.js';
import { backupRedirect, clearPendingSignup, readPendingSignup, writePendingSignup } from '../src/screens/setup/signupPending.js';

const pending = { tradeTag: 'Satoshi Fan', method: 'pgp' as const, methods: ['pgp' as const, 'totp' as const], done: ['pgp' as const] };

afterEach(() => {
  clearPendingSignup();
});

describe('signup backup gate (m-2)', () => {
  it('a page outside /setup goes to the recovery-code step while this tab owes it', () => {
    writePendingSignup(pending);
    expect(backupRedirect('/welcome', { tradeTag: 'Satoshi Fan' })).toBe('/setup/backup');
    expect(backupRedirect('/', { tradeTag: 'Satoshi Fan' })).toBe('/setup/backup');
    expect(backupRedirect('/sell', { tradeTag: 'Satoshi Fan' })).toBe('/setup/backup');
  });

  it('never inside /setup, never for another account, never once the code is saved', () => {
    writePendingSignup(pending);
    expect(backupRedirect('/setup/backup', { tradeTag: 'Satoshi Fan' })).toBeNull();
    expect(backupRedirect('/setup', { tradeTag: 'Satoshi Fan' })).toBeNull();
    expect(backupRedirect('/welcome', { tradeTag: 'Someone Else' })).toBeNull();
    expect(backupRedirect('/welcome', null)).toBeNull();
    clearPendingSignup();
    expect(backupRedirect('/welcome', { tradeTag: 'Satoshi Fan' })).toBeNull();
  });

  it('the flow restarts at the owed step, with the methods still ticked', () => {
    expect(restoredState()).toEqual(INITIAL);
    writePendingSignup(pending);
    const s = restoredState();
    expect(s.registered).toBe(true);
    expect(needsBackup(s)).toBe(true);
    expect(s.methods).toEqual(['pgp', 'totp']);
    expect(s.done).toEqual(['pgp']);
  });

  it('owner Jess, 28 Nov 2026: a marker from before passwords went keeps the sign-up, without the password', () => {
    window.sessionStorage.setItem(
      'x2f.signup.backup-pending',
      JSON.stringify({ tradeTag: 'Satoshi Fan', method: 'pgp', methods: ['pgp', 'password', 'totp'], done: ['pgp', 'password'] }),
    );
    expect(readPendingSignup()).toEqual({ tradeTag: 'Satoshi Fan', method: 'pgp', methods: ['pgp', 'totp'], done: ['pgp'] });
    const s = restoredState();
    expect(s.registered).toBe(true);
    // One login method set up: a second is owed before the recovery code (kit.ts nextStep).
    expect(owesMethods(s)).toBe(true);
    // An account made with a password has no marker any more (the migration question).
    window.sessionStorage.setItem('x2f.signup.backup-pending', JSON.stringify({ tradeTag: 'Satoshi Fan', method: 'password', methods: ['password'], done: ['password'] }));
    expect(readPendingSignup()).toBeNull();
  });

  // Reviewer, 28 Nov 2026 counted keys; owner, 2 Dec 2026: kinds. A marker from then that still names
  // `extra` or `again` reads as its kinds only, and one kind owes a second.
  it('reads a marker that names extra keys as its kinds only', () => {
    window.sessionStorage.setItem(
      'x2f.signup.backup-pending',
      JSON.stringify({ ...pending, methods: ['security-key'], done: ['security-key'], method: 'security-key', extra: 1, again: 'passkey' }),
    );
    expect(readPendingSignup()).toEqual({ ...pending, methods: ['security-key'], done: ['security-key'], method: 'security-key' });
    expect(owesMethods(restoredState())).toBe(true);
  });

  it('keeps no secret, and ignores a marker it cannot read', () => {
    writePendingSignup(pending);
    expect(JSON.parse(window.sessionStorage.getItem('x2f.signup.backup-pending')!)).toEqual(pending);
    window.sessionStorage.setItem('x2f.signup.backup-pending', '{"tradeTag":1}');
    expect(readPendingSignup()).toBeNull();
    window.sessionStorage.setItem('x2f.signup.backup-pending', 'not json');
    expect(readPendingSignup()).toBeNull();
  });
});

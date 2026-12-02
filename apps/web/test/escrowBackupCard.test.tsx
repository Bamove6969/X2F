// @vitest-environment happy-dom
// Plan 6 Task 18: the escrow-key backup card. No PGP key: the plan's "No backup" sentence. A key not
// pinned yet: its whole fingerprint shown, pinned only on the user's tap. A pinned key: said so. The
// restore part hands the pasted text to the escrow worker and says how it went.
import { act } from 'react';
import { describe, expect, it } from 'vitest';
import type { RestoreResult } from '../src/escrow/worker.js';
import { EscrowBackup, type EscrowBackupDeps } from '../src/screens/settings/EscrowBackup.js';
import { ESCROW_BACKUP_COPY as C } from '../src/screens/settings/escrowBackupCopy.js';
import { fire, render } from './render.js';

const FP = '0123456789abcdef0123456789abcdef01234567';
const OTHER = 'ffffffffffffffffffffffffffffffffffffffff';

function deps(o: { keys?: { fingerprint: string; publicKey: string }[]; pinned?: string | null; restore?: RestoreResult; backup?: { armored: string } | null } = {}) {
  let pinned = o.pinned ?? null;
  const restored: string[] = [];
  let backupAlls = 0;
  const d: EscrowBackupDeps = {
    keys: async () => o.keys ?? [],
    pin: { get: async () => pinned, set: async (fp) => void (pinned = fp) },
    getBackup: async () => o.backup ?? null,
    restore: async (text) => (restored.push(text), o.restore ?? { ok: true, code: 'K7Q2-M9XA-3PRT-W8DN' }),
    backupAll: () => void backupAlls++,
  };
  return { d, pinned: () => pinned, restored, backupAlls: () => backupAlls };
}

async function flush() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  fire(el, new Event('input', { bubbles: true }));
}

const button = (host: HTMLElement, label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === label)!;

describe('the escrow backup card', () => {
  it('without a PGP key says there is no backup and how to get one', async () => {
    const { host } = render(<EscrowBackup deps={deps().d} />);
    await flush();
    expect(host.querySelector('[data-part="no-key"]')?.textContent).toBe('No backup: add a PGP key in Settings to back up trades in progress.');
  });

  it('shows the key\'s whole fingerprint, pins it only on the tap, then backs up every trade at once', async () => {
    const t = deps({ keys: [{ fingerprint: FP, publicKey: 'k' }] });
    const { host } = render(<EscrowBackup deps={t.d} />);
    await flush();
    expect(host.textContent).toContain('Back up to your PGP key 0123 4567 89AB CDEF 0123 4567 89AB CDEF 0123 4567?');
    expect(host.querySelector('[data-part="stopped"]')).toBeNull();
    expect(t.pinned()).toBeNull();
    expect(t.backupAlls()).toBe(0);
    fire(button(host, C.useKey), new MouseEvent('click', { bubbles: true }));
    await flush();
    expect(t.pinned()).toBe(FP);
    expect(t.backupAlls()).toBe(1);
    expect(host.querySelector('[data-part="pinned"]')?.textContent).toBe('Trades in progress are backed up to your PGP key ending 89AB CDEF 0123 4567.');
  });

  it('a pinned key still on the account: said so, nothing asked, nothing backed up again', async () => {
    const t = deps({ keys: [{ fingerprint: OTHER, publicKey: 'o' }, { fingerprint: FP.toUpperCase(), publicKey: 'k' }], pinned: FP });
    const { host } = render(<EscrowBackup deps={t.d} />);
    await flush();
    expect(host.querySelector('[data-part="pinned"]')).not.toBeNull();
    expect(host.querySelector('[data-part="confirm-key"]')).toBeNull();
    expect(t.backupAlls()).toBe(0);
  });

  it('a pinned key the API no longer offers: says backups stopped and lets the user choose among the keys, never a silent first key', async () => {
    const THIRD = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
    const t = deps({ keys: [{ fingerprint: OTHER, publicKey: 'o' }, { fingerprint: THIRD, publicKey: 't' }], pinned: FP });
    const { host } = render(<EscrowBackup deps={t.d} />);
    await flush();
    expect(host.querySelector('[data-part="stopped"]')?.textContent).toBe(C.stopped);
    expect(host.querySelectorAll('[data-part="key-choice"]')).toHaveLength(2);
    expect(host.textContent).toContain('FFFF FFFF FFFF FFFF FFFF FFFF FFFF FFFF FFFF FFFF');
    expect(host.textContent).toContain('EEEE EEEE EEEE EEEE EEEE EEEE EEEE EEEE EEEE EEEE');
    expect(t.pinned()).toBe(FP);
    // The user picks the second key: that one is pinned.
    const choice = host.querySelectorAll('[data-part="key-choice"]')[1]!;
    fire(choice.querySelector('button')!, new MouseEvent('click', { bubbles: true }));
    await flush();
    expect(t.pinned()).toBe(THIRD);
    expect(t.backupAlls()).toBe(1);
    expect(host.querySelector('[data-part="stopped"]')).toBeNull();
  });

  it('a pinned key with no PGP key left on the account: backups stopped, and the "No backup" sentence', async () => {
    const t = deps({ keys: [], pinned: FP });
    const { host } = render(<EscrowBackup deps={t.d} />);
    await flush();
    expect(host.querySelector('[data-part="stopped"]')?.textContent).toBe(C.stopped);
    expect(host.querySelector('[data-part="no-key"]')).not.toBeNull();
  });

  it('restore: hands the pasted text over and says how it went', async () => {
    for (const [result, words] of [
      [{ ok: true, code: 'K7Q2-M9XA-3PRT-W8DN' }, C.restored],
      [{ ok: false, error: 'bad-backup' }, C.badBackup],
      [{ ok: false, error: 'exists' }, C.exists],
      [{ ok: false, error: 'failed' }, C.failed],
    ] as const) {
      const t = deps({ keys: [{ fingerprint: FP, publicKey: 'k' }], pinned: FP, restore: result });
      const { host, unmount } = render(<EscrowBackup deps={t.d} />);
      await flush();
      type(host.querySelector('#escrow-backup-plain')!, 'X2F escrow backup v1\n{}');
      fire(button(host, C.restore), new MouseEvent('click', { bubbles: true }));
      await flush();
      expect(t.restored).toEqual(['X2F escrow backup v1\n{}']);
      expect(host.querySelector('[role="status"]')?.textContent).toBe(words);
      unmount();
    }
  });

  it('get backup: shows the trade\'s encrypted backup to decrypt, or that there is none', async () => {
    const t = deps({ backup: { armored: '-----BEGIN PGP MESSAGE-----\n\nAA\n-----END PGP MESSAGE-----' } });
    const { host } = render(<EscrowBackup deps={t.d} />);
    await flush();
    type(host.querySelector('#escrow-backup-code')!, 'K7Q2-M9XA-3PRT-W8DN');
    fire(button(host, C.getBackup), new MouseEvent('click', { bubbles: true }));
    await flush();
    expect((host.querySelector('#escrow-backup-armored') as HTMLTextAreaElement).value).toContain('BEGIN PGP MESSAGE');
    const none = render(<EscrowBackup deps={deps({ backup: null }).d} />);
    await flush();
    type(none.host.querySelector('#escrow-backup-code')!, 'K7Q2-M9XA-3PRT-W8DN');
    fire(button(none.host, C.getBackup), new MouseEvent('click', { bubbles: true }));
    await flush();
    expect(none.host.querySelector('[role="status"]')?.textContent).toBe(C.noBackup);
  });
});

// @vitest-environment happy-dom
// Plan 6 Task 18: the escrow-key backup card. No PGP key: the plan's "No backup" sentence. A key not
// pinned yet: its fingerprint end shown, pinned only on the user's tap. A pinned key: said so. The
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
  const d: EscrowBackupDeps = {
    keys: async () => o.keys ?? [],
    pin: { get: async () => pinned, set: async (fp) => void (pinned = fp) },
    getBackup: async () => o.backup ?? null,
    restore: async (text) => (restored.push(text), o.restore ?? { ok: true, code: 'K7Q2-M9XA-3PRT-W8DN' }),
  };
  return { d, pinned: () => pinned, restored };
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

  it('shows the key\'s fingerprint end and pins it only on the tap', async () => {
    const t = deps({ keys: [{ fingerprint: FP, publicKey: 'k' }] });
    const { host } = render(<EscrowBackup deps={t.d} />);
    await flush();
    expect(host.textContent).toContain('Back up to your PGP key ending 89AB CDEF 0123 4567?');
    expect(t.pinned()).toBeNull();
    fire(button(host, C.useKey), new MouseEvent('click', { bubbles: true }));
    await flush();
    expect(t.pinned()).toBe(FP);
    expect(host.querySelector('[data-part="pinned"]')?.textContent).toBe('Trades in progress are backed up to your PGP key ending 89AB CDEF 0123 4567.');
  });

  it('a pinned key the API no longer offers is asked about again, never silently replaced', async () => {
    const t = deps({ keys: [{ fingerprint: OTHER, publicKey: 'k' }], pinned: FP });
    const { host } = render(<EscrowBackup deps={t.d} />);
    await flush();
    expect(host.querySelector('[data-part="confirm-key"]')).not.toBeNull();
    expect(t.pinned()).toBe(FP);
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

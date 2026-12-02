/**
 * Plan 6 Task 18 (spec 6.4): the escrow-key backup card (Security settings, the account owner only).
 *
 * - Pins the PGP key this device backs trades up to, after showing its fingerprint's end ("Back up
 *   to your PGP key ending ..."). The escrow worker encrypts only to the pinned key (escrow/backup.ts),
 *   so the API cannot swap in a key of its own. Without a PGP key: the plan's "No backup" sentence.
 * - Restores a trade on this device: fetches the trade's encrypted backup for the user to decrypt
 *   with their own PGP key outside X2F, and hands the pasted plaintext to the escrow worker, which
 *   checks it, stores it and starts the trade (a fresh export/import round before any co-sign).
 *
 * The plaintext stays in this card's state only until it is handed over, and is never logged.
 */
import { useEffect, useState } from 'react';
import { api } from '../../api/client.js';
import { backupPin, fingerprintEnd } from '../../escrow/backupPin.js';
import { escrowClient } from '../../escrow/useEscrow.js';
import type { RestoreResult } from '../../escrow/worker.js';
import { Button } from '../../ui/Button.js';
import { ESCROW_BACKUP_COPY as C, confirmKeyText } from './escrowBackupCopy.js';

type Key = { fingerprint: string; publicKey: string };
type View = { kind: 'loading' } | { kind: 'failed' } | { kind: 'no-key' } | { kind: 'confirm'; key: Key } | { kind: 'pinned'; fingerprint: string };

export interface EscrowBackupDeps {
  keys(): Promise<Key[]>;
  pin: { get(): Promise<string | null>; set(fp: string): Promise<void> };
  getBackup(code: string): Promise<{ armored: string } | null>;
  restore(text: string): Promise<RestoreResult>;
}

const defaultDeps = (): EscrowBackupDeps => ({
  keys: async () => (await api<{ keys: Key[] }>('/v1/account/escrow-backup-key')).keys,
  pin: backupPin(),
  getBackup: (code) => api<{ armored: string } | null>(`/v1/trades/${encodeURIComponent(code.trim().toUpperCase())}/escrow-backup`),
  restore: (text) => escrowClient().restore?.(text) ?? Promise.resolve({ ok: false, error: 'failed' }),
});

export function EscrowBackup({ deps }: { deps?: EscrowBackupDeps }) {
  const [d] = useState(() => deps ?? defaultDeps());
  const [view, setView] = useState<View>({ kind: 'loading' });

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const [keys, pinned] = await Promise.all([d.keys(), d.pin.get()]);
        if (!live) return;
        if (keys.length === 0) return setView({ kind: 'no-key' });
        const held = keys.find((k) => k.fingerprint.toLowerCase() === pinned);
        // The pinned key, or (none pinned, or the pinned key gone) the account's first key to confirm.
        setView(held ? { kind: 'pinned', fingerprint: held.fingerprint } : { kind: 'confirm', key: keys[0]! });
      } catch {
        if (live) setView({ kind: 'failed' });
      }
    })();
    return () => {
      live = false;
    };
  }, [d]);

  const usePinned = async (key: Key) => {
    try {
      await d.pin.set(key.fingerprint);
      setView({ kind: 'pinned', fingerprint: key.fingerprint });
    } catch {
      setView({ kind: 'failed' });
    }
  };

  return (
    <section className="x2f-card" data-part="escrow-backup" aria-labelledby="escrow-backup-h">
      <h2 className="x2f-card__title" id="escrow-backup-h">
        {C.title}
      </h2>
      {view.kind === 'no-key' ? <p className="x2f-note" data-part="no-key">{C.noKey}</p> : null}
      {view.kind === 'failed' ? <p className="x2f-error" role="alert">{C.loadFailed}</p> : null}
      {view.kind === 'confirm' ? (
        <div className="x2f-stack" data-part="confirm-key">
          <p className="x2f-note">{C.confirmIntro}</p>
          <p className="x2f-label">{confirmKeyText(fingerprintEnd(view.key.fingerprint))}</p>
          <div className="x2f-row">
            <Button variant="secondary" onClick={() => void usePinned(view.key)}>
              {C.useKey}
            </Button>
          </div>
        </div>
      ) : null}
      {view.kind === 'pinned' ? (
        <p className="x2f-note" data-part="pinned">
          {C.pinned(fingerprintEnd(view.fingerprint))}
        </p>
      ) : null}
      <RestoreTrade deps={d} />
    </section>
  );
}

function RestoreTrade({ deps }: { deps: EscrowBackupDeps }) {
  const [code, setCode] = useState('');
  const [armored, setArmored] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  const fetchBackup = async () => {
    setBusy(true);
    setNote(null);
    try {
      const got = await deps.getBackup(code);
      if (got === null) setNote({ ok: false, text: C.noBackup });
      setArmored(got?.armored ?? null);
    } catch {
      setNote({ ok: false, text: C.noBackup });
      setArmored(null);
    } finally {
      setBusy(false);
    }
  };

  const restore = async () => {
    setBusy(true);
    setNote(null);
    const r = await deps.restore(text).catch((): RestoreResult => ({ ok: false, error: 'failed' }));
    setBusy(false);
    if (r.ok) {
      setText('');
      setNote({ ok: true, text: C.restored });
      return;
    }
    setNote({ ok: false, text: r.error === 'bad-backup' ? C.badBackup : r.error === 'exists' ? C.exists : C.failed });
  };

  return (
    <div className="x2f-stack" data-part="restore">
      <h3 className="x2f-label">{C.restoreTitle}</h3>
      <p className="x2f-note">{C.restoreIntro}</p>
      <div className="x2f-field">
        <label className="x2f-label" htmlFor="escrow-backup-code">
          {C.codeLabel}
        </label>
        <input className="x2f-input" id="escrow-backup-code" autoComplete="off" spellCheck={false} value={code} onChange={(e) => setCode(e.target.value)} />
      </div>
      <div className="x2f-row">
        <Button variant="secondary" disabled={busy || code.trim() === ''} onClick={() => void fetchBackup()}>
          {C.getBackup}
        </Button>
      </div>
      {armored !== null ? (
        <div className="x2f-field">
          <label className="x2f-label" htmlFor="escrow-backup-armored">
            {C.backupLabel}
          </label>
          <textarea className="x2f-input x2f-textarea" id="escrow-backup-armored" rows={6} readOnly spellCheck={false} value={armored} />
        </div>
      ) : null}
      <div className="x2f-field">
        <label className="x2f-label" htmlFor="escrow-backup-plain">
          {C.pasteLabel}
        </label>
        <textarea className="x2f-input x2f-textarea" id="escrow-backup-plain" rows={6} spellCheck={false} autoComplete="off" value={text} onChange={(e) => setText(e.target.value)} />
      </div>
      <div className="x2f-row">
        <Button variant="secondary" disabled={busy || text.trim() === ''} onClick={() => void restore()}>
          {C.restore}
        </Button>
      </div>
      {note ? (
        <p className={note.ok ? 'x2f-note' : 'x2f-error'} role="status">
          {note.text}
        </p>
      ) : null}
    </div>
  );
}

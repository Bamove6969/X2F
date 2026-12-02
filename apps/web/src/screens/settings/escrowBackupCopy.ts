// Plan 6 Task 18 (spec 6.4): the escrow-key backup card on the Security settings screen. No board
// has this card yet; the plan gives the "No backup" sentence and "Back up to your PGP key ending ..."
// word for word. Every sentence here is COPY-UNSIGNED until the owner signs it off.

/** COPY-UNSIGNED */
export const ESCROW_BACKUP_COPY = {
  title: 'Trade backup', // COPY-UNSIGNED
  noKey: 'No backup: add a PGP key in Settings to back up trades in progress.', // COPY-UNSIGNED
  confirmIntro: 'X2F can back up the escrow keys of your trades in progress, encrypted on this device so only your PGP key can open them.', // COPY-UNSIGNED
  useKey: 'Use this key', // COPY-UNSIGNED
  // not-a-refusal: a status (the pinned key left the account), with the choice of a new key beside it
  stopped: 'Backups stopped: the PGP key they went to is no longer on your account. Choose a key to back up to.', // COPY-UNSIGNED
  pinned: (end: string) => `Trades in progress are backed up to your PGP key ending ${end}.`, // COPY-UNSIGNED
  restoreTitle: 'Restore a trade on this device', // COPY-UNSIGNED
  restoreIntro: 'Lost the device a trade was running on? Get its backup, decrypt it with your PGP key, then paste the text below.', // COPY-UNSIGNED
  codeLabel: 'Trade code', // COPY-UNSIGNED
  getBackup: 'Get backup', // COPY-UNSIGNED
  noBackup: 'There is no backup of that trade.', // COPY-UNSIGNED
  backupLabel: 'Encrypted backup', // COPY-UNSIGNED
  pasteLabel: 'Decrypted backup', // COPY-UNSIGNED
  restore: 'Restore', // COPY-UNSIGNED
  restored: 'Trade restored. It carries on from the backup on this device.', // COPY-UNSIGNED
  badBackup: 'This is not a decrypted X2F backup. Paste the whole decrypted text.', // COPY-UNSIGNED
  exists: 'This device already has that trade.', // COPY-UNSIGNED
  failed: 'Could not restore the trade on this device. Try again.', // COPY-UNSIGNED
  loadFailed: 'Could not load your backup settings. Try again.', // COPY-UNSIGNED
} as const;

/** "Back up to your PGP key 0123 4567 ... 4567?" with the whole fingerprint. COPY-UNSIGNED */
export function confirmKeyText(fingerprint: string): string {
  return `Back up to your PGP key ${fingerprint}?`; // COPY-UNSIGNED
}

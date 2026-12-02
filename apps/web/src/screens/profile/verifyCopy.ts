// The `/verify` screen's copy (VerifyRecord.tsx), in its own file so the copy inventory lists it
// under its own screen (tools/copy-inventory.ts), not with the trade room.
export const VERIFY_COPY = {
  // COPY-UNSIGNED: the whole VerifyRecord screen (`/verify`, no board). Plan 5 Task 12 gives the
  // two answers word for word ("Signed by X2F", "This record was changed or not signed by X2F.").
  title: 'Check a signed record',
  intro: 'Paste an X2F signed record to check that X2F signed it and that nothing in it was changed.',
  label: 'Signed record',
  check: 'Check',
  signed: 'Signed by X2F',
  bad: 'This record was changed or not signed by X2F.',
  failed: "The record couldn't be checked. Try again.",
  unavailable:
    "Checking a record is unavailable here: this copy of X2F was built without X2F's key fingerprint. Check the signature with X2F's public key in your PGP app instead.",
  signedText: 'The record as X2F signed it',
} as const;

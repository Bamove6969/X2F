// Plan 6 Task 17: an address the user types on this device (any add-a-wallet flow records it in
// walletRecord.ts) is pinned for the escrow worker; an address only the API listed is not.
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { openPayoutPins } from '../src/escrow/payoutPins.js';
import { recordTypedAddress } from '../src/screens/walletRecord.js';
import { until } from './escrow-helpers.js';

describe('walletRecord pins the addresses typed on this device', () => {
  it('a saved add is pinned; an untyped address is not (no staged adds since 26 Nov 2026)', async () => {
    const pins = openPayoutPins();
    recordTypedAddress('w-1', '4TypedForWalletOne');
    await until(async () => await pins.isPinned('4TypedForWalletOne'));
    expect(await pins.isPinned('4OnlyTheApiListedThis')).toBe(false);
  });
});

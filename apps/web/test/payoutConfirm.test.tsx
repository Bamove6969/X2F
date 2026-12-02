// @vitest-environment happy-dom
// Plan 6 Task 17: the trade room's "Is this your wallet 4AdUnd…k3Fzq9Xs?" prompt.
import { describe, expect, it, vi } from 'vitest';
import { PayoutConfirm } from '../src/screens/trade/PayoutConfirm.js';
import { addressGlance } from '../src/ui/addressEnd.js';
import { fire, render, waitUntil } from './render.js';

const ADDRESS = '4AbCdEfGhIjKlMnOpQrStUvWxYz0123456789k3Fz12';

describe('PayoutConfirm', () => {
  it('shows the first 6 and last 8 characters of the address the worker holds and confirms that full address', async () => {
    const confirmPayout = vi.fn(async () => undefined);
    const { host } = render(<PayoutConfirm escrow={{ role: 'buyer', payoutToConfirm: ADDRESS, confirmPayout }} />);
    expect(host.textContent).toContain('Is this your wallet 4AbCdE…89k3Fz12?');
    expect(host.textContent).toContain('Check the start and the end in your own wallet app.');
    expect(host.querySelector('[data-primary]')).toBeNull(); // the screen keeps its one primary
    fire(host.querySelector('button')!, new MouseEvent('click', { bubbles: true }));
    await waitUntil(() => confirmPayout.mock.calls.length === 1, 'confirm');
    expect(confirmPayout).toHaveBeenCalledWith(ADDRESS);
  });

  it('says so when the pin was not saved', async () => {
    const confirmPayout = vi.fn(async () => {
      throw new Error('escrow action refused');
    });
    const { host } = render(<PayoutConfirm escrow={{ role: 'buyer', payoutToConfirm: ADDRESS, confirmPayout }} />);
    fire(host.querySelector('button')!, new MouseEvent('click', { bubbles: true }));
    await waitUntil(() => host.querySelector('[role="alert"]') !== null, 'alert');
    expect(host.querySelector('[role="alert"]')!.textContent).toBe('Not saved on this device. Try again.');
  });

  it('shows nothing with no address to confirm, for the seller, or without the action', () => {
    const confirmPayout = vi.fn(async () => undefined);
    for (const escrow of [
      { role: 'buyer' as const, payoutToConfirm: null, confirmPayout },
      { role: 'seller' as const, payoutToConfirm: ADDRESS, confirmPayout },
      { role: 'buyer' as const, payoutToConfirm: ADDRESS },
    ]) {
      const { host } = render(<PayoutConfirm escrow={escrow} />);
      expect(host.querySelector('[data-payout-confirm]')).toBeNull();
    }
  });

  it('addressGlance: a look-alike sharing the last 6 (or 8) characters still differs at the start', () => {
    expect(addressGlance('4AdUndXXXXXXXXXXXXXXXXk3Fzq9Xs')).toBe('4AdUnd…k3Fzq9Xs');
    expect(addressGlance('  4AdUndXXXXXXXXXXXXXXXXk3Fzq9Xs  ')).toBe('4AdUnd…k3Fzq9Xs');
    expect(addressGlance('4ZzzzzXXXXXXXXXXXXXXXXk3Fzq9Xs')).not.toBe(addressGlance('4AdUndXXXXXXXXXXXXXXXXk3Fzq9Xs'));
    expect(addressGlance('4AdUndXXXXXXXXXXXXXXXXk3Fzq9Xs')).not.toBe(addressGlance('4AdUndXXXXXXXXXXXXXXXXa3Fzq9Xs'));
    // Short enough to show whole: nothing hidden.
    expect(addressGlance('4AdUnd12345678')).toBe('4AdUnd12345678');
    expect(addressGlance('4AdUnd123456789')).toBe('4AdUnd…23456789');
  });
});

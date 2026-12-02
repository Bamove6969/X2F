// @vitest-environment happy-dom
// The Your wallets screen re-reads its open escrow keys when the worker's store adds or deletes a
// trade (escrow/changed.ts: this tab's window event and the other tabs' BroadcastChannel). Review
// 2 Dec 2026: it subscribes once through onEscrowChanged and unsubscribes when it goes.
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from './render.js';

const subs = vi.hoisted(() => ({ on: 0, off: 0, cbs: [] as (() => void)[] }));

vi.mock('../src/escrow/changed.js', async (importActual) => {
  const actual = await importActual<typeof import('../src/escrow/changed.js')>();
  return {
    ...actual,
    onEscrowChanged: (cb: () => void) => {
      subs.on++;
      subs.cbs.push(cb);
      const off = actual.onEscrowChanged(cb);
      return () => {
        subs.off++;
        off();
      };
    },
  };
});

const { Wallets } = await import('../src/screens/Wallets.js');

beforeEach(() => {
  subs.on = 0;
  subs.off = 0;
  subs.cbs = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } })),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe('Wallets and x2f:escrow-changed', () => {
  it('subscribes through onEscrowChanged once on mount and unsubscribes on unmount', () => {
    const r = render(
      <MemoryRouter>
        <Wallets />
      </MemoryRouter>,
    );
    expect(subs.on).toBe(1);
    expect(subs.cbs).toHaveLength(1);
    expect(subs.off).toBe(0);
    r.unmount();
    expect(subs.off).toBe(1);
  });
});

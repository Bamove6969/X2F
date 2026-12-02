// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { assertNoUnmockedFetchHits, drainUnmockedFetchHits } from './setup.js';

describe('web test setup blocks real network fetch', () => {
  it('rejects relative API calls without opening a real socket to localhost:3000', async () => {
    await expect(fetch('/v1/trades/TEST-CODE/review')).rejects.toThrow(/x2f test: unmocked fetch/);
    expect(drainUnmockedFetchHits()).toEqual(['/v1/trades/TEST-CODE/review']);
  });

  it('keeps the no-network stub after vi.unstubAllGlobals()', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })),
    );
    const custom = await fetch('/v1/account/me');
    expect(custom.status).toBe(200);

    vi.unstubAllGlobals();

    await expect(fetch('/v1/account/me')).rejects.toThrow(/x2f test: unmocked fetch/);
    expect(drainUnmockedFetchHits()).toEqual(['/v1/account/me']);
  });

  it('fails the test via assertNoUnmockedFetchHits even if the caller catches the rejection', async () => {
    await fetch('/v1/news').catch(() => undefined);
    expect(() => assertNoUnmockedFetchHits()).toThrow(/1 unmocked fetch call\(s\) hit the no-network stub[\s\S]*\/v1\/news/);
    // Drained by the failed assertion so subsequent tests start clean.
    expect(() => assertNoUnmockedFetchHits()).not.toThrow();
  });
});

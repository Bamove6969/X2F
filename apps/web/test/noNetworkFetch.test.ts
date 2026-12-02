// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { allowUnmockedFetch, assertNoUnmockedFetchHits, drainUnmockedFetchHits } from './setup.js';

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

  // Pins the afterEach hook in setup.ts: the test body swallows the rejection and never
  // checks for hits, so only the hook can fail it. Without the hook this test passes,
  // and it.fails turns that into a failure.
  it.fails('fails a test whose unmocked fetch is swallowed, via the afterEach hook alone', async () => {
    await fetch('/v1/news').catch(() => undefined);
  });

  it('runs clean after the swallowed fetch above (the hook drained it)', () => {
    expect(drainUnmockedFetchHits()).toEqual([]);
  });

  it('passes through a test that installs its own fetch mock', async () => {
    const mock = vi.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));
    const before = globalThis.fetch;
    globalThis.fetch = mock as typeof fetch;
    try {
      expect((await fetch('/v1/news')).status).toBe(200);
    } finally {
      globalThis.fetch = before;
    }
    expect(mock).toHaveBeenCalledTimes(1);
    expect(drainUnmockedFetchHits()).toEqual([]);
  });

  it('passes through a test that opts in with allowUnmockedFetch()', async () => {
    allowUnmockedFetch();
    // The stub still rejects; the hook just does not fail the test.
    await expect(fetch('/v1/news')).rejects.toThrow(/x2f test: unmocked fetch/);
  });

  // Runs after the opt-in test above: if the opt-in leaked, the hook would let this swallowed fetch pass.
  it.fails('resets the allowUnmockedFetch() opt-in after each test', async () => {
    await fetch('/v1/news').catch(() => undefined);
  });
});

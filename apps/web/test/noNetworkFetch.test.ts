// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';

describe('web test setup blocks real network fetch', () => {
  it('answers relative API calls without opening a real socket to localhost:3000', async () => {
    const res = await fetch('/v1/trades/TEST-CODE/review');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not-found' });
  });

  it('keeps the safe no-network stub after vi.unstubAllGlobals()', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })),
    );
    const custom = await fetch('/v1/account/me');
    expect(custom.status).toBe(200);

    vi.unstubAllGlobals();

    const after = await fetch('/v1/account/me');
    expect(after.status).toBe(404);
    expect(await after.json()).toEqual({ error: 'not-found' });
  });
});

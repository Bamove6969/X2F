// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';

describe('web test setup blocks real network fetch', () => {
  it('rejects relative API calls without opening a real socket to localhost:3000', async () => {
    await expect(fetch('/v1/trades/TEST-CODE/review')).rejects.toThrow(/x2f test: unmocked fetch/);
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
  });
});

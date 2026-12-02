// HappyDOM unit tests in @x2f/web never talk to a live server. HappyDOM's default `fetch`
// resolves relative URLs against http://localhost:3000/ and opens real TCP sockets,
// causing ECONNREFUSED / socket hang up noise whenever a component fires a background
// read (e.g. TradeReview, TradeChatPanel, or useSession during teardown after
// vi.unstubAllGlobals()). Replacing the baseline fetch directly in DOM environments
// leaves Node-environment tests (e.g. serve-boards.test.ts) untouched, while ensuring
// DOM tests can still override fetch via vi.stubGlobal('fetch', ...) and
// vi.unstubAllGlobals() restores this safe no-network stub instead of real network I/O.
if (typeof window !== 'undefined') {
  const noNetworkFetch: typeof fetch = async () =>
    new Response(JSON.stringify({ error: 'not-found' }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });

  globalThis.fetch = noNetworkFetch;
  window.fetch = noNetworkFetch;
}

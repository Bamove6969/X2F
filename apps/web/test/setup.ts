// HappyDOM unit tests in @x2f/web never talk to a live server. HappyDOM's default `fetch`
// resolves relative URLs against http://localhost:3000/ and opens real TCP sockets,
// causing ECONNREFUSED / socket hang up noise whenever a component fires a background
// read (e.g. TradeReview, TradeChatPanel, /v1/site, /v1/news including the direct fetch
// in src/chat/localPurge.ts, or useSession during teardown after vi.unstubAllGlobals()).
// Replacing the baseline fetch directly in DOM environments leaves Node-environment tests
// (e.g. serve-boards.test.ts) untouched, while ensuring DOM tests can still override fetch
// via vi.stubGlobal('fetch', ...) and vi.unstubAllGlobals() restores this no-network stub
// instead of real network I/O.
if (typeof window !== 'undefined') {
  const noNetworkFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    throw new TypeError(`x2f test: unmocked fetch ${url}`);
  };

  globalThis.fetch = noNetworkFetch;
  window.fetch = noNetworkFetch;
}

import { afterAll, afterEach } from 'vitest';

const unmockedFetchHits: string[] = [];
let unmockedFetchAllowed = false;

/**
 * Guard passthrough: lets the current test hit the no-network stub on purpose (for example
 * a wrapper that delegates to the previous `fetch` and expects the rejection). The fetch still
 * rejects; only the afterEach failure is skipped, and the flag resets after the test.
 * Tests that install their own `fetch` (vi.stubGlobal or direct assignment) never reach the
 * stub, so they need nothing.
 */
export function allowUnmockedFetch(): void {
  unmockedFetchAllowed = true;
}

/**
 * Returns and clears any unmocked fetch URLs recorded since the last drain.
 * Intended only for tests that explicitly verify the no-network stub itself
 * (e.g. `test/noNetworkFetch.test.ts`).
 */
export function drainUnmockedFetchHits(): string[] {
  return unmockedFetchHits.splice(0, unmockedFetchHits.length);
}

/**
 * Throws if any unmocked fetch hits were recorded since the last check.
 */
export function assertNoUnmockedFetchHits(): void {
  const hits = drainUnmockedFetchHits();
  if (hits.length > 0) {
    throw new Error(
      `x2f test: ${hits.length} unmocked fetch call(s) hit the no-network stub:\n  - ${hits.join('\n  - ')}`,
    );
  }
}

// HappyDOM unit tests in @x2f/web never talk to a live server. HappyDOM's default `fetch`
// resolves relative URLs against http://localhost:3000/ and opens real TCP sockets,
// causing ECONNREFUSED / socket hang up noise whenever a component fires a background
// read (e.g. TradeReview, TradeChatPanel, /v1/site, /v1/news including the direct fetch
// in src/chat/localPurge.ts, or useSession during teardown after vi.unstubAllGlobals()).
// Replacing the baseline fetch directly in DOM environments leaves Node-environment tests
// (e.g. serve-boards.test.ts) untouched, while ensuring DOM tests can still override fetch
// via vi.stubGlobal('fetch', ...) and vi.unstubAllGlobals() restores this no-network stub
// instead of real network I/O.
// Any unmocked fetch both rejects immediately and fails the test in afterEach/afterAll.
if (typeof window !== 'undefined') {
  const noNetworkFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    unmockedFetchHits.push(url);
    throw new TypeError(`x2f test: unmocked fetch ${url}`);
  };

  globalThis.fetch = noNetworkFetch;
  window.fetch = noNetworkFetch;

  afterEach(() => {
    const allowed = unmockedFetchAllowed;
    unmockedFetchAllowed = false;
    if (allowed) {
      drainUnmockedFetchHits();
      return;
    }
    assertNoUnmockedFetchHits();
  });

  afterAll(() => {
    assertNoUnmockedFetchHits();
  });
}

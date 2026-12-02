/**
 * Plan 6 Task 13: the escrow worker (where every trade's key shares and chat keys live) starts only
 * once its bytes match the hash index.html names for it.
 *
 * SRI never applies to `new Worker(url)`, and a worker does not use the page's import map. So the page
 * first fetches the worker's file with `fetch(url, { integrity })`, the sha384 taken from the page's
 * integrity import map (apps/web/build/sri.ts), and starts the worker from the same URL only if that
 * matched. It is started from its URL, not from a blob: of the checked bytes, so it keeps its own
 * response CSP (apps/api/src/static/serve.ts `escrowWorkerCspFor`), which a blob: worker would lose to
 * the page's looser policy; docs/security/plan-6-review.md records why this is equivalent.
 *
 * Until the check ends, messages wait in order. If it fails (no hash, a different file, a network
 * error), the worker never starts and every message is answered as the worker itself answers when
 * its runtime could not be made: each trade's status is RUNTIME_FAILED (the trade screen's stopped
 * escrow), each action is refused, and each chat request fails as unavailable.
 */
import { RUNTIME_FAILED } from './failed.js';

/** What the escrow and chat clients use of a Worker. */
export interface WorkerPort {
  postMessage(m: unknown): void;
  addEventListener(type: 'message', cb: (e: MessageEvent) => void): void;
}

/**
 * The sha384 SRI value the page's integrity import map gives `url`, or null when no map names it.
 * Keys are matched as the browser resolves them, against `base` (the page's URL).
 */
export function importMapIntegrity(maps: Iterable<{ textContent: string | null }>, url: string, base: string): string | null {
  const want = new URL(url, base).href;
  for (const el of maps) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(el.textContent ?? '');
    } catch {
      continue;
    }
    const integrity = (parsed as { integrity?: unknown } | null)?.integrity;
    if (typeof integrity !== 'object' || integrity === null) continue;
    for (const [key, value] of Object.entries(integrity)) {
      if (typeof value === 'string' && /^sha384-[A-Za-z0-9+/]{64}$/.test(value) && new URL(key, base).href === want) return value;
    }
  }
  return null;
}

/** The answers the worker gives to `m` when it has no runtime (worker.ts serveEscrow, chat/serve.ts, chat/serveKeys.ts). */
export function failedReplies(m: unknown): unknown[] {
  if (typeof m !== 'object' || m === null) return [];
  const { t, code, id } = m as { t?: unknown; code?: unknown; id?: unknown };
  if ((t === 'start' || t === 'retry') && typeof code === 'string') return [{ t: 'status', code, status: RUNTIME_FAILED }];
  if (typeof id !== 'number' || typeof t !== 'string') return [];
  if (t === 'act') return [{ t: 'acted', id, ok: false }];
  if (t === 'sign-recovery-address') return [{ t: 'signed-recovery-address', id, signed: null }];
  if (t.startsWith('chat-key-')) return [{ t: 'chat-key', id, ok: false, error: 'unavailable' }];
  if (t.startsWith('chat-')) return [{ t: 'chat', id, ok: false, error: 'unavailable' }];
  return [];
}

export interface CheckedWorkerArgs {
  url: string;
  /** The expected `sha384-…`; null fails closed (the page names no hash for the worker). */
  integrity: string | null;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Starts the real worker from `url`; called at most once, and only after the check passed. If it throws, the check counts as failed. */
  start: () => WorkerPort;
  /** Told once when the check fails (for a console line); the worker is then never started. */
  onFailed?: (err: unknown) => void;
}

/** A WorkerPort that starts the real worker only after its file matched `integrity`. */
export function checkedWorker(a: CheckedWorkerArgs): WorkerPort {
  const listeners = new Set<(e: MessageEvent) => void>();
  const dispatch = (e: MessageEvent): void => {
    for (const cb of listeners) cb(e);
  };
  let queue: unknown[] | null = [];
  let real: WorkerPort | null = null;
  let failed = false;
  const answer = (m: unknown): void => {
    for (const data of failedReplies(m)) queueMicrotask(() => dispatch({ data } as MessageEvent));
  };

  const check = async (): Promise<void> => {
    if (a.integrity === null) throw new Error('escrow worker: the page names no integrity for it');
    const res = await a.fetch(a.url, { integrity: a.integrity, credentials: 'same-origin', redirect: 'error' });
    if (!res.ok) throw new Error(`escrow worker: ${res.status}`);
    // The body is read in full, so a mismatch surfaces here whatever the browser's timing.
    await res.arrayBuffer();
  };
  const fail = (err: unknown): void => {
    failed = true;
    const waiting = queue ?? [];
    queue = null;
    a.onFailed?.(err);
    for (const m of waiting) answer(m);
  };
  check().then(() => {
    let w: WorkerPort;
    try {
      w = a.start();
    } catch (err) {
      // A worker that cannot be made (a refused URL, no module workers) is a failure too, not a
      // trade screen that waits for ever.
      return fail(err);
    }
    w.addEventListener('message', dispatch);
    real = w;
    const waiting = queue ?? [];
    queue = null;
    for (const m of waiting) w.postMessage(m);
  }, fail);

  return {
    postMessage(m) {
      if (real) real.postMessage(m);
      else if (failed) answer(m);
      else queue!.push(m);
    },
    addEventListener(_type, cb) {
      listeners.add(cb);
    },
  };
}

export interface EscrowWorkerArgs extends Omit<CheckedWorkerArgs, 'integrity'> {
  /** `import.meta.env.DEV`: true for the dev server, and for any build made with NODE_ENV=development. */
  dev: boolean;
  /** The page's `<script type="importmap">` elements. */
  maps: ArrayLike<{ textContent: string | null }>;
  /** The page's URL, against which the map's keys resolve. */
  base: string;
}

/**
 * The escrow worker, checked unless this is the dev server: only a dev page with no import map at all
 * (Vite's dev server writes none) starts it unchecked. A development-mode build has the import map,
 * so it is checked like production; a production page with no map fails closed.
 */
export function escrowWorkerPort(a: EscrowWorkerArgs): WorkerPort {
  if (a.dev && a.maps.length === 0) return a.start();
  return checkedWorker({ ...a, integrity: importMapIntegrity(Array.from(a.maps), a.url, a.base) });
}

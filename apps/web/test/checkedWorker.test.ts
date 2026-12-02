import { describe, expect, it, vi } from 'vitest';
import { checkedWorker, escrowWorkerPort, failedReplies, importMapIntegrity, type WorkerPort } from '../src/escrow/checkedWorker.js';
import { RUNTIME_FAILED } from '../src/escrow/failed.js';

const GOOD = `sha384-${'A'.repeat(64)}`;
const URL_ = '/assets/escrow-worker-AbCd1234.js';
const BASE = 'https://x2f.example/trade/ABCD';

function fakeWorker() {
  const sent: unknown[] = [];
  let listener: ((e: MessageEvent) => void) | null = null;
  const w: WorkerPort = {
    postMessage: (m) => sent.push(m),
    addEventListener: (_t, cb) => {
      listener = cb;
    },
  };
  return { w, sent, emit: (data: unknown) => listener?.({ data } as MessageEvent) };
}

describe('importMapIntegrity', () => {
  it("reads the worker's sha384 from the page's import map, matching the key as the browser resolves it", () => {
    const maps = [{ textContent: JSON.stringify({ integrity: { '/assets/other.js': `sha384-${'B'.repeat(64)}`, [URL_]: GOOD } }) }];
    expect(importMapIntegrity(maps, URL_, BASE)).toBe(GOOD);
    expect(importMapIntegrity(maps, `https://x2f.example${URL_}`, BASE)).toBe(GOOD);
  });

  it('is null with no map, a broken map, no entry or a value that is not a sha384', () => {
    expect(importMapIntegrity([], URL_, BASE)).toBeNull();
    expect(importMapIntegrity([{ textContent: '{' }], URL_, BASE)).toBeNull();
    expect(importMapIntegrity([{ textContent: '{"imports":{}}' }], URL_, BASE)).toBeNull();
    expect(importMapIntegrity([{ textContent: JSON.stringify({ integrity: { [URL_]: 'sha256-x' } }) }], URL_, BASE)).toBeNull();
    expect(importMapIntegrity([{ textContent: JSON.stringify({ integrity: { '/assets/x.js': GOOD } }) }], URL_, BASE)).toBeNull();
  });
});

describe('checkedWorker', () => {
  it('fetches the file with its integrity, then starts the worker and delivers the waiting messages in order', async () => {
    const real = fakeWorker();
    const start = vi.fn(() => real.w);
    const fetch = vi.fn(async () => new Response('ok'));
    const w = checkedWorker({ url: URL_, integrity: GOOD, fetch, start });
    const got: unknown[] = [];
    w.addEventListener('message', (e) => got.push(e.data));
    w.postMessage({ t: 'resume-all' });
    w.postMessage({ t: 'start', code: 'A' });
    expect(start).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    expect(fetch).toHaveBeenCalledWith(URL_, expect.objectContaining({ integrity: GOOD }));
    expect(real.sent).toEqual([{ t: 'resume-all' }, { t: 'start', code: 'A' }]);
    w.postMessage({ t: 'retry', code: 'A' });
    expect(real.sent.at(-1)).toEqual({ t: 'retry', code: 'A' });
    real.emit({ t: 'status', code: 'A', status: 'x' });
    expect(got).toEqual([{ t: 'status', code: 'A', status: 'x' }]);
  });

  it.each([
    ['the file does not match (an integrity error)', GOOD, async () => Promise.reject(new TypeError('Failed to fetch'))],
    ['the page names no hash', null, async () => new Response('ok')],
    ['the server refuses the file', GOOD, async () => new Response('', { status: 404 })],
  ])('never starts the worker when %s, and answers as a worker with no runtime', async (_label, integrity, fetchImpl) => {
    const start = vi.fn(() => fakeWorker().w);
    const onFailed = vi.fn();
    const w = checkedWorker({ url: URL_, integrity, fetch: vi.fn(fetchImpl), start, onFailed });
    const got: unknown[] = [];
    w.addEventListener('message', (e) => got.push(e.data));
    w.postMessage({ t: 'start', code: 'A' });
    await vi.waitFor(() => expect(onFailed).toHaveBeenCalledOnce());
    w.postMessage({ t: 'act', id: 7, code: 'A', action: { type: 'release' } });
    w.postMessage({ t: 'chat-sync', id: 8, chat: 'c' });
    await vi.waitFor(() => expect(got).toHaveLength(3));
    expect(got).toEqual([
      { t: 'status', code: 'A', status: RUNTIME_FAILED },
      { t: 'acted', id: 7, ok: false },
      { t: 'chat', id: 8, ok: false, error: 'unavailable' },
    ]);
    expect(start).not.toHaveBeenCalled();
  });
});

describe('checkedWorker when the worker cannot be made', () => {
  it('a start() that throws after a good check fails like a bad check: no unhandled rejection, the trade is told', async () => {
    const onFailed = vi.fn();
    const boom = new Error('SecurityError: refused');
    const w = checkedWorker({ url: URL_, integrity: GOOD, fetch: vi.fn(async () => new Response('ok')), start: () => { throw boom; }, onFailed });
    const got: unknown[] = [];
    w.addEventListener('message', (e) => got.push(e.data));
    w.postMessage({ t: 'start', code: 'A' });
    await vi.waitFor(() => expect(onFailed).toHaveBeenCalledWith(boom));
    w.postMessage({ t: 'act', id: 3, code: 'A', action: { type: 'release' } });
    await vi.waitFor(() => expect(got).toHaveLength(2));
    expect(got).toEqual([{ t: 'status', code: 'A', status: RUNTIME_FAILED }, { t: 'acted', id: 3, ok: false }]);
  });
});

describe('escrowWorkerPort (which pages skip the check)', () => {
  const map = { textContent: JSON.stringify({ integrity: { [URL_]: GOOD } }) };
  const args = (dev: boolean, maps: { textContent: string | null }[], fetchImpl: () => Promise<Response>) => {
    const real = fakeWorker();
    const start = vi.fn(() => real.w);
    const fetch = vi.fn(fetchImpl);
    return { a: { dev, maps, base: BASE, url: URL_, fetch, start }, start, fetch };
  };

  it('the dev server (dev, no import map) starts the worker at once, unchecked', () => {
    const { a, start, fetch } = args(true, [], async () => new Response('ok'));
    escrowWorkerPort(a);
    expect(start).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('a development-mode build (dev, but with an import map) is checked: a mismatch never starts it', async () => {
    const { a, start, fetch } = args(true, [map], async () => Promise.reject(new TypeError('integrity')));
    const onFailed = vi.fn();
    escrowWorkerPort({ ...a, onFailed });
    await vi.waitFor(() => expect(onFailed).toHaveBeenCalledOnce());
    expect(fetch).toHaveBeenCalledWith(URL_, expect.objectContaining({ integrity: GOOD }));
    expect(start).not.toHaveBeenCalled();
  });

  it('a production page with no import map fails closed', async () => {
    const { a, start, fetch } = args(false, [], async () => new Response('ok'));
    const onFailed = vi.fn();
    escrowWorkerPort({ ...a, onFailed });
    await vi.waitFor(() => expect(onFailed).toHaveBeenCalledOnce());
    expect(fetch).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it('a production page with the map starts the worker once the bytes match', async () => {
    const { a, start } = args(false, [map], async () => new Response('ok'));
    escrowWorkerPort(a);
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
  });
});

describe('failedReplies', () => {
  it('answers each request the way the worker does without a runtime', () => {
    expect(failedReplies({ t: 'retry', code: 'A' })).toEqual([{ t: 'status', code: 'A', status: RUNTIME_FAILED }]);
    expect(failedReplies({ t: 'sign-recovery-address', id: 1 })).toEqual([{ t: 'signed-recovery-address', id: 1, signed: null }]);
    expect(failedReplies({ t: 'chat-key-status', id: 2 })).toEqual([{ t: 'chat-key', id: 2, ok: false, error: 'unavailable' }]);
    expect(failedReplies({ t: 'resume-all' })).toEqual([]);
    expect(failedReplies({ t: 'stop', code: 'A' })).toEqual([]);
    expect(failedReplies(null)).toEqual([]);
  });
});

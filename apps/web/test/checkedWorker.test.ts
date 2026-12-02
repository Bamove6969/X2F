import { describe, expect, it, vi } from 'vitest';
import { checkedWorker, failedReplies, importMapIntegrity, type WorkerPort } from '../src/escrow/checkedWorker.js';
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

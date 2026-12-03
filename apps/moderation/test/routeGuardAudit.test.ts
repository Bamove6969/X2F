// Route-guard audit for apps/moderation:
//   - apps/moderation does not use Fastify; its sole HTTP surface is the Unix-socket internal
//     server (`apps/moderation/src/internal/server.ts`, `node:http`).
//   - Verifies no other HTTP server or Fastify instance exists anywhere in `apps/moderation/src`.
//   - Enumerates every route in `src/internal/server.ts`'s `ROUTES` table, verifies zero public
//     routes, and proves every route rejects unauthenticated and forged-HMAC requests with 401
//     (and rejects non-POST methods and unknown paths with 404).
//   - Proves via negative test that an unguarded route fails the audit.
import { randomBytes } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join, relative } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { MOD_INTERNAL_MAC_HEADER, MOD_INTERNAL_TS_HEADER } from '@x2f/trade';
import { describe, expect, it } from 'vitest';
import { internalHandler, type ApiView, type InternalDeps } from '../src/internal/server.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const MOD_SRC_DIR = join(HERE, '..', 'src');
const INTERNAL_SERVER_FILE = join(MOD_SRC_DIR, 'internal', 'server.ts');

/** Recursively list all `.ts`, `.mts`, and `.js` source files under `dir`. */
async function listSourceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listSourceFiles(full)));
    else if (entry.isFile() && /\.(?:ts|mts|js)$/.test(entry.name)) out.push(full);
  }
  return out.sort();
}

/** Extract all route paths declared in `const ROUTES = { ... } as const;` in `server.ts`. */
async function discoverModerationRoutes(): Promise<string[]> {
  const src = await readFile(INTERNAL_SERVER_FILE, 'utf8');
  const block = /const ROUTES = \{([\s\S]*?)\} as const;/.exec(src);
  if (!block) throw new Error('could not locate ROUTES table in apps/moderation/src/internal/server.ts');
  const paths: string[] = [];
  for (const m of block[1]!.matchAll(/'(\/[^']+)':/g)) {
    paths.push(m[1]!);
  }
  return paths;
}

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
type Requester = (method: string, path: string, headers?: Record<string, string>, body?: string) => Promise<{ status: number; body: string }>;

/** Invoke an HTTP `(req, res)` handler directly in-process without binding a listening server. */
function makeRequester(handler: Handler): Requester {
  return (method, path, headers = {}, body = '{}') =>
    new Promise((resolve) => {
      const hasBody = method === 'POST' || method === 'PUT' || method === 'PATCH';
      const lowerHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(headers)) lowerHeaders[k.toLowerCase()] = v;
      if (hasBody) {
        lowerHeaders['content-type'] ??= 'application/json';
        lowerHeaders['content-length'] ??= String(Buffer.byteLength(body));
      }
      const req = Readable.from(hasBody ? [Buffer.from(body, 'utf8')] : []) as unknown as IncomingMessage;
      req.method = method;
      req.url = path;
      req.headers = lowerHeaders;

      let status = 0;
      let headersSent = false;
      const res = {
        get headersSent() {
          return headersSent;
        },
        writeHead(code: number) {
          status = code;
          headersSent = true;
          return res;
        },
        end(chunk?: string | Buffer) {
          const text = chunk === undefined ? '' : typeof chunk === 'string' ? chunk : chunk.toString('utf8');
          resolve({ status, body: text });
          return res;
        },
        destroy() {
          resolve({ status, body: '' });
          return res;
        },
      } as unknown as ServerResponse;

      handler(req, res);
    });
}

async function auditModerationRoutes(send: Requester, routes: readonly string[]): Promise<{ audited: number; failures: string[] }> {
  const failures: string[] = [];
  let audited = 0;

  for (const path of routes) {
    if (!path.startsWith('/internal/')) {
      failures.push(`moderation route outside /internal/: POST ${path}`);
    }

    // 1. Missing HMAC headers must be rejected with 401 `unauthorized`.
    const unsigned = await send('POST', path);
    if (unsigned.status !== 401 || unsigned.body !== '{"error":"unauthorized"}') {
      failures.push(`UNGUARDED moderation route POST ${path}: unsigned request returned ${unsigned.status} ${unsigned.body}`);
      continue;
    }

    // 2. Forged HMAC header must be rejected with 401 `unauthorized`.
    const forged = await send('POST', path, {
      [MOD_INTERNAL_TS_HEADER]: String(Date.now()),
      [MOD_INTERNAL_MAC_HEADER]: '0'.repeat(64),
    });
    if (forged.status !== 401 || forged.body !== '{"error":"unauthorized"}') {
      failures.push(`moderation route POST ${path}: forged HMAC returned ${forged.status} ${forged.body}`);
      continue;
    }

    // 3. Non-POST methods must be rejected with 404 `not-found`.
    for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
      const wrongMethod = await send(method, path);
      if (wrongMethod.status !== 404) {
        failures.push(`moderation route ${method} ${path}: expected 404, got ${wrongMethod.status}`);
      }
    }

    audited++;
  }

  return { audited, failures };
}

const STUB_API: ApiView = {
  async logEntry() {
    return null;
  },
  async disputeStatus() {
    return null;
  },
  async disputeAssignee() {
    return null;
  },
  async chatOf() {
    return null;
  },
  async modGrant() {
    return null;
  },
};

const STUB_DEPS: InternalDeps = {
  secret: new Uint8Array(randomBytes(32)),
  api: STUB_API,
  db: {
    async query() {
      throw new Error('db must not be touched by unauthenticated requests');
    },
    async connect() {
      throw new Error('db must not be touched by unauthenticated requests');
    },
  } as unknown as InternalDeps['db'],
  keystoreKey: new Uint8Array(randomBytes(32)),
  now: () => new Date('2026-11-02T12:00:00Z'),
};

describe('route-guard audit: apps/moderation', () => {
  it('internal/server.ts is the sole HTTP listener in apps/moderation/src (no Fastify or extra HTTP servers)', async () => {
    const files = await listSourceFiles(MOD_SRC_DIR);
    const httpServers: string[] = [];
    for (const f of files) {
      const rel = relative(MOD_SRC_DIR, f);
      const src = await readFile(f, 'utf8');
      if (/\bcreateServer\s*\(/.test(src) || /\bFastify\s*\(/.test(src) || /from\s+['"]fastify['"]/.test(src)) {
        httpServers.push(rel);
      }
    }
    expect(httpServers).toEqual(['internal/server.ts']);
  });

  it('every route in apps/moderation/src/internal/server.ts requires internal HMAC authentication (zero public routes)', async () => {
    const routes = await discoverModerationRoutes();
    expect(routes.sort()).toEqual(['/internal/chat/grant', '/internal/chat/send']);

    const send = makeRequester(internalHandler(STUB_DEPS));
    const result = await auditModerationRoutes(send, routes);
    expect(result.failures).toEqual([]);
    expect(result.audited).toBe(2);

    // Unknown paths must fail closed with 404.
    for (const unknown of ['/', '/healthz', '/internal/chat/other']) {
      const res = await send('POST', unknown);
      expect(res.status, unknown).toBe(404);
      expect(res.body, unknown).toBe('{"error":"not-found"}');
    }
  });

  it('negative test: fails when a moderation handler exposes an unguarded route', async () => {
    const base = internalHandler(STUB_DEPS);
    const leaky: Handler = (req, res) => {
      if (req.method === 'POST' && req.url === '/internal/chat/audit-test-unguarded') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"leaked":true}');
        return;
      }
      base(req, res);
    };

    const result = await auditModerationRoutes(makeRequester(leaky), ['/internal/chat/grant', '/internal/chat/send', '/internal/chat/audit-test-unguarded']);
    expect(result.failures.some((f) => f.includes('UNGUARDED moderation route POST /internal/chat/audit-test-unguarded'))).toBe(true);
  });
});

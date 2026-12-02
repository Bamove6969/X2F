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
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MOD_INTERNAL_MAC_HEADER, MOD_INTERNAL_TS_HEADER } from '@x2f/trade';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { internalHandler, type ApiView, type InternalDeps } from '../src/internal/server.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const MOD_SRC_DIR = join(HERE, '..', 'src');
const INTERNAL_SERVER_FILE = join(MOD_SRC_DIR, 'internal', 'server.ts');

/** Recursively list all `.ts` files under `dir`. */
async function listTsFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listTsFiles(full)));
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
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

function sendHttp(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body = '{}',
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const hasBody = method === 'POST' || method === 'PUT' || method === 'PATCH';
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          ...(hasBody ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    if (hasBody) req.write(body);
    req.end();
  });
}

async function auditModerationRoutes(port: number, routes: readonly string[]): Promise<{ audited: number; failures: string[] }> {
  const failures: string[] = [];
  let audited = 0;

  for (const path of routes) {
    if (!path.startsWith('/internal/')) {
      failures.push(`moderation route outside /internal/: POST ${path}`);
    }

    // 1. Missing HMAC headers must be rejected with 401 `unauthorized`.
    const unsigned = await sendHttp(port, 'POST', path);
    if (unsigned.status !== 401 || unsigned.body !== '{"error":"unauthorized"}') {
      failures.push(`UNGUARDED moderation route POST ${path}: unsigned request returned ${unsigned.status} ${unsigned.body}`);
      continue;
    }

    // 2. Forged HMAC header must be rejected with 401 `unauthorized`.
    const forged = await sendHttp(port, 'POST', path, {
      [MOD_INTERNAL_TS_HEADER]: String(Date.now()),
      [MOD_INTERNAL_MAC_HEADER]: '0'.repeat(64),
    });
    if (forged.status !== 401 || forged.body !== '{"error":"unauthorized"}') {
      failures.push(`moderation route POST ${path}: forged HMAC returned ${forged.status} ${forged.body}`);
      continue;
    }

    // 3. Non-POST methods must be rejected with 404 `not-found`.
    for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
      const wrongMethod = await sendHttp(port, method, path);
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

let server: Server;
let port: number;

beforeAll(async () => {
  server = createServer(internalHandler(STUB_DEPS));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('expected TCP address');
  port = addr.port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
});

describe('route-guard audit: apps/moderation', () => {
  it('internal/server.ts is the sole HTTP listener in apps/moderation/src (no Fastify or extra HTTP servers)', async () => {
    const files = await listTsFiles(MOD_SRC_DIR);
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

    const result = await auditModerationRoutes(port, routes);
    expect(result.failures).toEqual([]);
    expect(result.audited).toBe(2);

    // Unknown paths must fail closed with 404.
    for (const unknown of ['/', '/healthz', '/internal/chat/other']) {
      const res = await sendHttp(port, 'POST', unknown);
      expect(res.status, unknown).toBe(404);
      expect(res.body, unknown).toBe('{"error":"not-found"}');
    }
  });

  it('negative test: fails when a moderation HTTP server exposes an unguarded route', async () => {
    const base = internalHandler(STUB_DEPS);
    const leaky = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.method === 'POST' && req.url === '/internal/chat/audit-test-unguarded') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"leaked":true}');
        return;
      }
      base(req, res);
    });
    await new Promise<void>((resolve) => leaky.listen(0, '127.0.0.1', () => resolve()));
    const addr = leaky.address();
    if (!addr || typeof addr === 'string') throw new Error('expected TCP address');
    try {
      const result = await auditModerationRoutes(addr.port, ['/internal/chat/grant', '/internal/chat/send', '/internal/chat/audit-test-unguarded']);
      expect(result.failures.some((f) => f.includes('UNGUARDED moderation route POST /internal/chat/audit-test-unguarded'))).toBe(true);
    } finally {
      await new Promise<void>((resolve) => {
        leaky.close(() => resolve());
        leaky.closeAllConnections();
      });
    }
  });
});

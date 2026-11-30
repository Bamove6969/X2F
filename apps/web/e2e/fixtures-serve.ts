// Builds the app in fixtures mode (`vite build --mode fixtures`, src/fixtures/index.ts) and serves
// it through the API's own serveWeb, so the real CSP and security headers apply. Each spec file
// that needs it builds into its own folder (spec files run in parallel workers, and a build empties
// its folder first).
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import Fastify, { type FastifyInstance } from 'fastify';
import { clientErrorHandler, frameworkErrors, serveWeb } from '../../api/src/static/serve.js';

const WEB = fileURLToPath(new URL('..', import.meta.url));
// The vite that apps/web itself resolves (npm may hoist it to the root node_modules or nest it here).
const VITE = join(dirname(createRequire(join(WEB, 'package.json')).resolve('vite/package.json')), 'bin', 'vite.js');

/** `outDir` is relative to apps/web and must be gitignored (dist-fixtures/, dist-fixtures-*). */
export async function startFixtures(port: number, outDir = 'dist-fixtures'): Promise<FastifyInstance> {
  await promisify(execFile)(process.execPath, [VITE, 'build', '--mode', 'fixtures', '--outDir', outDir, '--logLevel', 'error'], {
    cwd: WEB,
    env: { ...process.env, VITE_FIXTURES: '1' },
    timeout: 200_000,
  });
  const server = Fastify({ logger: false, frameworkErrors, clientErrorHandler });
  await serveWeb(server, { root: join(WEB, outDir), relayOrigin: 'wss://relay.x2f.invalid', nodeProxyOrigin: 'https://node.x2f.invalid', siteOrigins: [`http://127.0.0.1:${port}`] });
  await server.listen({ host: '127.0.0.1', port });
  return server;
}

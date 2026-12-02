import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import { copyMoneroWorker } from '../../tools/copy-monero-worker.js';
import { copyOcrAssets } from '../../tools/copy-ocr-assets.js';
import { moneroGlue } from './vite-monero-glue.js';
import { sriPlugin } from './build/sri.js';

const empty = fileURLToPath(new URL('./src/empty.ts', import.meta.url));
const assertShim = fileURLToPath(new URL('./src/assertShim.ts', import.meta.url));

/**
 * Plan 5 Task 13: every build (and the dev server) first copies the self-hosted OCR files into
 * public/ocr/ and checks them against tools/ocr-assets.sha256; a file that differs fails the build.
 */
function ocrAssets(): Plugin {
  return { name: 'x2f-ocr-assets', buildStart: () => copyOcrAssets() };
}

/**
 * Gap 1: every build (and the dev server) first copies monero-ts's own prebuilt wallet worker into
 * public/monero/, unchanged, and checks it against tools/monero-worker.sha256; a file that differs
 * fails the build. Served at /monero/monero.worker.js (src/escrow/moneroWorker.ts).
 */
function moneroWorker(): Plugin {
  return { name: 'x2f-monero-worker', buildStart: () => copyMoneroWorker() };
}

/** tesseract.js's browser defaults, whose `workerPath` is a jsdelivr URL. */
const TESSERACT_DEFAULTS = /[\\/]tesseract\.js[\\/]src[\\/]worker[\\/]browser[\\/]defaultOptions\.js$/;
/** tesseract.js's browser `spawnWorker`, which can build a blob: worker. */
const TESSERACT_SPAWN = /[\\/]tesseract\.js[\\/]src[\\/]worker[\\/]browser[\\/]spawnWorker\.js$/;

/**
 * Plan 5 Task 13: replaces tesseract.js's browser defaults so no CDN URL reaches the bundle: the
 * defaults themselves point at this origin's /ocr/ and never use a blob: worker. proof/ocr.ts passes
 * the same paths explicitly; the worker CSP on /ocr/* is the backstop.
 */
function tesseractNoCdn(): Plugin {
  return {
    name: 'x2f-tesseract-no-cdn',
    enforce: 'pre',
    load(id) {
      const path = id.split('?', 1)[0] ?? '';
      if (TESSERACT_SPAWN.test(path)) {
        // Never a blob: worker, and the raw Worker goes to proof/ocr.ts's `onSpawn`, so a load that
        // hangs or fails can still be terminated (review m-2). Only named fields of the options are
        // ever posted to the worker, so the function never has to be cloned.
        return [
          "'use strict';",
          'module.exports = ({ workerPath, onSpawn }) => {',
          '  const worker = new Worker(workerPath);',
          "  if (typeof onSpawn === 'function') onSpawn(worker);",
          '  return worker;',
          '};',
        ].join('\n');
      }
      if (!TESSERACT_DEFAULTS.test(path)) return null;
      return [
        "'use strict';",
        "const defaultOptions = require('../../constants/defaultOptions');",
        "module.exports = { ...defaultOptions, workerPath: '/ocr/worker.min.js', workerBlobURL: false };",
      ].join('\n');
    },
  };
}

/**
 * Lead call 20 Nov: the escrow worker (src/escrow/worker.ts: the multisig key shares, chat identity
 * and chat keys) is emitted as exactly assets/escrow-worker-<8-character hash>.js, which
 * apps/api/src/static/serve.ts `ESCROW_WORKER_FILE` matches to serve it with its own CSP. Any other
 * worker gets a name that can never match it (and so no escrow CSP; test/bundle.test.ts pins that the
 * escrow worker is the only worker built). A rename here must change serve.ts in the same commit.
 */
export const ESCROW_WORKER_FILE_NAMES = 'assets/escrow-worker-[hash:8].js';
const ESCROW_WORKER_SOURCE = /[\\/]src[\\/]escrow[\\/]worker\.ts$/;
function workerFileNames(chunk: { facadeModuleId: string | null }): string {
  return chunk.facadeModuleId !== null && ESCROW_WORKER_SOURCE.test(chunk.facadeModuleId) ? ESCROW_WORKER_FILE_NAMES : 'assets/other-worker-[name]-[hash].js';
}

/** The only build mode that may carry fixture mode (Playwright's board fixtures); see `fixturesOn`. */
export const FIXTURES_BUILD_MODE = 'fixtures';
/** Where a fixtures-mode build goes, so it can never overwrite (or be deployed as) the production `dist`. */
export const FIXTURES_OUT_DIR = 'dist-fixtures';

/**
 * Fixture mode needs VITE_FIXTURES=1 and either the dev server (`vite`, not in production mode) or
 * `vite build --mode fixtures`. Every other build (production, staging, anything else) leaves it out.
 */
export function fixturesOn(command: 'build' | 'serve', mode: string, flag: string | undefined): boolean {
  if (flag !== '1') return false;
  return command === 'serve' ? mode !== 'production' : mode === FIXTURES_BUILD_MODE;
}

export default defineConfig(({ command, mode }) => {
  const env = { ...loadEnv(mode, fileURLToPath(new URL('.', import.meta.url)), 'VITE_'), ...process.env };
  const fixtures = fixturesOn(command, mode, env.VITE_FIXTURES);
  return {
    // Plan 6 Task 13: SRI, the integrity import map and dist/csp-hashes.json (build/sri.ts), last.
    plugins: [react(), moneroGlue(), moneroWorker(), ocrAssets(), tesseractNoCdn(), sriPlugin()],
    // The escrow worker (where the wallets run) is bundled with its own plugin list, under the one
    // file name the API gives the escrow worker's CSP (lead call 20 Nov, ESCROW_WORKER_FILE_NAMES).
    // `format: 'es'`: the page starts it as a module worker from its `?worker&url` URL, once the bytes
    // matched the import map's hash (src/escrow/checkedWorker.ts, Plan 6 Task 13).
    worker: { format: 'es', plugins: () => [moneroGlue()], rolldownOptions: { output: { entryFileNames: workerFileNames } } },
    resolve: {
      // monero-ts pulls in Node's net and tls; the browser build gets an empty module (research §3, P3-M8).
      // and Node's `assert`, which monero-ts calls for its own checks: a working stand-in (src/assertShim.ts).
      alias: [
        { find: /^(node:)?(net|tls)$/, replacement: empty },
        { find: /^(node:)?assert$/, replacement: assertShim },
      ],
    },
    define: { __X2F_FIXTURES__: JSON.stringify(fixtures) },
    build: {
      outDir: mode === FIXTURES_BUILD_MODE ? FIXTURES_OUT_DIR : 'dist',
      // font-src and img-src allow 'self' only for fonts: never inline assets as data: URIs.
      assetsInlineLimit: 0,
      sourcemap: false,
      // Plan 6 Task 13: one stylesheet, linked (with SRI) from index.html. A split-off CSS file of a
      // lazy chunk would be added later by Vite's preload helper as a <link> without integrity.
      cssCodeSplit: false,
    },
  };
});

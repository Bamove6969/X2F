/**
 * Plan 6 Task 13: Subresource Integrity for the built web app.
 *
 * - Every `<script src>`, `<link rel="modulepreload">` and `<link rel="stylesheet">` in index.html gets
 *   `integrity="sha384-…"` (and `crossorigin`), so a changed file that index.html loads never runs.
 * - An import map `{"integrity":{…}}` names every emitted JS chunk with its sha384, so a lazily loaded
 *   chunk (an `import()` the page makes later) is checked too, in browsers that support import-map
 *   integrity (docs/security/plan-6-review.md lists them). The page also reads the escrow worker's
 *   hash from it (src/escrow/checkedWorker.ts), since SRI never applies to `new Worker(url)`.
 * - The import map is an inline script, so the API's page CSP must allow exactly it: its sha256 goes
 *   to dist/csp-hashes.json, which apps/api/src/static/serve.ts reads (and refuses to start without).
 */
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import type { Plugin } from 'vite';

/** The file serve.ts reads the page's script hashes from. */
export const CSP_HASHES_FILE = 'csp-hashes.json';

function sri(bytes: Uint8Array): string {
  return `sha384-${createHash('sha384').update(bytes).digest('base64')}`;
}

/** A tag's same-origin path (`/assets/x.js`) as a `files` key (`assets/x.js`); anything else throws. */
function fileKey(url: string, tag: string): string {
  if (!url.startsWith('/') || url.startsWith('//')) throw new Error(`sri: ${tag} loads ${url}, which is not a path on this origin`);
  return url.slice(1).split(/[?#]/, 1)[0]!;
}

const URL_TAG = /<(script|link)\b[^>]*>/gi;

/**
 * Adds SRI to every script, module preload and stylesheet tag in `html`, and inserts the integrity
 * import map before the first module script or module preload. `files` maps each built file's path
 * (relative to the build root, `/` separators) to its bytes. Returns the CSP `sha256-…` source of the
 * inserted import map. Throws when a tag names a file not in `files`, already carries `integrity`, or
 * when the page has no module script to protect.
 */
export function addIntegrity(html: string, files: ReadonlyMap<string, Uint8Array>): { html: string; scriptHashes: string[] } {
  if (/<script\b[^>]*\btype\s*=\s*["']?importmap/i.test(html)) throw new Error('sri: the page already has an import map');
  let firstModule = -1;
  let shift = 0;
  const out = html.replace(URL_TAG, (tag: string, name: string, offset: number) => {
    const isScript = name.toLowerCase() === 'script';
    const rel = /\brel\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1]?.toLowerCase();
    const attr = isScript ? 'src' : 'href';
    const url = new RegExp(`\\b${attr}\\s*=\\s*["']([^"']*)["']`, 'i').exec(tag)?.[1];
    if (isScript && url === undefined) throw new Error('sri: the page has an inline script; only the import map may be inline');
    if (!isScript && rel !== 'modulepreload' && rel !== 'stylesheet') return tag;
    if (url === undefined) throw new Error(`sri: a <link rel="${rel}"> has no href`);
    if ((isScript && /\btype\s*=\s*["']?module/i.test(tag)) || rel === 'modulepreload') {
      if (firstModule < 0) firstModule = offset + shift;
    }
    if (/\bintegrity\s*=/i.test(tag)) throw new Error(`sri: ${url} already carries integrity`);
    const bytes = files.get(fileKey(url, `<${name}>`));
    if (bytes === undefined) throw new Error(`sri: ${url} is not a built file`);
    const extra = ` integrity="${sri(bytes)}"${/\bcrossorigin\b/i.test(tag) ? '' : ' crossorigin'}`;
    const next = tag.replace(/\s*\/?>$/, (end) => `${extra}${end}`);
    shift += next.length - tag.length;
    return next;
  });
  if (firstModule < 0) throw new Error('sri: the page has no module script to protect');

  const integrity: Record<string, string> = {};
  for (const key of [...files.keys()].filter((k) => k.endsWith('.js')).sort()) integrity[`/${key}`] = sri(files.get(key)!);
  const json = JSON.stringify({ integrity });
  if (json.includes('<')) throw new Error('sri: a file name would break out of the import map');
  const map = `<script type="importmap">${json}</script>`;
  const scriptHashes = [`sha256-${createHash('sha256').update(json).digest('base64')}`];
  return { html: `${out.slice(0, firstModule)}${map}\n  ${out.slice(firstModule)}`, scriptHashes };
}

/** Every file under `dir`, keyed by its path relative to `root` with `/` separators. */
async function readTree(root: string, dir: string): Promise<Map<string, Uint8Array>> {
  const files = new Map<string, Uint8Array>();
  for (const e of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const path = join(e.parentPath, e.name);
    files.set(relative(root, path).split(sep).join('/'), await readFile(path));
  }
  return files;
}

/**
 * Runs after the bundle is written (so it hashes the exact bytes on disk): rewrites index.html with
 * `addIntegrity` over everything under assets/ and writes csp-hashes.json (`{"scriptHashes":[…]}`).
 * The copied OCR files (ocr/) and monero-ts's wallet worker (monero/) are third-party files pinned
 * byte for byte at build time (tools/ocr-assets.sha256, tools/monero-worker.sha256) and are started
 * as workers, never by index.html; they are not in the import map.
 */
export function sriPlugin(): Plugin {
  return {
    name: 'x2f-sri',
    apply: 'build',
    enforce: 'post',
    async writeBundle(options) {
      const root = options.dir;
      if (root === undefined) throw new Error('sri: the build has no output folder');
      const page = join(root, 'index.html');
      const files = await readTree(root, join(root, 'assets'));
      const { html, scriptHashes } = addIntegrity(await readFile(page, 'utf8'), files);
      await writeFile(page, html);
      await writeFile(join(root, CSP_HASHES_FILE), `${JSON.stringify({ scriptHashes })}\n`);
    },
  };
}

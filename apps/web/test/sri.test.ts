import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { addIntegrity } from '../build/sri.js';

const enc = new TextEncoder();
const sha384 = (s: string) => `sha384-${createHash('sha384').update(s).digest('base64')}`;

const FILES = new Map<string, Uint8Array>([
  ['assets/index-AAAA.js', enc.encode('import "./runtime-BBBB.js";')],
  ['assets/runtime-BBBB.js', enc.encode('export const r = 1;')],
  ['assets/lazy-CCCC.js', enc.encode('export default 2;')],
  ['assets/escrow-worker-DDDDDDDD.js', enc.encode('self.onmessage = () => {};')],
  ['assets/style-EEEE.css', enc.encode('body{margin:0}')],
  ['assets/font-FFFF.woff2', enc.encode('font')],
]);

const PAGE = `<!doctype html>
<html><head>
<title>X2F</title>
  <script type="module" crossorigin src="/assets/index-AAAA.js"></script>
  <link rel="modulepreload" crossorigin href="/assets/runtime-BBBB.js">
  <link rel="stylesheet" href="/assets/style-EEEE.css">
  <link rel="icon" href="/favicon.ico">
</head><body><div id="root"></div></body></html>`;

describe('addIntegrity', () => {
  it('gives every script, module preload and stylesheet tag the sha384 of its file, and crossorigin', () => {
    const { html } = addIntegrity(PAGE, FILES);
    expect(html).toContain(`<script type="module" crossorigin src="/assets/index-AAAA.js" integrity="${sha384('import "./runtime-BBBB.js";')}"></script>`);
    expect(html).toContain(`<link rel="modulepreload" crossorigin href="/assets/runtime-BBBB.js" integrity="${sha384('export const r = 1;')}">`);
    expect(html).toContain(`<link rel="stylesheet" href="/assets/style-EEEE.css" integrity="${sha384('body{margin:0}')}" crossorigin>`);
    // Other links are left alone.
    expect(html).toContain('<link rel="icon" href="/favicon.ico">');
  });

  it('inserts an import map naming every .js file (lazy chunks and the worker too) before the first module script', () => {
    const { html } = addIntegrity(PAGE, FILES);
    const m = /<script type="importmap">([^<]*)<\/script>/.exec(html);
    expect(m).not.toBeNull();
    const map = JSON.parse(m![1]!) as { integrity: Record<string, string> };
    expect(map.integrity).toEqual({
      '/assets/escrow-worker-DDDDDDDD.js': sha384('self.onmessage = () => {};'),
      '/assets/index-AAAA.js': sha384('import "./runtime-BBBB.js";'),
      '/assets/lazy-CCCC.js': sha384('export default 2;'),
      '/assets/runtime-BBBB.js': sha384('export const r = 1;'),
    });
    expect(html.indexOf('type="importmap"')).toBeLessThan(html.indexOf('type="module"'));
    expect(html.indexOf('type="importmap"')).toBeGreaterThan(html.indexOf('<title>'));
  });

  it('returns the CSP sha256 of exactly the inserted import map text', () => {
    const { html, scriptHashes } = addIntegrity(PAGE, FILES);
    const text = /<script type="importmap">([^<]*)<\/script>/.exec(html)![1]!;
    expect(scriptHashes).toEqual([`sha256-${createHash('sha256').update(text).digest('base64')}`]);
  });

  it('puts the import map before a module preload that comes first', () => {
    const page = PAGE.replace('  <script type="module" crossorigin src="/assets/index-AAAA.js"></script>\n', '').replace('</head>', '<script type="module" src="/assets/index-AAAA.js"></script></head>');
    const { html } = addIntegrity(page, FILES);
    expect(html.indexOf('type="importmap"')).toBeLessThan(html.indexOf('rel="modulepreload"'));
  });

  it('throws when a tag names a file that was not built', () => {
    const files = new Map(FILES);
    files.delete('assets/runtime-BBBB.js');
    expect(() => addIntegrity(PAGE, files)).toThrow(/runtime-BBBB\.js is not a built file/);
    files.set('assets/runtime-BBBB.js', FILES.get('assets/runtime-BBBB.js')!);
    files.delete('assets/style-EEEE.css');
    expect(() => addIntegrity(PAGE, files)).toThrow(/style-EEEE\.css is not a built file/);
  });

  it('refuses another origin, an inline script, an existing import map or integrity, and a page with no module script', () => {
    expect(() => addIntegrity(PAGE.replace('/assets/index-AAAA.js', 'https://cdn.example/x.js'), FILES)).toThrow(/not a path on this origin/);
    expect(() => addIntegrity(PAGE.replace('/assets/index-AAAA.js', '//cdn.example/x.js'), FILES)).toThrow(/not a path on this origin/);
    expect(() => addIntegrity(PAGE.replace('<title>', '<script>alert(1)</script><title>'), FILES)).toThrow(/inline script/);
    expect(() => addIntegrity(PAGE.replace('<title>', '<script type="importmap">{}</script><title>'), FILES)).toThrow(/already has an import map/);
    expect(() => addIntegrity(PAGE.replace('crossorigin src', 'integrity="sha384-x" crossorigin src'), FILES)).toThrow(/already carries integrity/);
    expect(() => addIntegrity('<!doctype html><html><head></head><body></body></html>', FILES)).toThrow(/no module script/);
  });
});

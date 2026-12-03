// `tsx tools/android-api-contract.ts [--check]` (npm run api-contract): the route contract a native
// client (the Android app, Kotlin + Ktor) needs for the trader API (`/v1/*`) and the staff API
// (`/staff/v1/*`), regenerated from the code so it cannot drift.
//
// HOW. The route list is never hand-written. `fastify` is wrapped (a `node:module` resolve hook, the
// same idea as test/routeGuardAudit.test.ts and test/staffWriteAudit.test.ts, which use `vi.mock`),
// so every instance gets an `onRoute` hook before any route is added; `buildApi` and `buildStaffApi`
// are then built the way the tests build them, but on a stand-in database that throws if touched
// (building an app reads nothing). Each route gives:
// - method and URL, as registered;
// - its guard, from the preHandlers themselves (`runsWithSession`, `runsInside`, `memberAccessOf`,
//   staff `config.perm` + `guardedPerm`) and `PUBLIC_ROUTES`, the same markers the route-guard audit
//   reads;
// - from its registration call site (the first stack frame under apps/api/src/), a static walk of
//   the handler and its options through apps/api/src's call graph (rolldown's oxc `parseAst`):
//   the `new ApiError(status, 'code')` answers it can reach, whether it reads a confirm token,
//   consumes a staff key tap, spends a request budget or the login throttle, pages with
//   `cursor`/`before`, or streams Server-Sent Events;
// - the first code comment in apps/api/src that names it as `METHOD /path` (its request and
//   answer shapes are written there: the API has no JSON schemas, every route validates by hand).
//
// The narrative in docs/android-api-contract.md (auth, sessions, SSE, notes for native clients) is
// hand-written; only the part between the GENERATED markers is replaced. `--check` fails when that
// part is out of date (CI's typecheck job runs it, as it runs `copy-inventory --check`).
import { createECDH, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseAst } from 'rolldown/parseAst';

export const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
export const DEFAULT_OUTPUT = fileURLToPath(new URL('../docs/android-api-contract.md', import.meta.url));
const API_SRC = resolve(REPO_ROOT, 'apps/api/src');

export const BEGIN_MARK = '<!-- BEGIN GENERATED: npm run api-contract (do not edit by hand) -->';
export const END_MARK = '<!-- END GENERATED -->';

// ---------------------------------------------------------------------------------------------
// Pure helpers (tested in tools/test/android-api-contract.test.ts)
// ---------------------------------------------------------------------------------------------

/** Replaces the text between the markers (exclusive) with `generated`; throws when the markers are missing. */
export function replaceGenerated(doc: string, generated: string): string {
  const b = doc.indexOf(BEGIN_MARK);
  const e = doc.indexOf(END_MARK);
  if (b < 0 || e < 0 || e < b) throw new Error(`api-contract: markers not found (${BEGIN_MARK} ... ${END_MARK})`);
  return `${doc.slice(0, b + BEGIN_MARK.length)}\n\n${generated.trim()}\n\n${doc.slice(e)}`;
}

const COMMENT_LINE = /^\s*(?:\/\/+|\/\*+|\*(?!\/))\s?/;
const NOTE_MAX = 600;
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The comment text of a source line (markers stripped), or null when the line is not a comment line. */
function commentText(line: string): string | null {
  if (!COMMENT_LINE.test(line)) return null;
  return line.replace(COMMENT_LINE, '').replace(/\s*\*\/\s*$/, '').trim();
}

/**
 * The comment in `src` that best names `key` ("METHOD /path", followed by no further path
 * character): the first line that starts with it (after the comment marker, an optional list dash
 * and backtick), else the first line that mentions it; from that line to the end of its paragraph
 * (a blank comment line, a new list item, another route, or the end of the comment), whitespace
 * collapsed and cut to NOTE_MAX characters.
 */
export function commentMention(src: string, key: string): string | null {
  const re = new RegExp(`${escapeRe(key)}(?![\\w/:.-])`);
  const lead = new RegExp(`^(?:- )?\`?${escapeRe(key)}(?![\\w/:.-])`);
  const lines = src.split('\n');
  let first = -1;
  let leading = -1;
  for (let i = 0; i < lines.length && leading < 0; i++) {
    const t = commentText(lines[i]!);
    if (t === null || !re.test(t)) continue;
    if (first < 0) first = i;
    if (lead.test(t)) leading = i;
  }
  const at = leading >= 0 ? leading : first;
  if (at < 0) return null;
  const parts = [commentText(lines[at]!)!.replace(/^- /, '')];
  for (let j = at + 1; j < lines.length; j++) {
    if (/\*\/\s*$/.test(lines[j - 1]!)) break;
    const n = commentText(lines[j]!);
    if (n === null || n === '' || /^[-*] /.test(n) || /`(?:GET|POST|PUT|PATCH|DELETE) \//.test(n)) break;
    parts.push(n);
  }
  let text = parts.join(' ').replace(/\s+/g, ' ').trim();
  if (text.length > NOTE_MAX) text = `${text.slice(0, NOTE_MAX).replace(/\s+\S*$/, '')} …`;
  return text;
}

/** Markdown table cell: pipes escaped, newlines flattened. */
export const cell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');

// ---------------------------------------------------------------------------------------------
// Static analysis of apps/api/src (oxc AST via rolldown)
// ---------------------------------------------------------------------------------------------

interface Node {
  type: string;
  start: number;
  end: number;
  [k: string]: unknown;
}
const isNode = (v: unknown): v is Node => typeof v === 'object' && v !== null && typeof (v as Node).type === 'string';

/** Function-like (or call-initialised) declarations made directly in one scope, by name. */
type Scope = Map<string, Node[]>;

interface Mod {
  file: string;
  src: string;
  ast: Node;
  lineStarts: number[];
  /** The module scope. */
  top: Scope;
  /** local name → imported module and name ('*' for a namespace import). */
  imports: Map<string, { file: string; name: string }>;
  /** exported name → re-export source. */
  reexports: Map<string, { file: string; name: string }>;
}

const TYPE_KEYS = new Set(['typeAnnotation', 'returnType', 'typeParameters', 'typeArguments', 'superTypeArguments', 'implements', 'decorators']);
const FUNCS = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration']);
const FOLLOW_INIT = new Set([...FUNCS, 'CallExpression', 'AwaitExpression']);
const ROUTE_VERBS = new Set(['get', 'head', 'post', 'put', 'patch', 'delete', 'options', 'all', 'route']);
const WRAPPERS = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'TSInstantiationExpression']);
/**
 * Guards answered by the cross-cutting table instead of per route (every guarded route would
 * otherwise list all of them).
 */
const CROSS_CUTTING = ['requireSession', 'requireStaff', 'requireInside', 'originHook', 'maintenanceGate', 'sessionKeyHook', 'installErrorAnswers'] as const;
const STOP = new Set<string>(CROSS_CUTTING);

function children(n: Node): Array<[string, Node]> {
  const out: Array<[string, Node]> = [];
  for (const [k, v] of Object.entries(n)) {
    if (TYPE_KEYS.has(k)) continue;
    if (Array.isArray(v)) {
      for (const x of v) if (isNode(x)) out.push([k, x]);
    } else if (isNode(v)) out.push([k, v]);
  }
  return out;
}

const scopes = new WeakMap<Node, Scope | null>();

/** The declarations a Program or block makes directly (not in nested blocks), or null for other nodes. */
function scopeOf(n: Node): Scope | null {
  if (scopes.has(n)) return scopes.get(n)!;
  let scope: Scope | null = null;
  if (n.type === 'Program' || n.type === 'BlockStatement' || n.type === 'StaticBlock') {
    scope = new Map();
    const add = (name: string, node: Node) => scope!.set(name, [...(scope!.get(name) ?? []), node]);
    for (let st of n.body as Node[]) {
      if ((st.type === 'ExportNamedDeclaration' || st.type === 'ExportDefaultDeclaration') && isNode(st.declaration)) st = st.declaration;
      if (st.type === 'FunctionDeclaration' && isNode(st.id)) add((st.id as Node & { name: string }).name, st);
      if (st.type === 'VariableDeclaration') {
        for (const d of st.declarations as Node[]) {
          if (isNode(d.id) && d.id.type === 'Identifier' && isNode(d.init) && FOLLOW_INIT.has(d.init.type)) add((d.id as Node & { name: string }).name, d.init);
        }
      }
    }
  }
  scopes.set(n, scope);
  return scope;
}

function resolveImport(fromFile: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const base = resolve(dirname(fromFile), spec);
  for (const f of [base.replace(/\.js$/, '.ts'), `${base}.ts`, resolve(base, 'index.ts')]) {
    try {
      readFileSync(f);
      return f;
    } catch {
      // try the next form
    }
  }
  return null;
}

const mods = new Map<string, Mod | null>();

export function loadMod(file: string): Mod | null {
  if (mods.has(file)) return mods.get(file)!;
  let src: string;
  try {
    src = readFileSync(file, 'utf8');
  } catch {
    mods.set(file, null);
    return null;
  }
  const ast = parseAst(src, { lang: file.endsWith('.tsx') ? 'tsx' : 'ts' }, file) as unknown as Node;
  const lineStarts = [0];
  for (let i = 0; i < src.length; i++) if (src.charCodeAt(i) === 10) lineStarts.push(i + 1);
  const m: Mod = { file, src, ast, lineStarts, top: scopeOf(ast)!, imports: new Map(), reexports: new Map() };
  for (const st of ast.body as Node[]) {
    if (st.type === 'ImportDeclaration') {
      const from = resolveImport(file, (st.source as Node & { value: string }).value);
      if (from === null) continue;
      for (const sp of st.specifiers as Node[]) {
        const local = (sp.local as Node & { name: string }).name;
        if (sp.type === 'ImportSpecifier') {
          const imported = sp.imported as Node & { name?: string; value?: string };
          m.imports.set(local, { file: from, name: imported.name ?? imported.value ?? local });
        } else if (sp.type === 'ImportNamespaceSpecifier') m.imports.set(local, { file: from, name: '*' });
      }
    }
    if (st.type === 'ExportNamedDeclaration' && isNode(st.source)) {
      const from = resolveImport(file, (st.source as Node & { value: string }).value);
      if (from === null) continue;
      for (const sp of st.specifiers as Node[]) {
        const local = sp.local as Node & { name?: string; value?: string };
        const exported = sp.exported as Node & { name?: string; value?: string };
        m.reexports.set(exported.name ?? exported.value ?? '', { file: from, name: local.name ?? local.value ?? '' });
      }
    }
  }
  mods.set(file, m);
  return m;
}

/** What `name` exported by `file` is: its module-scope declarations, through re-exports and imports. */
function resolveExport(file: string, name: string, depth = 0): Array<{ mod: Mod; node: Node }> {
  const m = loadMod(file);
  if (m === null || depth > 8) return [];
  const re = m.reexports.get(name);
  if (re) return resolveExport(re.file, re.name, depth + 1);
  const own = m.top.get(name);
  if (own) return own.map((node) => ({ mod: m, node }));
  const imp = m.imports.get(name);
  if (imp && imp.name !== '*') return resolveExport(imp.file, imp.name, depth + 1);
  return [];
}

export interface Facts {
  /** `status code` pairs; `status (dynamic)` when the code is not a literal. */
  errors: Set<string>;
  /** Every identifier referenced on the way (followed or not). */
  names: Set<string>;
  /** Every non-computed member name read on the way. */
  members: Set<string>;
  /** `budgets.<name>` request budgets spent on the way. */
  budgets: Set<string>;
  /** String literals in the roots themselves (not followed into helpers). */
  ownStrings: Set<string>;
  /** Object literal keys written on the way. */
  keys: Set<string>;
}

function literalCodes(n: Node | undefined): string[] {
  if (!n) return [];
  switch (n.type) {
    case 'Literal':
      return typeof n.value === 'string' ? [n.value] : [];
    case 'TemplateLiteral':
      return (n.expressions as Node[]).length === 0 ? [((n.quasis as Node[])[0]?.value as { cooked: string }).cooked] : [];
    case 'ConditionalExpression':
      return [...literalCodes(n.consequent as Node), ...literalCodes(n.alternate as Node)];
    case 'LogicalExpression':
      return [...literalCodes(n.left as Node), ...literalCodes(n.right as Node)];
    case 'ParenthesizedExpression':
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
    case 'TSNonNullExpression':
      return literalCodes(n.expression as Node);
    default:
      return [];
  }
}

/**
 * Walks `roots` (in `mod`, under the lexical scopes `chain`, innermost first) and, when
 * `followRefs`, every function or call-initialised const they name: by lexical scope first, then
 * by import (named, namespace, through re-exports), within apps/api/src. Names in `stop` are
 * recorded but not followed. Type positions are never read.
 */
export function analyze(mod: Mod, roots: Node[], chain: Scope[], stop: ReadonlySet<string> = STOP, followRefs = true): Facts {
  const facts: Facts = { errors: new Set(), names: new Set(), members: new Set(), budgets: new Set(), ownStrings: new Set(), keys: new Set() };
  const seen = new Set<Node>();
  type Item = { mod: Mod; node: Node; chain: Scope[]; own: boolean };
  const queue: Item[] = roots.map((node) => ({ mod, node, chain, own: true }));
  const enqueue = (list: Array<{ mod: Mod; node: Node }>, c: (m: Mod) => Scope[]) => {
    for (const r of list) if (!seen.has(r.node)) queue.push({ mod: r.mod, node: r.node, chain: c(r.mod), own: false });
  };
  while (queue.length > 0) {
    const item = queue.pop()!;
    if (seen.has(item.node)) continue;
    seen.add(item.node);
    const m = item.mod;
    const follow = (name: string, ch: Scope[]) => {
      facts.names.add(name);
      if (!followRefs || stop.has(name)) return;
      for (let i = 0; i < ch.length; i++) {
        const hit = ch[i]!.get(name);
        if (hit) {
          enqueue(hit.map((node) => ({ mod: m, node })), () => ch.slice(i));
          return;
        }
      }
      const imp = m.imports.get(name);
      if (imp && imp.name !== '*') enqueue(resolveExport(imp.file, imp.name), (t) => [t.top]);
    };
    const visit = (n: Node, parentKey: string, parent: Node | null, ch: Scope[]): void => {
      const sc = scopeOf(n);
      const inner = sc ? [sc, ...ch] : ch;
      if (n.type === 'NewExpression' && isNode(n.callee) && (n.callee as Node & { name?: string }).name === 'ApiError') {
        const args = n.arguments as Node[];
        const status = args[0]?.type === 'Literal' && typeof args[0].value === 'number' ? String(args[0].value) : '?';
        const codes = literalCodes(args[1]);
        if (codes.length === 0) facts.errors.add(`${status} (dynamic)`);
        for (const c of codes) facts.errors.add(`${status} ${c}`);
      }
      if (n.type === 'Literal' && typeof n.value === 'string' && item.own) facts.ownStrings.add(n.value);
      if (n.type === 'MemberExpression' && !n.computed && isNode(n.property)) {
        const prop = (n.property as Node & { name: string }).name;
        facts.members.add(prop);
        const obj = n.object as Node & { name?: string; property?: Node & { name?: string } };
        if (obj.name === 'budgets' || (obj.type === 'MemberExpression' && obj.property?.name === 'budgets')) facts.budgets.add(prop);
        const ns = obj.type === 'Identifier' && obj.name !== undefined ? m.imports.get(obj.name) : undefined;
        if (ns?.name === '*') {
          facts.names.add(prop);
          if (followRefs && !stop.has(prop)) enqueue(resolveExport(ns.file, prop), (t) => [t.top]);
        }
        visit(n.object as Node, 'object', n, inner);
        return;
      }
      if (n.type === 'Identifier') {
        const isKey = parent !== null && parent.type === 'Property' && parentKey === 'key' && !parent.computed && !parent.shorthand;
        if (parent !== null && parent.type === 'Property' && parentKey === 'key' && !parent.computed) facts.keys.add((n as Node & { name: string }).name);
        const isDecl = parentKey === 'id' || parentKey === 'params' || parentKey === 'label';
        if (!isKey && !isDecl) follow((n as Node & { name: string }).name, ch);
        return;
      }
      if (n.type === 'ImportDeclaration' || (n.type.startsWith('TS') && !WRAPPERS.has(n.type))) return;
      for (const [k, c] of children(n)) visit(c, k, n, inner);
    };
    visit(item.node, '', null, item.chain);
  }
  return facts;
}

function lineOf(m: Mod, pos: number): number {
  let lo = 0;
  let hi = m.lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (m.lineStarts[mid]! <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

/**
 * The `app.<verb>(...)` / `app.route(...)` call whose verb sits at `line` (nearest `column`), with
 * the lexical scopes around it (innermost first), or null.
 */
export function routeCallAt(m: Mod, line: number, column: number): { call: Node; chain: Scope[] } | null {
  let best: { call: Node; chain: Scope[]; dist: number } | null = null;
  const walk = (n: Node, chain: Scope[]) => {
    if (n.type === 'CallExpression' && isNode(n.callee) && n.callee.type === 'MemberExpression' && isNode(n.callee.property)) {
      const prop = n.callee.property as Node & { name?: string };
      if (prop.name !== undefined && ROUTE_VERBS.has(prop.name) && lineOf(m, prop.start) === line) {
        const dist = Math.abs(prop.start - m.lineStarts[line - 1]! + 1 - column);
        if (best === null || dist < best.dist) best = { call: n, chain, dist };
      }
    }
    const sc = scopeOf(n);
    const inner = sc ? [sc, ...chain] : chain;
    for (const [, c] of children(n)) walk(c, inner);
  };
  walk(m.ast, []);
  const b = best as { call: Node; chain: Scope[] } | null;
  return b ? { call: b.call, chain: b.chain } : null;
}

// ---------------------------------------------------------------------------------------------
// Runtime route list
// ---------------------------------------------------------------------------------------------

interface Frame {
  file: string;
  line: number;
  column: number;
}
interface Registered {
  method: string;
  url: string;
  preHandler: unknown;
  config: unknown;
  site: Frame | null;
}

const SRC_FRAME = /\(?((?:file:\/\/)?\/[^():]*\/apps\/api\/src\/[^():]+\.ts):(\d+):(\d+)\)?$/;

/** Wraps `fastify` for every later import (call before importing apps/api). Returns the per-instance route lists. */
function tapFastify(): Map<object, Registered[]> {
  const byApp = new Map<object, Registered[]>();
  const require = createRequire(resolve(REPO_ROOT, 'apps/api/package.json'));
  const realUrl = pathToFileURL(require.resolve('fastify')).href;
  (globalThis as Record<string, unknown>).__x2fApiContractTap = (app: { addHook(name: string, fn: (r: Record<string, unknown>) => void): void }) => {
    const list: Registered[] = [];
    byApp.set(app, list);
    app.addHook('onRoute', (r) => {
      const saved = Error.stackTraceLimit;
      Error.stackTraceLimit = 64;
      const stack = new Error().stack ?? '';
      Error.stackTraceLimit = saved;
      let site: Frame | null = null;
      for (const line of stack.split('\n').slice(1)) {
        const f = SRC_FRAME.exec(line.trim());
        if (f) {
          site = { file: f[1]!.replace(/^file:\/\//, ''), line: Number(f[2]), column: Number(f[3]) };
          break;
        }
      }
      for (const method of [r.method as string | string[]].flat()) list.push({ method, url: r.url as string, preHandler: r.preHandler, config: r.config, site });
    });
  };
  const shim = `data:text/javascript,${encodeURIComponent(
    `import real from ${JSON.stringify(realUrl)};\nexport * from ${JSON.stringify(realUrl)};\n` +
      'const wrapped = Object.assign((...a) => { const app = real(...a); globalThis.__x2fApiContractTap(app); return app; }, real);\n' +
      'export default wrapped;\nexport const fastify = wrapped;\n',
  )}`;
  registerHooks({
    resolve(spec, ctx, next) {
      if (spec === 'fastify') return { url: shim, format: 'module', shortCircuit: true };
      return next(spec, ctx);
    },
  });
  return byApp;
}

/** Throws on any use: building the apps must not touch a database, a wallet or a key. */
function absent<T extends object>(what: string): T {
  return new Proxy({} as T, {
    get(_t, prop) {
      if (prop === 'then') return undefined;
      throw new Error(`api-contract: ${what} used while building (${String(prop)})`);
    },
  });
}

export type AppName = 'trader' | 'staff';
export interface RouteInfo {
  app: AppName;
  method: string;
  url: string;
  auth: string;
  flags: string[];
  errors: string[];
  source: string | null;
  note: string | null;
  /** Why a public route is public (frontDoor.ts PUBLIC_ROUTES). */
  publicReason: string | null;
}

interface Constants {
  [k: string]: string;
}

async function collect(): Promise<{ routes: RouteInfo[]; constants: Constants; crossCutting: Array<{ guard: string; errors: string[] }>; catalogue: Map<string, { statuses: Set<string>; files: Set<string> }> }> {
  const byApp = tapFastify();
  const { buildApi, BODY_LIMIT } = await import('../apps/api/src/app.js');
  const { buildStaffApi } = await import('../apps/api/src/staff/app.js');
  const { NO_MODERATION } = await import('../apps/api/src/disputes/moderationClient.js');
  const { createMarketPrices } = await import('../apps/api/src/price/market.js');
  const { createPriceFeed, PRICE_FEED_DEFAULTS } = await import('../apps/api/src/price/feed.js');
  const { createFxRates } = await import('../apps/api/src/price/fx.js');
  const sessions = await import('../apps/api/src/auth/sessions.js');
  const { PUBLIC_ROUTES, runsInside } = await import('../apps/api/src/auth/frontDoor.js');
  const { guardedPerm, PUBLIC_PERMS } = await import('../apps/api/src/staff/guard.js');
  const { SETUP_ONLY } = await import('../apps/api/src/auth/setupOnly.js');
  const device = await import('../apps/api/src/auth/device.js');
  const bound = await import('../apps/api/src/auth/deviceBound.js');
  const { CONFIRM_TTL_MS } = await import('../apps/api/src/auth/confirm.js');
  const keyTap = await import('../apps/api/src/staff/keyTap.js');
  const events = await import('../apps/api/src/events/routes.js');
  const bus = await import('../apps/api/src/events/bus.js');
  const staffPkg = await import('@x2f/staff');
  const { APPROVAL_COOKIE, APPROVAL_TTL_MS } = await import('../apps/api/src/auth/approval.js');
  const { SETUP_COOKIE } = await import('../apps/api/src/staff/ownerSetup.js');
  const { PUSH_SERVICE_DOMAINS } = await import('../apps/api/src/push/endpoint.js');

  const now = new Date('2026-01-01T00:00:00Z');
  const clock = () => now;
  const ring = () => ({ current: 1, keys: new Map([[1, new Uint8Array(randomBytes(32))]]) });
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  // Throwaway values for a build that serves nothing: no real origin, key or secret is read.
  const config = {
    siteName: 'X2F', origins: ['https://x2f.invalid'], rpId: 'x2f.invalid', databaseUrl: 'postgres://unused',
    serverKey: new Uint8Array(randomBytes(32)), attestationDir: 'unused', moneroNetwork: 'stagenet' as const, termsVersion: 'contract',
    pgpSigningKeyPath: '/nonexistent', pgpSigningFingerprint: '0'.repeat(40),
    vapidPublic: ecdh.getPublicKey().toString('base64url'), vapidPrivate: ecdh.getPrivateKey().toString('base64url'),
    priceSources: [], fxSources: [], priceRoutes: ['market' as const], priceRouteMaxGapBps: null,
    recoveryCodeKeys: ring(), totpKeys: ring(), loginNameKeys: ring(), ticketKeys: ring(), legacySecrets: false,
    deviceBoundSessions: true, jabberKeys: null, xmpp: null, trainingIdKey: new Uint8Array(randomBytes(32)),
  };
  const deps = {
    config, db: absent('database'), clock, addresses: absent('address validator'), attestation: absent('attestation'),
    nudges: absent('nudges'), pgpSigner: absent('PGP signer'),
    prices: createMarketPrices({ xmr: createPriceFeed([], { ...PRICE_FEED_DEFAULTS, clock }), fx: createFxRates([], { clock }), clock }),
    earnings: { stop() {} },
  } as unknown as Parameters<typeof buildApi>[0];
  const sink = { write() {} };
  const trader = await buildApi(deps, { logStream: sink });
  const staff = await buildStaffApi({ ...deps, staffOrigin: 'https://staff.x2f.invalid', moderation: NO_MODERATION }, { logStream: sink });

  const ROLES = staffPkg.STAFF_ROLES as readonly string[];
  const permRoles = (perm: string): string => {
    const roles = ROLES.filter((r) => staffPkg.can(r as never, perm as never, []));
    const grant = (staffPkg.GRANTABLE_PERMS as readonly string[]).includes(perm) ? ' (or granted)' : '';
    return `${roles.join(', ')}${grant}`;
  };

  const routes: RouteInfo[] = [];
  for (const [appName, instance] of [['trader', trader], ['staff', staff]] as const) {
    const list = byApp.get(instance) ?? [];
    for (const r of list) {
      if (r.method === 'HEAD') continue;
      const prefix = appName === 'trader' ? '/v1/' : '/staff/v1/';
      if (!r.url.startsWith(prefix)) continue;
      const key = `${r.method} ${r.url}`;
      const hooks = [r.preHandler].flat();
      let auth: string;
      let publicReason: string | null = null;
      if (appName === 'trader') {
        if (sessions.runsWithSession(r.preHandler)) {
          if (runsInside(r.preHandler)) auth = 'trader session ("inside": any trader session, team members too)';
          else {
            const member = hooks.map((h) => sessions.memberAccessOf(h)).find((x) => x !== undefined);
            auth = member === undefined ? 'trader session (account owner only)' : `trader session; team members: ${[member].flat().join(' or ')}`;
          }
        } else if (Object.hasOwn(PUBLIC_ROUTES, key)) {
          auth = 'public';
          publicReason = PUBLIC_ROUTES[key]!;
        }
        else auth = 'public (not in PUBLIC_ROUTES: check)';
      } else {
        const perm = (r.config as { perm?: string } | undefined)?.perm ?? '?';
        if ((PUBLIC_PERMS as readonly string[]).includes(perm)) auth = `public (${perm})`;
        else {
          const g = guardedPerm(r.preHandler);
          auth = g === perm ? `staff \`${perm}\`: ${permRoles(perm)}` : `staff \`${perm}\` (guard mismatch: check)`;
        }
      }
      let facts: Facts | null = null;
      let source: string | null = null;
      if (r.site) {
        const m = loadMod(r.site.file);
        source = relative(REPO_ROOT, r.site.file);
        const at = m ? routeCallAt(m, r.site.line, r.site.column) : null;
        if (m && at) facts = analyze(m, at.call.arguments as Node[], at.chain);
        else throw new Error(`api-contract: no route call found for ${key} at ${source}:${r.site.line}`);
      }
      const flags: string[] = [];
      if (facts) {
        if (facts.ownStrings.has('text/event-stream; charset=utf-8') || [...facts.ownStrings].some((s) => s.startsWith('text/event-stream'))) flags.push('SSE stream');
        if (facts.names.has('requireConfirm') || facts.names.has('redeemConfirm') || facts.members.has('confirmToken')) flags.push('confirm token');
        if (facts.names.has('consumeKeyTap') || facts.names.has('consumeSecondOwnerTap')) flags.push('key tap');
        if (['throttleCheck', 'takeSharedBucket', 'dailyCap', 'dailyCapInTx'].some((n) => facts!.names.has(n))) flags.push('throttle');
        for (const b of [...facts.budgets].sort()) flags.push(`budget \`${b}\``);
        const pageParam = ['cursor', 'before', 'after'].some((p) => facts!.ownStrings.has(p) || facts!.members.has(p));
        if (pageParam && facts.keys.has('next')) flags.push('paged');
      }
      if (appName === 'trader' && sessions.runsWithSession(r.preHandler) && SETUP_ONLY.has(key)) flags.push('setup-only ok');
      const fileSrc = r.site ? (loadMod(r.site.file)?.src ?? '') : '';
      const note = commentMention(fileSrc, key) ?? firstMentionElsewhere(key, r.site?.file ?? '');
      routes.push({
        app: appName, method: r.method, url: r.url, auth, flags,
        errors: facts ? [...facts.errors].sort(byStatus) : [],
        source, note, publicReason,
      });
    }
  }

  // Cross-cutting answers: what every guarded route can also answer.
  const crossCutting: Array<{ guard: string; errors: string[] }> = [];
  const entry: Array<[string, string]> = [
    ['originHook', 'auth/origin.ts'], ['sessionKeyHook', 'auth/deviceBound.ts'], ['maintenanceGate', 'site/routes.ts'],
    ['requireSession', 'auth/sessions.ts'], ['requireStaff', 'staff/guard.ts'], ['installErrorAnswers', 'app.ts'],
  ];
  for (const [name, file] of entry) {
    const m = loadMod(resolve(API_SRC, file));
    const decl = m?.top.get(name);
    if (!m || !decl) throw new Error(`api-contract: ${name} not found in ${file}`);
    const stop = new Set([...STOP].filter((s) => s !== name && !(name === 'requireStaff' && s === 'requireSession')));
    const f = analyze(m, decl, [m.top], stop);
    crossCutting.push({ guard: name, errors: [...f.errors].sort(byStatus) });
  }

  // Every error code the API source can answer.
  const catalogue = new Map<string, { statuses: Set<string>; files: Set<string> }>();
  for (const f of listTs(API_SRC)) {
    const m = loadMod(f);
    if (!m) continue;
    const facts = analyze(m, [m.ast], [], STOP, false);
    for (const e of facts.errors) {
      const [status, ...rest] = e.split(' ');
      const code = rest.join(' ');
      if (code === '(dynamic)') continue;
      const c = catalogue.get(code) ?? { statuses: new Set(), files: new Set() };
      c.statuses.add(status!);
      c.files.add(relative(API_SRC, f));
      catalogue.set(code, c);
    }
  }

  const bucket = (b: { capacity: number; perMinute: number }) => `${b.capacity} burst, ${+b.perMinute.toFixed(3)}/min`;
  const budgets = trader.budgets as unknown as Record<string, unknown>;
  const constants: Constants = {
    'Trader session cookie': `\`${sessions.SESSION_COOKIE}\``,
    'Staff session cookie': `\`${sessions.STAFF_SESSION_COOKIE}\``,
    'Device cookie (trusted device, login throttle key)': `\`${device.DEVICE_COOKIE}\``,
    'Device-bound session cookie (S-085)': `\`${bound.BOUND_COOKIE}\``,
    'New-device approval cookie': `\`${APPROVAL_COOKIE}\` (approval open ${ms(APPROVAL_TTL_MS)})`,
    'Owner first-run setup cookie (staff API)': `\`${SETUP_COOKIE}\``,
    'Cookie attributes': `\`${JSON.stringify(device.COOKIE_ATTRS)}\``,
    'Device-bound public key header': `\`${bound.SESSION_KEY_HEADER}\``,
    'Bound cookie lifetime': ms(bound.BOUND_TTL_MS),
    'Trader session cookie max-age': ms(sessions.TRADER_COOKIE_MS),
    'Staff session idle / absolute': `${sessions.STAFF_IDLE_HOURS} h / 12 h`,
    'Sign-up (onboarding) window': ms(sessions.ONBOARDING_MS),
    'Recovery-code login window': ms(sessions.RECOVERY_WINDOW_MS),
    'Confirm token lifetime': ms(CONFIRM_TTL_MS),
    'Staff key tap lifetime': ms(keyTap.KEY_TAP_TTL_MS),
    'Staff key tap starts': `${keyTap.TAP_STARTS_PER_WINDOW} per ${ms(keyTap.TAP_START_WINDOW_MS)} per account, ${keyTap.MAX_OPEN_TAPS} open at once`,
    'Web Push endpoint hosts (and subdomains)': PUSH_SERVICE_DOMAINS.map((d) => `\`${d}\``).join(', '),
    'Request body limit': `${BODY_LIMIT} bytes (JSON only; \`text/plain\` is refused)`,
    'SSE heartbeat': ms(events.HEARTBEAT_MS),
    'SSE stream lifetime': ms(events.MAX_STREAM_MS),
    'SSE streams per account / process': `${bus.DEFAULT_STREAMS_PER_ACCOUNT} / ${bus.DEFAULT_STREAMS_GLOBAL}`,
  };
  for (const name of Object.keys(budgets).sort()) {
    const b = budgets[name] as { capacity?: number; perMinute?: number; bucket?: { capacity: number; perMinute: number } };
    const size = b.bucket ?? (b.capacity !== undefined ? { capacity: b.capacity, perMinute: b.perMinute! } : null);
    const keyed = b.bucket !== undefined;
    if (size) constants[`Budget \`${name}\``] = `${bucket(size)} (${keyed ? 'per key: 429 slow-down' : 'site wide: 503 busy'})`;
  }

  await trader.close();
  await staff.close();
  return { routes, constants, crossCutting, catalogue };
}

const mentionCache = new Map<string, string>();
function firstMentionElsewhere(key: string, except: string): string | null {
  for (const f of listTs(API_SRC)) {
    if (f === except) continue;
    let src = mentionCache.get(f);
    if (src === undefined) {
      src = readFileSync(f, 'utf8');
      mentionCache.set(f, src);
    }
    if (!src.includes(key)) continue;
    const n = commentMention(src, key);
    if (n !== null) return n;
  }
  return null;
}

let tsFiles: string[] | null = null;
function listTs(dir: string): string[] {
  tsFiles ??= (readdirSync(dir, { recursive: true }) as string[])
    .filter((f) => f.endsWith('.ts'))
    .map((f) => resolve(dir, f))
    .sort();
  return tsFiles;
}

function byStatus(a: string, b: string): number {
  return a.localeCompare(b, 'en');
}

function ms(v: number): string {
  if (v % 86_400_000 === 0) return `${v / 86_400_000} d`;
  if (v % 3_600_000 === 0) return `${v / 3_600_000} h`;
  if (v % 60_000 === 0) return `${v / 60_000} min`;
  if (v % 1000 === 0) return `${v / 1000} s`;
  return `${v} ms`;
}

// ---------------------------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------------------------

/** The route's area: its first path segment after the API prefix. */
export function areaOf(url: string): string {
  const rest = url.replace(/^\/(?:staff\/)?v1\//, '');
  return rest.split('/')[0] ?? '';
}

const METHOD_ORDER = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

export function render(data: Awaited<ReturnType<typeof collect>>): string {
  const out: string[] = [];
  const { routes, constants, crossCutting, catalogue } = data;
  const sorted = [...routes].sort(
    (a, b) => a.app.localeCompare(b.app) || a.url.localeCompare(b.url, 'en') || METHOD_ORDER.indexOf(a.method) - METHOD_ORDER.indexOf(b.method),
  );
  const count = (app: AppName) => sorted.filter((r) => r.app === app).length;
  out.push('## Generated reference');
  out.push('');
  out.push(`${count('trader')} trader routes under \`/v1/\` and ${count('staff')} staff routes under \`/staff/v1/\`, as \`buildApi\` and \`buildStaffApi\` register them. Per route:`);
  out.push('');
  out.push('- **Auth**: the guard read from the route itself (see "Auth" above).');
  out.push('- **Flags**: `confirm token` (body `confirmToken` from a confirm finish route, or the sign-up / recovery window), `key tap` (staff: body `tapId` of a finished tap for this exact action), `throttle` (database-backed failure streaks or daily caps, auth/throttle.ts; keyed by account and, once trusted, the device cookie), `budget …` (a request budget, below), `paged`, `SSE stream`, `setup-only ok` (reachable while the account still lacks a second login method).');
  out.push('- **Errors**: `status code` pairs reachable from the handler and its options in apps/api/src (static walk, so a superset on shared helpers; `(dynamic)` = code computed at run time, e.g. a rule error\'s own code). The cross-cutting answers of the guards are listed once, further down, not per route.');
  out.push('- **Source note**: the first code comment that names the route; it usually gives the body and the answer shape.');
  out.push('');
  out.push('### Constants');
  out.push('');
  out.push('| Name | Value |');
  out.push('| --- | --- |');
  for (const [k, v] of Object.entries(constants)) out.push(`| ${k} | ${cell(v)} |`);
  out.push('');
  out.push('### Cross-cutting answers');
  out.push('');
  out.push('| Guard / hook | Answers |');
  out.push('| --- | --- |');
  for (const c of crossCutting) out.push(`| \`${c.guard}\` | ${c.errors.map((e) => `\`${e}\``).join(', ') || '-'} |`);
  out.push('');

  for (const app of ['trader', 'staff'] as const) {
    const list = sorted.filter((r) => r.app === app);
    out.push(app === 'trader' ? '### Trader API (`/v1/*`)' : '### Staff API (`/staff/v1/*`)');
    out.push('');
    out.push('| Method | Path | Auth | Flags |');
    out.push('| --- | --- | --- | --- |');
    for (const r of list) out.push(`| ${r.method} | \`${r.url}\` | ${cell(r.auth)} | ${cell(r.flags.join(', '))} |`);
    out.push('');
    const areas = [...new Set(list.map((r) => areaOf(r.url)))];
    for (const area of areas) {
      out.push(`#### ${app === 'trader' ? '/v1' : '/staff/v1'}/${area}`);
      out.push('');
      for (const r of list.filter((x) => areaOf(x.url) === area)) {
        out.push(`##### \`${r.method} ${r.url}\``);
        out.push('');
        out.push(`- Auth: ${r.auth}${r.publicReason ? ` (${r.publicReason.replace(/\.$/, '')})` : ''}`);
        if (r.flags.length) out.push(`- Flags: ${r.flags.join(', ')}`);
        out.push(`- Errors: ${r.errors.length ? r.errors.map((e) => `\`${e}\``).join(', ') : 'none beyond the cross-cutting ones'}`);
        if (r.source) out.push(`- Source: \`${r.source}\``);
        if (r.note) out.push(`- Source note: ${r.note}`);
        out.push('');
      }
    }
  }

  out.push('### Error code catalogue');
  out.push('');
  out.push('Every literal `new ApiError(status, code)` in apps/api/src. Body: `{ "error": code, ...extra }`.');
  out.push('');
  out.push('| Code | Status | Raised in |');
  out.push('| --- | --- | --- |');
  for (const code of [...catalogue.keys()].sort()) {
    const c = catalogue.get(code)!;
    out.push(`| \`${code}\` | ${[...c.statuses].sort().join(', ')} | ${[...c.files].sort().map((f) => `\`${f}\``).join(', ')} |`);
  }
  return out.join('\n');
}

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void (async () => {
    const isCheck = process.argv.includes('--check');
    const customPath = process.argv.slice(2).find((a) => !a.startsWith('--'));
    const outPath = customPath ? resolve(customPath) : DEFAULT_OUTPUT;
    const data = await collect();
    const doc = readFileSync(outPath, 'utf8');
    const next = replaceGenerated(doc, render(data));
    const rel = relative(REPO_ROOT, outPath);
    if (isCheck) {
      if (doc !== next) {
        console.error(`api-contract: ${rel} is out of date. Run 'npm run api-contract' to regenerate.`);
        process.exit(1);
      }
      console.log(`api-contract: ${rel} is up to date (${data.routes.length} routes).`);
      process.exit(0);
    }
    writeFileSync(outPath, next, 'utf8');
    console.log(`api-contract: wrote ${data.routes.length} routes to ${rel}`);
    process.exit(0);
  })().catch((e: unknown) => {
    console.error(e);
    process.exit(2);
  });
}

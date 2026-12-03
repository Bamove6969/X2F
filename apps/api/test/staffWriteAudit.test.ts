// Audit: every state-changing staff route writes an activity_log row.
//
// WHAT IT CHECKS. Every POST/PUT/PATCH/DELETE route the staff app (`buildStaffApi`, built here by
// the `staffApps` test helper) registers must reach `appendLog` (src/log/append.ts, the only writer
// of `activity_log`) from its handler, unless it is listed below as EXEMPT (with a reason) or as
// KNOWN_MISSING_LOG (a real gap, left for a fix). Both lists are checked both ways: an entry naming
// a route that no longer exists fails, and so does an entry for a route that now logs (take it off).
//
// HOW (runtime + static). Driving ~100 routes to success generically is not feasible (each needs its
// own seeded state, roles, key taps and bodies), so the audit is split in two:
// 1. Runtime: the route list is never hand-written. `fastify` is wrapped (as team.test.ts does) so
//    every instance gets an `onRoute` hook before any route is added; the hook records each route
//    and the call stack at registration. The first frame under apps/api/src/ is the exact
//    `app.<verb>(...)` / `app.route(...)` call (file:line:column, source-mapped by vitest), so a new
//    route, a plugin, or a path built in a variable is all picked up without any list to update.
// 2. Static: that call site is located in the file's real AST (rolldown's oxc `parseAst`, as
//    tools/copy-lint.ts uses), and its handler is searched for a reference that reaches `appendLog`.
//    References are followed through the whole call graph of apps/api/src: local functions and
//    consts (innermost lexical scope first, so nested `const log = (...) => appendLog(...)` helpers
//    resolve), named and namespace imports, re-exports, and functions passed as values (callbacks
//    such as `withTx(db, async (c) => ...)`). Type positions (`typeof appendLog`) never count. Any
//    `.appendLog` member access counts as the writer (`o.appendLog ?? appendLog`, `deps.appendLog`:
//    the injectable writer), whatever object it is read from.
//    A system-actor entry never counts: a call whose second argument is `{ actor: { kind: 'system' } }`
//    (or `actor: system`, a const of that: local, imported by name or through a namespace, and
//    followed through re-exports to the module that declares it) records a side effect
//    (`account.reinstated` when a ban makes room, `dispute.unassigned`, lien and owed-fee entries),
//    not the staff action itself. Only a literal or a const is recognised: a system actor passed in
//    as a parameter, returned by a function, or chosen by a condition (`x ? { kind: 'system' } : y`)
//    is NOT recognised, so such a call still counts as the route's own log.
//    Comments and strings are never read: it is an AST walk, not a text grep.
//    When a shared factory registers the route (`pgpAddKeyRoutesAt(app, base, { inTx })`,
//    `pushRoutesAt(..., { onDelete })`), the step that logs is the caller's option: the next stack
//    frame is the factory's call, and only the options the handler itself uses are checked there.
//    NOT_FOLLOWED names helpers whose staff-actor entries are still a side effect (`assertNotPaused`'s
//    `dispute.lock-override`), so calling them never counts as logging.
// The static half proves the handler CAN reach the log writer, not that every success path does
// (a handler that logs on one branch and returns early on another still passes); the per-feature
// tests that assert `logEntries(...)` cover the branches. What this test guarantees is that no
// state-changing route is added with no log call at all, which is the mistake that goes unnoticed.
// The analyzer is self-tested on small in-memory modules (positive and negative cases) so a broken
// resolver fails loudly instead of passing everything.
//
// FOLLOW-UP (not fixed here): staff login is the clock-in (src/staff/pay.ts; migration 420's trigger
// opens the shift), and `shift.clocked-in` is declared in src/log/actions.ts but never written.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, RouteOptions } from 'fastify';
import { parseAst } from 'rolldown/parseAst';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { staffApps } from './helpers/staffApp.js';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const LOG_WRITER = { file: resolve(SRC, 'log/append.ts'), name: 'appendLog' };

interface Registered {
  method: string;
  url: string;
  /** Absolute file, 1-based line and column of the registering call, from the stack. */
  site: Frame | null;
  /** The source frames above it, innermost first (who called the function that registered it). */
  callers: Frame[];
}
interface Frame {
  file: string;
  line: number;
  column: number;
}

// Every route each Fastify instance registers, in order, keyed by the root instance (the staff app
// and the trader app are told apart this way). The hook is added before any route is registered.
const byApp = vi.hoisted(() => new WeakMap<object, Registered[]>());
vi.mock('fastify', async (importOriginal) => {
  const m = await importOriginal<typeof import('fastify')>();
  const make = m.default as unknown as (...a: unknown[]) => FastifyInstance;
  const SRC_FRAME = /\(?((?:file:\/\/)?\/[^():]*\/apps\/api\/src\/[^():]+\.ts):(\d+):(\d+)\)?$/;
  const wrapped = Object.assign((...a: unknown[]) => {
    const app = make(...a);
    const list: Registered[] = [];
    byApp.set(app, list);
    app.addHook('onRoute', (r: RouteOptions) => {
      const saved = Error.stackTraceLimit;
      Error.stackTraceLimit = 64;
      const stack = new Error().stack ?? '';
      Error.stackTraceLimit = saved;
      const frames: Frame[] = [];
      for (const line of stack.split('\n').slice(1)) {
        const f = SRC_FRAME.exec(line.trim());
        if (f) frames.push({ file: f[1]!.replace(/^file:\/\//, ''), line: Number(f[2]), column: Number(f[3]) });
      }
      for (const method of [r.method].flat()) list.push({ method, url: r.url, site: frames[0] ?? null, callers: frames.slice(1) });
    });
    return app;
  }, m.default);
  return { ...m, default: wrapped, fastify: wrapped };
});

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const key = (method: string, url: string): string => `${method} ${url}`;

// Staff login is also the clock-in (src/staff/pay.ts): migration 420's trigger opens a shift row for
// the session. FOLLOW-UP: `shift.clocked-in` is declared in src/log/actions.ts but nothing writes it.
const LOGIN_REASON = 'logging in is not an activity-log action; the clock-in it starts is recorded in the shifts table (shift.clocked-in is declared but unwritten: follow-up)';
/**
 * State-changing routes that need no activity-log row, each with why. The activity log records
 * actions on trades, accounts, staff, settings and the site (src/log/actions.ts); a member's own
 * login, session, device and notification housekeeping is not one of them, and neither is a POST
 * that only reads or starts a challenge.
 */
const EXEMPT: Readonly<Record<string, string>> = {
  // Login and logout: a member's own session, not an action the log records.
  'POST /staff/v1/login/security-key/start': 'issues a login challenge; nothing changes until a login finishes',
  'POST /staff/v1/login/security-key/finish': LOGIN_REASON,
  'POST /staff/v1/login/pgp/start': 'issues a login challenge; nothing changes until a login finishes',
  'POST /staff/v1/login/pgp/finish': LOGIN_REASON,
  'POST /staff/v1/logout': "ends the caller's own session (ending another session is logged: staff.session-ended)",
  // Challenges and key taps: the action they authorize logs itself.
  'POST /staff/v1/account/pgp/start': 'issues the add-key challenge; /account/pgp/finish logs staff.method-added',
  'POST /staff/v1/taps/start': 'starts a key tap; the tapped action that consumes it logs its own entry',
  'POST /staff/v1/taps/:id/finish': 'answers a key tap; the tapped action that consumes it logs its own entry',
  'POST /staff/v1/owner/keys/start': 'issues the owner key registration challenge; /owner/keys/finish logs owner.key-added',
  // Push: subscribing is not logged by design; unsubscribing (silencing) is (lead review 7 Nov M1).
  'POST /staff/v1/account/push': "adds this device's push subscription; only removal is a silencing action, logged as staff.push-removed",
  // The invitee's join steps, on an account that stays disabled until /finish logs staff.joined
  // (or staff.security-reset-finished for a security reset).
  'POST /staff/v1/invites/accept/:token/account': 'creates the invitee account disabled; /invites/accept/:token/finish logs staff.joined',
  'POST /staff/v1/invites/accept/:token/key/start': 'issues the invitee key registration challenge (no account change)',
  'POST /staff/v1/invites/accept/:token/key/finish': 'adds a key to the still-disabled invitee account; /finish logs the join',
  'POST /staff/v1/invites/accept/:token/pgp/start': 'issues the invitee PGP challenge (no account change)',
  'POST /staff/v1/invites/accept/:token/pgp/finish': 'adds a PGP key to the still-disabled invitee account; /finish logs the join',
  // Owner first-run setup (public-setup, locked for good once /setup/finish logs owner.setup-completed).
  'POST /staff/v1/setup/code': 'checks the setup code and opens a 30-minute setup session; no owner exists yet',
  'POST /staff/v1/setup/account': 'creates the pending owner account, disabled; /setup/finish logs owner.setup-completed',
  'POST /staff/v1/setup/key/start': 'issues the owner key registration challenge during first-run setup',
  'POST /staff/v1/setup/key/finish': 'adds a key to the still-disabled pending owner; /setup/finish logs owner.setup-completed',
  'POST /staff/v1/setup/pgp/start': 'issues the owner PGP challenge during first-run setup',
  'POST /staff/v1/setup/pgp/finish': 'adds the PGP key to the still-disabled pending owner; /setup/finish logs owner.setup-completed',
  // Reads that are POSTs.
  'POST /staff/v1/log/integrity/check': "re-hashes the chain and answers; a read (activityLog.ts: reading the log is not logged)",
};

/**
 * TODO(staff-write-audit): state-changing staff routes that write no activity_log row today. Each
 * is a real gap found by this audit and left unfixed here on purpose (test-only change); take the
 * entry off when the route logs, and the test fails until you do.
 */
const KNOWN_MISSING_LOG: Readonly<Record<string, string>> = {
  // None found when this audit was added: every state-changing staff route not EXEMPT reaches appendLog.
};

/**
 * Functions whose own log entries are a side effect of the caller's change, never the record of the
 * caller's action, so a reference to them does not count as the route logging (they are still
 * walked through: the callback a route passes them is part of the route's own handler).
 */
const NOT_FOLLOWED: Readonly<Record<string, string>> = {
  'disputes/rulings.ts#assertNotPaused':
    'appends `dispute.lock-override` only when a senior rules on a lock-held trade; each ruling step logs its own entry',
};

// ---------------------------------------------------------------------------------------------------
// The static analyzer: does a handler reach `appendLog`?

interface Node {
  type: string;
  start: number;
  end: number;
  [k: string]: unknown;
}
const isNode = (v: unknown): v is Node => typeof v === 'object' && v !== null && typeof (v as Node).type === 'string';

/** Keys that hold types only; a type never calls anything. */
const TYPE_KEYS = new Set(['typeAnnotation', 'returnType', 'typeParameters', 'typeArguments', 'superTypeArguments', 'implements']);
/** TS nodes that wrap an expression (`x as T`, `x!`, `x satisfies T`, `<T>x`, `f<T>`). */
const TS_EXPR = new Set(['TSAsExpression', 'TSNonNullExpression', 'TSSatisfiesExpression', 'TSTypeAssertion', 'TSInstantiationExpression']);
const SCOPES = new Set(['Program', 'BlockStatement', 'StaticBlock', 'ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration', 'ForStatement', 'ForInStatement', 'ForOfStatement', 'SwitchStatement']);
const FUNCS = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration']);

interface Decl {
  name: string;
  /** What runs when the name is used: a function's body, a variable's initializer, a class. */
  node: Node;
  /** The range the name is visible in (its enclosing scope). */
  scope: [number, number];
  /** A parameter: it shadows outer names, and is never followed. */
  opaque?: true;
}
interface Module {
  file: string;
  src: string;
  ast: Node;
  decls: Decl[];
  /** local name → where it comes from. */
  imports: Map<string, { from: string; name: string | '*' }>;
  /** exported name → local name, for `export { a as b }` and exported declarations. */
  exports: Map<string, string>;
  reexports: Array<{ from: string; name: string | '*'; as: string }>;
}

class LogReach {
  private readonly modules = new Map<string, Module | null>();
  private readonly memo = new Map<Node, boolean>();
  private readonly busy = new Set<Node>();
  /** For a node that reaches the writer: the reference that does, and what it resolved to (the next hop). */
  readonly trail = new Map<Node, { at: string; via: [Module, Node] | null }>();
  private via: [Module, Node] | null = null;
  constructor(
    private readonly read: (file: string) => string | null,
    private readonly writer: { file: string; name: string },
    /** `file#name` (file relative to the source root) of top-level functions not followed. */
    private readonly skip: ReadonlySet<string> = new Set(),
    private readonly root = '',
  ) {}

  private skipped(file: string, name: string): boolean {
    return this.skip.has(`${file.startsWith(this.root) ? file.slice(this.root.length) : file}#${name}`);
  }

  /** Whether `file`'s top-level `name` reaches the log writer; null when there is no such function (keeps NOT_FOLLOWED honest). */
  topLevel(file: string, name: string): boolean | null {
    const m = this.module(file);
    const d = m?.decls.find((x) => x.name === name && x.scope[0] === m.ast.start);
    return m && d ? this.reaches(m, d.node) : null;
  }

  module(file: string): Module | null {
    if (this.modules.has(file)) return this.modules.get(file)!;
    const src = this.read(file);
    if (src === null) {
      this.modules.set(file, null);
      return null;
    }
    const ast = parseAst(src, { lang: 'ts' }, file) as unknown as Node;
    const m: Module = { file, src, ast, decls: [], imports: new Map(), exports: new Map(), reexports: [] };
    this.modules.set(file, m);
    const target = (spec: string): string | null => {
      if (!spec.startsWith('.')) return null; // a package: outside the API, never the log writer
      return resolve(dirname(file), spec.replace(/\.js$/, '.ts'));
    };
    for (const s of (ast.body as Node[])) {
      if (s.type === 'ImportDeclaration' && s.importKind !== 'type') {
        const from = target((s.source as { value: string }).value);
        if (from === null) continue;
        for (const sp of s.specifiers as Node[]) {
          if (sp.importKind === 'type') continue;
          const local = (sp.local as { name: string }).name;
          if (sp.type === 'ImportNamespaceSpecifier') m.imports.set(local, { from, name: '*' });
          else if (sp.type === 'ImportDefaultSpecifier') m.imports.set(local, { from, name: 'default' });
          else m.imports.set(local, { from, name: nameOf(sp.imported) });
        }
      } else if ((s.type === 'ExportNamedDeclaration' || s.type === 'ExportAllDeclaration') && s.source) {
        const from = target((s.source as { value: string }).value);
        if (from === null) continue;
        if (s.type === 'ExportAllDeclaration') m.reexports.push({ from, name: '*', as: s.exported ? nameOf(s.exported) : '*' });
        else for (const sp of s.specifiers as Node[]) m.reexports.push({ from, name: nameOf(sp.local), as: nameOf(sp.exported) });
      } else if (s.type === 'ExportNamedDeclaration') {
        const d = s.declaration as Node | null;
        if (d) for (const n of declaredNames(d)) m.exports.set(n, n);
        for (const sp of (s.specifiers as Node[]) ?? []) m.exports.set(nameOf(sp.exported), nameOf(sp.local));
      } else if (s.type === 'ExportDefaultDeclaration') {
        const d = s.declaration as Node;
        if (d.type === 'Identifier') m.exports.set('default', nameOf(d));
        else {
          const id = (d as { id?: Node | null }).id;
          m.exports.set('default', id ? nameOf(id) : '*default*');
          if (!id) m.decls.push({ name: '*default*', node: d, scope: [ast.start, ast.end] });
        }
      }
    }
    // Every named function, class and variable, at any depth, with the scope it is visible in.
    const scopes: Node[] = [];
    const visit = (n: Node): void => {
      const scope = scopes[scopes.length - 1]!;
      if (n.type === 'FunctionDeclaration' && n.id) m.decls.push({ name: nameOf(n.id), node: n, scope: [scope.start, scope.end] });
      if (n.type === 'ClassDeclaration' && n.id) m.decls.push({ name: nameOf(n.id), node: n, scope: [scope.start, scope.end] });
      if (n.type === 'VariableDeclarator' && (n.id as Node).type === 'Identifier' && n.init) {
        m.decls.push({ name: nameOf(n.id), node: n.init as Node, scope: [scope.start, scope.end] });
      }
      const opens = SCOPES.has(n.type);
      if (opens) scopes.push(n);
      if (FUNCS.has(n.type)) {
        for (const p of n.params as Node[]) {
          const id = p.type === 'AssignmentPattern' ? (p.left as Node) : p;
          if (id.type === 'Identifier') m.decls.push({ name: nameOf(id), node: id, scope: [n.start, n.end], opaque: true });
        }
      }
      for (const [k, v] of Object.entries(n)) {
        if (TYPE_KEYS.has(k)) continue;
        if (Array.isArray(v)) for (const c of v) { if (isNode(c)) visit(c); }
        else if (isNode(v)) visit(v);
      }
      if (opens) scopes.pop();
    };
    visit(ast);
    return m;
  }

  /** Whether running `node` (a function, an expression or a whole call) can reach the log writer. */
  reaches(m: Module, node: Node): boolean {
    const known = this.memo.get(node);
    if (known !== undefined) return known;
    if (this.busy.has(node)) return false; // a cycle: decided by the outer visit
    this.busy.add(node);
    let found = false;
    const walk = (n: Node): void => {
      if (found) return;
      if (n.type.startsWith('TS') && !TS_EXPR.has(n.type)) return;
      switch (n.type) {
        case 'Identifier':
          this.via = null;
          if (this.name(m, nameOf(n), n.start)) {
            found = true;
            this.trail.set(node, { at: `${where(m, n.start)} ${nameOf(n)}`, via: this.via });
          }
          return;
        case 'MemberExpression': {
          const obj = n.object as Node;
          const prop = n.property as Node;
          if (!n.computed && prop.type === 'Identifier') {
            // An injected writer (`o.appendLog`, `deps.appendLog`) is the log writer too.
            if (nameOf(prop) === this.writer.name) {
              found = true;
              this.trail.set(node, { at: `${where(m, n.start)} .${nameOf(prop)}`, via: null });
              return;
            }
            // A namespace import: `ns.fn`.
            if (obj.type === 'Identifier') {
              const imp = this.lookupImport(m, nameOf(obj), n.start);
              if (imp?.name === '*') {
                this.via = null;
                if (this.exported(imp.from, nameOf(prop))) {
                  found = true;
                  this.trail.set(node, { at: `${where(m, n.start)} ${nameOf(obj)}.${nameOf(prop)}`, via: this.via });
                }
                return;
              }
            }
          }
          walk(obj);
          if (n.computed) walk(prop);
          return;
        }
        case 'Property':
          if (n.computed) walk(n.key as Node);
          walk(n.value as Node);
          return;
        case 'VariableDeclarator':
          if (n.init) walk(n.init as Node);
          return;
        case 'CallExpression': {
          // A system-actor entry (`appendLog(c, { actor: { kind: 'system' }, ... })`, or `actor: system`
          // with `const system = { kind: 'system' }`, local or imported) is a side effect the system records, never the
          // staff member's own action: its callee does not count. The arguments are still walked.
          const args = n.arguments as Node[];
          if (args[1] && this.systemEntry(m, args[1])) {
            for (const a of args) walk(a);
            return;
          }
          break;
        }
        case 'ImportDeclaration':
        case 'LabeledStatement':
        case 'BreakStatement':
        case 'ContinueStatement':
          return;
      }
      if (FUNCS.has(n.type)) {
        walk(n.body as Node);
        for (const p of (n.params as Node[]) ?? []) if (p.type === 'AssignmentPattern') walk(p.right as Node);
        return;
      }
      for (const [k, v] of Object.entries(n)) {
        if (TYPE_KEYS.has(k)) continue;
        if (Array.isArray(v)) for (const c of v) { if (isNode(c)) walk(c); }
        else if (isNode(v)) walk(v);
      }
    };
    walk(node);
    this.busy.delete(node);
    // Only a definite answer is kept; a "no" seen inside a cycle may still turn into a "yes".
    if (found || this.busy.size === 0) this.memo.set(node, found);
    return found;
  }

  /** The innermost declaration of `name` visible at `pos` (a function's own body skipped: recursion). */
  private declAt(m: Module, name: string, pos: number): Decl | undefined {
    let best: Decl | undefined;
    for (const d of m.decls) {
      if (d.name !== name || pos < d.scope[0] || pos > d.scope[1]) continue;
      if (d.node.start <= pos && pos < d.node.end && FUNCS.has(d.node.type)) continue;
      if (!best || d.scope[1] - d.scope[0] < best.scope[1] - best.scope[0]) best = d;
    }
    return best;
  }

  /**
   * `expr` unwrapped from `as`/`!`/`satisfies`, and an identifier resolved to its const's value: a
   * local const, or one imported by name (`import { SYSTEM_ACTOR } from ...`, or `ns.SYSTEM_ACTOR`
   * from a namespace import), followed through re-exports to the exporting module. Returns the
   * module the value is written in too, so names inside it resolve there.
   */
  private valueOf(m: Module, expr: Node, depth = 0): [Module, Node] {
    let e = expr;
    while (TS_EXPR.has(e.type) || e.type === 'ParenthesizedExpression') e = e.expression as Node;
    if (depth >= 8) return [m, e];
    let imp: { from: string; name: string } | undefined;
    if (e.type === 'Identifier') {
      const d = this.declAt(m, nameOf(e), e.start);
      if (d) {
        if (!d.opaque && !FUNCS.has(d.node.type) && d.node.type !== 'ClassDeclaration') return this.valueOf(m, d.node, depth + 1);
        return [m, e];
      }
      imp = this.lookupImport(m, nameOf(e), e.start);
      if (imp?.name === '*') imp = undefined;
    } else if (e.type === 'MemberExpression' && !e.computed && (e.object as Node).type === 'Identifier') {
      const ns = this.lookupImport(m, nameOf(e.object), e.start);
      if (ns?.name === '*' && !this.declAt(m, nameOf(e.object), e.start)) imp = { from: ns.from, name: nameOf(e.property) };
    }
    const found = imp && this.exportedValue(imp.from, imp.name);
    return found ? this.valueOf(found[0], found[1], depth + 1) : [m, e];
  }

  /** The top-level declaration `file` exports as `name` (through re-exports), with its module; null when not found. */
  private exportedValue(file: string, name: string, seen = new Set<string>()): [Module, Node] | null {
    const id = `${file}#${name}`;
    if (seen.has(id)) return null;
    seen.add(id);
    const m = this.module(file);
    if (m === null) return null;
    const local = m.exports.get(name);
    if (local !== undefined) {
      const d = m.decls.find((x) => x.name === local && x.scope[0] === m.ast.start);
      if (d) return [m, d.node];
      const imp = m.imports.get(local);
      return imp && imp.name !== '*' ? this.exportedValue(imp.from, imp.name, seen) : null;
    }
    for (const r of m.reexports) {
      if (r.as === name && r.name !== '*') return this.exportedValue(r.from, r.name, seen);
      if (r.as === '*' && r.name === '*') {
        const v = this.exportedValue(r.from, name, seen);
        if (v) return v;
      }
    }
    return null;
  }

  /** Whether `arg` is a log entry `{ ..., actor: <{ kind: 'system' }> }` (each part a literal or a resolvable const, local or imported). */
  private systemEntry(m: Module, arg: Node): boolean {
    const [em, entry] = this.valueOf(m, arg);
    if (entry.type !== 'ObjectExpression') return false;
    const actor = (entry.properties as Node[]).find((p) => p.type === 'Property' && !p.computed && nameOf(p.key) === 'actor');
    if (!actor) return false;
    const [am, v] = this.valueOf(em, actor.value as Node);
    if (v.type !== 'ObjectExpression') return false;
    const kind = (v.properties as Node[]).find((p) => p.type === 'Property' && !p.computed && nameOf(p.key) === 'kind');
    const k = kind && this.valueOf(am, kind.value as Node)[1];
    return k?.type === 'Literal' && k.value === 'system';
  }

  /**
   * Where property `prop` of an options argument comes from: the object literal's own property,
   * else what its spreads carry (`...base`, `...(x ? { a } : {})`), resolved; [] when it cannot be.
   */
  private propValues(m: Module, expr: Node, prop: string, depth = 0): Node[] {
    if (depth > 6) return [];
    const [em, e] = this.valueOf(m, expr);
    // Only the caller's own module: its nodes are reached from `m` by the caller.
    if (em !== m) return [];
    if (e.type === 'ConditionalExpression') return [...this.propValues(m, e.consequent as Node, prop, depth + 1), ...this.propValues(m, e.alternate as Node, prop, depth + 1)];
    if (e.type === 'LogicalExpression') return [...this.propValues(m, e.left as Node, prop, depth + 1), ...this.propValues(m, e.right as Node, prop, depth + 1)];
    if (e.type !== 'ObjectExpression') return [];
    const out: Node[] = [];
    for (const q of e.properties as Node[]) {
      if (q.type === 'Property' && !q.computed && nameOf(q.key) === prop) out.push(q.value as Node);
      else if (q.type === 'SpreadElement') out.push(...this.propValues(m, q.argument as Node, prop, depth + 1));
    }
    return out;
  }

  /** A name used at `pos` in `m`: its innermost visible declaration, else its import. */
  private name(m: Module, name: string, pos: number): boolean {
    const best = this.declAt(m, name, pos);
    if (best) {
      if (best.opaque) return false; // a parameter: whatever the caller passes, not followed
      if (this.isWriter(m.file, name)) return true;
      if (best.scope[0] === m.ast.start && this.skipped(m.file, name)) return false;
      if (!this.reaches(m, best.node)) return false;
      this.via = [m, best.node];
      return true;
    }
    const imp = this.lookupImport(m, name, pos);
    if (imp && imp.name !== '*') return this.exported(imp.from, imp.name);
    return false;
  }

  private lookupImport(m: Module, name: string, pos: number): { from: string; name: string } | undefined {
    // A local declaration of the same name shadows the import.
    if (m.decls.some((d) => d.name === name && pos >= d.scope[0] && pos <= d.scope[1] && d.scope[0] !== m.ast.start)) return undefined;
    return m.imports.get(name);
  }

  private isWriter(file: string, name: string): boolean {
    return file === this.writer.file && name === this.writer.name;
  }

  /** Whether `name` exported by `file` reaches the log writer. */
  exported(file: string, name: string, seen = new Set<string>()): boolean {
    const id = `${file}#${name}`;
    if (seen.has(id)) return false;
    seen.add(id);
    const m = this.module(file);
    if (m === null) return false;
    const local = m.exports.get(name);
    if (local !== undefined) {
      if (this.isWriter(file, local)) return true;
      const d = m.decls.find((x) => x.name === local && x.scope[0] === m.ast.start);
      if (d) {
        if (this.skipped(file, local) || !this.reaches(m, d.node)) return false;
        this.via = [m, d.node];
        return true;
      }
      const imp = m.imports.get(local);
      if (imp && imp.name !== '*') return this.exported(imp.from, imp.name, seen);
      return false;
    }
    for (const r of m.reexports) {
      if (r.as === name && r.name !== '*') return this.exported(r.from, r.name, seen);
      if (r.as === '*' && r.name === '*' && this.exported(r.from, name, seen)) return true;
    }
    return false;
  }

  /**
   * The registering call at file:line:column (`app.post(url, opts, handler)`, `app.route({...})`,
   * `scope.get(...)`): the innermost call there whose callee is a Fastify route method.
   */
  routeCall(file: string, line: number, column: number): Node | null {
    return this.callAt(file, line, column, (c) => c.type === 'MemberExpression' && !c.computed && ROUTE_VERBS.has(nameOf(c.property)));
  }

  /** The innermost call at file:line:column whose callee passes `want`. */
  callAt(file: string, line: number, column: number, want: (callee: Node) => boolean): Node | null {
    const m = this.module(file);
    if (m === null) return null;
    let off = 0;
    for (let l = 1; l < line; l++) off = m.src.indexOf('\n', off) + 1;
    const pos = off + column - 1;
    let best: Node | null = null;
    const visit = (n: Node): void => {
      if (pos < n.start || pos > n.end) return;
      if (n.type === 'CallExpression' && want(n.callee as Node)) best = n;
      for (const [k, v] of Object.entries(n)) {
        if (TYPE_KEYS.has(k)) continue;
        if (Array.isArray(v)) for (const ch of v) { if (isNode(ch)) visit(ch); }
        else if (isNode(v)) visit(v);
      }
    };
    visit(m.ast);
    return best;
  }

  /** The chain of references from `node` to the log writer, one `file:line name` a hop. */
  explain(m: Module, node: Node): string[] {
    const out: string[] = [];
    let cur: [Module, Node] | null = [m, node];
    while (cur && out.length < 30) {
      const t = this.trail.get(cur[1]);
      if (!t) break;
      out.push(t.at);
      cur = t.via;
    }
    return out;
  }

  /** Whether the handler of a registering call reaches the log writer (its options and preHandlers are not counted). */
  routeLogs(file: string, call: Node, callers: readonly Frame[] = []): { logs: boolean; trail: string[] } {
    const m = this.module(file)!;
    const args = call.arguments as Node[];
    const verb = nameOf((call.callee as Node).property);
    let handler: Node | undefined;
    if (verb === 'route') handler = handlerProp(args[0]);
    else {
      const last = args[args.length - 1];
      handler = last && last.type === 'ObjectExpression' ? handlerProp(last) : last;
    }
    if (!handler) return { logs: false, trail: [] };
    if (this.reaches(m, handler)) return { logs: true, trail: this.explain(m, handler) };
    return this.viaFactoryOptions(m, call, handler, callers);
  }

  /**
   * A shared route factory (`pgpAddKeyRoutesAt(app, base, { inTx })`, `pushRoutesAt(app, path, opts,
   * { onDelete })`) registers the route, and the caller passes the step that logs as an option. So:
   * which of the factory's parameters (or which of their properties) the handler uses, and whether
   * the caller's matching argument reaches the log writer. Only the options the handler actually
   * uses count, so a callback for a sibling route never makes this one pass.
   */
  private viaFactoryOptions(m: Module, call: Node, handler: Node, callers: readonly Frame[]): { logs: boolean; trail: string[] } {
    const none = { logs: false, trail: [] };
    // The top-level function the registering call is in: the factory.
    const top = m.decls.find((d) => d.scope[0] === m.ast.start && FUNCS.has(d.node.type) && d.node.start <= call.start && call.end <= d.node.end);
    if (!top) return none;
    const fn = top.node;
    const params = fn.params as Node[];
    const indexOf = new Map<string, { index: number; prop: string | null }>();
    params.forEach((p, index) => {
      const id = p.type === 'AssignmentPattern' ? (p.left as Node) : p;
      if (id.type === 'Identifier') indexOf.set(nameOf(id), { index, prop: null });
      if (id.type === 'ObjectPattern') {
        for (const q of id.properties as Node[]) {
          const v = q.type === 'Property' ? (q.value as Node) : null;
          const local = v && (v.type === 'AssignmentPattern' ? (v.left as Node) : v);
          if (local?.type === 'Identifier') indexOf.set(nameOf(local), { index, prop: nameOf(q.key) });
        }
      }
    });
    // The factory's parameters the handler uses (through the factory's own local helpers too).
    const uses: Array<{ index: number; prop: string | null }> = [];
    const seen = new Set<Node>();
    const isParam = (n: Node): boolean => {
      const d = m.decls.filter((x) => x.name === nameOf(n) && n.start >= x.scope[0] && n.start <= x.scope[1]).sort((a, b) => (a.scope[1] - a.scope[0]) - (b.scope[1] - b.scope[0]))[0];
      return d?.opaque === true && d.scope[0] === fn.start && indexOf.has(nameOf(n));
    };
    const walk = (n: Node): void => {
      if (seen.has(n) || (n.type.startsWith('TS') && !TS_EXPR.has(n.type))) return;
      seen.add(n);
      if (n.type === 'MemberExpression' && !n.computed && (n.object as Node).type === 'Identifier' && isParam(n.object as Node)) {
        const p = indexOf.get(nameOf(n.object))!;
        uses.push(p.prop === null ? { index: p.index, prop: nameOf(n.property) } : p);
        return;
      }
      if (n.type === 'Identifier') {
        if (isParam(n)) uses.push(indexOf.get(nameOf(n))!);
        else {
          // A local helper of the factory: what it uses counts too.
          for (const d of m.decls) if (d.name === nameOf(n) && !d.opaque && d.node.start >= fn.start && d.node.end <= fn.end && n.start >= d.scope[0] && n.start <= d.scope[1]) walk(d.node);
        }
        return;
      }
      for (const [k, v] of Object.entries(n)) {
        if (TYPE_KEYS.has(k) || (n.type === 'MemberExpression' && k === 'property' && !n.computed) || (n.type === 'Property' && k === 'key' && !n.computed)) continue;
        if (Array.isArray(v)) for (const c of v) { if (isNode(c)) walk(c); }
        else if (isNode(v)) walk(v);
      }
    };
    walk(handler);
    if (uses.length === 0) return none;
    // The caller: the first frame above that is a call to the factory.
    for (const f of callers) {
      const fcall = this.callAt(f.file, f.line, f.column, (c) => (c.type === 'Identifier' ? nameOf(c) : c.type === 'MemberExpression' ? nameOf(c.property) : '') === top.name);
      if (fcall === null) continue;
      const cm = this.module(f.file)!;
      for (const u of uses) {
        const arg = (fcall.arguments as Node[])[u.index];
        if (!arg) continue;
        // The option the handler uses: the property itself, resolved through spreads and local
        // consts; one that cannot be resolved does not count.
        const targets = u.prop === null ? [arg] : this.propValues(cm, arg, u.prop);
        for (const target of targets) {
          if (this.reaches(cm, target)) {
            return { logs: true, trail: [`${where(m, call.start)} ${top.name}(…${u.prop ?? `arg ${u.index}`}) from ${where(cm, fcall.start)}`, ...this.explain(cm, target)] };
          }
        }
      }
      return none;
    }
    return none;
  }
}

/** `file:line` of an offset, the file relative to apps/api. */
function where(m: { file: string; src: string }, pos: number): string {
  const line = m.src.slice(0, pos).split('\n').length;
  return `${m.file.includes('/apps/api/') ? m.file.slice(m.file.indexOf('/apps/api/') + 10) : m.file}:${line}`;
}

const ROUTE_VERBS = new Set(['get', 'head', 'post', 'put', 'patch', 'delete', 'options', 'all', 'route']);

function nameOf(n: unknown): string {
  const x = n as { name?: string; value?: string };
  return x.name ?? x.value ?? '';
}

function declaredNames(d: Node): string[] {
  if (d.type === 'VariableDeclaration') return (d.declarations as Node[]).filter((x) => (x.id as Node).type === 'Identifier').map((x) => nameOf(x.id));
  const id = (d as { id?: Node | null }).id;
  return id ? [nameOf(id)] : [];
}

function handlerProp(obj: Node | undefined): Node | undefined {
  if (!obj || obj.type !== 'ObjectExpression') return obj;
  for (const p of obj.properties as Node[]) {
    if (p.type === 'Property' && nameOf(p.key) === 'handler') return p.value as Node;
  }
  return undefined;
}

function readOrNull(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------

describe('the log-reach analyzer (self-test on in-memory modules)', () => {
  const W = '/v/src/log/append.ts';
  const files: Record<string, string> = {
    [W]: 'export async function appendLog(c: unknown, e: unknown) { return [c, e]; }',
    '/v/src/a.ts': [
      "import { appendLog } from './log/append.js';",
      "import type { appendLog as T } from './log/append.js';",
      "import * as store from './store.js';",
      "import { helper } from './helper.js';",
    "import { SYSTEM_ACTOR, STAFF_ACTOR, SYSTEM_ENTRY } from './actors.js';",
    "import { SYS, SYSTEM_ACTOR as STAR_SYS } from './barrel.js';",
    "import * as actors from './actors.js';",
      'function quiet(x: number) { return x + 1; }',
      'export function routes(app: any, o: { appendLog?: typeof appendLog }) {',
      "  const log = o.appendLog ?? appendLog; // appendLog in a comment does not count",
      "  app.post('/direct', async () => { await appendLog(1, 2); });",
      "  app.post('/alias', async () => { await log(1, 2); });",
      "  app.post('/ns', async () => store.write());",
      "  app.post('/ns-quiet', async () => store.read());",
      "  app.post('/reexport', async () => helper());",
      "  app.post('/callback', async () => [1].map(async () => { await log(1, 2); }));",
      "  app.post('/quiet', async () => { const t: Parameters<typeof appendLog>[0] = 1; return quiet(t) + 'appendLog'.length; });",
      "  app.route({ method: 'DELETE', url: '/route', handler: async () => { await log(1, 2); } });",
      "  app.post('/shadow', async () => { const log = (x: number) => x; return log(1); });",
      "  app.post('/param', async (appendLog: () => void) => { appendLog(); });",
      "  app.post('/system', async () => { await appendLog(1, { actor: { kind: 'system' }, action: 'x' }); });",
      "  app.post('/system-const', async () => { const system = { kind: 'system' as const }; await log(1, { actor: system }); });",
      "  app.post('/system-helper', async () => store.sweep());",
      "  app.post('/system-and-own', async () => { await appendLog(1, { actor: { kind: 'system' } }); await appendLog(1, { actor: { kind: 'staff' } }); });",
      "  app.post('/system-imported', async () => { await appendLog(1, { actor: SYSTEM_ACTOR, action: 'x' }); });",
      "  app.post('/staff-imported', async () => { await appendLog(1, { actor: STAFF_ACTOR, action: 'x' }); });",
      "  app.post('/system-reexported', async () => { await log(1, { actor: SYS }); });",
      "  app.post('/system-star-reexported', async () => { await appendLog(1, { actor: STAR_SYS }); });",
      "  app.post('/system-ns', async () => { await appendLog(1, { actor: actors.SYSTEM_ACTOR }); });",
      "  app.post('/system-entry-imported', async () => { await appendLog(1, SYSTEM_ENTRY); });",
      "  app.post('/system-param', async (a: { kind: 'system' }) => { await appendLog(1, { actor: a }); });",
      '}',
    ].join('\n'),
    '/v/src/store.ts': "import { appendLog } from './log/append.js';\nexport const write = () => appendLog(1, 2);\nexport function read() { return 1; }\nexport const sweep = () => appendLog(1, { actor: { kind: 'system' } as const });",
    '/v/src/helper.ts': "export { write as helper } from './store.js';",
    '/v/src/actors.ts': [
      "import { KIND } from './kinds.js';",
      'export const SYSTEM_ACTOR = { kind: KIND } as const;',
      "export const STAFF_ACTOR = { kind: 'staff', id: 1 } as const;",
      "const entry = { actor: SYSTEM_ACTOR, action: 'x' };",
      'export { entry as SYSTEM_ENTRY };',
    ].join('\n'),
    '/v/src/kinds.ts': "export const KIND = 'system' as const;",
    '/v/src/barrel.ts': "export { SYSTEM_ACTOR as SYS } from './actors.js';\nexport * from './actors.js';",
  };
  const r = new LogReach((f) => files[f] ?? null, { file: W, name: 'appendLog' });
  const lines = files['/v/src/a.ts']!.split('\n');
  const at = (url: string): boolean => {
    const line = lines.findIndex((l) => l.includes(`'${url}'`)) + 1;
    const call = r.routeCall('/v/src/a.ts', line, lines[line - 1]!.indexOf('app.') + 1);
    expect(call, url).not.toBeNull();
    return r.routeLogs('/v/src/a.ts', call!).logs;
  };
  it.each(['/direct', '/alias', '/ns', '/reexport', '/callback', '/route', '/system-and-own', '/staff-imported', '/system-param'])('%s logs', (url) => expect(at(url)).toBe(true));
  it.each(['/ns-quiet', '/quiet', '/shadow', '/param', '/system', '/system-const', '/system-helper', '/system-imported', '/system-reexported', '/system-star-reexported', '/system-ns', '/system-entry-imported'])('%s does not', (url) => expect(at(url)).toBe(false));
});

describe('every state-changing staff route writes an activity_log row', () => {
  let close: () => Promise<void>;
  let staff: Registered[];
  let declared: ReadonlyArray<{ method: string; url: string }>;
  let writes: Array<Registered & { logs: boolean; trail: string[] }>;

  beforeAll(async () => {
    const t = await staffApps();
    close = t.close;
    staff = byApp.get(t.app) ?? [];
    declared = t.app.staffRoutes;
    const r = new LogReach(readOrNull, LOG_WRITER, new Set(Object.keys(NOT_FOLLOWED)), SRC);
    writes = staff
      .filter((x) => WRITE_METHODS.has(x.method))
      .map((x) => {
        const call = x.site ? r.routeCall(x.site.file, x.site.line, x.site.column) : null;
        return { ...x, ...(call !== null ? r.routeLogs(x.site!.file, call, x.callers) : { logs: false, trail: [] }) };
      });
    // X2F_AUDIT_TRACE=1 prints each route's path to appendLog (or "no log"), to check a verdict by hand.
    if (process.env.X2F_AUDIT_TRACE) {
      for (const w of writes) console.log(`${key(w.method, w.url)}\n    ${w.logs ? w.trail.join('\n -> ') : 'no log'}`);
    }
  });
  afterAll(async () => {
    await close?.();
  });

  it('sees the routes the staff app registers (the hook ran on the staff instance)', () => {
    // A cross-check: this hook's list is the app's own (`staffRoutes`, its perm hook's), so no route escapes.
    const ours = staff.filter((x) => x.method !== 'HEAD').map((x) => key(x.method, x.url)).sort();
    expect(ours).toEqual(declared.map((x) => key(x.method, x.url)).sort());
    expect(writes.length).toBeGreaterThan(50);
  });

  it('keeps NOT_FOLLOWED honest (each names a top-level function that does append to the log)', () => {
    const r = new LogReach(readOrNull, LOG_WRITER);
    for (const k of Object.keys(NOT_FOLLOWED)) {
      const [file, name] = k.split('#') as [string, string];
      const reaches = r.topLevel(resolve(SRC, file), name);
      expect(reaches, `${k}: no such top-level function`).not.toBeNull();
      expect(reaches, `${k}: it no longer logs, take it off`).toBe(true);
    }
  });

  it('locates every state-changing route\'s registering call in apps/api/src', () => {
    const unlocated = writes.filter((w) => w.site === null || new LogReach(readOrNull, LOG_WRITER).routeCall(w.site.file, w.site.line, w.site.column) === null);
    expect(unlocated.map((w) => key(w.method, w.url))).toEqual([]);
  });

  it('logs, or is listed as EXEMPT or KNOWN_MISSING_LOG', () => {
    const silent = writes.filter((w) => !w.logs).map((w) => key(w.method, w.url));
    const unlisted = silent.filter((k) => !(k in EXEMPT) && !(k in KNOWN_MISSING_LOG));
    // Print where each one is registered, so a failure points at the file.
    const where = (k: string) => {
      const w = writes.find((x) => key(x.method, x.url) === k)!;
      return `${k}  (${w.site ? `${w.site.file.slice(SRC.length - 4)}:${w.site.line}` : '?'})`;
    };
    expect(unlisted.map(where), 'state-changing staff routes with no appendLog: log the change, or list the route with a reason').toEqual([]);
  });

  it('has no stale EXEMPT or KNOWN_MISSING_LOG entry (each names a live route that does not log)', () => {
    const all = new Map(writes.map((w) => [key(w.method, w.url), w]));
    for (const [list, entries] of [['EXEMPT', EXEMPT], ['KNOWN_MISSING_LOG', KNOWN_MISSING_LOG]] as const) {
      const stale = Object.keys(entries).filter((k) => !all.has(k));
      expect(stale, `${list}: no such state-changing staff route`).toEqual([]);
      const nowLogs = Object.keys(entries).filter((k) => all.get(k)?.logs === true);
      expect(nowLogs, `${list}: the route logs now, take it off the list`).toEqual([]);
      for (const [k, why] of Object.entries(entries)) expect(why.trim().length, `${list} ${k}: a reason`).toBeGreaterThan(10);
    }
    const both = Object.keys(EXEMPT).filter((k) => k in KNOWN_MISSING_LOG);
    expect(both, 'listed as both EXEMPT and KNOWN_MISSING_LOG').toEqual([]);
  });
});

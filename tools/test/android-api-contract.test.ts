import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { BEGIN_MARK, END_MARK, analyze, areaOf, commentMention, loadMod, replaceGenerated, routeCallAt } from '../android-api-contract.js';

const dir = mkdtempSync(join(tmpdir(), 'x2f-api-contract-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('android-api-contract', () => {
  it('replaces only the generated part between the markers', () => {
    const doc = `# Title\n\nHand-written.\n\n${BEGIN_MARK}\nold\n${END_MARK}\n\nAfter.\n`;
    const next = replaceGenerated(doc, 'new table');
    expect(next).toBe(`# Title\n\nHand-written.\n\n${BEGIN_MARK}\n\nnew table\n\n${END_MARK}\n\nAfter.\n`);
    expect(replaceGenerated(next, 'new table')).toBe(next);
    expect(() => replaceGenerated('# no markers', 'x')).toThrow(/markers not found/);
  });

  it('quotes the comment that leads with the route, not a longer path or a passing mention', () => {
    const src = [
      '/**',
      ' * Something about `GET /v1/offers/:id` first.',
      ' * One row of `GET /v1/offers` as a passing mention.',
      ' *',
      ' * - `GET /v1/offers?side&method` → `OfferCard[]`, no session;',
      ' *   continued here.',
      ' * - `POST /v1/offers` → 201 `{ id }`.',
      ' */',
    ].join('\n');
    expect(commentMention(src, 'GET /v1/offers')).toBe('`GET /v1/offers?side&method` → `OfferCard[]`, no session; continued here.');
    expect(commentMention(src, 'POST /v1/offers')).toBe('`POST /v1/offers` → 201 `{ id }`.');
    expect(commentMention(src, 'DELETE /v1/offers')).toBeNull();
    expect(commentMention("const s = 'GET /v1/offers';", 'GET /v1/offers')).toBeNull();
  });

  it('groups routes by their first path segment', () => {
    expect(areaOf('/v1/account/me')).toBe('account');
    expect(areaOf('/staff/v1/disputes/:code/take')).toBe('disputes');
  });

  it('follows the handler through local scopes and imports, but not into the cross-cutting guards', () => {
    writeFileSync(
      join(dir, 'helper.ts'),
      "import { ApiError } from './errors.js';\nexport function helper(c: boolean) {\n  throw new ApiError(400, c ? 'helper-a' : 'helper-b');\n}\nexport function unused() {\n  throw new ApiError(500, 'never-reached');\n}\n",
    );
    writeFileSync(
      join(dir, 'routes.ts'),
      [
        "import { helper } from './helper.js';",
        "import { requireSession } from './sessions.js';",
        'export function routes(app: any) {',
        '  const local = () => { throw new ApiError(404, \'not-found\'); };',
        "  app.post('/v1/x', { preHandler: [requireSession()] }, async (req: any) => {",
        "    if (req.body.cursor) return { next: null };",
        "    if (req.body.min) throw new ApiError(409, 'below-min-trade', { minAtomic: '1' });",
        '    req.server.budgets.chatPost.take(req.auth.accountId);',
        '    local();',
        '    helper(true);',
        '  });',
        '}',
      ].join('\n'),
    );
    writeFileSync(join(dir, 'sessions.ts'), "export function requireSession() {\n  throw new ApiError(401, 'not-authenticated');\n}\n");
    const m = loadMod(join(dir, 'routes.ts'))!;
    const at = routeCallAt(m, 5, 7)!;
    expect(at).not.toBeNull();
    const facts = analyze(m, at.call.arguments as never, at.chain);
    expect([...facts.errors].sort()).toEqual(['400 helper-a', '400 helper-b', '404 not-found', '409 below-min-trade']);
    expect([...facts.budgets]).toEqual(['chatPost']);
    expect(facts.names.has('requireSession')).toBe(true);
    expect(facts.members.has('cursor')).toBe(true);
    expect(facts.keys.has('next')).toBe(true);
  });
});

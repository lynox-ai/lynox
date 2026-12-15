/**
 * The control plane's admin reads stamped data as the owner on one route only, the owner's export
 * (`GET /api/export`): on every other route a fixed owner reader would hand it stamped tables or
 * reports, which it reads elsewhere as a reader without a chat (`_stampReaderOf`). The routes it
 * reaches are pinned here as a list the running API is held to (`datastore-read-rule-http.test.ts`),
 * so a new one has to be added here, where it is scanned.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Every route the control plane's admin reaches, as the running API registers it. */
export const CP_ADMIN_ROUTES = [
  'GET /api/admin/google/status',
  'GET /api/admin/workspace/status',
  'GET /api/export',
  'POST /api/admin/google/revoke',
  'POST /api/admin/mandates/revoke',
  'POST /api/admin/owner-sessions/end',
] as const;

const SOURCE = readFileSync(join(import.meta.dirname, 'http-api.ts'), 'utf-8');
const REGISTRATION = /this\.(addStatic|addCpAdminRoute)\(\s*(?:'[a-z-]+',\s*)?'([A-Z]+ [^']+)'|parseDynamicRoute\(\s*'[a-z-]+',\s*'([A-Z]+)',\s*'([^']+)'/g;
/** A reader or writer fixed to the owner, in any spelling the stores accept. */
const FIXED_OWNER = /kind:\s*['"`]owner['"`]|\bOWNER(?:_[A-Z]+)*\b/;

/** Each route registered in the file with the text of its handler: up to the next registration. */
function routes(): Array<{ via: string; key: string; body: string }> {
  const found = [...SOURCE.matchAll(REGISTRATION)];
  return found.map((m, i) => ({
    via: m[1] ?? 'parseDynamicRoute',
    key: m[2] ?? `${m[3]!} ${m[4]!}`,
    body: SOURCE.slice(m.index, found[i + 1]?.index ?? SOURCE.length),
  }));
}

/** The control plane's own routes and its aliases, each with the route whose handler it runs. */
function cpAdminRoutes(): Array<{ key: string; handler: string }> {
  const own = routes().filter((r) => r.via === 'addCpAdminRoute').map((r) => ({ key: r.key, handler: r.key }));
  const aliased = [...SOURCE.matchAll(/\['([A-Z]+ \/api\/[^']+)', '([A-Z]+ \/api\/admin\/[^']+)', [^\]]+\]/g)]
    .map((m) => ({ key: m[2]!, handler: m[1]! }));
  return [...own, ...aliased];
}

/** A handler's text with the text of every private method of the API it calls, one level down. */
function reach(body: string): string {
  const helpers = [...new Set([...body.matchAll(/this\.(_\w+)\(/g)].map((m) => m[1]!))];
  return [body, ...helpers.map((name) => {
    const at = SOURCE.search(new RegExp(`\\n  (?:private |protected )?(?:async )?${name}\\(`));
    if (at < 0) return '';
    const end = SOURCE.indexOf('\n  }\n', at);
    return SOURCE.slice(at, end < 0 ? SOURCE.length : end);
  })].join('\n');
}

describe('the control plane\'s admin and stamped data', () => {
  it('scans every route the control plane reaches, as the list names them', () => {
    expect(cpAdminRoutes().map((r) => r.key).sort()).toEqual([...CP_ADMIN_ROUTES]);
    expect(routes().length).toBeGreaterThan(100);
  });

  it('reads stamped data with a fixed owner reader on the export only, its helpers included', () => {
    const bodies = new Map(routes().map((r) => [r.key, r.body]));
    const fixed = cpAdminRoutes().filter((r) => FIXED_OWNER.test(reach(bodies.get(r.handler) ?? ''))).map((r) => r.key);
    expect(fixed).toEqual(['GET /api/export']);
    // Each handler was found: an empty text would pass the line above.
    for (const r of cpAdminRoutes()) expect(bodies.get(r.handler)?.length ?? 0, r.key).toBeGreaterThan(50);
  });

  it('counts the control plane\'s admin as a reader without a chat everywhere else', () => {
    const reader = SOURCE.slice(SOURCE.indexOf('private _stampReaderOf('), SOURCE.indexOf('private _stampReaderOf(') + 300);
    expect(reader).toContain("isOwnerPrincipal(this._principalOf(req)) ? { kind: 'owner' } : { kind: 'headless' }");
  });
});

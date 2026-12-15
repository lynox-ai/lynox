/**
 * The control plane's admin reads stamped data as the owner on one route only, the owner's export
 * (`GET /api/export`): on every other route a fixed owner reader would hand it stamped tables or
 * reports, which it reads elsewhere as a reader without a chat (`_stampReaderOf`).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SOURCE = readFileSync(join(import.meta.dirname, 'http-api.ts'), 'utf-8');
const REGISTRATION = /this\.(addStatic|addCpAdminRoute)\(\s*(?:'[a-z-]+',\s*)?'([A-Z]+ [^']+)'|parseDynamicRoute\(\s*'[a-z-]+',\s*'([A-Z]+)',\s*'([^']+)'/g;
/** A reader or writer fixed to the owner, as the stores take it. */
const FIXED_OWNER = /\{ kind: 'owner' \}/;

/** Each route registered in the file with the text of its handler: up to the next registration. */
function routes(): Array<{ via: string; key: string; body: string }> {
  const found = [...SOURCE.matchAll(REGISTRATION)];
  return found.map((m, i) => ({
    via: m[1] ?? 'parseDynamicRoute',
    key: m[2] ?? `${m[3]!} ${m[4]!}`,
    body: SOURCE.slice(m.index, found[i + 1]?.index ?? SOURCE.length),
  }));
}

/** The routes the control plane's admin reaches: its own, and the ones its aliases stand for. */
function cpAdminRoutes(): string[] {
  const own = routes().filter((r) => r.via === 'addCpAdminRoute').map((r) => r.key);
  const aliased = [...SOURCE.matchAll(/\['([A-Z]+ \/api\/[^']+)', '[A-Z]+ \/api\/admin\/[^']+', [^\]]+\]/g)].map((m) => m[1]!);
  return [...own, ...aliased];
}

describe('the control plane\'s admin and stamped data', () => {
  it('finds the routes it scans: the export among the control plane\'s, and its aliases', () => {
    const keys = cpAdminRoutes();
    expect(keys).toContain('GET /api/export');
    expect(keys).toContain('POST /api/admin/mandates/revoke');
    expect(keys).toContain('GET /api/google/status');
    expect(routes().length).toBeGreaterThan(100);
  });

  it('reads stamped data with a fixed owner reader on the export only', () => {
    const cp = new Set(cpAdminRoutes());
    const fixed = routes().filter((r) => cp.has(r.key) && FIXED_OWNER.test(r.body)).map((r) => r.key);
    expect(fixed).toEqual(['GET /api/export']);
  });

  it('counts the control plane\'s admin as a reader without a chat everywhere else', () => {
    const reader = SOURCE.slice(SOURCE.indexOf('private _stampReaderOf('), SOURCE.indexOf('private _stampReaderOf(') + 300);
    expect(reader).toContain("isOwnerPrincipal(this._principalOf(req)) ? { kind: 'owner' } : { kind: 'headless' }");
  });
});

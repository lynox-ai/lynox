import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * One funnel for the grant (PRD connection-attribution A2): `ApiStore` is the only place that
 * assigns a profile's `grant_id`, and every other save keeps the stored one. A second writer
 * would mint — or keep — a grant under rules nobody reviews here, so this refuses one.
 */
const SRC = join(import.meta.dirname, '..');
// grant-ledger.ts declares the ledger row's `grant_id` column; it assigns no profile's.
// google-auth.ts writes the grant the engine minted onto the Google token (`TokenData.grant_id`),
// and keeps it across a refresh; the mint itself is the ledger's. Its write sites are pinned one by
// one below, so the entry does not free the whole file.
//
// What the pattern sees: `grant_id` followed by `:` or `=` (a key in a literal or type, a
// destructured name, an assignment). What it does NOT see: a shorthand key (`{ grant_id }`),
// bracket access (`x['grant_id'] = …`), a key in JSON text or a quoted key (`"grant_id": …`), a
// spread that carries the field over (`{ ...token }`), or a renamed variable. Those are left to review.
const ALLOWED = new Set(['core/api-store.ts', 'core/grant-ledger.ts', 'integrations/google/google-auth.ts']);

const GRANT_ID_WRITE = /\bgrant_id\s*(?::|=(?!=))/g;

/**
 * The write sites in google-auth.ts, by content: the boot's backfill (`storeGrantId`), the minted
 * grant put on a token before it is stored (`_withMintedGrant`), and the refresh, which takes the
 * held grant apart from the merged token and puts it back when the scopes did not change.
 */
const GOOGLE_AUTH_WRITES = [
  '{ ...before, grant_id: grantId }',
  '{ ...data, grant_id: minted }',
  '{ grant_id: kept, ...merged }',
  '{ grant_id: kept }',
];

/** Whether google-auth.ts's source writes `grant_id` at exactly the pinned sites and nowhere else. */
function googleAuthWritesPinned(text: string): boolean {
  return (text.match(GRANT_ID_WRITE) ?? []).length === GOOGLE_AUTH_WRITES.length
    && GOOGLE_AUTH_WRITES.every((site) => text.split(site).length === 2);
}

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts') ? [path] : [];
  });
}

describe('grant funnel', () => {
  it('only api-store.ts assigns grant_id, and google-auth.ts the Google token\'s', () => {
    const writers = sources(SRC)
      .filter((path) => /\bgrant_id\s*(?::|=(?!=))/.test(readFileSync(path, 'utf-8')))
      .map((path) => relative(SRC, path));
    expect(writers).toEqual([...ALLOWED]);
  });

  it('google-auth.ts writes the grant of the Google token at its pinned sites only', () => {
    const text = readFileSync(join(SRC, 'integrations/google/google-auth.ts'), 'utf-8');
    expect((text.match(GRANT_ID_WRITE) ?? []).length).toBe(GOOGLE_AUTH_WRITES.length);
    for (const site of GOOGLE_AUTH_WRITES) expect(text.split(site).length, site).toBe(2);
    expect(googleAuthWritesPinned(text)).toBe(true);
    // Positive control: one write more anywhere in the file turns the pin red.
    expect(googleAuthWritesPinned(`${text}\nconst forged = { grant_id: 'forged' };\n`)).toBe(false);
    expect(googleAuthWritesPinned(`${text}\ntoken.grant_id = 'forged';\n`)).toBe(false);
  });

  // The grant's credential fingerprints have the same single writer: a second one could record
  // a credential as the epoch's own that the epoch never held (PRD connection-attribution A2).
  it('only api-store.ts assigns fingerprints', () => {
    const writers = sources(SRC)
      .filter((path) => /\bfingerprints\??\s*(?::|=(?!=))/.test(readFileSync(path, 'utf-8')))
      .map((path) => relative(SRC, path));
    expect(writers).toEqual(['core/api-store.ts']);
  });

  // And so do the foreign tokens and the key check that ride with them: a second writer of
  // `foreign` could clear the mark on the previous account's token.
  // A property assignment, a key in an object literal or type, or a shorthand key — not a local
  // variable that happens to share the name.
  const RECORD_FIELD = /\.\s*(?:foreign|fingerprint_check)\s*=(?!=)|\b(?:foreign|fingerprint_check)\??\s*:|[{,]\s*(?:foreign|fingerprint_check)\s*[,}]/;
  it('only api-store.ts assigns the foreign tokens and the key check', () => {
    const writers = sources(SRC)
      .filter((path) => RECORD_FIELD.test(readFileSync(path, 'utf-8')))
      .map((path) => relative(SRC, path));
    expect(writers).toEqual(['core/api-store.ts']);
  });

  it('positive control: the pattern sees the assignment that exists', () => {
    expect(/\bgrant_id\s*(?::|=(?!=))/.test(readFileSync(join(SRC, 'core/api-store.ts'), 'utf-8'))).toBe(true);
    expect(/\bgrant_id\s*(?::|=(?!=))/.test('x.oauth_grant?.grant_id === y')).toBe(false);
    expect(/\bfingerprints\??\s*(?::|=(?!=))/.test('record.fingerprints = fps;')).toBe(true);
    expect(/\bfingerprints\??\s*(?::|=(?!=))/.test('if (g.fingerprints === undefined)')).toBe(false);
    expect(RECORD_FIELD.test('record.foreign = credentials.foreign;')).toBe(true);
    expect(RECORD_FIELD.test('{ ...g, foreign: [] }')).toBe(true);
    expect(RECORD_FIELD.test('record.fingerprint_check = c;')).toBe(true);
    expect(RECORD_FIELD.test('{ ...g, foreign }')).toBe(true);
    expect(RECORD_FIELD.test('let foreign = false;')).toBe(false);
    expect(RECORD_FIELD.test('if (x) foreign = true;')).toBe(false);
    expect(RECORD_FIELD.test('if (g.foreign === undefined)')).toBe(false);
  });
});

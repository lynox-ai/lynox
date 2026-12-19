/**
 * The engine refuses a judge rule that carries a hidden character, and the bulk pages of the web
 * UI mark the same characters in what the owner reads. Both read one file, which the web UI keeps
 * a copy of because it is a package of its own. The rules are about sequences (a joiner counts
 * as text only between two emoji parts), so a comparison per code point would not see a
 * difference; the copy must be the same file, byte for byte.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENGINE = 'src/core/hidden-chars.ts';
const WEB_UI = 'packages/web-ui/src/lib/hidden-chars.ts';

describe('hidden characters: the web UI marks exactly what the engine refuses', () => {
  it(`${WEB_UI} === ${ENGINE}, byte for byte`, () => {
    const engine = readFileSync(resolve(repoRoot, ENGINE));
    const webUi = readFileSync(resolve(repoRoot, WEB_UI));
    expect(engine.length).toBeGreaterThan(0);
    expect(webUi.equals(engine)).toBe(true);
  });

  // The chain from the copy to what the owner reads: one shared module renders through the copy,
  // and the bulk pages and the approval card render through that module (the two checked below).
  // The bulk preview's marked segments read the copy directly and print through the module.
  // A page with a matcher of its own would mark a different set and still pass the byte comparison
  // above.
  // The printer is part of the copied file, so the byte comparison above covers it; the web UI's
  // module only passes it on, and the engine's mail confirmation prints through the engine's copy.
  it('the shared renderer marks through the copy (positive control)', () => {
    const copy = readFileSync(resolve(repoRoot, WEB_UI), 'utf8');
    expect(copy).toMatch(/export function visibleText\(text: string, opts: \{ inPlace\?: boolean \} = \{\}\): string \{\n  const hidden = new Set\(hiddenCharIndexes\(text, opts\)\);/);
    const shared = readFileSync(resolve(repoRoot, 'packages/web-ui/src/lib/visible-text.ts'), 'utf8');
    expect(shared).toMatch(/export \{ printCodePoint, visibleText \} from '\.\/hidden-chars\.js';/);
    expect(shared).not.toMatch(/function /);
  });

  it('the mail confirmation marks through the engine copy, as the approval card does', () => {
    const mail = readFileSync(resolve(repoRoot, 'src/integrations/mail/send-core.ts'), 'utf8');
    expect(mail).toMatch(/import \{ hiddenCharIndexes, printCodePoint \} from '\.\.\/\.\.\/core\/hidden-chars\.js';/);
    // The same table over the same text as the approval card (`visibleText(bodyText)`).
    expect(mail).toMatch(/const text = reflowMailBody\(body\);[\s\S]{0,80}hiddenCharIndexes\(text\)/);
    expect(mail).not.toMatch(/codePointAt\(0\)/);
  });

  it('the bulk pages and the approval card render through the shared module', () => {
    const bulk = readFileSync(resolve(repoRoot, 'packages/web-ui/src/lib/components/bulk-runs.ts'), 'utf8');
    expect(bulk).toMatch(/import \{ printCodePoint, visibleText \} from '\.\.\/visible-text\.js';/);
    expect(bulk).toMatch(/export const bulkVisibleText: \(text: string\) => string = visibleText;/);
    // The marked segments find hidden characters through the copy and print them through the same
    // function as the plain value, neither through one of their own.
    expect(bulk).toMatch(/import \{ hiddenCharIndexes, inPlaceReferences \} from '\.\.\/hidden-chars\.js';/);
    expect(bulk).toMatch(/const shown = new Set\(hiddenCharIndexes\(text\)\);/);
    expect(bulk).toMatch(/printCodePoint\(c, shown\.has\(at\)\)/);
    const card = readFileSync(resolve(repoRoot, 'packages/web-ui/src/lib/components/ApprovalCard.svelte'), 'utf8');
    expect(card).toMatch(/import \{ visibleText \} from '\.\.\/visible-text\.js';/);
  });
});

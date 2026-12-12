import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * No asynchronous function of `GoogleAuth` reads the configuration or the held token after its
 * first `await`. What it needs afterwards comes from the attempt it captured before, and every
 * decision after an await goes through the synchronous predicates (`_heldStill`, `_isCurrent`) or
 * a synchronous helper handed that attempt. A read after an await sees whatever a reload or a new
 * consent left there meanwhile, and that is how a refresh came to write a token the instance no
 * longer held.
 *
 * Methods, helpers and closures are each counted on their own. There is no allow-list.
 */

/** Comments and the contents of string and template literals blanked, shape and line count kept. */
function maskSource(src: string): string {
  const noBlock = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < noBlock.length; i++) {
    const c = noBlock[i]!;
    if (quote) {
      if (c === '\\') { out += '  '; i++; continue; }
      if (c === quote) { quote = null; out += c; continue; }
      out += c === '\n' ? '\n' : ' ';
      continue;
    }
    if (c === '/' && noBlock[i + 1] === '/') {
      while (i < noBlock.length && noBlock[i] !== '\n') { out += ' '; i++; }
      if (i < noBlock.length) out += '\n';
      continue;
    }
    if (c === "'" || c === '"' || c === '`') { quote = c; out += c; continue; }
    out += c;
  }
  return out;
}

/** The body of the function whose `async` keyword is at `start`: from its first `{` to the matching `}`. */
function bodyAt(src: string, start: number): { from: number; to: number } | null {
  // An arrow with an expression body has no braces of its own before `=>`'s expression ends;
  // those are taken up to the end of the line.
  const arrow = src.slice(start).match(/^async\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]*)?=>\s*(\{)?/);
  let open: number;
  if (arrow) {
    if (!arrow[1]) {
      const end = src.indexOf('\n', start);
      return { from: start + arrow[0].length, to: end === -1 ? src.length : end };
    }
    open = start + arrow[0].length - 1;
  } else {
    // A method or function declaration: the first `{` after its parameter list.
    let depth = 0;
    let i = src.indexOf('(', start);
    if (i === -1) return null;
    for (; i < src.length; i++) {
      if (src[i] === '(') depth++;
      else if (src[i] === ')') { depth--; if (depth === 0) break; }
    }
    open = src.indexOf('{', i);
    if (open === -1) return null;
  }
  let depth = 0;
  for (let j = open; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}') { depth--; if (depth === 0) return { from: open, to: j }; }
  }
  return null;
}

/** Every read of the configuration or the held token after the first `await` of an async function. */
export function readsAfterAwait(source: string): string[] {
  const src = maskSource(source);
  const lineOf = (i: number): number => src.slice(0, i).split('\n').length;
  const found: string[] = [];
  for (const m of src.matchAll(/\basync\b/g)) {
    const body = bodyAt(src, m.index);
    if (body === null) continue;
    const text = src.slice(body.from, body.to);
    const firstAwait = text.search(/\bawait\b/);
    if (firstAwait === -1) continue;
    const after = text.slice(firstAwait);
    for (const r of after.matchAll(/\bthis\.(cfg|tokenData)\b/g)) {
      found.push(`line ${String(lineOf(body.from + firstAwait + r.index))}: this.${r[1]!}`);
    }
  }
  return found;
}

/** Fields of the configuration before it became one object, read or declared on the instance. */
export function oldConfigFields(source: string): string[] {
  const src = maskSource(source);
  const found: string[] = [];
  for (const m of src.matchAll(/\bthis\.(clientId|clientSecret|serviceAccountKeyPath|configuredScopes|serviceAccountKey|serviceAccountTokenCache|serviceAccountTokenInFlight)\b/g)) {
    found.push(`this.${m[1]!}`);
  }
  for (const m of src.matchAll(/^\s*private\s+(?:readonly\s+)?(clientId|clientSecret|serviceAccountKeyPath|configuredScopes)\b/gm)) {
    found.push(`field ${m[1]!}`);
  }
  return found;
}

const SOURCE = readFileSync(fileURLToPath(new URL('./google-auth.ts', import.meta.url)), 'utf8');

describe('GoogleAuth reads nothing live after an await', () => {
  it('no async function reads this.cfg or this.tokenData after its first await', () => {
    expect(readsAfterAwait(SOURCE)).toEqual([]);
  });

  it('no field of the old configuration is left', () => {
    expect(oldConfigFields(SOURCE)).toEqual([]);
  });

  it('the scan reads the real source', () => {
    // Positive control on the file itself: it has async functions with awaits, and reads both
    // fields before them, so an empty result above is not an empty scan.
    expect(SOURCE).toMatch(/async getAccessToken\(\)/);
    expect(SOURCE).toMatch(/\bthis\.cfg\b/);
    expect(SOURCE).toMatch(/\bthis\.tokenData\b/);
  });

  it('catches a read after an await in a method, a helper and a closure', () => {
    const method = `class A {\n  async m(): Promise<void> {\n    const x = this.cfg;\n    await f();\n    use(this.tokenData);\n  }\n}`;
    const helper = `async function helper(this: A): Promise<void> {\n  await g();\n  if (this.cfg) return;\n}`;
    const closure = `class B {\n  run(): void {\n    const go = async () => {\n      await h();\n      return this.tokenData;\n    };\n    go();\n  }\n}`;
    const expression = `class C {\n  run(): void {\n    const go = async () => (await h(), this.cfg);\n  }\n}`;
    expect(readsAfterAwait(method)).toEqual(['line 5: this.tokenData']);
    expect(readsAfterAwait(helper)).toEqual(['line 3: this.cfg']);
    expect(readsAfterAwait(closure)).toEqual(['line 5: this.tokenData']);
    expect(readsAfterAwait(expression)).toHaveLength(1);
  });

  it('does not count a read before the first await, in a comment or in a string', () => {
    const clean = `class A {\n  async m(): Promise<void> {\n    const x = this.cfg;\n    await f(x);\n    // this.cfg in a comment\n    log('this.tokenData');\n  }\n}`;
    expect(readsAfterAwait(clean)).toEqual([]);
  });

  it('catches a field of the old configuration', () => {
    expect(oldConfigFields(`class A {\n  private readonly clientId: string;\n  m() { return this.serviceAccountKeyPath; }\n}`))
      .toEqual(['this.serviceAccountKeyPath', 'field clientId']);
  });
});

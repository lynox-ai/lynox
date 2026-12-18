import { describe, it, expect } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { activeRunScopes, detachedRunner, registerRunScope, runOutsideEveryRunScope } from './detached-context.js';
import { openRunGroup, currentRunGroup } from './run-group.js';

const SRC = join(__dirname, '..');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p));
    else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

/**
 * The names `AsyncLocalStorage` goes by in `source`: its own, an alias in an `import { … as X }`
 * from `async_hooks`, and an alias in a destructured `require(…)` or `import(…)` of it
 * (`const { AsyncLocalStorage: X } = require('node:async_hooks')`).
 */
function storageClassNames(source: string): string[] {
  const names = new Set(['AsyncLocalStorage']);
  for (const m of source.matchAll(/import\s*(?:type\s+)?\{([^}]*)\}\s*from\s*['"](?:node:)?async_hooks['"]/g)) {
    for (const part of m[1]!.split(',')) {
      const alias = /^\s*AsyncLocalStorage\s+as\s+([\w$]+)\s*$/.exec(part);
      if (alias) names.add(alias[1]!);
    }
  }
  for (const m of source.matchAll(/\{([^}]*)\}\s*=\s*(?:await\s+)?(?:require|import)\s*\(\s*['"](?:node:)?async_hooks['"]\s*\)/g)) {
    for (const part of m[1]!.split(',')) {
      const alias = /^\s*AsyncLocalStorage\s*:\s*([\w$]+)\s*(?:=[^,]*)?$/.exec(part);
      if (alias) names.add(alias[1]!);
    }
  }
  return [...names];
}

/**
 * The code of `source` with its comments blanked: line comments cut at the first `//`, block
 * comments dropped. Naive about strings, and only ever in the direction that fails the scan: a
 * `//` or `/*` inside a string hides code, so a registration there is not counted.
 */
function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
    .split('\n')
    .map((line) => { const cut = line.indexOf('//'); return cut === -1 ? line : line.slice(0, cut); })
    .join('\n');
}

/**
 * The storages `source` builds that it does not register as run scopes. What it checks:
 * - every `new` of `AsyncLocalStorage` under a name `storageClassNames` finds, also behind a
 *   namespace (`new hooks.AsyncLocalStorage`), read over the whole source, comments included, so a
 *   commented-out one fails rather than hides;
 * - a construction bound to a name on its own line (`const`/`let`/`var`, typed or not, a class
 *   field, `this.x =`) needs `registerRunScope(<that name>)` or `registerRunScope(this.<that name>)`
 *   in code (a registration in a comment does not count);
 * - a construction bound to no name (an argument, a return value) counts against the registrations
 *   in code that no named construction matched;
 * - a `class X extends AsyncLocalStorage` is always reported: its instances are built under a name
 *   this scan does not follow.
 * It does not follow a storage across files, nor a class name re-bound by plain assignment.
 */
function unregisteredStorages(source: string): string[] {
  const classes = storageClassNames(source).join('|');
  const code = codeOnly(source);
  const registered = new Set(
    [...code.matchAll(/(?<!function\s+)\bregisterRunScope\(\s*([^)]*?)\s*\)/g)].map((m) => m[1]!.replace(/\s+/g, '')),
  );
  const missing: string[] = [];
  let anonymous = 0;
  const matched = new Set<string>();
  for (const m of source.matchAll(new RegExp(`\\bnew\\s+(?:[\\w$]+\\s*\\.\\s*)*(?:${classes})\\b`, 'g'))) {
    const lineStart = source.lastIndexOf('\n', m.index) + 1;
    const before = source.slice(lineStart, m.index);
    const bound = /(?:\b(?:const|let|var)\s+|\bthis\.|^\s*(?:(?:export|private|public|protected|readonly|static|declare|override)\s+)*#?)([\w$]+)\s*(?::[^=]*)?=\s*$/.exec(before);
    if (bound === null) { anonymous++; continue; }
    const name = bound[1]!;
    const forms = [name, `this.${name}`];
    const hit = forms.find((f) => registered.has(f));
    if (hit === undefined) missing.push(name);
    else matched.add(hit);
  }
  const spare = [...registered].filter((r) => !matched.has(r)).length;
  for (let i = spare; i < anonymous; i++) missing.push('<anonymous>');
  for (const m of source.matchAll(new RegExp(`\\bclass\\s+([\\w$]+)\\s+extends\\s+(?:[\\w$]+\\s*\\.\\s*)*(?:${classes})\\b`, 'g'))) {
    missing.push(`class ${m[1]!}`);
  }
  return missing;
}

describe('detached-context', () => {
  it('every AsyncLocalStorage in src is registered as a run scope', () => {
    const files = sourceFiles(SRC);
    const missing = files.flatMap((f) => unregisteredStorages(readFileSync(f, 'utf-8')).map((name) => `${f}: ${name}`));
    expect(missing).toEqual([]);
    // The scan reads what it should: the storages in src are found as constructions.
    const built = files.reduce((sum, f) => sum + [...readFileSync(f, 'utf-8').matchAll(/\bnew\s+AsyncLocalStorage\b/g)].length, 0);
    expect(built).toBeGreaterThan(0);
  });

  it('positive control: an unregistered storage is found by its name', () => {
    expect(unregisteredStorages('const a = new AsyncLocalStorage<string>();\nconst b = new AsyncLocalStorage<string>();\nregisterRunScope(b);'))
      .toEqual(['a']);
  });

  it('positive control: a registration of another name does not cover a storage (an imported store, a typo)', () => {
    expect(unregisteredStorages('const a = new AsyncLocalStorage();\nregisterRunScope(importedStore);')).toEqual(['a']);
    expect(unregisteredStorages('const store = new AsyncLocalStorage();\nregisterRunScope(stor);')).toEqual(['store']);
  });

  it('positive control: typed, var, export, class-field, this. and argument forms are found', () => {
    expect(unregisteredStorages('const s: AsyncLocalStorage<string> = new AsyncLocalStorage<string>();')).toEqual(['s']);
    expect(unregisteredStorages('var v = new AsyncLocalStorage();')).toEqual(['v']);
    expect(unregisteredStorages('export const e = new AsyncLocalStorage();')).toEqual(['e']);
    expect(unregisteredStorages('class C {\n  private readonly store = new AsyncLocalStorage<number>();\n}')).toEqual(['store']);
    expect(unregisteredStorages('class C {\n  constructor() { this.store = new AsyncLocalStorage(); }\n}')).toEqual(['store']);
    expect(unregisteredStorages('use(new AsyncLocalStorage());')).toEqual(['<anonymous>']);
    // Registered, the same forms pass.
    expect(unregisteredStorages('const s: AsyncLocalStorage<string> = new AsyncLocalStorage<string>();\nregisterRunScope(s);')).toEqual([]);
    expect(unregisteredStorages('class C {\n  private readonly store = new AsyncLocalStorage<number>();\n  constructor() { registerRunScope(this.store); }\n}')).toEqual([]);
    expect(unregisteredStorages('registerRunScope(new AsyncLocalStorage());')).toEqual([]);
  });

  it('positive control: an import alias, a namespace import and destructured require/import() aliases are found', () => {
    expect(unregisteredStorages("import { AsyncLocalStorage as Als } from 'node:async_hooks';\nconst a = new Als<string>();")).toEqual(['a']);
    expect(unregisteredStorages("import { type Foo, AsyncLocalStorage as Als } from 'async_hooks';\nconst a = new Als();\nregisterRunScope(a);")).toEqual([]);
    expect(unregisteredStorages("import * as hooks from 'node:async_hooks';\nconst a = new hooks.AsyncLocalStorage<string>();")).toEqual(['a']);
    expect(unregisteredStorages("const { AsyncLocalStorage: Als } = require('node:async_hooks');\nconst a = new Als();")).toEqual(['a']);
    expect(unregisteredStorages("const { executionAsyncId, AsyncLocalStorage: Als } = await import('async_hooks');\nconst a = new Als();")).toEqual(['a']);
    expect(unregisteredStorages("const { AsyncLocalStorage: Als } = require('node:async_hooks');\nconst a = new Als();\nregisterRunScope(a);")).toEqual([]);
  });

  it('positive control: a class extending AsyncLocalStorage is reported, also under an alias', () => {
    expect(unregisteredStorages('class Scoped extends AsyncLocalStorage<string> {}')).toEqual(['class Scoped']);
    expect(unregisteredStorages("import { AsyncLocalStorage as Als } from 'node:async_hooks';\nexport class Mine extends Als<number> {}")).toEqual(['class Mine']);
    expect(unregisteredStorages("import * as hooks from 'node:async_hooks';\nclass Ns extends hooks.AsyncLocalStorage {}")).toEqual(['class Ns']);
  });

  it('positive control: a registration in a comment does not count, and one storage registered twice covers one', () => {
    expect(unregisteredStorages('const a = new AsyncLocalStorage();\n// registerRunScope(a);')).toEqual(['a']);
    expect(unregisteredStorages('const a = new AsyncLocalStorage();\n/* registerRunScope(a); */')).toEqual(['a']);
    expect(unregisteredStorages('const a = new AsyncLocalStorage();\n/**\n * registerRunScope(a);\n */')).toEqual(['a']);
    expect(unregisteredStorages('const a = new AsyncLocalStorage();\nconst b = new AsyncLocalStorage();\nregisterRunScope(a);\nregisterRunScope(a);')).toEqual(['b']);
    expect(unregisteredStorages('const a = new AsyncLocalStorage(); // registerRunScope(a)')).toEqual(['a']);
    expect(unregisteredStorages('// const a = new AsyncLocalStorage();')).toEqual(['a']);
  });

  it('runOutsideEveryRunScope leaves every registered scope, and the runner leaves a scope it was built in', () => {
    const own = new AsyncLocalStorage<string>();
    registerRunScope(own);
    own.run('x', () => openRunGroup('g', () => {
      expect(activeRunScopes()).toBe(2);
      runOutsideEveryRunScope(() => {
        expect(own.getStore()).toBeUndefined();
        expect(currentRunGroup()).toBeNull();
        expect(activeRunScopes()).toBe(0);
      });
      const run = detachedRunner();
      run(() => { expect(activeRunScopes()).toBe(0); });
    }));
  });

  it('the runner keeps out an unregistered storage entered after it was built', () => {
    const foreign = new AsyncLocalStorage<string>();
    const run = detachedRunner();
    foreign.run('later', () => {
      run(() => { expect(foreign.getStore()).toBeUndefined(); });
    });
  });
});

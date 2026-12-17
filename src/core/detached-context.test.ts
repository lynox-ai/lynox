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

/** The names `AsyncLocalStorage` is imported under from `node:async_hooks`, aliases included. */
function storageClassNames(source: string): string[] {
  const names = new Set(['AsyncLocalStorage']);
  for (const m of source.matchAll(/import\s*(?:type\s+)?\{([^}]*)\}\s*from\s*['"](?:node:)?async_hooks['"]/g)) {
    for (const part of m[1]!.split(',')) {
      const alias = /^\s*AsyncLocalStorage\s+as\s+([\w$]+)\s*$/.exec(part);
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
 * How many storages `source` builds beyond the run scopes it registers: every `new` of
 * `AsyncLocalStorage` (also behind a namespace, `new hooks.AsyncLocalStorage`, or an import alias),
 * in any form (const, let, var, typed, class field, argument), counted against the distinct
 * arguments of `registerRunScope(...)` calls in code. Constructions are counted over the whole
 * source, comments included, so a commented-out one fails rather than hides; registrations only
 * in code, so one in a comment does not count.
 */
function unregisteredStorages(source: string): number {
  const classes = storageClassNames(source).join('|');
  const built = [...source.matchAll(new RegExp(`\\bnew\\s+(?:[\\w$]+\\s*\\.\\s*)*(?:${classes})\\b`, 'g'))].length;
  const registered = new Set(
    [...codeOnly(source).matchAll(/(?<!function\s+)\bregisterRunScope\(\s*([^)]*?)\s*\)/g)].map((m) => m[1]!.replace(/\s+/g, '')),
  );
  return Math.max(0, built - registered.size);
}

describe('detached-context', () => {
  it('every AsyncLocalStorage in src is registered as a run scope', () => {
    const files = sourceFiles(SRC);
    const missing = files.flatMap((f) => {
      const n = unregisteredStorages(readFileSync(f, 'utf-8'));
      return n > 0 ? [`${f}: ${n}`] : [];
    });
    expect(missing).toEqual([]);
    // The scan reads what it should: the storages in src are found as constructions.
    const built = files.reduce((sum, f) => sum + [...readFileSync(f, 'utf-8').matchAll(/\bnew\s+AsyncLocalStorage\b/g)].length, 0);
    expect(built).toBeGreaterThan(0);
  });

  it('positive control: an unregistered storage is found', () => {
    expect(unregisteredStorages('const a = new AsyncLocalStorage<string>();\nconst b = new AsyncLocalStorage<string>();\nregisterRunScope(b);'))
      .toBe(1);
  });

  it('positive control: typed, var, class-field and argument forms are found', () => {
    expect(unregisteredStorages('const s: AsyncLocalStorage<string> = new AsyncLocalStorage<string>();')).toBe(1);
    expect(unregisteredStorages('var v = new AsyncLocalStorage();')).toBe(1);
    expect(unregisteredStorages('class C {\n  private readonly store = new AsyncLocalStorage<number>();\n}')).toBe(1);
    expect(unregisteredStorages('use(new AsyncLocalStorage());')).toBe(1);
    // Registered, the same forms pass.
    expect(unregisteredStorages('const s: AsyncLocalStorage<string> = new AsyncLocalStorage<string>();\nregisterRunScope(s);')).toBe(0);
  });

  it('positive control: an import alias and a namespace import are found', () => {
    expect(unregisteredStorages("import { AsyncLocalStorage as Als } from 'node:async_hooks';\nconst a = new Als<string>();")).toBe(1);
    expect(unregisteredStorages("import { type Foo, AsyncLocalStorage as Als } from 'async_hooks';\nconst a = new Als();\nregisterRunScope(a);")).toBe(0);
    expect(unregisteredStorages("import * as hooks from 'node:async_hooks';\nconst a = new hooks.AsyncLocalStorage<string>();")).toBe(1);
  });

  it('positive control: a registration in a comment does not count, and one storage registered twice counts once', () => {
    expect(unregisteredStorages('const a = new AsyncLocalStorage();\n// registerRunScope(a);')).toBe(1);
    expect(unregisteredStorages('const a = new AsyncLocalStorage();\n/* registerRunScope(a); */')).toBe(1);
    expect(unregisteredStorages('const a = new AsyncLocalStorage();\n/**\n * registerRunScope(a);\n */')).toBe(1);
    expect(unregisteredStorages('const a = new AsyncLocalStorage();\nconst b = new AsyncLocalStorage();\nregisterRunScope(a);\nregisterRunScope(a);')).toBe(1);
    expect(unregisteredStorages('const a = new AsyncLocalStorage(); // registerRunScope(a)')).toBe(1);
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

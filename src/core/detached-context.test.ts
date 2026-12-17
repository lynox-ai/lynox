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

/** The storages built in `source` that are not registered as a run scope. */
function unregisteredStorages(source: string): string[] {
  const built = [...source.matchAll(/(?:const|let)\s+(\w+)\s*=\s*new AsyncLocalStorage\b/g)].map((m) => m[1]!);
  return built.filter((name) => !new RegExp(`registerRunScope\\(${name}\\)`).test(source));
}

describe('detached-context', () => {
  it('every AsyncLocalStorage in src is registered as a run scope', () => {
    const missing = sourceFiles(SRC).flatMap((f) => unregisteredStorages(readFileSync(f, 'utf-8')).map((n) => `${f}: ${n}`));
    expect(missing).toEqual([]);
  });

  it('positive control: an unregistered storage is found', () => {
    expect(unregisteredStorages('const a = new AsyncLocalStorage<string>();\nconst b = new AsyncLocalStorage<string>();\nregisterRunScope(b);'))
      .toEqual(['a']);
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

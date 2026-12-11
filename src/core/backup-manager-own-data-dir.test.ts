import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * A restore reaches the workspace through `leaseWorkspaceFor(this.lynoxDir)`. In shell sidecar mode
 * that refuses any data dir but the engine's own (its workspace would be opened by name), so a
 * manager built on another data dir would end every restore with a workspace in that refusal. The
 * only manager is the engine's, on `getLynoxDir()`; this refuses a second one, or another argument.
 */
const SRC = join(import.meta.dirname, '..');
const CONSTRUCTION = /\bnew\s+BackupManager\s*\(/g;
/** The first argument of a construction, up to its comma. */
const FIRST_ARG = /\bnew\s+BackupManager\s*\(\s*([^,]*?)\s*,/g;

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts') ? [path] : [];
  });
}

function constructions(): Array<{ file: string; firstArg: string | null }> {
  return sources(SRC).flatMap((path) => {
    const text = readFileSync(path, 'utf-8');
    const count = [...text.matchAll(CONSTRUCTION)].length;
    const args = [...text.matchAll(FIRST_ARG)].map(m => m[1] ?? null);
    return Array.from({ length: count }, (_, i) => ({ file: relative(SRC, path), firstArg: args[i] ?? null }));
  });
}

describe('the backup manager is built once, on the engine\'s own data dir', () => {
  it('src/ constructs BackupManager exactly once, in core/engine.ts, with getLynoxDir() as its data dir', () => {
    expect(constructions()).toEqual([{ file: 'core/engine.ts', firstArg: 'getLynoxDir()' }]);
  });

  it('positive control: the patterns see a construction, its first argument, and a second one', () => {
    const one = 'this._backupManager = new BackupManager(getLynoxDir(), {\n  backupDir,\n});';
    expect([...one.matchAll(CONSTRUCTION)].length).toBe(1);
    expect([...one.matchAll(FIRST_ARG)].map(m => m[1])).toEqual(['getLynoxDir()']);
    const two = `${one}\nconst other = new BackupManager(dataDir, config, null);`;
    expect([...two.matchAll(CONSTRUCTION)].length).toBe(2);
    expect([...two.matchAll(FIRST_ARG)].map(m => m[1])).toEqual(['getLynoxDir()', 'dataDir']);
    expect([...'const m: BackupManager = make();'.matchAll(CONSTRUCTION)].length).toBe(0);
  });
});

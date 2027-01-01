import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { enclosingName, mentions, parseSource, printed } from '../../tests/helpers/source-calls.js';
import { ConnectionStore } from './connection-store.js';
import { EngineDb } from './engine-db.js';

/**
 * Source guard for where the import of the API profile files keeps its state:
 * - the two marker names in apis/ are read by `mapFlatImportState` alone, and nothing writes,
 *   renames or removes them; `mapFlatImportState` is called only from the boot's persistence phase;
 * - an `api` row is removed only with its record (`ConnectionStore.remove` refuses the kind);
 * - the boot without engine.db loads nothing from apis/;
 * - nothing of this state reaches the unauthenticated health answer.
 */
const SRC = join(import.meta.dirname, '..');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, e.name);
    if (e.isDirectory()) out.push(...sourceFiles(path));
    else if (e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') && !e.name.endsWith('.d.ts')) out.push(path);
  }
  return out;
}

const parsed = new Map<string, ts.SourceFile>();
function sf(path: string): ts.SourceFile {
  let file = parsed.get(path);
  if (file === undefined) {
    file = parseSource(readFileSync(path, 'utf8'), path);
    parsed.set(path, file);
  }
  return file;
}
const at = (rel: string): string => join(SRC, rel);

/** Every source file that names `name` in code, with where each mention sits. */
function namedIn(name: string): Array<{ file: string; in: string | null }> {
  const out: Array<{ file: string; in: string | null }> = [];
  for (const path of sourceFiles(SRC)) {
    const text = readFileSync(path, 'utf8');
    if (!text.includes(name)) continue;
    for (const node of mentions(sf(path), name)) out.push({ file: relative(SRC, path), in: enclosingName(node) });
  }
  return out;
}

/** The named function or method in `path`, as the language reads it (no comments). */
function body(path: string, name: string): string {
  let found: ts.Node | undefined;
  const visit = (node: ts.Node): void => {
    if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name !== undefined && ts.isIdentifier(node.name) && node.name.text === name) found = node;
    if (found === undefined) ts.forEachChild(node, visit);
  };
  visit(sf(path));
  if (found === undefined) throw new Error(`${name} not found in ${path}`);
  return printed(found, sf(path));
}

/** The named interface in `path`, as the language reads it (no comments). */
function iface(path: string, name: string): string {
  const node = sf(path).statements.find((s) => ts.isInterfaceDeclaration(s) && s.name.text === name);
  if (node === undefined) throw new Error(`${name} not found in ${path}`);
  return printed(node, sf(path));
}

describe('the markers in apis/ are read once, at the boot, and never written', () => {
  it('each marker name stands only in its constant in api-store.ts, and the constants are read only inside mapFlatImportState and judgeFlatEntry', () => {
    for (const marker of ['.import-pending', '.imported-to-connections']) {
      expect(namedIn(marker), marker).toEqual([{ file: 'core/api-store.ts', in: null }]);
    }
    for (const constant of ['IMPORT_PENDING', 'IMPORT_SENTINEL']) {
      const uses = namedIn(constant);
      // The declaration, then every read inside the mapping.
      expect(uses[0], constant).toEqual({ file: 'core/api-store.ts', in: null });
      expect(uses.slice(1).length, constant).toBeGreaterThan(0);
      // The per-file judgement (the export's and the cleanup's) reads a marker too, never writes one.
      expect(uses.slice(1).every((u) => u.file === 'core/api-store.ts' && (u.in === 'mapFlatImportState' || u.in === 'judgeFlatEntry')), constant).toBe(true);
      expect(uses.slice(1).some((u) => u.in === 'mapFlatImportState'), constant).toBe(true);
    }
  });

  it('mapFlatImportState writes, renames and removes no file', () => {
    expect(body(at('core/api-store.ts'), 'mapFlatImportState')).not.toMatch(/\b(writeFileSync|appendFileSync|renameSync|unlinkSync|rmSync|rmdirSync|openSync|mkdirSync)\b/);
  });

  it('judgeFlatEntry, the other reader of the markers, and classifyFlatFiles over it write, rename and remove no file', () => {
    // Their reads go through readFlatEntry, outside these bodies, which opens O_RDONLY.
    const judged = body(at('core/api-store.ts'), 'judgeFlatEntry');
    expect(judged).toMatch(/\breadFlatEntry\b/);
    expect(body(at('core/api-store.ts'), 'classifyFlatFiles')).toMatch(/\bjudgeFlatEntry\b/);
    for (const name of ['judgeFlatEntry', 'classifyFlatFiles', 'readFlatEntry']) {
      expect(body(at('core/api-store.ts'), name), name).not.toMatch(/\b(writeFileSync|appendFileSync|renameSync|unlinkSync|rmSync|rmdirSync|mkdirSync|copyFileSync|truncateSync|chmodSync|linkSync|symlinkSync)\b/);
    }
    expect(body(at('core/api-store.ts'), 'readFlatEntry')).toMatch(/O_RDONLY \| fsConstants\.O_NOFOLLOW \| fsConstants\.O_NONBLOCK/);
  });

  it('mapFlatImportState is called only from the boot\'s persistence phase', () => {
    const uses = namedIn('mapFlatImportState');
    // In api-store.ts only its own declaration; everywhere else only inside `_initPersistence`.
    expect(uses.filter((u) => u.file === 'core/api-store.ts')).toEqual([{ file: 'core/api-store.ts', in: 'mapFlatImportState' }]);
    const callers = uses.filter((u) => u.file !== 'core/api-store.ts');
    expect(callers.length).toBeGreaterThan(0);
    expect(new Set(callers.map((u) => `${u.file}#${String(u.in)}`))).toEqual(new Set(['core/engine.ts#_initPersistence']));
  });

  it('the boot loads no profile from apis/: engine.ts names no loadFromDirectory', () => {
    expect(namedIn('loadFromDirectory').filter((u) => u.file === 'core/engine.ts')).toEqual([]);
  });
});

describe('an API row is removed only with its record', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  it('ConnectionStore.remove throws for the api kind and its unscoped form leaves an api row in place, while it still removes another kind', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-flat-import-source-'));
    dirs.push(dir);
    const engine = new EngineDb(join(dir, 'engine.db'), '');
    try {
      const cs = new ConnectionStore(engine);
      const row = (id: string, kind: string) => ({ id, kind, name: id, subjectId: null, direction: null, configJson: '{}', vaultKeys: [], status: 'active' });
      cs.upsert(row('x', 'api'));
      cs.upsert(row('g', 'google'));
      expect(() => cs.remove('x', 'api')).toThrow(/removed with its record/);
      expect(cs.remove('x')).toBe(false);
      expect(cs.get('x')?.kind).toBe('api');
      expect(cs.remove('g')).toBe(true);
      expect(cs.get('g')).toBeUndefined();
    } finally {
      engine.close();
    }
  });
});

describe('nothing of the import state reaches the unauthenticated health answer', () => {
  const FORBIDDEN = /api_flat_import|api_removed_ids|flat_?import|removed_?ids|store_erasure|flat_files|erasure/i;

  it('_collectHealthMetrics and HealthBody name neither table nor any erasure or flat-file key', () => {
    const collect = body(at('server/http-api.ts'), '_collectHealthMetrics');
    const health = iface(at('contract/http.ts'), 'HealthBody');
    expect(collect.length).toBeGreaterThan(100); // positive control: the method was found and read
    expect(health).toContain('status');
    expect(collect).not.toMatch(FORBIDDEN);
    expect(health).not.toMatch(FORBIDDEN);
    // The control plane's own answer about store erasures: none of its keys is a health key.
    const status = iface(at('contract/http.ts'), 'StoreErasureFilesStatus');
    const keys = [...status.matchAll(/(\w+)\??:/g)].map((m) => m[1]!);
    expect(keys).toEqual(['held', 'since', 'runs', 'open_runs', 'open_since', 'open_set', 'left_count', 'left_code', 'done']);
    for (const key of keys) {
      expect(health, key).not.toMatch(new RegExp(`\\b${key}\\b`));
      expect(collect, key).not.toMatch(new RegExp(`\\b${key}\\b`));
    }
  });
});

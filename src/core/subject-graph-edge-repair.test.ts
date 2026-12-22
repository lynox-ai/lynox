import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { AgentMemoryDb } from './agent-memory-db.js';
import { EngineDb } from './engine-db.js';
import { RelationshipStore } from './relationship-store.js';
import { MemoryGraphStore } from './memory-graph-store.js';
import { SubjectGraphBackfill } from './subject-graph-backfill.js';
import { SubjectStore } from './subject-store.js';

/**
 * The edge-only repair: on a graph that lived on since its first backfill it gives
 * existing edges the origin and source of their legacy relation and writes nothing else. A legacy
 * entity without a subject here is reported and skipped, never created.
 */
const tmpDirs: string[] = [];
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-edgerepair-'));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
  tmpDirs.length = 0;
});

interface World { dir: string; engine: EngineDb; legacy: AgentMemoryDb; src: string; bobRelation: string; alice: string; acme: string }

/**
 * The legacy store knows Alice, Acme and Bob; the graph knows Alice and Acme only, with the edge
 * the first backfill wrote (description, no origin, no source) and the memory stub of its source.
 * Bob's relation has a source too, and Bob has no subject here.
 */
function world(): World {
  const dir = tmp();
  const engine = new EngineDb(join(dir, 'engine.db'), '');
  const legacy = new AgentMemoryDb(join(dir, 'mem.db'));
  const a = legacy.createEntity({ canonicalName: 'Alice', entityType: 'person', scopeType: 'global', scopeId: 'g' });
  const b = legacy.createEntity({ canonicalName: 'Acme', entityType: 'organization', scopeType: 'global', scopeId: 'g' });
  const c = legacy.createEntity({ canonicalName: 'Bob', entityType: 'person', scopeType: 'global', scopeId: 'g' });
  const src = legacy.createMemory({ text: 'Alice is the CTO of Acme', namespace: 'knowledge', scopeType: 'global', scopeId: 'g', embedding: [1, 0, 0] });
  legacy.createMention(src, a);
  legacy.createMention(src, b);
  legacy.createRelation(a, b, 'works_at', 'CTO', src);
  const bobSrc = legacy.createMemory({ text: 'Bob runs Acme', namespace: 'knowledge', scopeType: 'global', scopeId: 'g', embedding: [0, 1, 0] });
  legacy.createMention(bobSrc, c);
  legacy.createMention(bobSrc, b);
  legacy.createRelation(c, b, 'works_at', 'CEO', bobSrc);
  const bobRelation = (legacy.listAllRelations().find(r => r.description === 'CEO'))!.id;

  const subjects = new SubjectStore(engine);
  const alice = subjects.findOrCreate({ kind: 'person', name: 'Alice' });
  const acme = subjects.findOrCreate({ kind: 'organization', name: 'Acme' });
  if (alice.ambiguous || acme.ambiguous) throw new Error('fixture');
  const mem = new MemoryGraphStore(engine);
  mem.upsertStub({ id: src, text: 'Alice is the CTO of Acme', namespace: 'knowledge', scopeType: 'global', scopeId: 'g' });
  mem.upsertStub({ id: bobSrc, text: 'Bob runs Acme', namespace: 'knowledge', scopeType: 'global', scopeId: 'g' });
  mem.linkSubjects(src, [alice.id, acme.id]);
  mem.rebuildCooccurrences();
  new RelationshipStore(engine).createRelationship({ fromSubjectId: alice.id, toSubjectId: acme.id, kind: 'works_at', description: 'CTO' });
  return { dir, engine, legacy, src, bobRelation, alice: alice.id, acme: acme.id };
}

/** Every row of every table, as JSON, with the two columns the repair may set taken out. */
function snapshot(engine: EngineDb): Record<string, string[]> {
  const db = engine.getDb();
  const out: Record<string, string[]> = {};
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  for (const { name } of tables) {
    const rows = db.prepare(`SELECT * FROM "${name.replace(/"/g, '""')}"`).all() as Record<string, unknown>[];
    out[name] = rows.map(r => {
      const copy: Record<string, unknown> = { ...r };
      if (name === 'relationships') { delete copy['origin_memory_id']; delete copy['source_memory_id']; }
      return JSON.stringify(copy, (_k, v: unknown) => (Buffer.isBuffer(v) ? v.toString('base64') : v));
    }).sort();
  }
  return out;
}

function edges(engine: EngineDb): { description: string; origin_memory_id: string | null; source_memory_id: string | null }[] {
  return engine.getDb().prepare('SELECT description, origin_memory_id, source_memory_id FROM relationships ORDER BY description').all() as never;
}

describe('repairEdgeProvenance — the edge-only repair', () => {
  it('sets origin and source on the existing edge and changes nothing else in engine.db', () => {
    const w = world();
    const before = snapshot(w.engine);
    const counts = new SubjectGraphBackfill(w.engine, w.legacy).repairEdgeProvenance();

    expect(edges(w.engine)).toEqual([{ description: 'CTO', origin_memory_id: w.src, source_memory_id: w.src }]);
    // Subjects, links, memories, co-occurrences, aliases and every other edge column: as before.
    expect(snapshot(w.engine)).toEqual(before);
    expect(counts.originsSet).toBe(1);
    expect(counts.sourcesSet).toBe(1);
    w.legacy.close();
    w.engine.close();
  });

  it('creates no subject for a legacy entity the graph lacks: it reports the relation and goes on', () => {
    const w = world();
    const counts = new SubjectGraphBackfill(w.engine, w.legacy).repairEdgeProvenance();

    expect(new SubjectStore(w.engine).resolveForCreate({ kind: 'person', name: 'Bob' })).toEqual({ ambiguous: false, row: null });
    expect(w.engine.getDb().prepare('SELECT count(*) n FROM subjects').get()).toEqual({ n: 2 });
    expect(counts).toEqual({ relationsRead: 2, originsSet: 1, sourcesSet: 1, unresolved: 1, unresolvedRelationIds: [w.bobRelation] });
    w.legacy.close();
    w.engine.close();
  });

  it('the full run on the same stores does create the missing subject — the reason for this mode', () => {
    const w = world();
    new SubjectGraphBackfill(w.engine, w.legacy).run({ includeMemories: true });
    const bob = new SubjectStore(w.engine).resolveForCreate({ kind: 'person', name: 'Bob' });
    expect(bob.ambiguous === false && bob.row !== null).toBe(true);
    expect(w.engine.getDb().prepare('SELECT count(*) n FROM subjects').get()).toEqual({ n: 3 });
    w.legacy.close();
    w.engine.close();
  });

  it('leaves an edge that already has an origin, and an edge with another description, as they are', () => {
    const w = world();
    const db = w.engine.getDb();
    db.prepare("UPDATE relationships SET origin_memory_id = 'kept' WHERE description = 'CTO'").run();
    new RelationshipStore(w.engine).createRelationship({ fromSubjectId: w.acme, toSubjectId: w.alice, kind: 'employs', description: 'not in legacy' });
    const counts = new SubjectGraphBackfill(w.engine, w.legacy).repairEdgeProvenance();

    expect(edges(w.engine)).toEqual([
      { description: 'CTO', origin_memory_id: 'kept', source_memory_id: null },
      { description: 'not in legacy', origin_memory_id: null, source_memory_id: null },
    ]);
    expect(counts.originsSet).toBe(0);
    expect(counts.sourcesSet).toBe(0);
    w.legacy.close();
    w.engine.close();
  });

  it('sets the origin but no source when the source memory is not in engine.db', () => {
    const w = world();
    w.engine.getDb().pragma('foreign_keys = OFF');
    w.engine.getDb().prepare('DELETE FROM memory_subjects WHERE memory_id = ?').run(w.src);
    w.engine.getDb().prepare('DELETE FROM memories WHERE id = ?').run(w.src);
    w.engine.getDb().pragma('foreign_keys = ON');
    const counts = new SubjectGraphBackfill(w.engine, w.legacy).repairEdgeProvenance();

    expect(edges(w.engine)).toEqual([{ description: 'CTO', origin_memory_id: w.src, source_memory_id: null }]);
    expect(counts).toMatchObject({ originsSet: 1, sourcesSet: 0 });
    w.legacy.close();
    w.engine.close();
  });

  it('skips a relation whose end has an ambiguous name, and writes nothing for it', () => {
    const w = world();
    // The legacy entity is called "Al" now, and two subjects here carry "Al" as an alias: the
    // name binds to neither.
    const raw = new Database(join(w.dir, 'mem.db'));
    raw.prepare("UPDATE entities SET canonical_name = 'Al' WHERE canonical_name = 'Alice'").run();
    raw.close();
    const subjects = new SubjectStore(w.engine);
    subjects.createSubject({ kind: 'person', name: 'Al Meier', aliases: ['Al'] });
    subjects.createSubject({ kind: 'person', name: 'Al Huber', aliases: ['Al'] });
    expect(subjects.resolveForCreate({ kind: 'person', name: 'Al' }).ambiguous).toBe(true);
    const counts = new SubjectGraphBackfill(w.engine, w.legacy).repairEdgeProvenance();

    expect(edges(w.engine)).toEqual([{ description: 'CTO', origin_memory_id: null, source_memory_id: null }]);
    expect(counts.unresolved).toBe(2);
    w.legacy.close();
    w.engine.close();
  });

  it('counts a project without its engagement subject here as unresolved, and creates none', () => {
    const w = world();
    const acme = w.legacy.listAllEntities().find(e => e.canonical_name === 'Acme')!.id;
    const project = w.legacy.createEntity({ canonicalName: 'Relaunch', entityType: 'project', scopeType: 'global', scopeId: 'g' });
    const m = w.legacy.createMemory({ text: 'Acme runs the relaunch', namespace: 'knowledge', scopeType: 'global', scopeId: 'g', embedding: [0, 0, 1] });
    w.legacy.createRelation(acme, project, 'runs', 'lead', m);
    const before = w.engine.getDb().prepare('SELECT count(*) n FROM subjects').get();
    const counts = new SubjectGraphBackfill(w.engine, w.legacy).repairEdgeProvenance();

    expect(counts.unresolved).toBe(2);
    expect(w.engine.getDb().prepare('SELECT count(*) n FROM subjects').get()).toEqual(before);
    w.legacy.close();
    w.engine.close();
  });

  it('counts a relation whose two ends are one subject here as unresolved', () => {
    const w = world();
    const acme = w.legacy.listAllEntities().find(e => e.canonical_name === 'Acme')!.id;
    // "ACME" resolves to the same subject as "Acme": the relation would be a self-loop.
    const shout = w.legacy.createEntity({ canonicalName: 'ACME', entityType: 'organization', scopeType: 'global', scopeId: 'g' });
    const m = w.legacy.createMemory({ text: 'Acme is ACME', namespace: 'knowledge', scopeType: 'global', scopeId: 'g', embedding: [0, 0, 1] });
    w.legacy.createRelation(acme, shout, 'same_as', 'spelling', m);
    const counts = new SubjectGraphBackfill(w.engine, w.legacy).repairEdgeProvenance();

    expect(counts.unresolved).toBe(2);
    w.legacy.close();
    w.engine.close();
  });

  it('does not count a relation without a description: it can give no edge an origin', () => {
    const w = world();
    const [alice, acme] = ['Alice', 'Acme'].map(n => w.legacy.listAllEntities().find(e => e.canonical_name === n)!.id);
    const m = w.legacy.createMemory({ text: 'Alice and Acme', namespace: 'knowledge', scopeType: 'global', scopeId: 'g', embedding: [0, 0, 1] });
    w.legacy.createRelation(alice!, acme!, 'knows', '', m);
    const counts = new SubjectGraphBackfill(w.engine, w.legacy).repairEdgeProvenance();

    expect(counts.relationsRead).toBe(2);
    w.legacy.close();
    w.engine.close();
  });
});

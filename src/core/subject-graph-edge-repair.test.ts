import { describe, it, expect, afterEach } from 'vitest';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { AgentMemoryDb } from './agent-memory-db.js';
import { EngineDb } from './engine-db.js';
import { RelationshipStore } from './relationship-store.js';
import { MemoryGraphStore } from './memory-graph-store.js';
import { SubjectGraphBackfill, type EdgeProvenanceCounts } from './subject-graph-backfill.js';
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
    expect(counts).toEqual({
      relationsRead: 2, originsSet: 1, sourcesSet: 1, sourceMemoryAbsent: 0,
      endWithoutKind: 0, selfLoop: 0, endNotFound: 1, endNotFoundIds: [w.bobRelation],
    });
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
    expect(counts).toMatchObject({ originsSet: 1, sourcesSet: 0, sourceMemoryAbsent: 1 });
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
    expect(counts.endNotFound).toBe(2);
    w.legacy.close();
    w.engine.close();
  });

  it('counts a project without its engagement subject here as not found, and creates none', () => {
    const w = world();
    const acme = w.legacy.listAllEntities().find(e => e.canonical_name === 'Acme')!.id;
    const project = w.legacy.createEntity({ canonicalName: 'Relaunch', entityType: 'project', scopeType: 'global', scopeId: 'g' });
    const m = w.legacy.createMemory({ text: 'Acme runs the relaunch', namespace: 'knowledge', scopeType: 'global', scopeId: 'g', embedding: [0, 0, 1] });
    w.legacy.createRelation(acme, project, 'runs', 'lead', m);
    const before = w.engine.getDb().prepare('SELECT count(*) n FROM subjects').get();
    const counts = new SubjectGraphBackfill(w.engine, w.legacy).repairEdgeProvenance();

    expect(counts.endNotFound).toBe(2);
    expect(w.engine.getDb().prepare('SELECT count(*) n FROM subjects').get()).toEqual(before);
    w.legacy.close();
    w.engine.close();
  });

  it('counts a relation whose two ends are one subject here as a self-loop', () => {
    const w = world();
    const acme = w.legacy.listAllEntities().find(e => e.canonical_name === 'Acme')!.id;
    // "ACME" resolves to the same subject as "Acme": the relation would be a self-loop.
    const shout = w.legacy.createEntity({ canonicalName: 'ACME', entityType: 'organization', scopeType: 'global', scopeId: 'g' });
    const m = w.legacy.createMemory({ text: 'Acme is ACME', namespace: 'knowledge', scopeType: 'global', scopeId: 'g', embedding: [0, 0, 1] });
    w.legacy.createRelation(acme, shout, 'same_as', 'spelling', m);
    const counts = new SubjectGraphBackfill(w.engine, w.legacy).repairEdgeProvenance();

    expect(counts).toMatchObject({ selfLoop: 1, endNotFound: 1 });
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

interface EdgeRow { r: number; description: string; origin_memory_id: string | null; source_memory_id: string | null }

/**
 * Close the world, copy both stores, run the repair on one copy and the full backfill on the other.
 * Returns the repaired edges and the full run's edges by rowid (the full run adds edges of its own
 * at higher rowids; the ones there before keep theirs).
 */
function againstFullRun(w: World): { repaired: EdgeRow[]; full: Map<number, EdgeRow>; counts: EdgeProvenanceCounts } {
  w.legacy.close();
  w.engine.close();
  const copy = tmp();
  for (const f of ['engine.db', 'mem.db']) copyFileSync(join(w.dir, f), join(copy, f));
  const q = 'SELECT rowid AS r, description, origin_memory_id, source_memory_id FROM relationships ORDER BY rowid';
  const repairedEngine = new EngineDb(join(w.dir, 'engine.db'), '');
  const repairedLegacy = new AgentMemoryDb(join(w.dir, 'mem.db'));
  const counts = new SubjectGraphBackfill(repairedEngine, repairedLegacy).repairEdgeProvenance();
  const repaired = repairedEngine.getDb().prepare(q).all() as EdgeRow[];
  const fullEngine = new EngineDb(join(copy, 'engine.db'), '');
  const fullLegacy = new AgentMemoryDb(join(copy, 'mem.db'));
  new SubjectGraphBackfill(fullEngine, fullLegacy).run({ includeMemories: true });
  const full = new Map((fullEngine.getDb().prepare(q).all() as EdgeRow[]).map(x => [x.r, x]));
  for (const d of [repairedLegacy, fullLegacy]) d.close();
  for (const d of [repairedEngine, fullEngine]) d.close();
  return { repaired, full, counts };
}

/** Every edge the repair could touch carries what the full run gave it. */
function expectSameAsFullRun(repaired: EdgeRow[], full: Map<number, EdgeRow>): void {
  for (const e of repaired) expect(e).toEqual(full.get(e.r));
}

describe('repairEdgeProvenance — the full run\'s mapping, by running its pass 1 and rolling it back', () => {
  it('writes the origin and source the full run writes on the same stores, with several legacy rows on one triple', () => {
    const w = world();
    const [alice, acme] = ['Alice', 'Acme'].map(n => w.legacy.listAllEntities().find(e => e.canonical_name === n)!.id) as [string, string];
    const mem = new MemoryGraphStore(w.engine);
    // Two more rows on the triple Alice works_at Acme: one with the edge's description, one without.
    for (const [text, description] of [['Alice is CTO at Acme, again', 'CTO'], ['Alice sits on the board of Acme', 'board']] as const) {
      const m = w.legacy.createMemory({ text, namespace: 'knowledge', scopeType: 'global', scopeId: 'g', embedding: [0, 0, 1] });
      w.legacy.createRelation(alice, acme, 'works_at', description, m);
      mem.upsertStub({ id: m, text, namespace: 'knowledge', scopeType: 'global', scopeId: 'g' });
    }
    const { repaired, full } = againstFullRun(w);
    expect(repaired).toHaveLength(1);
    expectSameAsFullRun(repaired, full);
    expect(repaired[0]).not.toMatchObject({ origin_memory_id: null });
  });

  it('leaves no row of the rolled-back pass 1: the subjects and their aliases are as before', () => {
    const w = world();
    // A real legacy alias, so pass 1 folds "Ally" into Alice's subject; it also creates Bob.
    const raw = new Database(join(w.dir, 'mem.db'));
    raw.prepare(`UPDATE entities SET aliases = '["Alice","Ally"]' WHERE canonical_name = 'Alice'`).run();
    raw.close();
    w.legacy.close();
    w.engine.close();
    const copy = tmp();
    for (const f of ['engine.db', 'mem.db']) copyFileSync(join(w.dir, f), join(copy, f));
    const rows = 'SELECT id, name, aliases, updated_at FROM subjects ORDER BY id';

    // Control: the same pass 1, run for real on a copy, does write both.
    const fullEngine = new EngineDb(join(copy, 'engine.db'), '');
    const fullLegacy = new AgentMemoryDb(join(copy, 'mem.db'));
    new SubjectGraphBackfill(fullEngine, fullLegacy).run();
    const written = fullEngine.getDb().prepare(rows).all() as { id: string; aliases: string }[];
    expect(written).toHaveLength(3);
    expect(written.find(r => r.id === w.alice)!.aliases).toContain('Ally');
    fullLegacy.close();
    fullEngine.close();

    const engine = new EngineDb(join(w.dir, 'engine.db'), '');
    const legacy = new AgentMemoryDb(join(w.dir, 'mem.db'));
    const before = engine.getDb().prepare(rows).all();
    expect(before).toHaveLength(2);
    new SubjectGraphBackfill(engine, legacy).repairEdgeProvenance();
    expect(engine.getDb().prepare(rows).all()).toEqual(before);
    legacy.close();
    engine.close();
  });

  it('binds no name that another entity\'s legacy alias makes ambiguous in the full run', () => {
    const w = world();
    // "Al" is a legacy alias of Alice (X here), and a subject Yvonne (Y here) carries "Al" too. The
    // full run folds "Al" into X in pass 1, so the later entity named "Al" is ambiguous there.
    const subjects = new SubjectStore(w.engine);
    const yvonne = subjects.createSubject({ kind: 'person', name: 'Yvonne', aliases: ['Al'] });
    const raw = new Database(join(w.dir, 'mem.db'));
    raw.prepare(`UPDATE entities SET aliases = '["Alice","Al"]' WHERE canonical_name = 'Alice'`).run();
    raw.close();
    // Listed after every random id (pass 1 reads by id), so after Alice.
    const al = w.legacy.createEntity({ id: 'zzzz-al', canonicalName: 'Al', entityType: 'person', scopeType: 'global', scopeId: 'g' });
    const acme = w.legacy.listAllEntities().find(e => e.canonical_name === 'Acme')!.id;
    const m = w.legacy.createMemory({ text: 'Al founded Acme', namespace: 'knowledge', scopeType: 'global', scopeId: 'g', embedding: [0, 0, 1] });
    w.legacy.createRelation(al, acme, 'founded', 'founder', m);
    new RelationshipStore(w.engine).createRelationship({ fromSubjectId: yvonne, toSubjectId: w.acme, kind: 'founded', description: 'founder' });
    expect(subjects.resolveForCreate({ kind: 'person', name: 'Al' })).toMatchObject({ ambiguous: false, row: { id: yvonne } });

    const { repaired, full, counts } = againstFullRun(w);
    expectSameAsFullRun(repaired, full);
    expect(repaired.find(e => e.description === 'founder')).toMatchObject({ origin_memory_id: null, source_memory_id: null });
    expect(counts.endNotFound).toBe(2);
  });

  it('binds no name that is the legacy alias of an entity the full run creates a subject for', () => {
    const w = world();
    const subjects = new SubjectStore(w.engine);
    const yvonne = subjects.createSubject({ kind: 'person', name: 'Yvonne', aliases: ['Al'] });
    // Alicia has no subject here; the full run creates one carrying "Al" before it reaches "Al".
    w.legacy.createEntity({ id: '0000-alicia', canonicalName: 'Alicia', entityType: 'person', aliases: ['Alicia', 'Al'], scopeType: 'global', scopeId: 'g' });
    const al = w.legacy.createEntity({ id: 'zzzz-al', canonicalName: 'Al', entityType: 'person', scopeType: 'global', scopeId: 'g' });
    const acme = w.legacy.listAllEntities().find(e => e.canonical_name === 'Acme')!.id;
    const m = w.legacy.createMemory({ text: 'Al founded Acme', namespace: 'knowledge', scopeType: 'global', scopeId: 'g', embedding: [0, 0, 1] });
    w.legacy.createRelation(al, acme, 'founded', 'founder', m);
    new RelationshipStore(w.engine).createRelationship({ fromSubjectId: yvonne, toSubjectId: w.acme, kind: 'founded', description: 'founder' });

    const { repaired, full } = againstFullRun(w);
    expectSameAsFullRun(repaired, full);
    expect(repaired.find(e => e.description === 'founder')).toMatchObject({ origin_memory_id: null });
  });

  it('follows a chain of folded aliases as the full run does', () => {
    const w = world();
    const subjects = new SubjectStore(w.engine);
    // S "Meridian AG" carries "Meridian"; T "Tango" exists. In pass 1, W (Tango) folds "Meridian AG."
    // into T, Z ("Meridian AG.") then hits T by that alias and folds "Meridian" into T, so Y
    // ("Meridian") is ambiguous between S and T and binds nowhere. Read alone, Y would bind to S.
    const s = subjects.createSubject({ kind: 'organization', name: 'Meridian AG', aliases: ['Meridian AG', 'Meridian'] });
    subjects.createSubject({ kind: 'organization', name: 'Tango' });
    w.legacy.createEntity({ id: '0001-w', canonicalName: 'Tango', entityType: 'organization', aliases: ['Tango', 'Meridian AG.'], scopeType: 'global', scopeId: 'g' });
    w.legacy.createEntity({ id: '0002-z', canonicalName: 'Meridian AG.', entityType: 'organization', aliases: ['Meridian AG.', 'Meridian'], scopeType: 'global', scopeId: 'g' });
    const y = w.legacy.createEntity({ id: '0003-y', canonicalName: 'Meridian', entityType: 'organization', scopeType: 'global', scopeId: 'g' });
    const alice = w.legacy.listAllEntities().find(e => e.canonical_name === 'Alice')!.id;
    const m = w.legacy.createMemory({ text: 'Alice buys from Meridian', namespace: 'knowledge', scopeType: 'global', scopeId: 'g', embedding: [0, 0, 1] });
    w.legacy.createRelation(alice, y, 'buys_from', 'supplier', m);
    new RelationshipStore(w.engine).createRelationship({ fromSubjectId: w.alice, toSubjectId: s, kind: 'buys_from', description: 'supplier' });
    expect(subjects.resolveForCreate({ kind: 'organization', name: 'Meridian' })).toMatchObject({ ambiguous: false, row: { id: s } });

    const { repaired, full } = againstFullRun(w);
    expectSameAsFullRun(repaired, full);
    expect(repaired.find(e => e.description === 'supplier')).toMatchObject({ origin_memory_id: null });
  });

  it('repairs the edges of two projects with the same name, each by its own engagement subject', () => {
    const w = world();
    const acme = w.legacy.listAllEntities().find(e => e.canonical_name === 'Acme')!.id;
    const subjects = new SubjectStore(w.engine);
    const rels = new RelationshipStore(w.engine);
    const mem = new MemoryGraphStore(w.engine);
    const origins: string[] = [];
    for (const lead of ['lead A', 'lead B']) {
      const p = w.legacy.createEntity({ canonicalName: 'Relaunch', entityType: 'project', scopeType: 'global', scopeId: 'g' });
      const text = `Acme runs the relaunch, ${lead}`;
      const m = w.legacy.createMemory({ text, namespace: 'knowledge', scopeType: 'global', scopeId: 'g', embedding: [0, 0, 1] });
      // Both stores hold the memory, as on an instance after its first backfill.
      mem.upsertStub({ id: m, text, namespace: 'knowledge', scopeType: 'global', scopeId: 'g' });
      w.legacy.createRelation(acme, p, 'runs', lead, m);
      const eng = subjects.createSubject({ id: `s2eng-${p}`, kind: 'engagement', name: 'Relaunch' });
      rels.createRelationship({ fromSubjectId: w.acme, toSubjectId: eng, kind: 'runs', description: lead });
      origins.push(m);
    }
    const { repaired, full } = againstFullRun(w);
    expectSameAsFullRun(repaired, full);
    expect(repaired.filter(e => e.description.startsWith('lead')).map(e => [e.origin_memory_id, e.source_memory_id])).toEqual(origins.map(o => [o, o]));
  });

  it('repairs an edge to a project whose engagement subject exists', () => {
    const w = world();
    const acme = w.legacy.listAllEntities().find(e => e.canonical_name === 'Acme')!.id;
    const project = w.legacy.createEntity({ canonicalName: 'Relaunch', entityType: 'project', scopeType: 'global', scopeId: 'g' });
    const m = w.legacy.createMemory({ text: 'Acme runs the relaunch', namespace: 'knowledge', scopeType: 'global', scopeId: 'g', embedding: [0, 0, 1] });
    w.legacy.createRelation(acme, project, 'runs', 'lead', m);
    const eng = new SubjectStore(w.engine).createSubject({ id: `s2eng-${project}`, kind: 'engagement', name: 'Relaunch' });
    new RelationshipStore(w.engine).createRelationship({ fromSubjectId: w.acme, toSubjectId: eng, kind: 'runs', description: 'lead' });
    new SubjectGraphBackfill(w.engine, w.legacy).repairEdgeProvenance();

    expect(edges(w.engine).find(e => e.description === 'lead')).toEqual({ description: 'lead', origin_memory_id: m, source_memory_id: null });
    w.legacy.close();
    w.engine.close();
  });

  it('counts an end of a type the graph does not hold apart from a missing subject', () => {
    const w = world();
    const alice = w.legacy.listAllEntities().find(e => e.canonical_name === 'Alice')!.id;
    const topic = w.legacy.createEntity({ canonicalName: 'Pricing', entityType: 'concept', scopeType: 'global', scopeId: 'g' });
    const m = w.legacy.createMemory({ text: 'Alice owns pricing', namespace: 'knowledge', scopeType: 'global', scopeId: 'g', embedding: [0, 0, 1] });
    w.legacy.createRelation(alice, topic, 'owns', 'pricing', m);
    const counts = new SubjectGraphBackfill(w.engine, w.legacy).repairEdgeProvenance();

    expect(counts).toMatchObject({ endWithoutKind: 1, endNotFound: 1 });
    w.legacy.close();
    w.engine.close();
  });

  it('lists at most 20 relation ids with an end not found, and counts all of them', () => {
    const w = world();
    const acme = w.legacy.listAllEntities().find(e => e.canonical_name === 'Acme')!.id;
    for (let i = 0; i < 21; i++) {
      const p = w.legacy.createEntity({ canonicalName: `Person ${i}`, entityType: 'person', scopeType: 'global', scopeId: 'g' });
      const m = w.legacy.createMemory({ text: `Person ${i} works at Acme`, namespace: 'knowledge', scopeType: 'global', scopeId: 'g', embedding: [0, 0, 1] });
      w.legacy.createRelation(p, acme, 'works_at', `role ${i}`, m);
    }
    const counts = new SubjectGraphBackfill(w.engine, w.legacy).repairEdgeProvenance();

    expect(counts.endNotFound).toBe(22);
    expect(counts.endNotFoundIds).toHaveLength(20);
    w.legacy.close();
    w.engine.close();
  });
});

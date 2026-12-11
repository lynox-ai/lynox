import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import BetterSqlite3 from 'better-sqlite3';
import type Database from 'better-sqlite3';
import { KnowledgeLayer } from './knowledge-layer.js';
import { LocalProvider } from './embedding.js';
import { EngineDb, UndecryptableTextError } from './engine-db.js';
import { MemoryGraphStore } from './memory-graph-store.js';
import { SelfSubjectErasureError, SubjectStore } from './subject-store.js';
import { KnowledgeStore } from './knowledge-store.js';
import { MandateEnds } from './mandate-ends.js';
import { DATA_DIR_INVENTORY } from './data-dir-inventory.js';
import {
  PERSON_ERASURE_NOT_COVERED, PERSON_ERASURE_REACH, erasePerson, personErasureSetAsideCopies, personMatcher, previewPersonErasure,
  type PersonErasureDeps, type PersonErasurePreview, type PersonErasureResult,
} from './person-erasure.js';

/**
 * Erasing one person, on real stores: engine.db (durable entries, subjects, memory stubs) and
 * the legacy agent-memory.db. Every name here is invented.
 */
describe('person erasure', () => {
  const provider = new LocalProvider();
  const dirs: string[] = [];
  const engines: EngineDb[] = [];
  const layers: KnowledgeLayer[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const l of layers) await l.close().catch(() => {});
    for (const e of engines) { try { e.close(); } catch { /* already closed */ } }
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    layers.length = 0; engines.length = 0; dirs.length = 0;
  });

  async function setup(): Promise<{ deps: PersonErasureDeps; engine: EngineDb; layer: KnowledgeLayer; subjects: SubjectStore; knowledge: KnowledgeStore; stubs: MemoryGraphStore; raw: Database.Database }> {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-person-erasure-'));
    dirs.push(dir);
    const engine = new EngineDb(join(dir, 'engine.db'), 'vault-key-person-erasure');
    engines.push(engine);
    const layer = new KnowledgeLayer(join(dir, 'mem.db'), provider, undefined, undefined, engine, true, true);
    layers.push(layer);
    await layer.init();
    const subjects = new SubjectStore(engine);
    const knowledge = new KnowledgeStore(engine, subjects, null);
    const deps: PersonErasureDeps = { engineDb: engine, subjects, knowledge, layer, mask: t => t, isLive: () => false, grants: new MandateEnds(engine.getDb()) };
    return { deps, engine, layer, subjects, knowledge, stubs: new MemoryGraphStore(engine), raw: engine.getDb() };
  }

  /** A memory in both stores, linked to `subjectId` through the junction when one is given. */
  function memory(f: Awaited<ReturnType<typeof setup>>, text: string, subjectId?: string): string {
    const id = f.layer.getDb().createMemory({ text, namespace: 'knowledge', scopeType: 'global', scopeId: '', embedding: [0.1, 0.2, 0.3] });
    f.stubs.upsertStub({ id, text, namespace: 'knowledge', scopeType: 'global', scopeId: '' });
    if (subjectId !== undefined) f.stubs.linkSubjects(id, [subjectId]);
    return id;
  }

  /** Anna, with a bound entry, a bound memory and an email; Bob's entry and memory mention her. */
  async function seed(): Promise<Awaited<ReturnType<typeof setup>> & {
    anna: string; bob: string; annaEntry: string; annaMemory: string; mentionEntry: string; mentionMemory: string; unrelated: string;
  }> {
    const f = await setup();
    const anna = f.subjects.createSubject({ kind: 'person', name: 'Anna Wiesental', aliases: ['Anna Wiesental', 'Anni'] });
    f.subjects.setPersonDetail(anna, { email: 'anna@wiesental.invalid', phone: '+41 00 000 00 00' });
    const bob = f.subjects.createSubject({ kind: 'person', name: 'Bob Talgrund' });
    const annaEntry = f.knowledge.write({ text: 'Prefers calls before ten', subjectName: 'Anna Wiesental', subjectKind: 'person', sourceChannel: 'user', sourceUntrusted: false }).id;
    const mentionEntry = f.knowledge.write({ text: 'Works with Anna Wiesental on the tender', subjectName: 'Bob Talgrund', subjectKind: 'person', sourceChannel: 'user', sourceUntrusted: false }).id;
    const unrelated = f.knowledge.write({ text: 'Invoices go out on the first', subjectName: 'Bob Talgrund', subjectKind: 'person', sourceChannel: 'user', sourceUntrusted: false }).id;
    const annaMemory = memory(f, 'Anna asked for the revised offer', anna);
    const mentionMemory = memory(f, 'Bob forwarded the mail from anna@wiesental.invalid', bob);
    return { ...f, anna, bob, annaEntry, annaMemory, mentionEntry, mentionMemory, unrelated };
  }

  function preview(f: { deps: PersonErasureDeps }, id: string): PersonErasurePreview {
    const p = previewPersonErasure(f.deps, id);
    if ('refused' in p) throw new Error(`refused: ${p.refused}`);
    return p;
  }

  function erased(r: ReturnType<typeof erasePerson>): PersonErasureResult {
    if ('refused' in r) throw new Error(`refused: ${r.refused}`);
    return r;
  }

  /** Rows written in the same second come back in id order, so compare as a set. */
  const pairs = (rows: ReadonlyArray<{ id: string; matchedBy: string }>): string[] => rows.map(r => `${r.id}:${r.matchedBy}`).sort();

  const entryExists = (f: { raw: Database.Database }, id: string): boolean =>
    f.raw.prepare('SELECT 1 FROM knowledge_entries WHERE id = ?').get(id) !== undefined;
  const subjectExists = (f: { raw: Database.Database }, id: string): boolean =>
    f.raw.prepare('SELECT 1 FROM subjects WHERE id = ?').get(id) !== undefined;

  it('previews what is bound to the person and, apart, what only names them', async () => {
    const f = await seed();
    const p = preview(f, f.anna);
    expect(p.subject).toEqual({ id: f.anna, name: 'Anna Wiesental', aliases: ['Anni'] });
    expect(pairs(p.entries)).toEqual(pairs([{ id: f.annaEntry, matchedBy: 'subject' }, { id: f.mentionEntry, matchedBy: 'mention' }]));
    expect(pairs(p.memories)).toEqual(pairs([{ id: f.annaMemory, matchedBy: 'subject' }, { id: f.mentionMemory, matchedBy: 'mention' }]));
    expect(p.entries.find(e => e.id === f.annaEntry)?.text).toBe('Prefers calls before ten');
    expect(p.notCovered).toEqual(PERSON_ERASURE_NOT_COVERED);
  });

  it('keeps every text out of the plan: it is derived from ids alone', async () => {
    const f = await seed();
    const before = preview(f, f.anna).plan;
    f.raw.prepare('UPDATE knowledge_entries SET text = ? WHERE id = ?').run(f.engine.enc('Prefers calls after four'), f.annaEntry);
    expect(preview(f, f.anna).plan).toBe(before);
  });

  it('erases what is bound to the person from both stores, and the person', async () => {
    const f = await seed();
    const p = preview(f, f.anna);
    const r = erased(erasePerson(f.deps, { subjectId: f.anna, plan: p.plan, entryIds: [], memoryIds: [] }));
    expect(r.erased).toBe(true);
    expect(r.done).toEqual(['durable_knowledge', 'memories_legacy', 'memories_engine', 'plan_marks', 'subject']);
    expect(r.counts).toEqual({ entries: 1, memories: 1, legacyEntities: 0, subjects: 1, plans: 0 });
    expect(entryExists(f, f.annaEntry)).toBe(false);
    expect(f.layer.getDb().getMemory(f.annaMemory)).toBeNull();
    expect(f.stubs.getStub(f.annaMemory)).toBeNull();
    expect(subjectExists(f, f.anna)).toBe(false);
    expect(f.subjects.getPersonDetail(f.anna)).toBeNull();
  });

  it('gives the plans that name the person, as someone with access, a pseudonym, counts them, and binds the plan to them', async () => {
    const f = await seed();
    const db = f.engine.getDb();
    const without = preview(f, f.anna).plan;
    db.prepare("INSERT INTO triggers (id, title, created_by, created_mandate_id) VALUES ('t1', 'T', ?, 'g1')").run('mandate:Anna@Wiesental.invalid');
    db.prepare("INSERT INTO workflows (id, name, definition_json, mandate_editor, mandate_editor_id) VALUES ('w1', 'W', '{}', ?, 'g1')").run('mandate:anna@wiesental.invalid');
    db.prepare("INSERT INTO triggers (id, title, created_by, created_mandate_id) VALUES ('t2', 'T', 'mandate:other@wiesental.invalid', 'g2')").run();
    const p = preview(f, f.anna);
    expect(p.plans).toBe(2);
    expect(p.plan).not.toBe(without);
    const r = erased(erasePerson(f.deps, { subjectId: f.anna, plan: p.plan, entryIds: [], memoryIds: [] }));
    expect(r.counts.plans).toBe(2);
    expect((db.prepare("SELECT created_by FROM triggers WHERE id = 't1'").get() as { created_by: string }).created_by).toBe('mandate:~g1');
    expect((db.prepare("SELECT mandate_editor FROM workflows WHERE id = 'w1'").get() as { mandate_editor: string }).mandate_editor).toBe('mandate:~g1');
    expect(JSON.stringify(db.prepare('SELECT * FROM triggers').all()) + JSON.stringify(db.prepare('SELECT * FROM workflows').all())).not.toMatch(/anna@/i);
    expect((db.prepare("SELECT created_by FROM triggers WHERE id = 't2'").get() as { created_by: string }).created_by).toBe('mandate:other@wiesental.invalid');
  });

  it('refuses, preview and erase, while the person\'s access is live, and rewrites nothing', async () => {
    const f = await seed();
    const db = f.engine.getDb();
    db.prepare("INSERT INTO triggers (id, title, created_by, created_mandate_id) VALUES ('t1', 'T', 'mandate:anna@wiesental.invalid', 'g1')").run();
    const live = { ...f.deps, isLive: (id: string) => id === 'g1' };
    expect(previewPersonErasure(live, f.anna)).toEqual({ refused: 'access_live' });
    const plan = preview(f, f.anna).plan;
    expect(erasePerson(live, { subjectId: f.anna, plan, entryIds: [], memoryIds: [] })).toEqual({ refused: 'access_live' });
    expect((db.prepare("SELECT created_by FROM triggers WHERE id = 't1'").get() as { created_by: string }).created_by).toBe('mandate:anna@wiesental.invalid');
    expect(subjectExists(f, f.anna)).toBe(true);
  });

  it('refuses while the access of the person who wrote a plan\'s text is live, though another person\'s edit took every other mark of the plan', async () => {
    const f = await seed();
    const db = f.engine.getDb();
    // Anna wrote the text; the owner set the plan up, and another person with access changed it last.
    db.prepare("INSERT INTO triggers (id, title, created_by, mandate_editor, mandate_editor_id, text_by, text_by_mandate_id) VALUES ('t1', 'T', 'owner', 'mandate:other@wiesental.invalid', 'g9', 'mandate:anna@wiesental.invalid', 'g1')").run();
    const live = { ...f.deps, isLive: (id: string) => id === 'g1' };
    expect(previewPersonErasure(live, f.anna)).toEqual({ refused: 'access_live' });
    const plan = preview(f, f.anna).plan;
    expect(erasePerson(live, { subjectId: f.anna, plan, entryIds: [], memoryIds: [] })).toEqual({ refused: 'access_live' });
    expect((db.prepare("SELECT text_by FROM triggers WHERE id = 't1'").get() as { text_by: string }).text_by).toBe('mandate:anna@wiesental.invalid');
    // Positive control: with the other person's grant live instead, Anna's erasure is not refused.
    const otherLive = { ...f.deps, isLive: (id: string) => id === 'g9' };
    expect('refused' in previewPersonErasure(otherLive, f.anna)).toBe(false);
  });

  /** The fixture's deps over a store of ends that also answers liveness, and whose revokes are heard. */
  function withEnds(f: Awaited<ReturnType<typeof seed>>): { deps: PersonErasureDeps; ends: MandateEnds; heard: string[] } {
    const ends = new MandateEnds(f.engine.getDb());
    const heard: string[] = [];
    ends.onRevoke((id) => heard.push(id));
    return { deps: { ...f.deps, isLive: (id: string) => ends.isLive(id), grants: ends }, ends, heard };
  }

  it('ends the person\'s grant beside the marks, says so in the preview, is heard once it committed, and a later login does not open it again', async () => {
    const f = await seed();
    const { deps, ends, heard } = withEnds(f);
    f.engine.getDb().prepare("INSERT INTO triggers (id, title, created_by, created_mandate_id) VALUES ('t1', 'T', 'mandate:anna@wiesental.invalid', 'g1')").run();
    // No login recorded an end for g1: not live, so the erasure is not refused.
    expect(ends.endRow('g1')).toBeUndefined();
    const p = previewPersonErasure(deps, f.anna);
    if ('refused' in p) throw new Error(p.refused);
    expect(p.accessEnds).toBe(1);
    erased(erasePerson(deps, { subjectId: f.anna, plan: p.plan, entryIds: [], memoryIds: [] }));
    expect(ends.endRow('g1')?.revoked_at).not.toBeNull();
    expect(heard).toEqual(['g1']);
    const nowS = Math.floor(Date.now() / 1000);
    ends.record({ kind: 'mandate', email: 'anna@wiesental.invalid', mandateId: 'g1', mandateExp: nowS + 3600 }, nowS);
    expect(ends.isLive('g1')).toBe(false);
  });

  it('over the real store of ends: a live grant refuses preview and erase; beside an expired, a revoked and an unrecorded grant the marks are erased, the preview counts two grants to end, and only the expired and unrecorded are ended', async () => {
    const nowS = Math.floor(Date.now() / 1000);
    const mark = (db: ReturnType<Awaited<ReturnType<typeof seed>>['engine']['getDb']>, id: string, grant: string): void => {
      db.prepare("INSERT INTO triggers (id, title, created_by, created_mandate_id) VALUES (?, 'T', 'mandate:anna@wiesental.invalid', ?)").run(id, grant);
    };
    const marks = (db: ReturnType<Awaited<ReturnType<typeof seed>>['engine']['getDb']>): string[] =>
      (db.prepare('SELECT created_by FROM triggers ORDER BY id').all() as Array<{ created_by: string }>).map((x) => x.created_by);

    // Live: a login recorded an end that has not passed.
    const a = await seed();
    const live = withEnds(a);
    const aDb = a.engine.getDb();
    mark(aDb, 't1', 'g1');
    live.ends.record({ kind: 'mandate', email: 'anna@wiesental.invalid', mandateId: 'g1', mandateExp: nowS + 3600 }, nowS);
    expect(live.ends.isLive('g1')).toBe(true);
    expect(previewPersonErasure(live.deps, a.anna)).toEqual({ refused: 'access_live' });
    const aPlan = preview(a, a.anna).plan;
    expect(erasePerson(live.deps, { subjectId: a.anna, plan: aPlan, entryIds: [], memoryIds: [] })).toEqual({ refused: 'access_live' });
    expect(marks(aDb)).toEqual(['mandate:anna@wiesental.invalid']);
    expect(live.ends.endRow('g1')?.revoked_at).toBeNull();
    expect(live.heard).toEqual([]);

    // Unrecorded (g1), expired (g2), revoked (g3): none is live, so the erasure goes through.
    const b = await seed();
    const { deps, ends, heard } = withEnds(b);
    const bDb = b.engine.getDb();
    mark(bDb, 't1', 'g1');
    mark(bDb, 't2', 'g2');
    mark(bDb, 't3', 'g3');
    ends.record({ kind: 'mandate', email: 'anna@wiesental.invalid', mandateId: 'g2', mandateExp: nowS - 60 }, nowS - 3600);
    // g3's recorded end has not passed: only the revoke ends it.
    ends.record({ kind: 'mandate', email: 'anna@wiesental.invalid', mandateId: 'g3', mandateExp: nowS + 3600 }, nowS);
    ends.revoke('g3', nowS - 120);
    heard.length = 0;
    expect(ends.endRow('g3')?.ends_at).toBe(nowS + 3600);
    expect([ends.endRow('g1'), ends.isLive('g2'), ends.isLive('g3')]).toEqual([undefined, false, false]);
    const p = previewPersonErasure(deps, b.anna);
    if ('refused' in p) throw new Error(p.refused);
    expect(p.accessEnds).toBe(2);
    erased(erasePerson(deps, { subjectId: b.anna, plan: p.plan, entryIds: [], memoryIds: [] }));
    expect(marks(bDb).some((m) => /anna@/i.test(m))).toBe(false);
    expect(ends.endRow('g1')?.revoked_at).not.toBeNull();
    expect(ends.endRow('g2')?.revoked_at).not.toBeNull();
    expect(ends.endRow('g3')?.revoked_at).toBe(nowS - 120);
    expect(heard).toEqual(['g1', 'g2']);
  });

  it('a rewrite of the marks that fails takes the ended grant back with it, and no one hears of a revoke', async () => {
    const f = await seed();
    const { deps, ends, heard } = withEnds(f);
    const db = f.engine.getDb();
    db.prepare("INSERT INTO triggers (id, title, created_by, created_mandate_id) VALUES ('t1', 'T', 'mandate:anna@wiesental.invalid', 'g1')").run();
    const plan = preview({ deps }, f.anna).plan;
    db.exec("CREATE TRIGGER fail_mark BEFORE UPDATE OF created_by ON triggers BEGIN SELECT RAISE(ABORT, 'mark write failed'); END");
    const r = erasePerson(deps, { subjectId: f.anna, plan, entryIds: [], memoryIds: [] });
    if ('refused' in r) throw new Error(r.refused);
    expect(r.failed).toBe('plan_marks');
    expect(ends.endRow('g1')).toBeUndefined();
    expect(heard).toEqual([]);
    expect((db.prepare("SELECT created_by FROM triggers WHERE id = 't1'").get() as { created_by: string }).created_by).toBe('mandate:anna@wiesental.invalid');
  });

  it('a grant that fails to end takes the rewritten marks back with it', async () => {
    const f = await seed();
    const { deps, ends } = withEnds(f);
    const db = f.engine.getDb();
    db.prepare("INSERT INTO triggers (id, title, created_by, created_mandate_id) VALUES ('t1', 'T', 'mandate:anna@wiesental.invalid', 'g1')").run();
    db.prepare("INSERT INTO triggers (id, title, created_by, created_mandate_id) VALUES ('t2', 'T', 'mandate:anna@wiesental.invalid', 'g2')").run();
    const plan = preview({ deps }, f.anna).plan;
    const failing = { ...deps, grants: { revokeInTransaction: (id: string): boolean => { if (id === 'g2') throw new Error('end write failed'); return ends.revokeInTransaction(id); }, announceRevoked: (id: string): void => ends.announceRevoked(id), endRow: (id: string) => ends.endRow(id) } };
    const r = erasePerson(failing, { subjectId: f.anna, plan, entryIds: [], memoryIds: [] });
    if ('refused' in r) throw new Error(r.refused);
    expect(r.failed).toBe('plan_marks');
    expect(ends.endRow('g1')).toBeUndefined();
    expect((db.prepare('SELECT created_by FROM triggers ORDER BY id').all() as Array<{ created_by: string }>).map((x) => x.created_by)).toEqual(['mandate:anna@wiesental.invalid', 'mandate:anna@wiesental.invalid']);
  });

  it('refuses, preview and erase, when a grant stands beside the marks and no store of ends can end it', async () => {
    const f = await seed();
    const db = f.engine.getDb();
    db.prepare("INSERT INTO triggers (id, title, created_by, created_mandate_id) VALUES ('t1', 'T', 'mandate:anna@wiesental.invalid', 'g1')").run();
    const plan = preview(f, f.anna).plan;
    expect(previewPersonErasure({ ...f.deps, grants: null }, f.anna)).toEqual({ refused: 'access_live' });
    expect(erasePerson({ ...f.deps, grants: null }, { subjectId: f.anna, plan, entryIds: [], memoryIds: [] })).toEqual({ refused: 'access_live' });
    expect((db.prepare("SELECT created_by FROM triggers WHERE id = 't1'").get() as { created_by: string }).created_by).toBe('mandate:anna@wiesental.invalid');
  });

  it('counts only the grants the erasure ends, not one revoked already, and a grant added beside the same plan changes the plan', async () => {
    const f = await seed();
    const { deps, ends } = withEnds(f);
    const db = f.engine.getDb();
    db.prepare("INSERT INTO triggers (id, title, created_by, created_mandate_id) VALUES ('t1', 'T', 'mandate:anna@wiesental.invalid', 'g1')").run();
    const one = preview({ deps }, f.anna);
    expect(one.accessEnds).toBe(1);
    db.prepare("UPDATE triggers SET mandate_editor = 'mandate:anna@wiesental.invalid', mandate_editor_id = 'g2' WHERE id = 't1'").run();
    const two = preview({ deps }, f.anna);
    expect([two.plans, two.accessEnds]).toEqual([1, 2]);
    expect(two.plan).not.toBe(one.plan);
    ends.revoke('g2');
    expect(preview({ deps }, f.anna).accessEnds).toBe(1);
  });

  it('leaves a name match the owner did not select', async () => {
    const f = await seed();
    const p = preview(f, f.anna);
    const r = erased(erasePerson(f.deps, { subjectId: f.anna, plan: p.plan, entryIds: [], memoryIds: [] }));
    expect(entryExists(f, f.mentionEntry)).toBe(true);
    expect(f.layer.getDb().getMemory(f.mentionMemory)).not.toBeNull();
    expect(f.stubs.getStub(f.mentionMemory)).not.toBeNull();
    expect(r.left).toEqual({ entries: 1, memories: 1, legacyEntities: 0, blocks: [] });
    expect(entryExists(f, f.unrelated)).toBe(true);
    expect(subjectExists(f, f.bob)).toBe(true);
  });

  it('erases a name match the owner selected', async () => {
    const f = await seed();
    const p = preview(f, f.anna);
    const r = erased(erasePerson(f.deps, { subjectId: f.anna, plan: p.plan, entryIds: [f.mentionEntry], memoryIds: [f.mentionMemory] }));
    expect(r.erased).toBe(true);
    expect(entryExists(f, f.mentionEntry)).toBe(false);
    expect(f.layer.getDb().getMemory(f.mentionMemory)).toBeNull();
    expect(f.stubs.getStub(f.mentionMemory)).toBeNull();
    expect(r.left).toEqual({ entries: 0, memories: 0, legacyEntities: 0, blocks: [] });
    expect(entryExists(f, f.unrelated)).toBe(true);
  });

  it('refuses an id outside what the preview found, and erases nothing', async () => {
    const f = await seed();
    const p = preview(f, f.anna);
    const r = erasePerson(f.deps, { subjectId: f.anna, plan: p.plan, entryIds: [f.unrelated], memoryIds: [] });
    expect(r).toEqual({ refused: 'unknown_ids', ids: [f.unrelated] });
    const m = erasePerson(f.deps, { subjectId: f.anna, plan: p.plan, entryIds: [], memoryIds: ['no-such-memory'] });
    expect(m).toEqual({ refused: 'unknown_ids', ids: ['no-such-memory'] });
    expect(entryExists(f, f.unrelated)).toBe(true);
    expect(entryExists(f, f.annaEntry)).toBe(true);
    expect(subjectExists(f, f.anna)).toBe(true);
  });

  it('refuses when the set changed after the preview, and erases nothing', async () => {
    const f = await seed();
    const p = preview(f, f.anna);
    const late = f.knowledge.write({ text: 'Moved to the Bern office', subjectName: 'Anna Wiesental', subjectKind: 'person', sourceChannel: 'user', sourceUntrusted: false }).id;
    expect(erasePerson(f.deps, { subjectId: f.anna, plan: p.plan, entryIds: [], memoryIds: [] })).toEqual({ refused: 'plan_changed' });
    expect(entryExists(f, late)).toBe(true);
    expect(entryExists(f, f.annaEntry)).toBe(true);
    expect(subjectExists(f, f.anna)).toBe(true);
  });

  it('refuses the owner\'s own subject, a non-person and an unknown id', async () => {
    const f = await setup();
    const self = f.subjects.createSubject({ kind: 'person', name: 'Owner Selbst', isSelf: true });
    const org = f.subjects.createSubject({ kind: 'organization', name: 'Wiesental Holz' });
    expect(previewPersonErasure(f.deps, self)).toEqual({ refused: 'is_self' });
    expect(previewPersonErasure(f.deps, org)).toEqual({ refused: 'not_a_person' });
    expect(previewPersonErasure(f.deps, 'no-such-subject')).toEqual({ refused: 'not_found' });
    expect(erasePerson(f.deps, { subjectId: self, plan: 'x', entryIds: [], memoryIds: [] })).toEqual({ refused: 'is_self' });
    expect(subjectExists(f, self)).toBe(true);
  });

  it('follows a merge: a request on the merged-away id erases the canonical and its shell', async () => {
    const f = await setup();
    const canon = f.subjects.createSubject({ kind: 'person', name: 'Clara Bergli' });
    const dup = f.subjects.createSubject({ kind: 'person', name: 'C. Bergli' });
    const onDup = f.knowledge.write({ text: 'Signs the contracts', subjectName: 'C. Bergli', subjectKind: 'person', sourceChannel: 'user', sourceUntrusted: false }).id;
    const merged = f.subjects.mergeSubjects(dup, canon);
    expect(merged.ok).toBe(true);
    const p = preview(f, dup);
    expect(p.subject.id).toBe(canon);
    expect(p.subject.aliases).toContain('C. Bergli');
    expect(p.entries.map(e => [e.id, e.matchedBy])).toEqual([[onDup, 'subject']]);
    erased(erasePerson(f.deps, { subjectId: dup, plan: p.plan, entryIds: [], memoryIds: [] }));
    expect(subjectExists(f, canon)).toBe(false);
    expect(subjectExists(f, dup)).toBe(false);
    expect(entryExists(f, onDup)).toBe(false);
  });

  it('searches a form a merged shell still carries when the canonical lost it', async () => {
    // A rollback of an older merge into the same canonical can leave this state.
    const f = await setup();
    const canon = f.subjects.createSubject({ kind: 'person', name: 'Clara Bergli' });
    const dup = f.subjects.createSubject({ kind: 'person', name: 'C. Bergli', aliases: ['C. Bergli', 'Clärli'] });
    expect(f.subjects.mergeSubjects(dup, canon).ok).toBe(true);
    f.raw.prepare('UPDATE subjects SET aliases = ? WHERE id = ?').run(JSON.stringify(['Clara Bergli']), canon);
    const named = f.knowledge.write({ text: 'Clärli approves the samples', subjectName: 'Bob Talgrund', subjectKind: 'person', sourceChannel: 'user', sourceUntrusted: false }).id;
    const p = preview(f, canon);
    expect(p.subject.aliases).toEqual(expect.arrayContaining(['C. Bergli', 'Clärli']));
    expect(p.entries.find(e => e.id === named)?.matchedBy).toBe('mention');
  });

  it('shows an unresolved hint as a name match, not as bound', async () => {
    const f = await seed();
    const hinted = f.raw.prepare('SELECT id FROM knowledge_entries WHERE id = ?').get(f.unrelated) as { id: string };
    f.raw.prepare('UPDATE knowledge_entries SET subject_id = NULL, subject_hint = ? WHERE id = ?').run('anni', hinted.id);
    const p = preview(f, f.anna);
    expect(p.entries.find(e => e.id === hinted.id)?.matchedBy).toBe('hint');
    erased(erasePerson(f.deps, { subjectId: f.anna, plan: p.plan, entryIds: [], memoryIds: [] }));
    expect(entryExists(f, hinted.id)).toBe(true);
  });

  it('names an always-loaded block that mentions the person, without editing it', async () => {
    const f = await seed();
    f.knowledge.setBlockContent('playbook', 'Copy Anni on every offer.');
    const p = preview(f, f.anna);
    expect(p.blocksMentioning).toEqual(['playbook']);
    const r = erased(erasePerson(f.deps, { subjectId: f.anna, plan: p.plan, entryIds: [], memoryIds: [] }));
    expect(r.left.blocks).toEqual(['playbook']);
    expect(f.knowledge.getBlock('playbook')?.content).toBe('Copy Anni on every offer.');
  });

  it('throws instead of answering "nothing found" when a stored text cannot be decrypted', async () => {
    const f = await seed();
    const foreign = new EngineDb(join(dirs[0]!, 'foreign.db'), 'another-vault-key');
    engines.push(foreign);
    f.raw.prepare('UPDATE knowledge_entries SET text = ? WHERE id = ?').run(foreign.enc('Works with Anna Wiesental'), f.unrelated);
    expect(() => previewPersonErasure(f.deps, f.anna)).toThrow(UndecryptableTextError);
    expect(() => erasePerson(f.deps, { subjectId: f.anna, plan: 'x', entryIds: [], memoryIds: [] })).toThrow(UndecryptableTextError);
    expect(subjectExists(f, f.anna)).toBe(true);
  });

  it('throws the same for a memory stub it cannot decrypt', async () => {
    const f = await seed();
    const foreign = new EngineDb(join(dirs[0]!, 'foreign.db'), 'another-vault-key');
    engines.push(foreign);
    f.raw.prepare('UPDATE memories SET text = ? WHERE id = ?').run(foreign.enc('Bob forwarded the mail'), f.mentionMemory);
    expect(() => previewPersonErasure(f.deps, f.anna)).toThrow(UndecryptableTextError);
  });

  it('refuses before the first step when the audit row cannot be written', async () => {
    const f = await seed();
    const p = preview(f, f.anna);
    const r = erasePerson(f.deps, { subjectId: f.anna, plan: p.plan, entryIds: [], memoryIds: [], beforeErase: () => { throw new Error('log down'); } });
    expect(r).toEqual({ refused: 'audit_unavailable' });
    expect(entryExists(f, f.annaEntry)).toBe(true);
    expect(subjectExists(f, f.anna)).toBe(true);
  });

  it('hands the audit hook the counts it will erase', async () => {
    const f = await seed();
    const p = preview(f, f.anna);
    const seen: unknown[] = [];
    erased(erasePerson(f.deps, { subjectId: f.anna, plan: p.plan, entryIds: [f.mentionEntry], memoryIds: [], beforeErase: c => { seen.push(c); } }));
    expect(seen).toEqual([{ subjectId: f.anna, entries: 2, memories: 1, legacyEntities: 0 }]);
  });

  it('stops at a failed legacy step, and a new preview and erase finish it', async () => {
    const f = await seed();
    const p = preview(f, f.anna);
    vi.spyOn(f.layer, 'purgeLegacyMemoriesForErasure').mockImplementationOnce(() => { throw new Error('disk I/O error'); });
    const r = erased(erasePerson(f.deps, { subjectId: f.anna, plan: p.plan, entryIds: [], memoryIds: [] }));
    expect(r).toMatchObject({ erased: false, done: ['durable_knowledge'], failed: 'memories_legacy', error: 'disk I/O error' });
    expect(entryExists(f, f.annaEntry)).toBe(false);
    expect(f.layer.getDb().getMemory(f.annaMemory)).not.toBeNull();
    expect(f.stubs.getStub(f.annaMemory)).not.toBeNull();
    expect(subjectExists(f, f.anna)).toBe(true);

    const again = preview(f, f.anna);
    expect(again.memories.find(m => m.id === f.annaMemory)?.matchedBy).toBe('subject');
    const done = erased(erasePerson(f.deps, { subjectId: f.anna, plan: again.plan, entryIds: [], memoryIds: [] }));
    expect(done.erased).toBe(true);
    expect(f.layer.getDb().getMemory(f.annaMemory)).toBeNull();
    expect(f.stubs.getStub(f.annaMemory)).toBeNull();
    expect(subjectExists(f, f.anna)).toBe(false);
  });

  it('stops at a failed engine.db step with the legacy row gone, and a retry still finds the stub', async () => {
    const f = await seed();
    const p = preview(f, f.anna);
    vi.spyOn(f.layer, 'purgeMemoryStubsForErasure').mockImplementationOnce(() => { throw new Error('database is locked'); });
    const r = erased(erasePerson(f.deps, { subjectId: f.anna, plan: p.plan, entryIds: [f.mentionEntry], memoryIds: [f.mentionMemory] }));
    expect(r).toMatchObject({ erased: false, done: ['durable_knowledge', 'memories_legacy'], failed: 'memories_engine' });
    expect(f.layer.getDb().getMemory(f.annaMemory)).toBeNull();
    expect(f.stubs.getStub(f.annaMemory)).not.toBeNull();
    expect(subjectExists(f, f.anna)).toBe(true);

    // Bound by the junction, and the selected mention by its stub text, read in engine.db.
    const again = preview(f, f.anna);
    expect(pairs(again.memories)).toEqual(pairs([{ id: f.annaMemory, matchedBy: 'subject' }, { id: f.mentionMemory, matchedBy: 'mention' }]));
    erased(erasePerson(f.deps, { subjectId: f.anna, plan: again.plan, entryIds: [], memoryIds: [f.mentionMemory] }));
    expect(f.stubs.getStub(f.annaMemory)).toBeNull();
    expect(f.stubs.getStub(f.mentionMemory)).toBeNull();
    expect(subjectExists(f, f.anna)).toBe(false);
  });

  it('stops at a failed subject step with the memories gone, and a retry erases the person', async () => {
    const f = await seed();
    const p = preview(f, f.anna);
    vi.spyOn(f.subjects, 'eraseSubject').mockImplementationOnce(() => { throw new Error('constraint failed'); });
    const r = erased(erasePerson(f.deps, { subjectId: f.anna, plan: p.plan, entryIds: [], memoryIds: [] }));
    expect(r).toMatchObject({ erased: false, done: ['durable_knowledge', 'memories_legacy', 'memories_engine', 'plan_marks'], failed: 'subject' });
    expect(subjectExists(f, f.anna)).toBe(true);
    const again = preview(f, f.anna);
    expect(erased(erasePerson(f.deps, { subjectId: f.anna, plan: again.plan, entryIds: [], memoryIds: [] })).erased).toBe(true);
    expect(subjectExists(f, f.anna)).toBe(false);
  });

  it('refuses when a duplicate was merged in after the preview, even one that brings nothing', async () => {
    const f = await seed();
    const p = preview(f, f.anna);
    const dup = f.subjects.createSubject({ kind: 'person', name: 'A. Wiesental' });
    expect(f.subjects.mergeSubjects(dup, f.anna).ok).toBe(true);
    expect(erasePerson(f.deps, { subjectId: f.anna, plan: p.plan, entryIds: [], memoryIds: [] })).toEqual({ refused: 'plan_changed' });
    expect(subjectExists(f, f.anna)).toBe(true);
  });

  it('masks the memory texts it shows', async () => {
    const f = await seed();
    const p = preview({ deps: { ...f.deps, mask: t => `[masked] ${t}` } }, f.anna);
    expect(p.memories.map(m => m.text)).toEqual(p.memories.map(() => expect.stringMatching(/^\[masked\] /)));
    expect(p.memories.length).toBe(2);
  });

  it('throws the same for a conversation wording or a memory block it cannot decrypt', async () => {
    const f = await seed();
    const foreign = new EngineDb(join(dirs[0]!, 'foreign.db'), 'another-vault-key');
    engines.push(foreign);
    f.raw.prepare('INSERT INTO entry_sources (entry_id, thread_id, text) VALUES (?, ?, ?)').run(f.unrelated, 'thread-x', foreign.enc('Invoices go out on the first'));
    expect(() => previewPersonErasure(f.deps, f.anna)).toThrow(UndecryptableTextError);
    f.raw.prepare('DELETE FROM entry_sources WHERE thread_id = ?').run('thread-x');
    expect(() => previewPersonErasure(f.deps, f.anna)).not.toThrow();
    f.knowledge.setBlockContent('playbook', 'Ship on Fridays.');
    f.raw.prepare('UPDATE memory_blocks SET content = ? WHERE id = ?').run(foreign.enc('Ship on Fridays.'), 'playbook');
    expect(() => previewPersonErasure(f.deps, f.anna)).toThrow(UndecryptableTextError);
  });

  it('refuses to erase the owner\'s own subject at the store, and deletes nothing', async () => {
    const f = await setup();
    const self = f.subjects.createSubject({ kind: 'person', name: 'Owner Selbst', isSelf: true });
    expect(() => f.subjects.eraseSubject(self)).toThrow(SelfSubjectErasureError);
    expect(subjectExists(f, self)).toBe(true);
  });

  it('finds a memory whose wording names the person in either store, and shows the one that does', async () => {
    const f = await seed();
    const legacyOnly = f.layer.getDb().createMemory({ text: 'Lunch with Anni on Monday', namespace: 'knowledge', scopeType: 'global', scopeId: '', embedding: [0.1, 0.2, 0.3] });
    f.stubs.upsertStub({ id: legacyOnly, text: 'Lunch on Monday', namespace: 'knowledge', scopeType: 'global', scopeId: '' });
    const stubOnly = f.layer.getDb().createMemory({ text: 'Call about the tender', namespace: 'knowledge', scopeType: 'global', scopeId: '', embedding: [0.1, 0.2, 0.3] });
    f.stubs.upsertStub({ id: stubOnly, text: 'Call Anni about the tender', namespace: 'knowledge', scopeType: 'global', scopeId: '' });
    const neither = memory(f, 'Invoices are due monthly', f.bob);
    const p = preview(f, f.anna);
    expect(p.memories.find(m => m.id === neither)).toBeUndefined();
    expect(p.memories.find(m => m.id === legacyOnly)).toMatchObject({ matchedBy: 'mention', text: 'Lunch with Anni on Monday' });
    expect(p.memories.find(m => m.id === stubOnly)).toMatchObject({ matchedBy: 'mention', text: 'Call Anni about the tender' });
  });
});

describe('person erasure, legacy store and scrub', () => {
  const provider = new LocalProvider();
  const dirs: string[] = [];
  const engines: EngineDb[] = [];
  const layers: KnowledgeLayer[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const l of layers) await l.close().catch(() => {});
    for (const e of engines) { try { e.close(); } catch { /* already closed */ } }
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    layers.length = 0; engines.length = 0; dirs.length = 0;
  });

  async function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-person-erasure-legacy-'));
    dirs.push(dir);
    const engine = new EngineDb(join(dir, 'engine.db'), 'vault-key-person-erasure');
    engines.push(engine);
    const layer = new KnowledgeLayer(join(dir, 'mem.db'), provider, undefined, undefined, engine, true, true);
    layers.push(layer);
    await layer.init();
    const subjects = new SubjectStore(engine);
    const knowledge = new KnowledgeStore(engine, subjects, null);
    const deps: PersonErasureDeps = { engineDb: engine, subjects, knowledge, layer, mask: t => t, isLive: () => false, grants: new MandateEnds(engine.getDb()) };
    const legacy = layer.getDb();
    const anna = subjects.createSubject({ kind: 'person', name: 'Anna Wiesental', aliases: ['Anna Wiesental', 'Anni'] });
    // The legacy store's own link: a person entity under her alias, and the memories mentioning
    // it. No engine.db stub and no subject link, as on an instance with the subject graph off.
    const entity = legacy.createEntity({ canonicalName: 'anni', entityType: 'person', description: 'Head of purchasing', scopeType: 'global', scopeId: '' });
    const other = legacy.createEntity({ canonicalName: 'Bob Talgrund', entityType: 'person', scopeType: 'global', scopeId: '' });
    const mem = (text: string): string => legacy.createMemory({ text, namespace: 'knowledge', scopeType: 'global', scopeId: '', embedding: [0.1, 0.2, 0.3] });
    const bound = mem('She approves orders above 5000');
    legacy.createMention(bound, entity);
    legacy.createRelation(entity, other, 'works_with', 'reports to Bob', bound);
    const kept = mem('Bob and Anni met at the fair');
    legacy.createMention(kept, entity);
    legacy.createMention(kept, other);
    // Bob's own memory, so his entity is held by something that is not about her.
    legacy.createMention(mem('Bob runs the warehouse'), other);
    return { deps, engine, layer, legacy, subjects, knowledge, anna, entity, other, bound, kept, stubs: new MemoryGraphStore(engine) };
  }

  function ok(r: ReturnType<typeof erasePerson>): PersonErasureResult {
    if ('refused' in r) throw new Error(`refused: ${r.refused}`);
    return r;
  }
  function plan(deps: PersonErasureDeps, id: string): PersonErasurePreview {
    const p = previewPersonErasure(deps, id);
    if ('refused' in p) throw new Error(`refused: ${p.refused}`);
    return p;
  }

  it('offers a legacy person entity under her name for selection, with its memories, and binds nothing through it', async () => {
    const f = await setup();
    const p = plan(f.deps, f.anna);
    expect(p.legacyEntities).toEqual([{ id: f.entity, name: 'anni', description: 'Head of purchasing', memoryIds: [f.bound, f.kept].sort() }]);
    // The memory that names no one stays out of the memory list; the one that names her is a mention.
    expect(p.memories.find(m => m.id === f.bound)).toBeUndefined();
    expect(p.memories.find(m => m.id === f.kept)?.matchedBy).toBe('mention');
  });

  it('leaves a legacy entity under her name, and its memories, when the owner does not select it', async () => {
    // "anni" can be another Anni: a name match is never taken on its own.
    const f = await setup();
    const p = plan(f.deps, f.anna);
    const r = ok(erasePerson(f.deps, { subjectId: f.anna, plan: p.plan, entryIds: [], memoryIds: [] }));
    expect(r.erased).toBe(true);
    expect(r.left.legacyEntities).toBe(1);
    expect(f.legacy.getEntity(f.entity)).not.toBeNull();
    expect(f.legacy.getMemory(f.bound)).not.toBeNull();
    expect(f.legacy.getMemory(f.kept)).not.toBeNull();
  });

  it('erases a selected legacy entity with every memory it links, its relations, and leaves the other person', async () => {
    const f = await setup();
    const p = plan(f.deps, f.anna);
    const r = ok(erasePerson(f.deps, { subjectId: f.anna, plan: p.plan, entryIds: [], memoryIds: [], entityIds: [f.entity] }));
    expect(r.erased).toBe(true);
    expect(r.counts).toMatchObject({ memories: 2, legacyEntities: 1 });
    expect(f.legacy.getMemory(f.bound)).toBeNull();
    expect(f.legacy.getEntity(f.entity)).toBeNull();
    expect(f.legacy.getMemory(f.kept)).toBeNull();
    expect(f.legacy.getEntity(f.other)).not.toBeNull();
    const raw = (f.legacy as unknown as { db: Database.Database }).db;
    expect(raw.prepare('SELECT COUNT(*) AS n FROM mentions WHERE entity_id = ?').get(f.entity)).toEqual({ n: 0 });
    expect(raw.prepare('SELECT COUNT(*) AS n FROM relations WHERE from_entity_id = ? OR to_entity_id = ?').get(f.entity, f.entity)).toEqual({ n: 0 });
  });

  it('refuses a legacy entity id that is not among the candidates', async () => {
    const f = await setup();
    const p = plan(f.deps, f.anna);
    expect(erasePerson(f.deps, { subjectId: f.anna, plan: p.plan, entryIds: [], memoryIds: [], entityIds: [f.other] }))
      .toEqual({ refused: 'unknown_ids', ids: [f.other] });
    expect(f.legacy.getEntity(f.other)).not.toBeNull();
  });

  it('erases the stub of a memory reached only through a selected entity before its legacy row, so a retry still offers it', async () => {
    const f = await setup();
    f.stubs.upsertStub({ id: f.bound, text: 'She approves orders above 5000', namespace: 'knowledge', scopeType: 'global', scopeId: '' });
    const p = plan(f.deps, f.anna);
    vi.spyOn(f.legacy, 'eraseForPerson').mockImplementationOnce(() => { throw new Error('disk I/O error'); });
    const r = ok(erasePerson(f.deps, { subjectId: f.anna, plan: p.plan, entryIds: [], memoryIds: [], entityIds: [f.entity] }));
    expect(r).toMatchObject({ erased: false, failed: 'memories_legacy' });
    expect(f.stubs.getStub(f.bound)).toBeNull();
    expect(f.legacy.getMemory(f.bound)).not.toBeNull();
    const again = plan(f.deps, f.anna);
    expect(again.legacyEntities.map(n => n.id)).toEqual([f.entity]);
    expect(ok(erasePerson(f.deps, { subjectId: f.anna, plan: again.plan, entryIds: [], memoryIds: [], entityIds: [f.entity] })).erased).toBe(true);
    expect(f.legacy.getMemory(f.bound)).toBeNull();
  });

  it('offers an entry whose own conversation wording names the person, showing that wording', async () => {
    const f = await setup();
    const bob = f.subjects.createSubject({ kind: 'person', name: 'Bob Talgrund' });
    const w = f.knowledge.write({ text: 'Approves the budget', subjectName: 'Bob Talgrund', subjectKind: 'person', sourceChannel: 'user', sourceUntrusted: false });
    expect(w.subjectId).toBe(bob);
    f.engine.getDb().prepare('INSERT INTO entry_sources (entry_id, thread_id, text) VALUES (?, ?, ?)')
      .run(w.id, 'thread-x', f.engine.enc('Approves the budget together with Anna Wiesental'));
    const p = plan(f.deps, f.anna);
    expect(p.entries.find(e => e.id === w.id)).toMatchObject({ matchedBy: 'mention', text: 'Approves the budget together with Anna Wiesental' });
  });

  it('runs the steps with secure_delete, restores the setting, and folds the logs in', async () => {
    const f = await setup();
    const raw = f.engine.getDb();
    const legacyRaw = (f.legacy as unknown as { db: Database.Database }).db;
    raw.pragma('secure_delete = OFF');
    legacyRaw.pragma('secure_delete = OFF');
    const seen: number[] = [];
    const real = f.legacy.eraseForPerson.bind(f.legacy);
    vi.spyOn(f.legacy, 'eraseForPerson').mockImplementation((ids, ents) => {
      seen.push(raw.pragma('secure_delete', { simple: true }) as number, legacyRaw.pragma('secure_delete', { simple: true }) as number);
      return real(ids, ents);
    });
    const p = plan(f.deps, f.anna);
    const r = ok(erasePerson(f.deps, { subjectId: f.anna, plan: p.plan, entryIds: [], memoryIds: [] }));
    expect(seen).toEqual([1, 1]);
    expect(raw.pragma('secure_delete', { simple: true })).toBe(0);
    expect(legacyRaw.pragma('secure_delete', { simple: true })).toBe(0);
    expect(r.scrubbed).toBe(true);
  });

  it('restores secure_delete and still folds the logs in after a failed step', async () => {
    const f = await setup();
    const raw = f.engine.getDb();
    raw.pragma('secure_delete = OFF');
    vi.spyOn(f.subjects, 'eraseSubject').mockImplementationOnce(() => { throw new Error('constraint failed'); });
    const checkpoint = vi.spyOn(f.engine, 'checkpointTruncate');
    const p = plan(f.deps, f.anna);
    const r = ok(erasePerson(f.deps, { subjectId: f.anna, plan: p.plan, entryIds: [], memoryIds: [] }));
    expect(r).toMatchObject({ erased: false, failed: 'subject' });
    expect(raw.pragma('secure_delete', { simple: true })).toBe(0);
    expect(checkpoint).toHaveBeenCalledTimes(1);
  });

  it('folds in the legacy log even when the engine.db one is busy', async () => {
    const f = await setup();
    vi.spyOn(f.engine, 'checkpointTruncate').mockReturnValueOnce(false);
    const legacy = vi.spyOn(f.legacy, 'checkpointTruncate');
    const p = plan(f.deps, f.anna);
    ok(erasePerson(f.deps, { subjectId: f.anna, plan: p.plan, entryIds: [], memoryIds: [] }));
    expect(legacy).toHaveBeenCalledTimes(1);
  });

  it('throws instead of searching for ciphertext when the email cannot be decrypted', async () => {
    const f = await setup();
    const foreign = new EngineDb(join(dirs[0]!, 'foreign.db'), 'another-vault-key');
    engines.push(foreign);
    f.subjects.setPersonDetail(f.anna, { email: 'anna@wiesental.invalid' });
    f.engine.getDb().prepare('UPDATE people SET email = ? WHERE subject_id = ?').run(foreign.enc('anna@wiesental.invalid'), f.anna);
    expect(() => previewPersonErasure(f.deps, f.anna)).toThrow(UndecryptableTextError);
  });

  it('erases a selected legacy entity that no memory mentions', async () => {
    const f = await setup();
    const lone = f.legacy.createEntity({ canonicalName: 'Anna Wiesental', entityType: 'person', description: 'Met at the fair', scopeType: 'global', scopeId: '' });
    const p = plan(f.deps, f.anna);
    expect(p.legacyEntities.find(n => n.id === lone)).toMatchObject({ memoryIds: [] });
    const r = ok(erasePerson(f.deps, { subjectId: f.anna, plan: p.plan, entryIds: [], memoryIds: [], entityIds: [lone] }));
    expect(r.counts.legacyEntities).toBe(1);
    expect(f.legacy.getEntity(lone)).toBeNull();
    expect(f.legacy.getEntity(f.entity)).not.toBeNull();
  });

  it('offers no legacy entity under an alias too short to search, and no organization under her name', async () => {
    const f = await setup();
    f.engine.getDb().prepare('UPDATE subjects SET aliases = ? WHERE id = ?').run(JSON.stringify(['Anna Wiesental', 'Anni', 'An']), f.anna);
    const short = f.legacy.createEntity({ canonicalName: 'An', entityType: 'person', scopeType: 'global', scopeId: '' });
    const org = f.legacy.createEntity({ canonicalName: 'Anni', entityType: 'organization', scopeType: 'global', scopeId: '' });
    const ids = plan(f.deps, f.anna).legacyEntities.map(n => n.id);
    expect(ids).toEqual([f.entity]);
    expect(ids).not.toContain(short);
    expect(ids).not.toContain(org);
  });

  it('refuses when a memory came to mention the legacy entity after the preview', async () => {
    const f = await setup();
    const p = plan(f.deps, f.anna);
    const late = f.legacy.createMemory({ text: 'She signed the order', namespace: 'knowledge', scopeType: 'global', scopeId: '', embedding: [0.1, 0.2, 0.3] });
    f.legacy.createMention(late, f.entity);
    expect(erasePerson(f.deps, { subjectId: f.anna, plan: p.plan, entryIds: [], memoryIds: [], entityIds: [f.entity] })).toEqual({ refused: 'plan_changed' });
    expect(f.legacy.getEntity(f.entity)).not.toBeNull();
  });

  it('masks the legacy entity name and description it shows', async () => {
    const f = await setup();
    const p = plan({ ...f.deps, mask: t => `[masked] ${t}` }, f.anna);
    expect(p.legacyEntities[0]).toMatchObject({ name: '[masked] anni', description: '[masked] Head of purchasing' });
  });

  it('reports a log as not folded in while a reader holds it, in both stores', async () => {
    const f = await setup();
    const legacyRaw = (f.legacy as unknown as { db: Database.Database }).db;
    for (const [db, store] of [[f.engine.getDb(), f.engine], [legacyRaw, f.legacy]] as const) {
      const reader = new BetterSqlite3(db.name, { readonly: true });
      try {
        db.pragma('busy_timeout = 0');
        reader.prepare('BEGIN').run();
        reader.prepare('SELECT COUNT(*) FROM sqlite_master').get();
        db.prepare('CREATE TABLE IF NOT EXISTS scrub_probe (x)').run();
        db.prepare('INSERT INTO scrub_probe VALUES (1)').run();
        expect(store.checkpointTruncate()).toBe(false);
        reader.prepare('COMMIT').run();
        expect(store.checkpointTruncate()).toBe(true);
      } finally {
        reader.close();
      }
    }
  });

  it('says so when the log could not be folded in, and still reports the erasure', async () => {
    const f = await setup();
    vi.spyOn(f.engine, 'checkpointTruncate').mockReturnValueOnce(false);
    const p = plan(f.deps, f.anna);
    const r = ok(erasePerson(f.deps, { subjectId: f.anna, plan: p.plan, entryIds: [], memoryIds: [] }));
    expect(r).toMatchObject({ erased: true, scrubbed: false });
  });
});

describe('personMatcher', () => {
  it('matches whole words, case-insensitive', () => {
    const m = personMatcher(['Anna Wiesental', 'anna@wiesental.invalid']);
    expect(m('met anna wiesental today')).toBe(true);
    expect(m('mail ANNA@WIESENTAL.INVALID')).toBe(true);
    expect(m('Anna Wiesentaler')).toBe(false);
    expect(m('xAnna Wiesental')).toBe(false);
  });

  it('ignores forms too short to search', () => {
    const m = personMatcher(['Al', ' ']);
    expect(m('Al said so')).toBe(false);
  });
});

describe('PERSON_ERASURE_REACH', () => {
  it('decides every data-dir entry the full erasure handles, and names nothing else', () => {
    const erasable = DATA_DIR_INVENTORY.filter(e => e.erase.by !== 'keep').map(e => e.name).sort();
    expect(Object.keys(PERSON_ERASURE_REACH).sort()).toEqual(erasable);
  });

  it('uses every key it lists as not covered, except the downloaded exports, which live off the box', () => {
    const used = new Set<string>();
    for (const v of Object.values(PERSON_ERASURE_REACH)) if (Array.isArray(v)) for (const k of v) used.add(k);
    expect(PERSON_ERASURE_NOT_COVERED.filter(k => !used.has(k))).toEqual(['exports']);
  });
});

describe('personErasureSetAsideCopies', () => {
  it('throws when the data directory cannot be listed, whoever runs it (a file in its place)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-erasure-set-aside-'));
    try {
      const notADir = join(dir, 'data');
      writeFileSync(notADir, '');
      expect(() => personErasureSetAsideCopies(notADir)).toThrow();
      expect(personErasureSetAsideCopies(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

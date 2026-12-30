/**
 * What a store connection's erasure removes of what its contained chats learned: their durable
 * entries and legacy memories, taken over all the erased chats at once, and, once the chats are
 * gone, the subjects their writes created where nothing else holds them, with the merge records
 * that name those subjects. A subject something else holds is kept and named to the owner, who
 * has a step left to do by hand. Without the stores to check a subject against, nothing is
 * deleted. A user's delete of one chat only marks. Real engine.db and history.db.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ExtractionResult } from './entity-extractor.js';

const mock = vi.hoisted(() => ({ extraction: { entities: [], relations: [] } as ExtractionResult }));
vi.mock('./entity-extractor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./entity-extractor.js')>();
  return { ...actual, extractEntities: vi.fn(async () => mock.extraction) };
});

import { EngineDb } from './engine-db.js';
import { ApiStore, type ApiProfile } from './api-store.js';
import { ConnectionStore } from './connection-store.js';
import { Containment, type ScrubRunStopper } from './containment.js';
import { ContainmentMirror, HISTORY_MARKERS_DDL } from './history-markers.js';
import { RunHistory } from './run-history.js';
import { ThreadStore } from './thread-store.js';
import { PromptStore } from './prompt-store.js';
import { ContainedSinkRegistry } from './contained-sinks.js';
import { eraseThreads, registerThreadContentSinks } from './thread-erasure.js';
import { CONTAINED_KNOWLEDGE_SINKS, registerContainedKnowledgeSinks } from './contained-knowledge-sink.js';
import { ContainmentErasure, setContainmentErasureForTests } from './containment-erasure.js';
import { KnowledgeStore } from './knowledge-store.js';
import { SubjectStore, type RecordProbe } from './subject-store.js';
import { KnowledgeLayer } from './knowledge-layer.js';
import { LocalProvider } from './embedding.js';
import type { MemoryScopeRef, SecretStoreLike } from '../types/index.js';

const NO_LIVE_RUNS: ScrubRunStopper = { activeIn: () => [], abortThreads: () => [], isActive: () => false };

const X = 'shop-acme';

function storeProfile(id: string, shop: string): ApiProfile {
  return {
    id, name: id, base_url: `https://${shop}.myshopify.com`, description: 'store',
    auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop }, client_id_key: 'S_CID', client_secret_key: 'S_CSECRET' } },
    custom_endpoint_ack: { accepted: true, hosts: [`${shop}.myshopify.com`], accepted_at: '2026-10-18T00:00:00.000Z' },
  } as ApiProfile;
}

const scope: MemoryScopeRef = { type: 'context', id: 'proj-1' };
const provider = new LocalProvider();
const NO_RECORDS: RecordProbe = { hasRecordsForSubject: () => false };

let dir: string;
let engine: EngineDb;
let history: RunHistory;
let threads: ThreadStore;
let prompts: PromptStore;
let mirror: ContainmentMirror;
let containment: Containment;
let store: ApiStore;
let subjects: SubjectStore;
let ks: KnowledgeStore;
let layer: KnowledgeLayer;
let records: RecordProbe | null;
let restoreSwitch: () => void;
let stderr: ReturnType<typeof vi.spyOn>;

const sweeps = (): string => join(dir, 'sweeps');

function registry(): ContainedSinkRegistry {
  const r = new ContainedSinkRegistry();
  registerThreadContentSinks(r, {
    knowledgeLayer: () => layer,
    durableStore: async () => ks,
    threadStore: () => threads,
    promptStore: () => prompts,
    env: { LYNOX_DEBUG_WIRE_SINK: join(dir, 'none'), LYNOX_DEBUG_WIRE_RAW_SINK: join(dir, 'none-raw') },
  });
  registerContainedKnowledgeSinks(r, {
    durableStore: async () => ks,
    knowledgeLayer: () => layer,
    threadStore: () => threads,
    recordStore: () => records,
    sweepsDir: sweeps,
  });
  return r;
}

function erasure(): ContainmentErasure {
  const secrets = { resolve: () => null, explainUnresolved: () => undefined, deleteSecret: () => true } as unknown as SecretStoreLike;
  return new ContainmentErasure({
    db: engine.getDb(), mirror, apiStore: () => store, containment: () => containment, secretStore: () => secrets,
    runs: () => null, waitBoundMs: 30, historyDb: () => history.getDb(), sinks: () => registry(),
    now: () => new Date('2026-12-15T09:00:00.000Z'),
  });
}

/** A chat contained for the store connection. */
function containedChat(t: string): void {
  threads.createThread(t, { title: t });
  containment.contain({ kind: 'thread', id: t }, { kind: 'api', connectionId: X }, 'acme.myshopify.com');
}

/** A chat no store connection contains. */
function freeChat(t: string): void {
  threads.createThread(t, { title: t });
}

async function erase(e: ContainmentErasure): Promise<string> {
  const begun = e.begin(X);
  if (begun.kind !== 'started') throw new Error(`fixture: begin answered ${begun.kind}`);
  await e.runOnce(begun.id);
  return begun.id;
}

const state = (id: string): string => (engine.getDb().prepare('SELECT state FROM containment_erasures WHERE id = ?').get(id) as { state: string }).state;
const count = (sql: string, ...args: unknown[]): number => (engine.getDb().prepare(sql).get(...args) as { n: number }).n;
const mints = (): number => count('SELECT COUNT(*) AS n FROM subject_mints');

/** A durable entry `text` said in chat `t`, naming `subject`; returns its id and subject. */
function say(t: string, text: string, subject?: string, person = false): { id: string; subjectId: string | null; deduped: boolean } {
  const r = ks.write({
    text, ...(subject !== undefined ? { subjectName: subject } : {}), ...(person ? { subjectKind: 'person' as const } : {}),
    sourceChannel: 'user', sourceThreadId: t,
  });
  return { id: r.id, subjectId: r.subjectId ?? null, deduped: r.deduped === true };
}

function subjectOf(name: string): string {
  const s = subjects.findOrCreate({ kind: 'organization', name });
  if (s.ambiguous) throw new Error('fixture: a fresh subject cannot be ambiguous');
  return s.id;
}

/** A merge ledger as `runMerge` names it, whose before-image names `dupId` and `canonicalId`. */
function ledger(suffix: string, dupId: string, canonicalId: string): string {
  mkdirSync(sweeps(), { recursive: true });
  const path = join(sweeps(), `merge-2026-12-15T08-00-00-000Z-${suffix}.json`);
  writeFileSync(path, JSON.stringify({ version: 1, phase: 'merge', createdAt: '2026-12-15T08:00:00.000Z', entry: { dupId, canonicalId }, dataStore: [], applied: true }, null, 2));
  return path;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-knowledge-sink-'));
  engine = new EngineDb(join(dir, 'engine.db'), '');
  history = new RunHistory(join(dir, 'history.db'));
  history.getDb().exec(HISTORY_MARKERS_DDL);
  threads = new ThreadStore(history.getDb());
  prompts = new PromptStore(history.getDb());
  mirror = new ContainmentMirror(history.getDb());
  // No chat run is live, so the erasure's host step closes the connection's hosts before the release.
  containment = new Containment(engine.getDb(), mirror, () => NO_LIVE_RUNS);
  store = new ApiStore();
  store.setConnectionStore(new ConnectionStore(engine));
  // The cleanup's directory, absent here: the erasure's files step finds it empty.
  store.configureFlatFilePass({ apisDir: join(dir, 'apis'), dataDir: dir, startState: 'done', engine: { path: engine.path, openedIno: engine.openedIno } });
  expect(store.save(storeProfile(X, 'acme'))).toMatchObject({ ok: true });
  subjects = new SubjectStore(engine);
  ks = new KnowledgeStore(engine, subjects);
  layer = new KnowledgeLayer(join(dir, 'mem.db'), provider, undefined, undefined, engine, true, false);
  await layer.init();
  records = NO_RECORDS;
  mock.extraction = { entities: [], relations: [] };
  restoreSwitch = setContainmentErasureForTests(true);
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(async () => {
  stderr.mockRestore();
  restoreSwitch();
  try { await layer.close(); } catch { /* closed */ }
  engine.close();
  history.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('the knowledge a store connection\'s contained chats wrote', () => {
  it('registers its two steps for a store connection\'s erasure only', () => {
    const r = registry();
    const ours = r.all().filter((s) => (CONTAINED_KNOWLEDGE_SINKS as readonly string[]).includes(s.name));
    expect(ours.map((s) => [s.name, s.target.kind, s.connectionOnly])).toEqual([
      ['contained-knowledge', 'own', true],
      ['contained-subjects', 'afterCommit', true],
    ]);
  });

  it('is deleted for every contained chat together: an entry two contained chats said is deleted, not handed to the second; one a free chat also said is rewritten to the free chat\'s words', async () => {
    containedChat('t-a');
    containedChat('t-b');
    freeChat('t-c');
    const own = say('t-a', 'Order 4711 ships from Basel on Monday');
    const twoContained = say('t-a', 'Lea Kunz lives in Bern and earns 9000 a month', 'Lea Kunz', true);
    const restatedInB = say('t-b', 'Lea Kunz lives in Bern', 'Lea Kunz', true);
    expect(restatedInB.deduped, 'fixture: B restated A\'s entry').toBe(true);
    expect(restatedInB.id).toBe(twoContained.id);
    const withFree = say('t-a', 'Max Frei works in Thun and drives a red van', 'Max Frei', true);
    const restatedInC = say('t-c', 'Max Frei works in Thun', 'Max Frei', true);
    expect(restatedInC.deduped, 'fixture: C restated A\'s entry').toBe(true);
    const onlyB = say('t-b', 'The warehouse in Olten closes at six');
    const free = say('t-c', 'The owner prefers mails in German');

    const e = erasure();
    const id = await erase(e);

    expect(state(id)).toBe('done');
    for (const gone of [own, twoContained, onlyB]) expect(ks.getEntry(gone.id)).toBeNull();
    const rewritten = ks.getEntry(withFree.id);
    expect(rewritten?.text).toBe('Max Frei works in Thun');
    expect(rewritten?.sourceThreadId).toBe('t-c');
    expect(ks.getEntry(free.id)?.sourceThreadId).toBe('t-c');
    expect(count("SELECT COUNT(*) AS n FROM entry_sources WHERE thread_id IN ('t-a', 't-b')")).toBe(0);
    expect(e.view(id)!.steps['contained-knowledge']).toEqual({ state: 'done', count: 3 });
  });

  it('takes the contained chats\' legacy memories and their engine.db copies, and leaves a free chat\'s', async () => {
    containedChat('t-a');
    containedChat('t-b');
    freeChat('t-c');
    const a = await layer.store('Order 4711 was paid by card', 'knowledge', scope, { sourceThreadId: 't-a' });
    const b = await layer.store('Lea Kunz asked for a refund', 'knowledge', scope, { sourceThreadId: 't-b' });
    const c = await layer.store('The owner likes short answers', 'knowledge', scope, { sourceThreadId: 't-c' });
    expect([a.stored, b.stored, c.stored]).toEqual([true, true, true]);
    const stubs = (): string[] => (engine.getDb().prepare('SELECT id FROM memories ORDER BY id').all() as Array<{ id: string }>).map((r) => r.id);
    expect(stubs(), 'fixture: each memory has its engine.db copy').toEqual([a.memoryId, b.memoryId, c.memoryId].sort());

    const id = await erase(erasure());

    expect(state(id)).toBe('done');
    expect(layer.getDb().getMemory(a.memoryId)).toBeNull();
    expect(layer.getDb().getMemory(b.memoryId)).toBeNull();
    expect(layer.getDb().getMemory(c.memoryId)).not.toBeNull();
    expect(stubs()).toEqual([c.memoryId]);
  });
});

describe('the subjects the contained chats\' writes created', () => {
  it('go once the chats are gone, also one a contained chat is anchored on, and one created in one chat and written about in another', async () => {
    containedChat('t-a');
    containedChat('t-b');
    const anchored = say('t-a', 'Kornfeld Sattlerei repairs saddles', 'Kornfeld Sattlerei');
    threads.updateThread('t-a', { primary_subject_id: anchored.subjectId! });
    expect(threads.listBySubjectId(anchored.subjectId!, 1).length, 'fixture: the chat is anchored on its subject').toBe(1);
    const crossChat = say('t-a', 'Meridian Druck prints the catalogue', 'Meridian Druck');
    const inB = say('t-b', 'Meridian Druck invoices in December', 'Meridian Druck');
    expect(inB.subjectId, 'fixture: B wrote about the subject A created').toBe(crossChat.subjectId);
    expect(mints(), 'fixture: A created both subjects, B none').toBe(2);

    const e = erasure();
    const id = await erase(e);

    expect(state(id)).toBe('done');
    expect(subjects.getSubject(anchored.subjectId!)).toBeNull();
    expect(subjects.getSubject(crossChat.subjectId!)).toBeNull();
    expect(mints()).toBe(0);
    const view = e.view(id)!;
    expect(view.steps['contained-subjects']).toEqual({ state: 'done', count: 2 });
    expect(view.subjectsKept).toEqual([]);
    expect(view.handStep).toBe(false);
    expect(view.handStepText).toBeNull();
  });

  it('one a free chat\'s entry also names is kept, named by id, and leaves a step by hand the answer says is not complete', async () => {
    containedChat('t-a');
    freeChat('t-c');
    const minted = say('t-a', 'Vireo Logistik stores the pallets', 'Vireo Logistik');
    const held = say('t-c', 'Vireo Logistik is closed on Fridays', 'Vireo Logistik');
    expect(held.subjectId).toBe(minted.subjectId);

    const e = erasure();
    const id = await erase(e);

    expect(state(id)).toBe('done');
    expect(ks.getEntry(minted.id)).toBeNull();
    expect(subjects.getSubject(minted.subjectId!)).not.toBeNull();
    expect(mints()).toBe(0);
    const view = e.view(id)!;
    expect(view.subjectsKept).toEqual([minted.subjectId]);
    expect(view.handStep).toBe(true);
    expect(view.handStepText).toMatch(/not complete/);
    expect(view.handStepText).toMatch(/within 30 days/i);
    expect(view.steps['contained-subjects']).toEqual({ state: 'done', count: 0 });
  });

  it('one a subject no contained chat created was merged into is kept and named', async () => {
    containedChat('t-a');
    const known = subjectOf('Kornfeld');
    const minted = say('t-a', 'Kornfeld Sattlerei repairs saddles', 'Kornfeld Sattlerei');
    expect(minted.subjectId).not.toBe(known);
    subjects.mergeSubjects(known, minted.subjectId!);
    expect(subjects.getSubject(known)?.merged_into, 'fixture: the merge').toBe(minted.subjectId);

    const e = erasure();
    const id = await erase(e);

    expect(state(id)).toBe('done');
    expect(subjects.getSubject(minted.subjectId!)).not.toBeNull();
    expect(e.view(id)!.subjectsKept).toEqual([minted.subjectId]);
    expect(e.view(id)!.handStep).toBe(true);
  });

  it('one a contained chat created and merged into a subject it did not create goes, and that subject is kept and named', async () => {
    containedChat('t-a');
    const known = subjectOf('Kornfeld');
    const minted = say('t-a', 'Kornfeld Sattlerei repairs saddles', 'Kornfeld Sattlerei');
    subjects.mergeSubjects(minted.subjectId!, known);
    expect(subjects.getSubject(minted.subjectId!)?.merged_into, 'fixture: the merge').toBe(known);

    const e = erasure();
    const id = await erase(e);

    expect(state(id)).toBe('done');
    expect(subjects.getSubject(minted.subjectId!)).toBeNull();
    expect(subjects.getSubject(known)).not.toBeNull();
    expect(e.view(id)!.subjectsKept).toEqual([known]);
    expect(e.view(id)!.handStep).toBe(true);
  });

  it('one a contained chat\'s legacy memory links, with no record of who created it, goes after the erasure even while that chat was anchored on it', async () => {
    containedChat('t-a');
    mock.extraction = { entities: [{ name: 'Halden Werkstatt', type: 'organization', confidence: 0.9 }], relations: [] };
    const memory = await layer.store('Halden Werkstatt repairs the pallet lifts', 'knowledge', scope, { sourceThreadId: 't-a' });
    const linked = subjects.findCanonical('Halden Werkstatt', 'organization')?.id;
    if (linked === undefined) throw new Error('fixture: the memory links a subject');
    expect(count('SELECT COUNT(*) AS n FROM memory_subjects WHERE memory_id = ? AND subject_id = ?', memory.memoryId, linked), 'fixture: the link').toBe(1);
    expect(mints(), 'fixture: nobody recorded creating it').toBe(0);
    threads.updateThread('t-a', { primary_subject_id: linked });

    const e = erasure();
    const id = await erase(e);

    expect(state(id)).toBe('done');
    expect(layer.getDb().getMemory(memory.memoryId)).toBeNull();
    expect(subjects.getSubject(linked)).toBeNull();
    expect(mints()).toBe(0);
    expect(e.view(id)!.subjectsKept).toEqual([]);
    expect(e.view(id)!.handStep).toBe(false);
  });

  it('one a contained chat\'s legacy memory and a free chat\'s memory both link is kept and named', async () => {
    containedChat('t-a');
    freeChat('t-c');
    mock.extraction = { entities: [{ name: 'Halden Werkstatt', type: 'organization', confidence: 0.9 }], relations: [] };
    const inA = await layer.store('Halden Werkstatt repairs the pallet lifts', 'knowledge', scope, { sourceThreadId: 't-a' });
    const inC = await layer.store('Halden Werkstatt is closed in August', 'knowledge', scope, { sourceThreadId: 't-c' });
    const linked = subjects.findCanonical('Halden Werkstatt', 'organization')?.id;
    if (linked === undefined) throw new Error('fixture: the memories link a subject');
    expect(count('SELECT COUNT(*) AS n FROM memory_subjects WHERE subject_id = ?', linked), 'fixture: both links').toBe(2);
    expect(mints(), 'fixture: nobody recorded creating it').toBe(0);

    const e = erasure();
    const id = await erase(e);

    expect(state(id)).toBe('done');
    expect(layer.getDb().getMemory(inA.memoryId)).toBeNull();
    expect(layer.getDb().getMemory(inC.memoryId)).not.toBeNull();
    expect(subjects.getSubject(linked)).not.toBeNull();
    expect(mints()).toBe(0);
    expect(e.view(id)!.subjectsKept).toEqual([linked]);
    expect(e.view(id)!.handStep).toBe(true);
  });

  it('take the merge records that name one of them, and leave one that names neither', async () => {
    containedChat('t-a');
    const minted = say('t-a', 'Kornfeld Sattlerei repairs saddles', 'Kornfeld Sattlerei');
    const other = subjectOf('Unrelated AG');
    const otherDup = subjectOf('Unrelated');
    const naming = ledger('aaa111', 'some-dup', minted.subjectId!);
    const unrelated = ledger('bbb222', otherDup, other);
    // Not a ledger by its name: never read or touched.
    const notes = join(sweeps(), 'merge-plan-notes.json');
    writeFileSync(notes, JSON.stringify({ canonicalId: minted.subjectId }));

    const id = await erase(erasure());

    expect(state(id)).toBe('done');
    expect(existsSync(naming)).toBe(false);
    expect(existsSync(unrelated)).toBe(true);
    expect(existsSync(notes)).toBe(true);
    expect(subjects.getSubject(minted.subjectId!)).toBeNull();
  });
});

describe('the subjects an erasure kept, in its record', () => {
  it('keeps naming the kept subjects when the process dies after the reap and before the record', async () => {
    containedChat('t-a');
    freeChat('t-c');
    const minted = say('t-a', 'Vireo Logistik stores the pallets', 'Vireo Logistik');
    expect(say('t-c', 'Vireo Logistik is closed on Fridays', 'Vireo Logistik').subjectId).toBe(minted.subjectId);
    const e = erasure();
    e.seams = { afterSinks: () => { throw new Error('the process ended'); } };

    const id = await erase(e);

    expect(state(id)).toBe('running');
    expect(mints(), 'the reap committed: the record of who created it is gone').toBe(0);
    expect(e.view(id)!.subjectsKept).toEqual([minted.subjectId]);

    e.seams = {};
    await e.runOnce(id);

    expect(state(id)).toBe('done');
    const view = e.view(id)!;
    expect(view.subjectsKept).toEqual([minted.subjectId]);
    expect(view.handStep).toBe(true);
    expect(subjects.getSubject(minted.subjectId!)).not.toBeNull();
  });

  it('rolls the reap back when the kept subjects cannot be recorded', async () => {
    containedChat('t-a');
    const minted = say('t-a', 'Kornfeld Sattlerei repairs saddles', 'Kornfeld Sattlerei');
    expect(mints(), 'fixture: the chat created the subject').toBe(1);

    const result = await eraseThreads(registry(), { history: history.getDb(), engine: engine.getDb() }, {
      kind: 'api', connectionId: X, containerIds: { threads: ['t-a'], bulkRuns: [], runs: [], pipelines: [], workflows: [] },
      recordKept: () => { throw new Error('the record could not be written'); },
    });

    expect(result.ok).toBe(true);
    expect(threads.getThread('t-a'), 'the chat is gone, so nothing holds the subject').toBeUndefined();
    expect(ks.getEntry(minted.id)).toBeNull();
    expect(result.sinks.find((o) => o.name === 'contained-subjects')?.state).toBe('failed');
    expect(subjects.getSubject(minted.subjectId!), 'the reap was rolled back').not.toBeNull();
    expect(mints(), 'the record of who created it stays for the retry').toBe(1);
  });

  it('joins what two attempts kept, sorted', async () => {
    containedChat('t-a');
    freeChat('t-c');
    const first = say('t-a', 'Vireo Logistik stores the pallets', 'Vireo Logistik');
    say('t-c', 'Vireo Logistik is closed on Fridays', 'Vireo Logistik');
    const e = erasure();
    e.seams = { afterSinks: () => { throw new Error('the process ended'); } };
    const id = await erase(e);
    expect(state(id)).toBe('running');
    expect(e.view(id)!.subjectsKept).toEqual([first.subjectId]);
    // A second subject recorded as the contained chat's, held by the free chat.
    const second = say('t-c', 'Amsel Druck prints the labels', 'Amsel Druck');
    engine.getDb().prepare("INSERT OR REPLACE INTO subject_mints (subject_id, thread_id) VALUES (?, 't-a')").run(second.subjectId);

    e.seams = {};
    await e.runOnce(id);

    expect(state(id)).toBe('done');
    expect(mints()).toBe(0);
    expect(e.view(id)!.subjectsKept).toEqual([first.subjectId!, second.subjectId!].sort());
    expect(e.view(id)!.handStep).toBe(true);
  });
});

describe('merge records behind a folder that is a link', () => {
  it('are not read: the subjects step fails, stays owed, and leaves the record, the subject and its creation record', async () => {
    containedChat('t-a');
    const minted = say('t-a', 'Kornfeld Sattlerei repairs saddles', 'Kornfeld Sattlerei');
    const real = join(dir, 'real-sweeps');
    mkdirSync(real);
    const path = join(real, 'merge-2026-12-15T08-00-00-000Z-eee555.json');
    writeFileSync(path, JSON.stringify({ version: 1, phase: 'merge', createdAt: '2026-12-15T08:00:00.000Z', entry: { dupId: 'some-dup', canonicalId: minted.subjectId }, dataStore: [], applied: true }));
    symlinkSync(real, sweeps());

    const e = erasure();
    const id = await erase(e);

    expect(state(id)).toBe('running');
    const view = e.view(id)!;
    expect(view.steps['contained-subjects']).toEqual({ state: 'pending', count: 0 });
    expect(view.subjectsKept).toEqual([]);
    expect(view.handStep).toBe(false);
    expect(existsSync(path)).toBe(true);
    expect(subjects.getSubject(minted.subjectId!)).not.toBeNull();
    expect(mints()).toBe(1);
  });
});

describe('without the stores to check a subject against', () => {
  it('nothing is deleted, the step stays owed, and the next attempt with them finishes it', async () => {
    containedChat('t-a');
    const entry = say('t-a', 'Kornfeld Sattlerei repairs saddles', 'Kornfeld Sattlerei');
    const memory = await layer.store('Order 4711 was paid by card', 'knowledge', scope, { sourceThreadId: 't-a' });
    records = null;

    const e = erasure();
    const id = await erase(e);

    expect(state(id)).toBe('running');
    expect(e.view(id)!.steps['contained-knowledge']).toEqual({ state: 'pending', count: 0 });
    expect(ks.getEntry(entry.id)).not.toBeNull();
    expect(layer.getDb().getMemory(memory.memoryId)).not.toBeNull();
    expect(subjects.getSubject(entry.subjectId!)).not.toBeNull();
    expect(mints()).toBe(1);
    expect(threads.getThread('t-a')).toBeDefined();

    records = NO_RECORDS;
    await e.runOnce(id);

    expect(state(id)).toBe('done');
    expect(ks.getEntry(entry.id)).toBeNull();
    expect(layer.getDb().getMemory(memory.memoryId)).toBeNull();
    expect(subjects.getSubject(entry.subjectId!)).toBeNull();
    expect(mints()).toBe(0);
  });

  it('after the chats are gone, the subjects step fails, keeps every subject and its record, and a retry with them reaps', async () => {
    containedChat('t-a');
    const entry = say('t-a', 'Kornfeld Sattlerei repairs saddles', 'Kornfeld Sattlerei');
    const naming = ledger('ccc333', 'some-dup', entry.subjectId!);
    // The tables go away between the knowledge step and the one after the commit.
    const r = registry();
    const real = r.all().find((s) => s.name === 'contained-subjects');
    if (real === undefined || real.target.kind !== 'afterCommit') throw new Error('fixture: the subjects step');
    const result = await eraseThreads(r, { history: history.getDb(), engine: engine.getDb() }, {
      kind: 'api', connectionId: X, containerIds: { threads: ['t-a'], bulkRuns: [], runs: [], pipelines: [], workflows: [] },
    }, { onStage: (stage) => { if (stage === 'history') records = null; } });

    expect(result.ok).toBe(true);
    expect(result.sinks.find((o) => o.name === 'contained-subjects')?.state).toBe('failed');
    expect(ks.getEntry(entry.id)).toBeNull();
    expect(threads.getThread('t-a')).toBeUndefined();
    expect(subjects.getSubject(entry.subjectId!)).not.toBeNull();
    expect(mints()).toBe(1);
    expect(existsSync(naming)).toBe(true);

    records = NO_RECORDS;
    await real.prepare?.();
    const report = real.afterCommit({ kind: 'api', connectionId: X, containerIds: { threads: ['t-a'], bulkRuns: [], runs: [], pipelines: [], workflows: [] } });
    expect(report).toEqual({ count: 1, kept: [] });
    expect(subjects.getSubject(entry.subjectId!)).toBeNull();
    expect(mints()).toBe(0);
    expect(existsSync(naming)).toBe(false);
  });
});

describe('a user\'s delete of one chat', () => {
  it('only marks its knowledge as from a deleted chat: the entry, the memory, the subject and its record stay', async () => {
    freeChat('t-a');
    const entry = say('t-a', 'Kornfeld Sattlerei repairs saddles', 'Kornfeld Sattlerei');
    const memory = await layer.store('Order 4711 was paid by card', 'knowledge', scope, { sourceThreadId: 't-a' });
    const naming = ledger('ddd444', 'some-dup', entry.subjectId!);

    const result = await eraseThreads(registry(), { history: history.getDb(), engine: engine.getDb() }, {
      kind: 'chat', connectionId: null, containerIds: { threads: ['t-a'], bulkRuns: [], runs: [], pipelines: [], workflows: [] },
    });

    expect(result.ok).toBe(true);
    expect(result.sinks.map((o) => o.name)).not.toContain('contained-knowledge');
    expect(result.sinks.map((o) => o.name)).not.toContain('contained-subjects');
    expect(threads.getThread('t-a')).toBeUndefined();
    const kept = ks.getEntry(entry.id);
    expect(kept).not.toBeNull();
    expect(count('SELECT COUNT(*) AS n FROM knowledge_entries WHERE id = ? AND source_thread_deleted_at IS NOT NULL', entry.id)).toBe(1);
    expect(layer.getDb().getMemory(memory.memoryId)).not.toBeNull();
    expect(subjects.getSubject(entry.subjectId!)).not.toBeNull();
    expect(mints()).toBe(1);
    expect(existsSync(naming)).toBe(true);
  });
});

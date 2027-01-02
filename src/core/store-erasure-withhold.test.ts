import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { EngineDb } from './engine-db.js';
import { Containment } from './containment.js';
import { ContainmentMirror, HISTORY_MARKERS_DDL } from './history-markers.js';
import {
  orphanedLegacyEntities, readOpenStoreErasures, readStoreErasureIds, storeErasureMarkedSince, STORE_ERASURE_DEBUG_REFUSAL, STORE_ERASURE_EXPORT_NOTE, STORE_ERASURE_GRAPH_UNREADABLE_NOTE, STORE_ERASURE_MARKED_DURING_EXPORT, STORE_ERASURE_MIGRATION_REFUSAL,
  STORE_ERASURE_OPEN_CODE, STORE_ERASURE_UNREADABLE_CODE,
  STORE_ERASURE_UNREADABLE_EXPORT_NOTE, storeErasureExportNote, storeErasureUnreadableRefusal, storeErasureWithhold,
  subjectsOfThreads, UNKNOWN_OPEN_STORE_ERASURES, withholdMemoryTexts,
} from './store-erasure-withhold.js';

const SHOP = { kind: 'api', connectionId: 'shop-x' } as const;
const OTHER = { kind: 'api', connectionId: 'other-y' } as const;

describe('the texts of an export withheld during a store erasure', () => {
  it('the export note', () => {
    expect(STORE_ERASURE_EXPORT_NOTE).toBe('Data from a store connection whose erasure has not finished is left out of this export. Chats from that connection are listed without their content, and its tables and reports are missing.');
  });
  it('the export note when the marks cannot be read', () => {
    expect(STORE_ERASURE_UNREADABLE_EXPORT_NOTE).toBe('lynox could not read which store connections are being erased, so it left out the data of every store connection: chats from them are listed without their content, and their tables and reports are missing. Export again later to get what is not being erased.');
  });
  it('the sentence added when the whole knowledge graph is left out', () => {
    expect(STORE_ERASURE_GRAPH_UNREADABLE_NOTE).toBe('lynox could not read which entries of the knowledge graph come from a store connection, so it left out all of the graph\'s entities and relationships. Export again later to get them.');
  });
  it('the refusal when an erasure was marked during the export', () => {
    expect(STORE_ERASURE_MARKED_DURING_EXPORT).toBe('The erasure of a store connection began during the export, so nothing was exported. Export again once the erasure has finished. If it has stopped, ask lynox in the chat to start it again.');
  });
  it('the codes of a refusal for an open erasure and for unreadable marks', () => {
    expect(STORE_ERASURE_OPEN_CODE).toBe('store_erasure_open');
    expect(STORE_ERASURE_UNREADABLE_CODE).toBe('store_erasure_unreadable');
  });
  it('the migration refusal', () => {
    expect(STORE_ERASURE_MIGRATION_REFUSAL).toBe('A store connection\'s erasure has not finished, and a migration export would carry its data to the new instance. Nothing was exported. Export again once the erasure has finished. If it has stopped, ask lynox in the chat to start it again.');
  });
  it('the debug refusal', () => {
    expect(STORE_ERASURE_DEBUG_REFUSAL).toBe('This chat belongs to a store connection whose erasure has not finished, and a debug export would carry its content out. Nothing was exported. Export again once the erasure has finished. If it has stopped, ask lynox in the chat to start it again.');
  });
  it('the refusal when the marks cannot be read, with lynox support named only on a provisioned instance', () => {
    expect(storeErasureUnreadableRefusal(false)).toBe('lynox could not read whether a store connection is being erased, so nothing was exported. Try again later.');
    expect(storeErasureUnreadableRefusal(true)).toBe('lynox could not read whether a store connection is being erased, so nothing was exported. Try again later. If it keeps failing, ask lynox support.');
  });
});

describe('storeErasureWithhold', () => {
  let dir: string;
  let engineDb: EngineDb;
  let mirrorDb: Database.Database;
  let containment: Containment;
  const mark = (connectionId: string, released = false): void => {
    engineDb.getDb().prepare("INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, deadline, released_at) VALUES (?, 'api', ?, 'owner_remove', 'marked', 0, ?, 'now', 'later', ?)")
      .run(`e-${connectionId}`, connectionId, released ? 'done' : 'failed', released ? 'now' : null);
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-withhold-'));
    engineDb = new EngineDb(join(dir, 'engine.db'), '');
    mirrorDb = new Database(':memory:');
    mirrorDb.exec(HISTORY_MARKERS_DDL);
    containment = new Containment(engineDb.getDb(), new ContainmentMirror(mirrorDb));
    containment.contain({ kind: 'thread', id: 'shop-chat' }, SHOP, 'acme.example');
    containment.contain({ kind: 'thread', id: 'other-chat' }, OTHER, 'acme.example');
  });
  afterEach(() => {
    engineDb.close();
    mirrorDb.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('withholds nothing without an open mark, a released one included', () => {
    mark('shop-x', true);
    const open = readOpenStoreErasures(engineDb.getDb());
    expect(open).toEqual({ connections: new Set(), unknown: false });
    const w = storeErasureWithhold(open, containment);
    expect(w.active).toBe(false);
    expect(w.threads(['shop-chat', 'plain'])).toEqual(new Map());
    expect(w.stamp('unreadable')).toBeNull();
    expect(w.sourceThread('shop-chat')).toBeNull();
  });

  it('withholds the chats, the writes and the stamps of an open mark, with its reason, whatever the switch', () => {
    mark('shop-x');
    const w = storeErasureWithhold(readOpenStoreErasures(engineDb.getDb()), containment);
    expect(w.threads(['shop-chat', 'other-chat', 'plain'])).toEqual(new Map([['shop-chat', 'store_erasure_open']]));
    expect(w.sourceThread('shop-chat')).toBe('store_erasure_open');
    expect(w.sourceThread('other-chat')).toBeNull();
    expect(w.stamp([{ ...SHOP, host: 'acme.example' }])).toBe('store_erasure_open');
    expect(w.stamp([{ ...OTHER, host: 'acme.example' }])).toBeNull();
    // A stamp that cannot be read goes with every erasure.
    expect(w.stamp('unreadable')).toBe('store_erasure_open');
    expect(w.stamp(null)).toBeNull();
    expect(storeErasureExportNote(w.open)).toBe(STORE_ERASURE_EXPORT_NOTE);
  });

  it('withholds a deleted chat\'s writes: the chat is counted from the containment record, not the chat list', () => {
    mark('shop-x');
    const w = storeErasureWithhold(readOpenStoreErasures(engineDb.getDb()), containment);
    expect(w.sourceThreads).toEqual(new Set(['shop-chat']));
  });

  it('fails closed when the marks cannot be read: every contained chat and stamp, with the unreadable reason', () => {
    engineDb.getDb().exec('DROP TABLE containment_erasures');
    const open = readOpenStoreErasures(engineDb.getDb());
    expect(open.unknown).toBe(true);
    const w = storeErasureWithhold(open, containment);
    expect(w.threads(['shop-chat', 'other-chat', 'plain'])).toEqual(new Map([['shop-chat', 'store_erasure_unreadable'], ['other-chat', 'store_erasure_unreadable']]));
    expect(w.stamp([{ ...OTHER, host: 'acme.example' }])).toBe('store_erasure_unreadable');
    expect(storeErasureExportNote(open)).toBe(STORE_ERASURE_UNREADABLE_EXPORT_NOTE);
  });

  it('fails closed when it cannot read which chats are contained: every write that names a chat', () => {
    const w = storeErasureWithhold({ connections: new Set(['shop-x']), unknown: false }, null);
    expect(w.sourceThreads).toBe('all');
    expect(w.sourceThread('plain')).toBe('store_erasure_unreadable');
    expect(w.sourceThread(null)).toBeNull();
    expect(storeErasureWithhold(UNKNOWN_OPEN_STORE_ERASURES, null).threads(['x']).get('x')).toBe('store_erasure_unreadable');
  });

  it('names the subjects a chat created or whose remembered text it wrote', () => {
    const db = engineDb.getDb();
    db.prepare("INSERT INTO subjects (id, kind, name) VALUES ('s1', 'organization', 'Widget Works'), ('s2', 'organization', 'Plain Co'), ('s3', 'organization', 'Gadget Ltd')").run();
    db.prepare("INSERT INTO subject_mints (subject_id, thread_id) VALUES ('s1', 'shop-chat'), ('s2', 'plain')").run();
    const memCols = (db.prepare("SELECT name, \"notnull\" AS nn, dflt_value AS d FROM pragma_table_info('memories')").all() as Array<{ name: string; nn: number; d: unknown }>);
    const required = memCols.filter((c) => c.nn === 1 && c.d === null).map((c) => c.name);
    const values: Record<string, unknown> = Object.fromEntries(required.map((c) => [c, c === 'id' ? 'm1' : 'x']));
    values['id'] = 'm1';
    values['source_thread_id'] = 'shop-chat';
    const cols = Object.keys(values);
    // Only the link is read here: the memory's own references are not part of the fixture.
    db.pragma('foreign_keys = OFF');
    db.prepare(`INSERT INTO memories (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => values[c]));
    db.prepare("INSERT INTO memory_subjects (memory_id, subject_id) VALUES ('m1', 's3')").run();
    expect(subjectsOfThreads(db, new Set(['shop-chat']))).toEqual(new Set(['s1', 's3']));
    expect(subjectsOfThreads(db, new Set())).toEqual(new Set());
    expect(subjectsOfThreads(db, 'all')).toEqual(new Set(['s1', 's2', 's3']));
  });

  it('leaves a withheld chat\'s remembered texts out of the export block, with what links them', () => {
    const held = { thread: (id: unknown) => id === 'shop-chat', subject: (id: unknown) => id === 's1', entity: () => false };
    const out = withholdMemoryTexts({
      'agent-memory.db': { memories: [{ id: 'a1', source_thread_id: 'shop-chat' }, { id: 'a2', source_thread_id: 'plain' }], mentions: [{ memory_id: 'a1' }, { memory_id: 'a2' }], supersedes: [], relations: [] },
      'engine.db': { memories: [{ id: 'm1', source_thread_id: 'shop-chat' }], memory_subjects: [{ memory_id: 'm1', subject_id: 's2' }, { memory_id: 'm9', subject_id: 's1' }, { memory_id: 'm9', subject_id: 's2' }], relationships: [], supersedes: [], subject_cooccurrences: [], subject_mints: [{ thread_id: 'shop-chat', subject_id: 's4' }, { thread_id: 'plain', subject_id: 's5' }] },
    }, held);
    expect(out.memories).toBe(2);
    expect(out.memoryIds).toEqual(new Set(['a1', 'm1']));
    const legacy = out.block['agent-memory.db'] as { memories: Array<{ id: string }>; mentions: Array<{ memory_id: string }> };
    expect(legacy.memories.map((m) => m.id)).toEqual(['a2']);
    expect(legacy.mentions.map((m) => m.memory_id)).toEqual(['a2']);
    const engine = out.block['engine.db'] as { memories: unknown[]; memory_subjects: Array<{ memory_id: string; subject_id: string }>; subject_mints: Array<{ subject_id: string }> };
    expect(engine.memories).toEqual([]);
    expect(engine.memory_subjects).toEqual([{ memory_id: 'm9', subject_id: 's2' }]);
    expect(engine.subject_mints.map((r) => r.subject_id)).toEqual(['s5']);
  });

  it('names the legacy entities only the chats\' memories mention, as the purge deletes them', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE memories (id TEXT PRIMARY KEY, source_thread_id TEXT);
      CREATE TABLE mentions (memory_id TEXT, entity_id TEXT);
      INSERT INTO memories VALUES ('a1', 'shop-chat'), ('a2', 'plain'), ('a3', NULL), ('a4', '');
      INSERT INTO mentions VALUES ('a1', 'e-only'), ('a1', 'e-shared'), ('a2', 'e-shared'), ('a2', 'e-plain'), ('a3', 'e-none'), ('a4', 'e-empty');`);
    try {
      expect(orphanedLegacyEntities(db, new Set(['shop-chat']))).toEqual(new Set(['e-only']));
      expect(orphanedLegacyEntities(db, new Set())).toEqual(new Set());
      // An empty chat id names no chat, as for the memories an export holds back.
      expect(orphanedLegacyEntities(db, 'all')).toEqual(new Set(['e-only', 'e-shared', 'e-plain']));
    } finally {
      db.close();
    }
  });

  it('leaves out the legacy entities the purge deletes, with their cooccurrences and the relations on them', () => {
    const held = { thread: (id: unknown) => id === 'shop-chat', subject: () => false, entity: (id: unknown) => id === 'e-only' };
    const out = withholdMemoryTexts({
      'agent-memory.db': {
        memories: [{ id: 'a1', source_thread_id: 'shop-chat' }, { id: 'a2', source_thread_id: 'plain' }],
        mentions: [{ memory_id: 'a2', entity_id: 'e-shared' }],
        supersedes: [],
        entities: [{ id: 'e-only' }, { id: 'e-shared' }],
        cooccurrences: [{ entity_a_id: 'e-only', entity_b_id: 'e-shared' }, { entity_a_id: 'e-shared', entity_b_id: 'e-plain' }, { entity_a_id: 'e-plain', entity_b_id: 'e-only' }],
        relations: [{ id: 'r1', from_entity_id: 'e-shared', to_entity_id: 'e-only', source_memory_id: 'a2' }, { id: 'r2', from_entity_id: 'e-only', to_entity_id: 'e-plain', source_memory_id: 'a2' }, { id: 'r3', from_entity_id: 'e-shared', to_entity_id: 'e-plain', source_memory_id: 'a2' }],
      },
      'engine.db': { memories: [], memory_subjects: [], relationships: [], supersedes: [], subject_cooccurrences: [], subject_mints: [] },
    }, held);
    const legacy = out.block['agent-memory.db'] as { entities: Array<{ id: string }>; cooccurrences: Array<{ entity_a_id: string; entity_b_id: string }>; relations: Array<{ id: string }> };
    expect(legacy.entities.map((e) => e.id)).toEqual(['e-shared']);
    expect(legacy.cooccurrences).toEqual([{ entity_a_id: 'e-shared', entity_b_id: 'e-plain' }]);
    expect(legacy.relations.map((r) => r.id)).toEqual(['r3']);
  });
});

describe('storeErasureMarkedSince', () => {
  const open = (ids: string[], unknown = false) => ({ connections: new Set(ids), unknown });
  const marks = (o: ReturnType<typeof open>, ids: string[] | null) => ({ open: o, ids: ids === null ? null : new Set(ids) });

  it('reads as open only the marks of a store connection (kind api), not an open row of another kind', () => {
    const db = new Database(':memory:');
    try {
      db.exec("CREATE TABLE containment_erasures (id TEXT, kind TEXT, connection_id TEXT, released_at TEXT); INSERT INTO containment_erasures VALUES ('e1', 'mail', 'shop-x', NULL), ('e2', 'api', 'other-y', 'now');");
      expect(readOpenStoreErasures(db)).toEqual({ connections: new Set(), unknown: false });
    } finally {
      db.close();
    }
  });

  it('reads the ids of every store erasure row, released ones included, and null when they cannot be read', () => {
    const db = new Database(':memory:');
    try {
      db.exec("CREATE TABLE containment_erasures (id TEXT, kind TEXT, released_at TEXT); INSERT INTO containment_erasures VALUES ('e1', 'api', NULL), ('e2', 'api', 'now'), ('e3', 'file', NULL);");
      expect(readStoreErasureIds(db)).toEqual(new Set(['e1', 'e2']));
      db.exec('DROP TABLE containment_erasures');
      expect(readStoreErasureIds(db)).toBeNull();
      expect(readStoreErasureIds(null)).toEqual(new Set());
    } finally {
      db.close();
    }
  });

  it('says nothing changed when nothing did, an open mark and a released one included', () => {
    expect(storeErasureMarkedSince(marks(open(['shop-x']), ['e1', 'e2']), marks(open(['shop-x']), ['e1', 'e2']))).toBe(false);
    // A mark released during the export that was open at its start: its data was held back.
    expect(storeErasureMarkedSince(marks(open(['shop-x']), ['e1']), marks(open([]), ['e1']))).toBe(false);
    expect(storeErasureMarkedSince(marks(open([], true), null), marks(open([], true), null))).toBe(false);
  });

  it('says an erasure began for a new row, released or not, a newly open mark, and marks that became unreadable', () => {
    expect(storeErasureMarkedSince(marks(open([]), ['e1']), marks(open([]), ['e1', 'e2']))).toBe(true);
    expect(storeErasureMarkedSince(marks(open([]), ['e1']), marks(open(['shop-x']), ['e1']))).toBe(true);
    expect(storeErasureMarkedSince(marks(open([]), ['e1']), marks(open([], true), ['e1']))).toBe(true);
    expect(storeErasureMarkedSince(marks(open([]), ['e1']), marks(open([]), null))).toBe(true);
    // Ids unreadable at the start with marks read as known: a new row could not be told.
    expect(storeErasureMarkedSince(marks(open([]), null), marks(open([]), ['e1']))).toBe(true);
  });
});

/**
 * The stamp of what a contained chat writes, the reader it contains, and the erasure's scrub of the
 * store host (`containment.ts`): a stamp is sorted, deduplicated and never empty; a writer's stamp
 * comes from both records and is withheld at the unknown host; a reader of stamped data is
 * contained for every connection of the stamp and keeps an unknown host it had; the scrub replaces
 * every real host of a connection with the unknown one, only while its erasure is open and no chat
 * run in it is live.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { EngineDb } from './engine-db.js';
import {
  Containment, STAMP_HOST_UNKNOWN, STORE_HOST_UNKNOWN, containThreadFromStamp, normalizeStamp, readStamp,
  type ScrubRunStopper, type Stamp,
} from './containment.js';
import { ContainmentMirror, HISTORY_MARKERS_DDL } from './history-markers.js';

const ACME = 'acme.myshopify.com';
const OTHER = 'other.myshopify.com';
const X = { kind: 'api', connectionId: 'shop-x' } as const;
const Y = { kind: 'api', connectionId: 'shop-y' } as const;

let dir: string;
let engineDb: EngineDb;
let mirrorDb: Database.Database;
let mirror: ContainmentMirror;
let store: Containment;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-stamp-'));
  engineDb = new EngineDb(join(dir, 'engine.db'), '');
  mirrorDb = new Database(':memory:');
  mirrorDb.exec(HISTORY_MARKERS_DDL);
  mirror = new ContainmentMirror(mirrorDb);
  store = new Containment(engineDb.getDb(), mirror);
});
afterEach(() => {
  engineDb.close();
  mirrorDb.close();
  rmSync(dir, { recursive: true, force: true });
});

const db = (): Database.Database => engineDb.getDb();
const hosts = (kind: 'thread' | 'bulk_run', id: string, c: { connectionId: string } = X): string[] =>
  (db().prepare('SELECT host FROM contained_store_host WHERE container_kind = ? AND container_id = ? AND connection_id = ? ORDER BY host')
    .all(kind, id, c.connectionId) as { host: string }[]).map((r) => r.host);
const markErasure = (c: { connectionId: string } = X): void => {
  db().prepare("INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, deadline) VALUES (?, 'api', ?, 'owner_remove', 'marked', 0, 'running', 'now', 'later')")
    .run(`e-${c.connectionId}`, c.connectionId);
};
const releaseErasure = (c: { connectionId: string } = X): void => {
  db().prepare("UPDATE containment_erasures SET released_at = 'now' WHERE connection_id = ?").run(c.connectionId);
};
const threads = (): { getThread: (id: string) => { skip_extraction: number } | undefined; updateThread: (id: string, u: { skip_extraction: boolean }) => void; flags: Map<string, number> } => {
  const flags = new Map<string, number>([['reader', 0], ['writer', 0]]);
  return {
    flags,
    getThread: (id) => (flags.has(id) ? { skip_extraction: flags.get(id) ?? 0 } : undefined),
    updateThread: (id, u) => { if (flags.has(id)) flags.set(id, u.skip_extraction ? 1 : 0); },
  };
};

describe('a stamp', () => {
  it('is sorted and deduplicated, and two stamps of the same connections compare equal', () => {
    const a = normalizeStamp([{ ...Y, host: ACME }, { ...X, host: OTHER }, { ...X, host: ACME }, { ...Y, host: ACME }]);
    expect(a).toEqual([{ ...X, host: ACME }, { ...X, host: OTHER }, { ...Y, host: ACME }]);
    expect(normalizeStamp([{ ...X, host: OTHER }, { ...Y, host: ACME }, { ...X, host: ACME }])).toEqual(a);
  });

  it('is never empty, has no empty field and no unknown host', () => {
    expect(() => normalizeStamp([])).toThrow(/never empty/);
    expect(() => normalizeStamp([{ ...X, host: '' }])).toThrow(/needs a kind/);
    expect(() => normalizeStamp([{ kind: 'api', connectionId: '', host: ACME }])).toThrow(/needs a kind/);
    expect(() => normalizeStamp([{ ...X, host: STORE_HOST_UNKNOWN }])).toThrow(/unknown store host/);
  });

  it('reads back from stored JSON, and anything else reads unreadable', () => {
    expect(readStamp(JSON.parse(JSON.stringify([{ ...Y, host: ACME }, { ...X, host: ACME }])))).toEqual([{ ...X, host: ACME }, { ...Y, host: ACME }]);
    for (const bad of [null, 'x', {}, [], [null], [{ kind: 'api', connectionId: 'shop-x' }], [{ ...X, host: 1 }], [{ ...X, host: '' }], [{ ...X, host: STORE_HOST_UNKNOWN }]]) {
      expect(readStamp(bad)).toBe('unreadable');
    }
  });
});

describe('writerStamp', () => {
  it('is clean for a chat contained for nothing, and the stamp of its connections otherwise', () => {
    expect(store.writerStamp('writer')).toBe('clean');
    store.contain({ kind: 'thread', id: 'writer' }, Y, OTHER);
    store.contain({ kind: 'thread', id: 'writer' }, X, ACME);
    expect(store.writerStamp('writer')).toEqual([{ ...X, host: ACME }, { ...Y, host: OTHER }]);
  });

  it('is withheld when any connection has the unknown host: a row without a host, or the copy alone', () => {
    store.contain({ kind: 'thread', id: 'writer' }, X, ACME);
    db().prepare("INSERT INTO contained (container_kind, container_id, kind, connection_id, first_at) VALUES ('thread', 'writer', 'api', 'shop-y', datetime('now'))").run();
    expect(store.writerStamp('writer')).toBe(STAMP_HOST_UNKNOWN);
    mirror.write('copy-only', X);
    expect(store.writerStamp('copy-only')).toBe(STAMP_HOST_UNKNOWN);
  });

  it('throws when the record cannot be read, and without engine.db', () => {
    expect(() => new Containment({ prepare: () => { throw new Error('disk I/O error'); } } as never, null).writerStamp('writer')).toThrow(/disk I\/O/);
    expect(() => new Containment(null, mirror).writerStamp('writer')).toThrow(/no containment store/);
    expect(() => store.writerStamp('')).toThrow(/needs an id/);
  });
});

describe('containThreadFromStamp', () => {
  const stamp: Stamp = normalizeStamp([{ ...X, host: ACME }, { ...Y, host: OTHER }]);

  it('holdsStamp is false for a host the chat does not hold, and for a connection history.db\'s copy lacks', () => {
    store.containFromStamp('reader', stamp);
    expect(store.holdsStamp('reader', stamp)).toBe(true);
    expect(store.holdsStamp('reader', normalizeStamp([{ ...X, host: OTHER }]))).toBe(false);
    db().prepare("INSERT INTO contained (container_kind, container_id, kind, connection_id, first_at) VALUES ('thread', 'engine-only', 'api', 'shop-x', datetime('now'))").run();
    db().prepare("INSERT INTO contained_store_host VALUES ('thread', 'engine-only', 'api', 'shop-x', ?, datetime('now'))").run(ACME);
    expect(store.holdsStamp('engine-only', normalizeStamp([{ ...X, host: ACME }]))).toBe(false);
  });

  it('throws when the rows it wrote do not read back, and leaves the private flag alone', () => {
    const t = threads();
    const silent = { containFromStamp: () => undefined, holdsStamp: () => false } as unknown as Containment;
    expect(() => containThreadFromStamp({ containment: silent, threadStore: t }, 'reader', stamp)).toThrow(/did not hold/);
    expect(t.flags.get('reader')).toBe(0);
  });

  it('contains the reader for every connection of the stamp at its host, copies the contained rows (not the hosts) to history.db, and sets its private flag', () => {
    const t = threads();
    containThreadFromStamp({ containment: store, threadStore: t }, 'reader', stamp);
    expect(hosts('thread', 'reader', X)).toEqual([ACME]);
    expect(hosts('thread', 'reader', Y)).toEqual([OTHER]);
    expect(mirror.connections('reader').map((c) => c.connectionId).sort()).toEqual(['shop-x', 'shop-y']);
    expect(Object.keys(mirror.connections('reader')[0] ?? {}).sort()).toEqual(['connectionId', 'kind']);
    expect(t.flags.get('reader')).toBe(1);
    expect(store.holdsStamp('reader', stamp)).toBe(true);
    expect(store.writerStamp('reader')).toEqual(stamp);
  });

  it('keeps the unknown host of a reader that held a connection without a host row, so it still writes nothing stamped', () => {
    db().prepare("INSERT INTO contained (container_kind, container_id, kind, connection_id, first_at) VALUES ('thread', 'reader', 'api', 'shop-x', datetime('now'))").run();
    containThreadFromStamp({ containment: store, threadStore: threads() }, 'reader', stamp);
    expect(hosts('thread', 'reader', X)).toEqual([STORE_HOST_UNKNOWN, ACME].sort());
    expect(store.writerStamp('reader')).toBe(STAMP_HOST_UNKNOWN);
  });

  it('keeps the unknown host of a reader held by history.db\'s copy alone', () => {
    mirror.write('reader', X);
    containThreadFromStamp({ containment: store, threadStore: threads() }, 'reader', stamp);
    expect(hosts('thread', 'reader', X)).toEqual([STORE_HOST_UNKNOWN, ACME].sort());
    expect(store.writerStamp('reader')).toBe(STAMP_HOST_UNKNOWN);
  });

  it('throws without a reader, a store, a thread store, for an empty stamp, while the connection is erased, and when the flag does not hold', () => {
    const t = threads();
    expect(() => containThreadFromStamp({ containment: store, threadStore: t }, undefined, stamp)).toThrow(/no thread/);
    expect(() => containThreadFromStamp({ containment: null, threadStore: t }, 'reader', stamp)).toThrow(/no containment store/);
    expect(() => containThreadFromStamp({ containment: store, threadStore: null }, 'reader', stamp)).toThrow(/no thread store/);
    expect(() => containThreadFromStamp({ containment: store, threadStore: t }, 'reader', [])).toThrow(/never empty/);
    expect(() => containThreadFromStamp({ containment: store, threadStore: t }, 'gone', stamp)).toThrow(/private flag/);
    markErasure(Y);
    expect(() => containThreadFromStamp({ containment: store, threadStore: t }, 'reader2', stamp)).toThrow(/being erased/);
    expect(hosts('thread', 'reader2', X)).toEqual([]);
  });
});

describe('scrubStoreHost', () => {
  const live = (active: Set<string>): ScrubRunStopper & { aborted: string[][] } => {
    const aborted: string[][] = [];
    return {
      aborted,
      activeIn: (ids) => ids.filter((id) => active.has(id)).map((id) => `run-${id}`),
      abortThreads: (ids) => { aborted.push([...ids]); const out = ids.filter((id) => active.has(id)).map((id) => `run-${id}`); for (const id of ids) active.delete(id); return out; },
      isActive: (runId) => active.has(runId.replace(/^run-/, '')),
    };
  };

  const seed = (): void => {
    store.contain({ kind: 'thread', id: 't1' }, X, ACME);
    store.contain({ kind: 'bulk_run', id: 'r1' }, X, ACME);
    store.contain({ kind: 'thread', id: 't2' }, Y, ACME);
  };

  it('replaces every real host of the connection with the unknown host, keeps the contained rows and the copy, and leaves other connections', async () => {
    seed();
    markErasure();
    await expect(store.scrubStoreHost(X)).resolves.toEqual({ scrubbed: true, containers: 2 });
    expect(hosts('thread', 't1')).toEqual([STORE_HOST_UNKNOWN]);
    expect(hosts('bulk_run', 'r1')).toEqual([STORE_HOST_UNKNOWN]);
    expect(hosts('thread', 't2', Y)).toEqual([ACME]);
    expect(db().prepare("SELECT COUNT(*) AS n FROM contained WHERE connection_id = 'shop-x'").get()).toEqual({ n: 2 });
    expect(mirror.connections('t1').map((c) => c.connectionId)).toEqual(['shop-x']);
    // A second call finds nothing left to scrub.
    await expect(store.scrubStoreHost(X)).resolves.toEqual({ scrubbed: true, containers: 0 });
  });

  it('throws while the connection is not being erased, and once its mark is released', async () => {
    seed();
    await expect(store.scrubStoreHost(X)).rejects.toThrow(/only while the connection is being erased/);
    expect(hosts('thread', 't1')).toEqual([ACME]);
    markErasure();
    releaseErasure();
    await expect(store.scrubStoreHost(X)).rejects.toThrow(/only while the connection is being erased/);
    expect(hosts('thread', 't1')).toEqual([ACME]);
  });

  it('answers agent_running and writes nothing while a chat run in a thread that holds the connection is live', async () => {
    seed();
    markErasure();
    const runs = live(new Set(['t1']));
    const guarded = new Containment(db(), mirror, () => runs);
    await expect(guarded.scrubStoreHost(X)).resolves.toEqual({ scrubbed: false, reason: 'agent_running' });
    expect(hosts('thread', 't1')).toEqual([ACME]);
    expect(runs.aborted).toEqual([]);
    // A live run in a thread that does not hold the connection does not hold the scrub back.
    const elsewhere = new Containment(db(), mirror, () => live(new Set(['t2'])));
    await expect(elsewhere.scrubStoreHost(X)).resolves.toEqual({ scrubbed: true, containers: 2 });
  });

  it('with force aborts the live runs first, then scrubs; a run that stays live throws and writes nothing', async () => {
    seed();
    markErasure();
    const runs = live(new Set(['t1']));
    await expect(new Containment(db(), mirror, () => runs).scrubStoreHost(X, { force: true })).resolves.toEqual({ scrubbed: true, containers: 2 });
    expect(runs.aborted).toEqual([['t1']]);
    expect(hosts('thread', 't1')).toEqual([STORE_HOST_UNKNOWN]);

    store.contain({ kind: 'thread', id: 't3' }, Y, ACME);
    markErasure(Y);
    const stuck: ScrubRunStopper = { activeIn: () => ['run-t2'], abortThreads: () => ['run-t2'], isActive: () => true };
    await expect(new Containment(db(), mirror, () => stuck).scrubStoreHost(Y, { force: true, waitBoundMs: 20 })).rejects.toThrow(/still live/);
    expect(hosts('thread', 't2', Y)).toEqual([ACME]);
  });

  it('after the scrub and the release of the mark, the chat writes nothing stamped and feeds no run, though it may read the store again', async () => {
    seed();
    markErasure();
    await store.scrubStoreHost(X);
    releaseErasure();
    expect(store.writerStamp('t1')).toBe(STAMP_HOST_UNKNOWN);
    expect(store.holds({ kind: 'bulk_run', id: 'r1' }, X, ACME)).toBe(false);
    // Named, not refused: for a chat the unknown host reads like any host, so a later attach of X
    // at another host goes through. The erasure has deleted the chat's content and the profile by
    // then, and that attach adds a real host beside `?`, which still withholds every stamp.
    store.contain({ kind: 'thread', id: 't1' }, X, OTHER);
    expect(hosts('thread', 't1')).toEqual([STORE_HOST_UNKNOWN]);
    expect(store.writerStamp('t1')).toBe(STAMP_HOST_UNKNOWN);
  });

  it('a real host is still refused while the mark is open; only the unknown host gets through (v99)', () => {
    markErasure();
    expect(() => db().prepare("INSERT INTO contained_store_host VALUES ('thread', 't9', 'api', 'shop-x', ?, datetime('now'))").run(ACME)).toThrow(/being erased/);
    db().prepare("INSERT INTO contained_store_host VALUES ('thread', 't9', 'api', 'shop-x', ?, datetime('now'))").run(STORE_HOST_UNKNOWN);
    expect(hosts('thread', 't9')).toEqual([STORE_HOST_UNKNOWN]);
  });
});

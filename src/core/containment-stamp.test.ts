/**
 * The stamp of what a contained chat writes, the reader it contains, and the erasure's scrub of the
 * store host (`containment.ts`): a stamp is sorted, deduplicated and never empty; a writer's stamp
 * comes from both records and is withheld at the unknown host; a reader of stamped data is
 * contained for every connection of the stamp and keeps an unknown host it had; a container that
 * holds a connection at two real hosts holds it at neither; the scrub closes every container of a
 * connection at the erased host alone, only while its erasure is open and no chat run in it is live.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { EngineDb } from './engine-db.js';
import {
  Containment, STAMP_HOST_UNKNOWN, STORE_HOST_ERASED, STORE_HOST_UNKNOWN, StoreAttachHostError, connectionStateOf, containRunFromRun, containRunFromThread,
  containThreadFromStamp, normalizeStamp, readStamp, runTargetLock, type ScrubRunStopper, type Stamp,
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
    expect(() => normalizeStamp([{ ...X, host: STORE_HOST_UNKNOWN }])).toThrow(/unknown or erased store host/);
    expect(() => normalizeStamp([{ ...X, host: STORE_HOST_ERASED }])).toThrow(/unknown or erased store host/);
  });

  it('reads back from stored JSON, and anything else reads unreadable', () => {
    expect(readStamp(JSON.parse(JSON.stringify([{ ...Y, host: ACME }, { ...X, host: ACME }])))).toEqual([{ ...X, host: ACME }, { ...Y, host: ACME }]);
    for (const bad of [null, 'x', {}, [], [null], [{ kind: 'api', connectionId: 'shop-x' }], [{ ...X, host: 1 }], [{ ...X, host: '' }], [{ ...X, host: STORE_HOST_UNKNOWN }], [{ ...X, host: STORE_HOST_ERASED }]]) {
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

describe('a connection held at two real hosts', () => {
  // Connection X moved from ACME to OTHER: t-old read ACME, t-new reads OTHER.
  const moved = (): void => {
    store.contain({ kind: 'thread', id: 't-old' }, X, ACME);
    store.contain({ kind: 'thread', id: 't-new' }, X, OTHER);
    expect(store.attachRefusal({ kind: 'thread', id: 't-old' }, X, OTHER)).toBe('other_host');
  };
  const closed = (id: string): void => {
    expect(hosts('thread', id)).toEqual([ACME, OTHER].sort());
    for (const h of [ACME, OTHER]) {
      expect(store.attachRefusal({ kind: 'thread', id }, X, h)).toBe('other_host');
      expect(store.holds({ kind: 'thread', id }, X, h)).toBe(false);
    }
    expect(() => store.contain({ kind: 'thread', id }, X, OTHER)).toThrow(StoreAttachHostError);
  };

  it('a reader of the other side\'s stamp is refused at both hosts and holds neither', () => {
    moved();
    store.containFromStamp('t-old', [{ ...X, host: OTHER }]);
    closed('t-old');
  });

  it('a reader of the other side\'s chat is refused at both hosts and holds neither', () => {
    moved();
    store.containFromThread('t-new', 't-old');
    closed('t-old');
  });

  it('a chat at one real host, or at the unknown host beside it, still attaches and holds there', () => {
    moved();
    expect(store.attachRefusal({ kind: 'thread', id: 't-new' }, X, OTHER)).toBeNull();
    expect(store.holds({ kind: 'thread', id: 't-new' }, X, OTHER)).toBe(true);
    db().prepare("INSERT INTO contained_store_host VALUES ('thread', 't-new', 'api', 'shop-x', ?, datetime('now'))").run(STORE_HOST_UNKNOWN);
    expect(store.attachRefusal({ kind: 'thread', id: 't-new' }, X, OTHER)).toBeNull();
    expect(store.holds({ kind: 'thread', id: 't-new' }, X, OTHER)).toBe(true);
  });

  it('a run planned from such a chat is still refused for its two connections, at either host', () => {
    moved();
    store.containFromThread('t-new', 't-old');
    containRunFromThread(db(), mirror, 't-old', 'r-moved');
    for (const h of [ACME, OTHER]) expect(runTargetLock(db(), 'r-moved', `http:${h}`)).toEqual({ kind: 'refused', cause: 'connections' });
  });

  it('a chat at the unknown host that reads one side is bound to it: refused at the other host and holds it not, while a chat at the unknown host alone reads on', () => {
    store.contain({ kind: 'thread', id: 't-src' }, X, ACME);
    db().prepare("INSERT INTO contained (container_kind, container_id, kind, connection_id, first_at) VALUES ('thread', 't-legacy', 'api', 'shop-x', datetime('now'))").run();
    db().prepare("INSERT INTO contained_store_host VALUES ('thread', 't-legacy', 'api', 'shop-x', ?, datetime('now'))").run(STORE_HOST_UNKNOWN);
    mirror.write('t-legacy', X);
    expect(store.attachRefusal({ kind: 'thread', id: 't-legacy' }, X, OTHER)).toBeNull();
    expect(store.holds({ kind: 'thread', id: 't-legacy' }, X, OTHER)).toBe(true);
    store.containFromThread('t-src', 't-legacy');
    expect(hosts('thread', 't-legacy')).toEqual([STORE_HOST_UNKNOWN, ACME].sort());
    expect(store.attachRefusal({ kind: 'thread', id: 't-legacy' }, X, OTHER)).toBe('other_host');
    expect(store.holds({ kind: 'thread', id: 't-legacy' }, X, OTHER)).toBe(false);
    expect(store.attachRefusal({ kind: 'thread', id: 't-legacy' }, X, ACME)).toBeNull();
    expect(store.holds({ kind: 'thread', id: 't-legacy' }, X, ACME)).toBe(true);
  });
});

describe('the host state of a connection decides both gates', () => {
  // A = ACME, B = OTHER. Per host set: [chat at A, chat at B, run at A, run at B].
  // `attach+`: attachRefusal null and holds true · `attach-`: null and holds false · `refuse`: other_host and holds false.
  type Cell = 'attach+' | 'attach-' | 'refuse';
  const R: Cell = 'refuse';
  const TABLE: ReadonlyArray<readonly [string, Cell, Cell, Cell, Cell]> = [
    ['', 'attach-', 'attach-', 'attach-', 'attach-'],
    ['?', 'attach+', 'attach+', R, R],
    ['!', R, R, R, R],
    ['A', 'attach+', R, 'attach+', R],
    ['B', R, 'attach+', R, 'attach+'],
    ['?!', R, R, R, R],
    ['?A', 'attach+', R, 'attach-', R],
    ['?B', R, 'attach+', R, 'attach-'],
    ['!A', R, R, R, R],
    ['!B', R, R, R, R],
    ['AB', R, R, R, R],
    ['?!A', R, R, R, R],
    ['?!B', R, R, R, R],
    ['?AB', R, R, R, R],
    ['!AB', R, R, R, R],
    ['?!AB', R, R, R, R],
  ];
  const HOST: Record<string, string> = { '?': STORE_HOST_UNKNOWN, '!': STORE_HOST_ERASED, A: ACME, B: OTHER };

  it('covers every subset of the unknown, the erased and two real hosts once', () => {
    const all = Array.from({ length: 16 }, (_, m) => [...'?!AB'].filter((_, b) => (m >> b) & 1).join(''));
    expect(TABLE.map(([s]) => s).sort()).toEqual(all.sort());
  });

  it('answers attachRefusal and holds, for a chat and a run, at either host, as the table says', () => {
    // The erasure writes the first erased host of the connection; every later one is a copy.
    markErasure();
    db().prepare("INSERT INTO contained_store_host VALUES ('thread', 'seed', 'api', 'shop-x', ?, datetime('now'))").run(STORE_HOST_ERASED);
    releaseErasure();
    TABLE.forEach(([set, ...cells], i) => {
      for (const kind of ['thread', 'bulk_run'] as const) {
        const id = `${kind}-${i}`;
        db().prepare("INSERT INTO contained (container_kind, container_id, kind, connection_id, first_at) VALUES (?, ?, 'api', 'shop-x', datetime('now'))").run(kind, id);
        for (const h of set) db().prepare("INSERT INTO contained_store_host VALUES (?, ?, 'api', 'shop-x', ?, datetime('now'))").run(kind, id, HOST[h]);
        if (kind === 'thread') mirror.write(id, X);
        const [atA, atB] = kind === 'thread' ? [cells[0], cells[1]] : [cells[2], cells[3]];
        for (const [host, cell] of [[ACME, atA], [OTHER, atB]] as const) {
          const got = `${String(store.attachRefusal({ kind, id }, X, host))}/${String(store.holds({ kind, id }, X, host))}`;
          const want = cell === 'attach+' ? 'null/true' : cell === 'attach-' ? 'null/false' : 'other_host/false';
          expect(`${kind} {${set}} at ${host}: ${got}`).toBe(`${kind} {${set}} at ${host}: ${want}`);
        }
      }
    });
  });

  it('attachRefusal, holds and contain read the host rows only through connectionStateOf', () => {
    const src = readFileSync(fileURLToPath(new URL('./containment.ts', import.meta.url)), 'utf-8');
    for (const head of ['  attachRefusal(container', '  holds(container', '  contain(container']) {
      const start = src.indexOf(head);
      expect(start).toBeGreaterThan(0);
      const end = src.indexOf('\n  }\n', start);
      expect(end).toBeGreaterThan(start);
      const body = src.slice(start, end);
      expect(body.split('hostsOf(').length - 1).toBe(1);
      expect(body.split('connectionStateOf(hostsOf(').length - 1).toBe(1);
      expect(body).not.toMatch(/\.has\(|\.size\b|\.includes\(|contained_store_host|notAStoreHost|storeConnectionsOf\(|threadStoreConnections\(/);
      if (head !== '  contain(container') expect(body).not.toMatch(/STORE_HOST_/);
    }
  });
});

describe('what an attach or a copy leaves, from each host state', () => {
  // The state a chat's host rows for X read as after `contain` at A, and after a copy from a chat at A.
  const label = (id: string): string => {
    const s = connectionStateOf(new Set(hosts('thread', id)));
    if (s.kind !== 'bound') return s.kind;
    return `bound ${s.host === ACME ? 'A' : 'B'}${s.unknown ? '?' : ''}`;
  };
  const HOST: Record<string, string> = { '?': STORE_HOST_UNKNOWN, '!': STORE_HOST_ERASED, A: ACME, B: OTHER };
  // start · after contain at A · after a copy from a chat at A
  const TABLE: ReadonlyArray<readonly [string, string, string]> = [
    ['fresh', 'bound A', 'bound A'],
    ['copy only', 'bound A?', 'bound A?'],
    ['', 'bound A?', 'bound A?'],
    ['?', 'bound A?', 'bound A?'],
    ['!', 'refused', 'erased'],
    ['A', 'bound A', 'bound A'],
    ['B', 'refused', 'conflict'],
    ['?A', 'bound A?', 'bound A?'],
    ['?B', 'refused', 'conflict'],
    ['AB', 'refused', 'conflict'],
  ];
  const start = (id: string, set: string): void => {
    if (set === 'fresh') return;
    if (set === 'copy only') { mirror.write(id, X); return; }
    db().prepare("INSERT INTO contained (container_kind, container_id, kind, connection_id, first_at) VALUES ('thread', ?, 'api', 'shop-x', datetime('now'))").run(id);
    for (const h of set) db().prepare("INSERT INTO contained_store_host VALUES ('thread', ?, 'api', 'shop-x', ?, datetime('now'))").run(id, HOST[h]);
    mirror.write(id, X);
  };

  it('binds a chat to the host it first attaches at or copies, and leaves erased, conflicting and foreign states closed, as the table says', () => {
    markErasure();
    db().prepare("INSERT INTO contained_store_host VALUES ('thread', 'seed', 'api', 'shop-x', ?, datetime('now'))").run(STORE_HOST_ERASED);
    releaseErasure();
    store.contain({ kind: 'thread', id: 'src' }, X, ACME);
    TABLE.forEach(([set, afterAttach, afterCopy], i) => {
      start(`a-${i}`, set);
      let attached = 'refused';
      try {
        store.contain({ kind: 'thread', id: `a-${i}` }, X, ACME);
        attached = label(`a-${i}`);
      } catch (err) {
        expect(err).toBeInstanceOf(StoreAttachHostError);
      }
      expect(`{${set}} contain at A: ${attached}`).toBe(`{${set}} contain at A: ${afterAttach}`);
      start(`c-${i}`, set);
      store.containFromThread('src', `c-${i}`);
      expect(`{${set}} copy from A: ${label(`c-${i}`)}`).toBe(`{${set}} copy from A: ${afterCopy}`);
    });
  });

  it('a chat at the unknown host alone that attaches at B is bound there: refused at another host, and a copy from A then conflicts', () => {
    start('t', '?');
    store.contain({ kind: 'thread', id: 't' }, X, OTHER);
    expect(hosts('thread', 't')).toEqual([STORE_HOST_UNKNOWN, OTHER].sort());
    expect(store.attachRefusal({ kind: 'thread', id: 't' }, X, 'third.myshopify.com')).toBe('other_host');
    expect(store.holds({ kind: 'thread', id: 't' }, X, 'third.myshopify.com')).toBe(false);
    expect(store.holds({ kind: 'thread', id: 't' }, X, OTHER)).toBe(true);
    store.contain({ kind: 'thread', id: 'src' }, X, ACME);
    store.containFromThread('src', 't');
    expect(label('t')).toBe('conflict');
  });

  it('a first attach whose copy cannot be read binds the chat as well, beside the unknown host', () => {
    const blind = new Containment(db(), { connections: () => { throw new Error('copy unreadable'); }, write: () => undefined } as unknown as ContainmentMirror);
    blind.contain({ kind: 'thread', id: 't' }, X, OTHER);
    expect(hosts('thread', 't')).toEqual([STORE_HOST_UNKNOWN, OTHER].sort());
    expect(blind.attachRefusal({ kind: 'thread', id: 't' }, X, ACME)).toBe('other_host');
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
  /** A store whose run stopper sees no live run. */
  const idle = (): Containment => new Containment(db(), mirror, () => live(new Set()));

  it('closes every container of the connection at the erased host alone, keeps the contained rows and the copy, and leaves other connections', async () => {
    seed();
    markErasure();
    await expect(idle().scrubStoreHost(X)).resolves.toEqual({ scrubbed: true, containers: 2 });
    expect(hosts('thread', 't1')).toEqual([STORE_HOST_ERASED]);
    expect(hosts('bulk_run', 'r1')).toEqual([STORE_HOST_ERASED]);
    expect(hosts('thread', 't2', Y)).toEqual([ACME]);
    expect(db().prepare("SELECT COUNT(*) AS n FROM contained WHERE connection_id = 'shop-x'").get()).toEqual({ n: 2 });
    expect(mirror.connections('t1').map((c) => c.connectionId)).toEqual(['shop-x']);
    // A second call finds nothing left to close.
    await expect(idle().scrubStoreHost(X)).resolves.toEqual({ scrubbed: true, containers: 0 });
  });

  it('closes a chat at the unknown host, one without a host row, and one held by history.db\'s copy alone', async () => {
    db().prepare("INSERT INTO contained (container_kind, container_id, kind, connection_id, first_at) VALUES ('thread', 'legacy', 'api', 'shop-x', datetime('now'))").run();
    db().prepare("INSERT INTO contained_store_host VALUES ('thread', 'legacy', 'api', 'shop-x', ?, datetime('now'))").run(STORE_HOST_UNKNOWN);
    db().prepare("INSERT INTO contained (container_kind, container_id, kind, connection_id, first_at) VALUES ('thread', 'hostless', 'api', 'shop-x', datetime('now'))").run();
    mirror.write('copy-only', X);
    markErasure();
    await expect(idle().scrubStoreHost(X)).resolves.toEqual({ scrubbed: true, containers: 3 });
    expect(hosts('thread', 'legacy')).toEqual([STORE_HOST_ERASED]);
    expect(hosts('thread', 'hostless')).toEqual([STORE_HOST_ERASED]);
    expect(hosts('thread', 'copy-only')).toEqual([STORE_HOST_ERASED]);
  });

  it('closes a run without a host row, the row an engine of before hosts were recorded leaves', async () => {
    db().prepare("INSERT INTO contained (container_kind, container_id, kind, connection_id, first_at) VALUES ('bulk_run', 'hostless-run', 'api', 'shop-x', datetime('now'))").run();
    markErasure();
    await expect(idle().scrubStoreHost(X)).resolves.toEqual({ scrubbed: true, containers: 1 });
    expect(hosts('bulk_run', 'hostless-run')).toEqual([STORE_HOST_ERASED]);
  });

  it('throws while the connection is not being erased, and once its mark is released', async () => {
    seed();
    await expect(idle().scrubStoreHost(X)).rejects.toThrow(/only while the connection is being erased/);
    expect(hosts('thread', 't1')).toEqual([ACME]);
    markErasure();
    releaseErasure();
    await expect(idle().scrubStoreHost(X)).rejects.toThrow(/only while the connection is being erased/);
    expect(hosts('thread', 't1')).toEqual([ACME]);
  });

  it('without the engine\'s run stopper it cannot tell whether a run is live: agent_running, and a throw with force', async () => {
    seed();
    markErasure();
    await expect(store.scrubStoreHost(X)).resolves.toEqual({ scrubbed: false, reason: 'agent_running' });
    await expect(new Containment(db(), mirror, () => null).scrubStoreHost(X, { force: true })).rejects.toThrow(/no run stopper/);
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
    expect(hosts('thread', 't1')).toEqual([STORE_HOST_ERASED]);

    markErasure(Y);
    const stuck: ScrubRunStopper = { activeIn: () => ['run-t2'], abortThreads: () => ['run-t2'], isActive: () => true };
    await expect(new Containment(db(), mirror, () => stuck).scrubStoreHost(Y, { force: true, waitBoundMs: 20 })).rejects.toThrow(/still live/);
    expect(hosts('thread', 't2', Y)).toEqual([ACME]);
  });

  it('with force waits for an aborted run that ends a little later, and throws for one that ends only after the bound', async () => {
    seed();
    markErasure();
    // As the engine's own runs: the abort only signals, and the run leaves the active set when it unwinds.
    const unwinding = (endsAfterMs: number): ScrubRunStopper => {
      const active = new Set(['t1']);
      return {
        activeIn: (ids) => ids.filter((id) => active.has(id)).map((id) => `run-${id}`),
        abortThreads: (ids) => {
          const out = ids.filter((id) => active.has(id)).map((id) => `run-${id}`);
          setTimeout(() => { active.clear(); }, endsAfterMs);
          return out;
        },
        isActive: (runId) => active.has(runId.replace(/^run-/, '')),
      };
    };
    await expect(new Containment(db(), mirror, () => unwinding(200)).scrubStoreHost(X, { force: true, waitBoundMs: 50 })).rejects.toThrow(/still live/);
    expect(hosts('thread', 't1')).toEqual([ACME]);
    await expect(new Containment(db(), mirror, () => unwinding(30)).scrubStoreHost(X, { force: true, waitBoundMs: 2_000 })).resolves.toEqual({ scrubbed: true, containers: 2 });
    expect(hosts('thread', 't1')).toEqual([STORE_HOST_ERASED]);
  });

  it('after the scrub and the release of the mark, a run the stopper did not see cannot attach the connection again, at the old host or a new one', async () => {
    seed();
    markErasure();
    await idle().scrubStoreHost(X);
    releaseErasure();
    // A workflow step or a spawned agent of t1 still running: the owner connects a profile with the
    // same id to another store, and the step asks the funnel to attach it.
    for (const host of [OTHER, ACME, STORE_HOST_UNKNOWN]) {
      expect(store.attachRefusal({ kind: 'thread', id: 't1' }, X, host)).toBe('other_host');
      expect(() => store.contain({ kind: 'thread', id: 't1' }, X, host)).toThrow(StoreAttachHostError);
      expect(store.holds({ kind: 'thread', id: 't1' }, X, host)).toBe(false);
    }
    expect(store.holds({ kind: 'bulk_run', id: 'r1' }, X, ACME)).toBe(false);
    expect(store.writerStamp('t1')).toBe(STAMP_HOST_UNKNOWN);
  });

  it('the erased host dominates a real host that a copy adds later: the chat holds the connection at no host and writes nothing stamped, though it may read the new store\'s table', async () => {
    seed();
    markErasure();
    await idle().scrubStoreHost(X);
    releaseErasure();
    // Another chat holds X at a new store; t1 reads a table it wrote.
    store.contain({ kind: 'thread', id: 'fresh' }, X, OTHER);
    store.containFromStamp('t1', normalizeStamp([{ ...X, host: OTHER }]));
    // The unknown host is written first, as for any reader that cannot be shown a host; beside the
    // erased one it changes nothing.
    expect(hosts('thread', 't1')).toEqual([STORE_HOST_ERASED, STORE_HOST_UNKNOWN, OTHER].sort());
    expect(store.holds({ kind: 'thread', id: 't1' }, X, OTHER)).toBe(false);
    expect(store.attachRefusal({ kind: 'thread', id: 't1' }, X, OTHER)).toBe('other_host');
    expect(store.writerStamp('t1')).toBe(STAMP_HOST_UNKNOWN);
    // Only the read-back of what the reader was contained for: it may be shown the table, and it
    // still attaches nothing.
    expect(store.holdsStamp('t1', normalizeStamp([{ ...X, host: OTHER }]))).toBe(true);
  });

  it('a second erasure closes a closed container again once a copy added a host beside the erased one', async () => {
    seed();
    markErasure();
    await idle().scrubStoreHost(X);
    releaseErasure();
    store.contain({ kind: 'thread', id: 'fresh' }, X, OTHER);
    store.containFromStamp('t1', normalizeStamp([{ ...X, host: OTHER }]));
    db().prepare("INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, deadline) VALUES ('e-second', 'api', ?, 'owner_remove', 'marked', 0, 'running', 'now', 'later')").run(X.connectionId);
    await expect(idle().scrubStoreHost(X)).resolves.toEqual({ scrubbed: true, containers: 2 });
    expect(hosts('thread', 't1')).toEqual([STORE_HOST_ERASED]);
    expect(hosts('thread', 'fresh')).toEqual([STORE_HOST_ERASED]);
  });

  it('a live run in a chat that only history.db\'s copy holds answers agent_running, and with force it is aborted', async () => {
    mirror.write('copy-only', X);
    markErasure();
    const runs = live(new Set(['copy-only']));
    await expect(new Containment(db(), mirror, () => runs).scrubStoreHost(X)).resolves.toEqual({ scrubbed: false, reason: 'agent_running' });
    expect(hosts('thread', 'copy-only')).toEqual([]);
    await expect(new Containment(db(), mirror, () => runs).scrubStoreHost(X, { force: true })).resolves.toEqual({ scrubbed: true, containers: 1 });
    expect(runs.aborted).toEqual([['copy-only']]);
    expect(hosts('thread', 'copy-only')).toEqual([STORE_HOST_ERASED]);
  });

  it('a chat that reads one only history.db\'s copy holds, after the erasure closed it, is closed as well', async () => {
    mirror.write('copy-only', X);
    markErasure();
    await idle().scrubStoreHost(X);
    releaseErasure();
    store.containFromThread('copy-only', 'reader');
    expect(hosts('thread', 'reader')).toEqual([STORE_HOST_ERASED]);
    expect(store.attachRefusal({ kind: 'thread', id: 'reader' }, X, OTHER)).toBe('other_host');
    expect(store.holds({ kind: 'thread', id: 'reader' }, X, OTHER)).toBe(false);
  });

  it('a connection only history.db\'s copy holds, whose host rows cannot be read, is read as closed, and the copy is refused', () => {
    mirror.write('copy-only', X);
    const real = db();
    const failing = new Proxy(real, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (sql.startsWith('SELECT host FROM contained_store_host')) throw new Error('disk I/O error');
            return target.prepare(sql);
          };
        }
        const value: unknown = Reflect.get(target, prop);
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    // The copy would write the erased host, which the erasure never wrote for X: refused, nothing shown.
    expect(() => new Containment(failing, mirror).containFromThread('copy-only', 'reader')).toThrow(/only the erasure/);
    expect(hosts('thread', 'reader')).toEqual([]);
  });

  it('a reader only history.db\'s copy holds, whose host rows cannot be read, still gets the unknown host before a stamp\'s host', () => {
    mirror.write('reader', X);
    const real = db();
    const failing = new Proxy(real, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (sql.startsWith('SELECT host FROM contained_store_host')) throw new Error('disk I/O error');
            return target.prepare(sql);
          };
        }
        const value: unknown = Reflect.get(target, prop);
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    new Containment(failing, mirror).containFromStamp('reader', normalizeStamp([{ ...X, host: ACME }]));
    expect(hosts('thread', 'reader')).toEqual([STORE_HOST_UNKNOWN, ACME].sort());
    expect(store.writerStamp('reader')).toBe(STAMP_HOST_UNKNOWN);
  });

  it('a run planned from a closed chat, an undo of a closed run and a chat that reads a closed one carry the erased host, and the run is refused', async () => {
    seed();
    markErasure();
    await idle().scrubStoreHost(X);
    releaseErasure();
    containRunFromThread(db(), mirror, 't1', 'r-new');
    containRunFromRun(db(), 'r1', 'r-undo');
    store.containFromThread('t1', 'reader');
    expect(hosts('bulk_run', 'r-new')).toEqual([STORE_HOST_ERASED]);
    expect(hosts('bulk_run', 'r-undo')).toEqual([STORE_HOST_ERASED]);
    expect(hosts('thread', 'reader')).toEqual([STORE_HOST_ERASED]);
    expect(runTargetLock(db(), 'r-new', `http:${ACME}`)).toEqual({ kind: 'refused', cause: 'unknown_host' });
    expect(store.attachRefusal({ kind: 'thread', id: 'reader' }, X, OTHER)).toBe('other_host');
  });

  it('while the mark is open only the erased host gets through, the unknown host and a real host are refused; without a mark the erased host is refused until the erasure wrote it (v99)', () => {
    expect(() => db().prepare("INSERT INTO contained_store_host VALUES ('thread', 't9', 'api', 'shop-x', ?, datetime('now'))").run(STORE_HOST_ERASED)).toThrow(/only the erasure/);
    markErasure();
    expect(() => db().prepare("INSERT INTO contained_store_host VALUES ('thread', 't9', 'api', 'shop-x', ?, datetime('now'))").run(ACME)).toThrow(/being erased/);
    expect(() => db().prepare("INSERT INTO contained_store_host VALUES ('thread', 't9', 'api', 'shop-x', ?, datetime('now'))").run(STORE_HOST_UNKNOWN)).toThrow(/being erased/);
    db().prepare("INSERT INTO contained_store_host VALUES ('thread', 't9', 'api', 'shop-x', ?, datetime('now'))").run(STORE_HOST_ERASED);
    expect(hosts('thread', 't9')).toEqual([STORE_HOST_ERASED]);
    // Another connection is not held back by X's mark, and gets no erased host either.
    expect(() => db().prepare("INSERT INTO contained_store_host VALUES ('thread', 't9', 'api', 'shop-y', ?, datetime('now'))").run(STORE_HOST_ERASED)).toThrow(/only the erasure/);
    // Once the erasure has written it, a copy may carry it on after the mark is released.
    releaseErasure();
    db().prepare("INSERT INTO contained_store_host VALUES ('thread', 't10', 'api', 'shop-x', ?, datetime('now'))").run(STORE_HOST_ERASED);
    expect(hosts('thread', 't10')).toEqual([STORE_HOST_ERASED]);
  });
});

/**
 * The erasure of one store connection's contained data, as far as it is built: the mark and the
 * trigger under it, the preconditions of `begin`, the frozen containers, one runner per row, the
 * abort of the chat turns, and the resume after a restart. Real engine.db and a real history.db
 * copy; the deletion itself is not built yet, so every run stops at `enumerated` with its mark set.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { EngineDb } from './engine-db.js';
import { ApiStore, accessTokenKey, type ApiProfile } from './api-store.js';
import { Containment, containRunFromRun, containRunFromThread, containThreadFrom } from './containment.js';
import { ContainmentMirror, HISTORY_MARKERS_DDL } from './history-markers.js';
import { tokenFingerprint } from './oauth-refresh-failure.js';
import { flattenPrompt } from './prompt-value.js';
import type { PromptText } from '../types/agent.js';
import { beginStoreConnect, endStoreConnect, holdStoreRefreshForTests, resetStoreRefreshForTests } from './store-token-refresh.js';
import {
  CONTAINMENT_ERASURE_PHASES, ContainmentErasure, containmentErasureEnabled, erasureOpenInFile, failedErasureNote, isStoreProfileId, phaseNo,
  setContainmentErasureForTests, type ContainmentErasurePhase, type ErasureRunStopper,
} from './containment-erasure.js';

// Read before any test sets it: the switch is off until it is turned on.
const SWITCH_AT_LOAD = containmentErasureEnabled();

const X = 'shop-acme';
const Y = 'shop-other';
const ORIGIN = 'https://acme.myshopify.com';
const TOKEN = 'shpat-acme-value';

function storeProfile(id: string = X, shop = 'acme', over: Partial<ApiProfile> = {}): ApiProfile {
  return {
    id, name: id, base_url: `https://${shop}.myshopify.com`, description: 'store',
    auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop }, client_id_key: 'S_CID', client_secret_key: 'S_CSECRET' } },
    custom_endpoint_ack: { accepted: true, hosts: [`${shop}.myshopify.com`], accepted_at: '2026-10-18T00:00:00.000Z' },
    ...over,
  } as ApiProfile;
}

function plainProfile(id: string): ApiProfile {
  return {
    id, name: id, base_url: `https://${id}.example/v1`, description: id,
    auth: { type: 'bearer', vault_keys: [`${id.toUpperCase()}_KEY`] },
    custom_endpoint_ack: { accepted: true, hosts: [`${id}.example`], accepted_at: '2026-10-18T00:00:00.000Z' },
  } as ApiProfile;
}

let dir: string;
let engine: EngineDb;
let history: Database.Database;
let mirror: ContainmentMirror;
let containment: Containment;
let store: ApiStore;
let vault: Map<string, string>;
let restoreSwitch: () => void;
let stderr: ReturnType<typeof vi.spyOn>;

function erasureWith(over: { runs?: ErasureRunStopper | null; waitBoundMs?: number; db?: Database.Database } = {}): ContainmentErasure {
  return new ContainmentErasure({
    db: over.db ?? engine.getDb(),
    mirror,
    apiStore: () => store,
    containment: () => containment,
    secretStore: () => ({ resolve: (n: string) => vault.get(n) ?? null }) as never,
    runs: () => over.runs ?? null,
    waitBoundMs: over.waitBoundMs ?? 30,
  });
}

const rows = (): Array<Record<string, unknown>> => engine.getDb().prepare('SELECT * FROM containment_erasures ORDER BY marked_at, id').all() as Array<Record<string, unknown>>;
const openMarks = (): number => (engine.getDb().prepare('SELECT COUNT(*) AS n FROM containment_erasures WHERE released_at IS NULL').get() as { n: number }).n;
const containedOf = (connectionId: string): Array<{ container_kind: string; container_id: string }> =>
  engine.getDb().prepare('SELECT container_kind, container_id FROM contained WHERE connection_id = ? ORDER BY container_kind, container_id').all(connectionId) as never;

/** Waits until the row reached `phase` (or the run ended). */
async function untilPhase(e: ContainmentErasure, id: string, phase: ContainmentErasurePhase): Promise<void> {
  await e.runOnce(id);
  expect(e.read(id)?.phase).toBe(phase);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-containment-erasure-'));
  engine = new EngineDb(join(dir, 'engine.db'), '');
  history = new Database(join(dir, 'history.db'));
  history.exec(HISTORY_MARKERS_DDL);
  mirror = new ContainmentMirror(history);
  containment = new Containment(engine.getDb(), mirror);
  store = new ApiStore();
  expect(store.register(storeProfile())).toBe(true);
  expect(store.register(storeProfile(Y, 'other'))).toBe(true);
  vault = new Map([[accessTokenKey(X), TOKEN]]);
  restoreSwitch = setContainmentErasureForTests(true);
  resetStoreRefreshForTests();
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  stderr.mockRestore();
  restoreSwitch();
  resetStoreRefreshForTests();
  engine.close();
  history.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('the switch', () => {
  it('is off until something turns it on (kills: switch default on)', () => {
    expect(SWITCH_AT_LOAD).toBe(false);
  });

  it('off: begin writes nothing and answers off', () => {
    restoreSwitch();
    const off = setContainmentErasureForTests(false);
    try {
      expect(erasureWith().begin(X)).toEqual({ kind: 'off' });
      expect(rows()).toEqual([]);
    } finally {
      off();
    }
  });
});

describe('the mark refuses every writer of a contained row for its connection', () => {
  /** A mark for X, set by `begin`; its run ends at `enumerated` and the mark stays. */
  async function markX(): Promise<string> {
    const e = erasureWith();
    const begun = e.begin(X);
    expect(begun.kind).toBe('started');
    const id = begun.kind === 'started' ? begun.id : '';
    await e.runOnce(id);
    expect(openMarks()).toBe(1);
    return id;
  }

  it('contain of a thread for X throws, writes no row in either record, and Y is still contained (kills: drop the mark INSERT)', async () => {
    await markX();
    expect(() => containment.contain({ kind: 'thread', id: 't-new' }, { kind: 'api', connectionId: X }, 'acme.myshopify.com')).toThrow(/connection is being erased/);
    expect(containedOf(X)).toEqual([]);
    expect(mirror.connections('t-new')).toEqual([]);
    containment.contain({ kind: 'thread', id: 't-new' }, { kind: 'api', connectionId: Y }, 'acme.myshopify.com');
    expect(containedOf(Y)).toEqual([{ container_kind: 'thread', container_id: 't-new' }]);
  });

  it('contain of a bulk run for X throws and writes no row', async () => {
    await markX();
    expect(() => containment.contain({ kind: 'bulk_run', id: 'run-new' }, { kind: 'api', connectionId: X }, 'acme.myshopify.com')).toThrow(/connection is being erased/);
    expect(containedOf(X)).toEqual([]);
  });

  it('containFromThread and containThreadFrom from a thread contained for X throw and contain the reader for nothing', async () => {
    containment.contain({ kind: 'thread', id: 't-src' }, { kind: 'api', connectionId: X }, 'acme.myshopify.com');
    await markX();
    expect(() => containment.containFromThread('t-src', 't-reader')).toThrow(/connection is being erased/);
    const threadStore = { getThread: () => ({ skip_extraction: 1 }), updateThread: () => undefined } as never;
    expect(() => containThreadFrom({ containment, threadStore }, 't-src', 't-reader2')).toThrow(/connection is being erased/);
    expect(containedOf(X)).toEqual([{ container_kind: 'thread', container_id: 't-src' }]);
    expect(mirror.connections('t-reader')).toEqual([]);
  });

  it('containRunFromThread aborts the transaction that plans the run: neither the row nor the plan lands', async () => {
    containment.contain({ kind: 'thread', id: 't-plan' }, { kind: 'api', connectionId: X }, 'acme.myshopify.com');
    await markX();
    const db = engine.getDb();
    db.exec('CREATE TABLE plan_probe (id TEXT)');
    expect(() => db.transaction(() => {
      containRunFromThread(db, mirror, 't-plan', 'run-planned');
      db.prepare("INSERT INTO plan_probe (id) VALUES ('run-planned')").run();
    })()).toThrow(/connection is being erased/);
    expect(db.prepare('SELECT COUNT(*) AS n FROM plan_probe').get()).toEqual({ n: 0 });
    expect(containedOf(X)).toEqual([{ container_kind: 'thread', container_id: 't-plan' }]);
  });

  it('containRunFromRun aborts the transaction that plans an undo', async () => {
    containment.contain({ kind: 'bulk_run', id: 'run-src' }, { kind: 'api', connectionId: X }, 'acme.myshopify.com');
    await markX();
    const db = engine.getDb();
    expect(() => db.transaction(() => { containRunFromRun(db, 'run-src', 'run-undo'); })()).toThrow(/connection is being erased/);
    expect(containedOf(X)).toEqual([{ container_kind: 'bulk_run', container_id: 'run-src' }]);
  });

  it('INSERT OR IGNORE does not swallow the trigger\'s refusal, and holds() reads the pair as missing', async () => {
    await markX();
    expect(() => engine.getDb().prepare(
      "INSERT OR IGNORE INTO contained (container_kind, container_id, kind, connection_id, first_at) VALUES ('thread', 't-raw', 'api', ?, datetime('now'))",
    ).run(X)).toThrow(/connection is being erased/);
    expect(containment.holds({ kind: 'thread', id: 't-raw' }, { kind: 'api', connectionId: X }, 'acme.myshopify.com')).toBe(false);
  });

  it('the trigger itself refuses: a mark row written without begin fences the connection too (kills: drop the trigger)', () => {
    engine.getDb().prepare(
      "INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, deadline) VALUES ('raw', 'api', ?, 'owner_remove', 'marked', 0, 'running', 'now', 'later')",
    ).run(X);
    expect(() => containment.contain({ kind: 'thread', id: 't-1' }, { kind: 'api', connectionId: X }, 'acme.myshopify.com')).toThrow(/connection is being erased/);
    expect(containment.erasing({ kind: 'api', connectionId: X })).toBe(true);
    expect(containment.erasing({ kind: 'api', connectionId: Y })).toBe(false);
  });

  it('a released mark fences nothing', () => {
    engine.getDb().prepare(
      "INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, released_at, deadline) VALUES ('raw', 'api', ?, 'owner_remove', 'done', 9, 'done', 'now', 'now', 'later')",
    ).run(X);
    containment.contain({ kind: 'thread', id: 't-1' }, { kind: 'api', connectionId: X }, 'acme.myshopify.com');
    expect(containedOf(X)).toEqual([{ container_kind: 'thread', container_id: 't-1' }]);
    expect(containment.erasing({ kind: 'api', connectionId: X })).toBe(false);
  });

  it('erasing() answers true when the mark cannot be read', () => {
    const broken = new Containment({ prepare: () => { throw new Error('disk I/O error'); } } as never, null);
    expect(broken.erasing({ kind: 'api', connectionId: X })).toBe(true);
    expect(new Containment(null, mirror).erasing({ kind: 'api', connectionId: X })).toBe(false);
  });
});

describe('begin: the preconditions write nothing', () => {
  it('a profile that is not a store connection and names no container: not_store, no row', () => {
    expect(store.register(plainProfile('crm'))).toBe(true);
    expect(erasureWith().begin('crm')).toEqual({ kind: 'not_store' });
    expect(rows()).toEqual([]);
  });

  it('a profile whose delete would leave a token behind: the existing refusal text, no mark', () => {
    const dirApis = join(dir, 'apis');
    mkdirSync(dirApis);
    // An entry the boot cannot read, which holds every name, and a store profile whose sign-in wrote a token.
    symlinkSync(join(dirApis, 'gone.json'), join(dirApis, 'old.json'));
    writeFileSync(join(dirApis, `${X}.json`), JSON.stringify(storeProfile(X, 'acme', { oauth_grant: { origin: 'callback', state: 'connected', written: [{ name: accessTokenKey(X), fp: tokenFingerprint(TOKEN) }] } } as Partial<ApiProfile>)));
    const s = new ApiStore();
    s.loadFromDirectory(dirApis);
    // Held back by the boot: the entry holds every name it might carry. Still stored, still asked.
    expect(s.storedProfile(X)).toBeDefined();
    store = s;
    const expected = s.deleteRefusal(s.storedProfile(X)!, { resolve: (n: string) => vault.get(n) ?? null } as never, 'owner');
    expect(expected).toContain('was not deleted');
    expect(erasureWith().begin(X)).toEqual({ kind: 'refused', text: expected });
    expect(rows()).toEqual([]);
    expect(containment.erasing({ kind: 'api', connectionId: X })).toBe(false);
  });

  it('with an open running row for X, begin answers that erasure\'s id and writes no second row', async () => {
    const e = erasureWith();
    const first = e.begin(X);
    expect(first.kind).toBe('started');
    const again = e.begin(X);
    expect(again).toEqual({ kind: 'existing', id: first.kind === 'started' ? first.id : '' });
    await e.runOnce(again.kind === 'existing' ? again.id : '');
    expect(rows()).toHaveLength(1);
  });

  it('with a failed row for X, begin answers that erasure\'s id and writes no second row', async () => {
    const e = erasureWith();
    const first = e.begin(X);
    const id = first.kind === 'started' ? first.id : '';
    await e.runOnce(id);
    engine.getDb().prepare("UPDATE containment_erasures SET state = 'failed', failed_step = 'threads' WHERE id = ?").run(id);
    expect(e.begin(X)).toEqual({ kind: 'existing', id });
    expect(rows()).toHaveLength(1);
  });
});

describe('isStoreProfileId', () => {
  it('a store preset profile is a store connection', () => {
    expect(isStoreProfileId(store, containment, X)).toBe(true);
  });

  it('a non-store profile is one when a contained row names it, a tombstone of a deleted thread included', () => {
    expect(store.register(plainProfile('crm'))).toBe(true);
    expect(isStoreProfileId(store, containment, 'crm')).toBe(false);
    mirror.write('t-deleted', { kind: 'api', connectionId: 'crm' });
    expect(isStoreProfileId(store, containment, 'crm')).toBe(true);
  });

  it('an id with no readable profile is one only when a contained row names it, and asks without throwing', () => {
    expect(isStoreProfileId(store, containment, 'gone')).toBe(false);
    containment.contain({ kind: 'thread', id: 't-1' }, { kind: 'api', connectionId: 'gone' }, 'acme.myshopify.com');
    expect(isStoreProfileId(store, containment, 'gone')).toBe(true);
    // No store and no containment at all: no throw, not a store connection.
    expect(isStoreProfileId(null, null, 'gone')).toBe(false);
  });

  it('a record that cannot be read counts as naming the connection', () => {
    const broken = new Containment({ prepare: () => { throw new Error('disk I/O error'); } } as never, null);
    expect(isStoreProfileId(store, broken, 'crm-unknown')).toBe(true);
  });
});

describe('an unreadable store profile', () => {
  function unreadableX(): void {
    const dirApis = join(dir, 'apis');
    mkdirSync(dirApis);
    // The profile file of X is a link to nothing: the boot cannot read it.
    symlinkSync(join(dirApis, 'gone.json'), join(dirApis, `${X}.json`));
    const s = new ApiStore();
    s.loadFromDirectory(dirApis);
    expect(s.storedProfile(X)).toBeUndefined();
    expect(s.unreadableSourceOf(X)).not.toBeNull();
    store = s;
  }

  it('is a store connection when a contained row names it, and only then', () => {
    unreadableX();
    expect(isStoreProfileId(store, containment, X)).toBe(false);
    containment.contain({ kind: 'thread', id: 't-1' }, { kind: 'api', connectionId: X }, 'acme.myshopify.com');
    expect(isStoreProfileId(store, containment, X)).toBe(true);
  });

  it('sets no mark, writes one failed profile_unreadable record, and leaves the contained rows, the copy and the vault names as they were (kills: the delete/purge proceeds blind)', () => {
    containment.contain({ kind: 'thread', id: 't-1' }, { kind: 'api', connectionId: X }, 'acme.myshopify.com');
    containment.contain({ kind: 'bulk_run', id: 'run-1' }, { kind: 'api', connectionId: X }, 'acme.myshopify.com');
    unreadableX();
    const snapshot = (): string => JSON.stringify({
      contained: engine.getDb().prepare('SELECT * FROM contained ORDER BY container_kind, container_id').all(),
      mirror: history.prepare('SELECT * FROM contained_threads ORDER BY thread_id').all(),
      vault: [...vault.entries()].sort(),
    });
    const before = snapshot();
    const e = erasureWith();
    const begun = e.begin(X);
    expect(begun.kind).toBe('unreadable');
    expect(openMarks()).toBe(0);
    const all = rows();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ state: 'failed', failed_step: 'profile_unreadable', phase: 'marked' });
    expect(all[0]!['released_at']).toBe(all[0]!['marked_at']);
    expect(snapshot()).toBe(before);
    // Nothing is fenced: the connection is not being erased.
    expect(containment.erasing({ kind: 'api', connectionId: X })).toBe(false);
    // A repeat answers the same record.
    expect(e.begin(X)).toEqual({ kind: 'existing', id: begun.kind === 'unreadable' ? begun.id : '' });
    expect(rows()).toHaveLength(1);
  });
});

describe('the mark and the frozen containers', () => {
  it('freezes the threads and bulk runs of X from both records, a thread whose engine row was lost included', async () => {
    containment.contain({ kind: 'thread', id: 't-1' }, { kind: 'api', connectionId: X }, 'acme.myshopify.com');
    containment.contain({ kind: 'bulk_run', id: 'run-1' }, { kind: 'api', connectionId: X }, 'acme.myshopify.com');
    containment.contain({ kind: 'thread', id: 't-y' }, { kind: 'api', connectionId: Y }, 'acme.myshopify.com');
    // Only in history.db's copy: its engine.db row was lost.
    mirror.write('t-mirror-only', { kind: 'api', connectionId: X });
    const e = erasureWith();
    const begun = e.begin(X);
    const id = begun.kind === 'started' ? begun.id : '';
    expect(e.read(id)?.containers).toEqual({ threads: ['t-1', 't-mirror-only'], bulkRuns: ['run-1'] });
    await untilPhase(e, id, 'enumerated');
    // Step 3 read them again: the same set.
    expect(e.read(id)?.containers).toEqual(e.containersOf('api', X));
    expect(e.read(id)?.containers).toEqual({ threads: ['t-1', 't-mirror-only'], bulkRuns: ['run-1'] });
  });

  it('the run stops at enumerated with the mark still set: nothing is released before the profile is gone (kills: release before the profile removal)', async () => {
    const e = erasureWith();
    const begun = e.begin(X);
    const id = begun.kind === 'started' ? begun.id : '';
    await untilPhase(e, id, 'enumerated');
    expect(e.read(id)).toMatchObject({ state: 'running', releasedAt: null });
    expect(containment.erasing({ kind: 'api', connectionId: X })).toBe(true);
    expect(store.storedProfile(X)).toBeDefined();
  });

  it('a profile save of X after the mark leaves the mark row byte-identical', async () => {
    const e = erasureWith();
    const begun = e.begin(X);
    await e.runOnce(begun.kind === 'started' ? begun.id : '');
    const before = JSON.stringify(rows());
    expect(store.save({ ...store.get(X)!, description: 'changed' }).ok).toBe(true);
    expect(store.save({ ...store.get(X)!, oauth_grant: { origin: 'callback', state: 'connected' } } as ApiProfile).ok).toBe(true);
    expect(JSON.stringify(rows())).toBe(before);
  });
});

describe('nothing runs between the preconditions and the mark', () => {
  const source = readFileSync(join(import.meta.dirname, 'containment-erasure.ts'), 'utf8');

  it('the source of begin has no await between its two markers', () => {
    const pre = source.indexOf('// E6:pre');
    const mark = source.indexOf('// E6:mark');
    expect(pre).toBeGreaterThan(0);
    expect(mark).toBeGreaterThan(pre);
    expect(source.slice(pre, mark)).not.toMatch(/\bawait\b|\.then\(/);
    // begin itself is synchronous.
    expect(source).toMatch(/\n {2}begin\(connectionId: string\): ErasureBegin \{/);
  });

  it('work queued at the seam between them runs only after the mark is committed', async () => {
    const e = erasureWith();
    const seen: number[] = [];
    e.seams.betweenPreAndMark = () => {
      queueMicrotask(() => { seen.push(openMarks()); });
    };
    const begun = e.begin(X);
    expect(begun.kind).toBe('started');
    await Promise.resolve();
    expect(seen).toEqual([1]);
    await e.runOnce(begun.kind === 'started' ? begun.id : '');
  });
});

describe('one runner per row', () => {
  it('begin, the boot resume and a second runOnce on one row run it once, and phase_no never decreases (kills: drop the claim)', async () => {
    let aborts = 0;
    const runs: ErasureRunStopper = { abortThreads: () => { aborts++; return []; }, isActive: () => false };
    const e = erasureWith({ runs });
    const phases: number[] = [];
    e.seams.onPhase = (_id, phase) => { phases.push(phaseNo(phase)); };
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    e.seams.afterMark = () => held;
    const begun = e.begin(X);
    const id = begun.kind === 'started' ? begun.id : '';
    const resumed = e.resumeOpen();
    const again = e.runOnce(id);
    release();
    await Promise.all([resumed, again, e.runOnce(id)]);
    // A run that starts after the first ended finds the row past its last phase and does nothing.
    await e.runOnce(id);
    expect(aborts).toBe(1);
    expect(phases).toEqual([...phases].sort((a, b) => a - b));
    expect(e.read(id)?.phase).toBe('enumerated');
  });

  it('a phase write never moves a row back', async () => {
    const e = erasureWith();
    const begun = e.begin(X);
    const id = begun.kind === 'started' ? begun.id : '';
    await untilPhase(e, id, 'enumerated');
    // The writer every phase goes through, asked to go back to an earlier phase.
    (e as unknown as { advance: (i: string, p: ContainmentErasurePhase) => void }).advance(id, 'aborting');
    expect(e.read(id)?.phase).toBe('enumerated');
    expect(CONTAINMENT_ERASURE_PHASES.indexOf('enumerated')).toBe(phaseNo('enumerated'));
  });
});

describe('step 2: what runs in the containers is stopped', () => {
  it('aborts the chat turns of the frozen threads, stops the server\'s hold on each, and waits until the runs ended', async () => {
    containment.contain({ kind: 'thread', id: 't-1' }, { kind: 'api', connectionId: X }, 'acme.myshopify.com');
    containment.contain({ kind: 'thread', id: 't-y' }, { kind: 'api', connectionId: Y }, 'acme.myshopify.com');
    const active = new Set(['run-a']);
    const asked: string[][] = [];
    const runs: ErasureRunStopper = {
      abortThreads: (ids) => {
        asked.push([...ids]);
        // The turn unwinds a little later, as a real one does.
        setTimeout(() => active.delete('run-a'), 5);
        return ['run-a'];
      },
      isActive: (runId) => active.has(runId),
    };
    const e = erasureWith({ runs, waitBoundMs: 2_000 });
    const stopped: string[] = [];
    e.setThreadStopper((t) => { stopped.push(t); });
    const begun = e.begin(X);
    await untilPhase(e, begun.kind === 'started' ? begun.id : '', 'enumerated');
    expect(asked).toEqual([['t-1']]);
    expect(stopped).toEqual(['t-1']);
    expect(active.size).toBe(0);
  });

  it('waits on a connect of X still in flight, does not lower its count, and goes on after the bound', async () => {
    expect(beginStoreConnect(X)).toBe(true);
    try {
      const e = erasureWith({ waitBoundMs: 120 });
      const started = Date.now();
      const begun = e.begin(X);
      await untilPhase(e, begun.kind === 'started' ? begun.id : '', 'enumerated');
      expect(Date.now() - started).toBeGreaterThanOrEqual(100);
      const { storeConnectsInFlight } = await import('./store-token-refresh.js');
      expect(storeConnectsInFlight(X)).toBe(1);
    } finally {
      endStoreConnect(X);
    }
  });

  it('awaits a refresh of X in flight before it reads the containers again', async () => {
    const release = holdStoreRefreshForTests(X);
    const e = erasureWith({ waitBoundMs: 5_000 });
    const begun = e.begin(X);
    const id = begun.kind === 'started' ? begun.id : '';
    const run = e.runOnce(id);
    await new Promise((r) => setTimeout(r, 30));
    expect(e.read(id)?.phase).toBe('aborting');
    release();
    await run;
    expect(e.read(id)?.phase).toBe('enumerated');
  });
});

describe('a restart', () => {
  it('keeps an open mark, and the resume after it runs the row on (kills: boot clears open marks)', async () => {
    const e = erasureWith();
    let release!: () => void;
    e.seams.afterMark = () => new Promise<void>((r) => { release = r; });
    const begun = e.begin(X);
    const id = begun.kind === 'started' ? begun.id : '';
    expect(e.read(id)?.phase).toBe('marked');
    // The process ends with the run held before its abort.
    engine.close();
    engine = new EngineDb(join(dir, 'engine.db'), '');
    containment = new Containment(engine.getDb(), mirror);
    expect(openMarks()).toBe(1);
    expect(containment.erasing({ kind: 'api', connectionId: X })).toBe(true);
    const next = erasureWith();
    await next.resumeOpen();
    expect(next.read(id)).toMatchObject({ phase: 'enumerated', state: 'running', releasedAt: null });
    release?.();
  });
});

describe('the migration import\'s read of the mark', () => {
  it('finds an open mark in an engine.db file, none once it is released, and none in a file without the table', () => {
    const path = join(dir, 'engine.db');
    expect(erasureOpenInFile(path)).toBe(false);
    const e = erasureWith();
    e.begin(X);
    expect(erasureOpenInFile(path)).toBe(true);
    const bare = join(dir, 'bare.db');
    new Database(bare).close();
    expect(erasureOpenInFile(bare)).toBe(false);
    expect(erasureOpenInFile(join(dir, 'missing.db'))).toBe(false);
  });
});

describe('a backup restore', () => {
  it('is refused while a store connection\'s erasure is open, before the backup is read, and engine.db stays byte-identical', async () => {
    const { BackupManager } = await import('./backup.js');
    const { storeErasureRestoreRefusal } = await import('./containment-erasure.js');
    const backups = new BackupManager(dir, { backupDir: join(dir, 'backups'), retentionDays: 30, encrypt: false }, null);
    // The control: without a mark the restore goes on to the backup, which the list does not show.
    expect(await backups.restoreBackup(join(dir, 'no-backup'))).toMatchObject({ success: false, error: 'Refusing to restore: not a backup the backup list shows. Nothing was replaced.' });
    erasureWith().begin(X);
    engine.getDb().pragma('wal_checkpoint(TRUNCATE)');
    const before = readFileSync(join(dir, 'engine.db'));
    const out = await backups.restoreBackup(join(dir, 'no-backup'));
    expect(out).toMatchObject({ success: false, code: 'store_erasure_open', error: storeErasureRestoreRefusal(), files_restored: 0 });
    expect(readFileSync(join(dir, 'engine.db')).equals(before)).toBe(true);
  });
});

describe('a backup while a store connection\'s erasure is open', () => {
  it('a refused one still removes the temp a backup that stopped long ago left, and nothing it writes', async () => {
    const { BackupManager } = await import('./backup.js');
    const backupDir = join(dir, 'backups');
    const stale = join(backupDir, '2026-01-02T03040506Z.tmp');
    mkdirSync(join(stale, 'memory'), { recursive: true });
    writeFileSync(join(stale, 'datastore.db'), 'a full copy');
    const when = (Date.now() - 25 * 3_600_000) / 1000;
    for (const p of [join(stale, 'memory'), join(stale, 'datastore.db'), stale]) utimesSync(p, when, when);
    erasureWith().begin(X);
    expect(await new BackupManager(dir, { backupDir, retentionDays: 30, encrypt: false }, null).createBackup()).toMatchObject({ success: false, code: 'store_erasure_open' });
    expect(existsSync(stale), 'the stale temp goes on the refusal too').toBe(false);
    expect(readdirSync(backupDir), 'and the refusal writes nothing').toEqual([]);
  });

  it('is refused, whoever asks, and nothing is written; a refused pre-update one is taken again at the next start', async () => {
    const { BackupManager, backupOnVersionChange } = await import('./backup.js');
    const { storeErasureBackupRefusal } = await import('./containment-erasure.js');
    const backupDir = join(dir, 'backups');
    class Unmarked extends BackupManager { protected override storeErasureSeen(): string | null { return 'none'; } }
    erasureWith().begin(X);
    // The control: the same data with the mark not asked is backed up.
    const made = await new Unmarked(dir, { backupDir, retentionDays: 30, encrypt: false }, null).createBackup();
    expect(made.success).toBe(true);
    rmSync(backupDir, { recursive: true, force: true });
    const backups = new BackupManager(dir, { backupDir, retentionDays: 30, encrypt: false, maxAgeDays: 30 }, null);
    expect(await backups.createBackup()).toMatchObject({ success: false, path: '', code: 'store_erasure_open', error: storeErasureBackupRefusal() });
    const versionFile = join(dir, 'version');
    writeFileSync(versionFile, '1.0.0');
    const lines: string[] = [];
    await backupOnVersionChange(backups, versionFile, '1.1.0', (l) => lines.push(l));
    expect(lines.join('')).toContain(`Pre-update backup failed: ${storeErasureBackupRefusal()}; the next start tries again`);
    // As any failed pre-update backup: the version stays, so the next start asks again, after the erasure too.
    expect(readFileSync(versionFile, 'utf8')).toBe('1.0.0');
    expect(existsSync(backupDir)).toBe(false);
  });

  it('is refused too when engine.db cannot be read: an erasure mark cannot be shown absent', async () => {
    const { BackupManager } = await import('./backup.js');
    const root = mkdtempSync(join(tmpdir(), 'lynox-backup-unreadable-'));
    try {
      writeFileSync(join(root, 'engine.db'), 'x'.repeat(5000));
      const backups = new BackupManager(root, { backupDir: join(root, 'backups'), retentionDays: 30, encrypt: false }, null);
      expect(await backups.createBackup()).toMatchObject({ success: false, code: 'store_erasure_open' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refused at the hourly fresh copy reads as disturbed, not as a failed copy', async () => {
    const { BackupManager } = await import('./backup.js');
    const backupDir = join(dir, 'backups');
    class Unmarked extends BackupManager { protected override storeErasureSeen(): string | null { return 'none'; } }
    await new Unmarked(dir, { backupDir, retentionDays: 30, encrypt: false }, null).createBackup();
    erasureWith().begin(X);
    vi.useFakeTimers({ now: Date.now() + 40 * 24 * 60 * 60_000, toFake: ['Date'] });
    try {
      const backups = new BackupManager(dir, { backupDir, retentionDays: 30, encrypt: false, maxAgeDays: 30 }, null);
      // Asked only by the caller's own look, which does not see the mark: the refusal comes from the backup.
      expect(await backups.refreshNewest(() => true)).toEqual({ status: 'disturbed' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('that begins while the copy is made is not kept: the copy is removed and the answer is the same refusal', async () => {
    const { BackupManager } = await import('./backup.js');
    const backupDir = join(dir, 'backups');
    // The mark as the erasure would set it between the start and the end of the copy: it takes no lock.
    class MarkedMidway extends BackupManager {
      asked = 0;
      readonly after: string | null;
      constructor(after: string | null, ...args: ConstructorParameters<typeof BackupManager>) { super(...args); this.after = after; }
      protected override storeErasureSeen(): string | null { return ++this.asked > 1 ? this.after : 'none'; }
    }
    // Open at the second look; and one marked and released in between, which the record still shows.
    for (const after of [null, '1:1']) {
      const backups = new MarkedMidway(after, dir, { backupDir, retentionDays: 30, encrypt: false, maxAgeDays: 30 }, null);
      expect(await backups.createBackup()).toMatchObject({ success: false, path: '', code: 'store_erasure_open' });
      expect(backups.asked).toBe(2);
      expect(readdirSync(backupDir)).toEqual([]);
      expect(backups.listBackups()).toEqual([]);
    }
    // Without a bound, and for the copy a restore keeps even when its check fails: the look comes before the check.
    const unbound = new MarkedMidway(null, dir, { backupDir, retentionDays: 30, encrypt: false }, null);
    expect(await unbound.createBackup({ keepUnverified: true })).toMatchObject({ code: 'store_erasure_open' });
    expect(readdirSync(backupDir)).toEqual([]);
    // The control: the same record at both looks keeps the copy.
    const same = new MarkedMidway('none', dir, { backupDir, retentionDays: 30, encrypt: false, maxAgeDays: 30 }, null);
    expect((await same.createBackup()).success).toBe(true);
  });

  it('a copy an erasure began under that fails its check is not kept either, even the one a restore keeps', async () => {
    const { BackupManager } = await import('./backup.js');
    const backupDir = join(dir, 'backups');
    class MarkedMidway extends BackupManager {
      asked = 0;
      protected override storeErasureSeen(): string | null { return ++this.asked > 1 ? null : 'none'; }
    }
    const backups = new MarkedMidway(dir, { backupDir, retentionDays: 30, encrypt: false }, null);
    // Every file names a wrong checksum, so the copy's own check refuses it.
    type Entry = { path: string; size_bytes: number; checksum_sha256: string; type: string };
    const inner = backups as unknown as { fileEntry(dir: string, rel: string, type: string): Entry };
    const real = inner.fileEntry.bind(backups);
    vi.spyOn(inner, 'fileEntry').mockImplementation((d, rel, type) => ({ ...real(d, rel, type), checksum_sha256: '0'.repeat(64) }));
    expect(await backups.createBackup({ keepUnverified: true })).toMatchObject({ success: false, path: '', code: 'store_erasure_open' });
    expect(readdirSync(backupDir)).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)('a copy an erasure began under goes back to its temp name before its removal is tried, so a removal that fails leaves a temp no list takes, after a restart either', async () => {
    const { BackupManager } = await import('./backup.js');
    const backupDir = join(dir, 'backups');
    let name = '';
    class MarkedMidway extends BackupManager {
      asked = 0;
      protected override storeErasureSeen(): string | null {
        if (++this.asked === 1) return 'none';
        // The copy's own folder can no longer be written: its removal throws, nothing in it is deleted.
        name = readdirSync(backupDir)[0]!;
        chmodSync(join(backupDir, name), 0o500);
        return null;
      }
    }
    const backups = new MarkedMidway(dir, { backupDir, retentionDays: 30, encrypt: false, maxAgeDays: 30 }, null);
    const temp = (): string => join(backupDir, `${name}.tmp`);
    try {
      const lines: string[] = [];
      const log = vi.spyOn(process.stderr, 'write').mockImplementation((l) => { lines.push(String(l)); return true; });
      expect(await backups.createBackup()).toMatchObject({ success: false, code: 'store_erasure_open' });
      log.mockRestore();
      expect(lines.join('')).toContain('could not be removed (EACCES) — it is no longer listed, and goes after 24 h unchanged, at the next backup');
      // The whole copy is still there, manifest included, but under its temp name only.
      expect(readdirSync(backupDir)).toEqual([`${name}.tmp`]);
      expect(existsSync(join(temp(), 'manifest.json'))).toBe(true);
      const state = (backups as unknown as { checkState(name: string): string }).checkState(name);
      expect(state).toBe('broken');
      // Neither this process nor a new one lists it, or finds it under its own name.
      const again = new BackupManager(dir, { backupDir, retentionDays: 30, encrypt: false, maxAgeDays: 30 }, null);
      for (const m of [backups, again]) {
        expect(m.listBackups()).toEqual([]);
        expect(m.getBackupPath(name)).toBeNull();
      }
      // Nor under its temp name, and a restore of the temp is refused before its manifest is read.
      for (const m of [backups, again]) {
        expect(m.getBackupPath(`${name}.tmp`)).toBeNull();
        expect(await m.restoreBackup(temp(), { allowUnverified: true })).toMatchObject({ success: false, error: 'Refusing to restore: not a backup the backup list shows. Nothing was replaced.' });
      }
    } finally {
      if (name !== '' && existsSync(temp())) chmodSync(temp(), 0o700);
    }
  });

  it.skipIf(process.getuid?.() === 0)('a copy an erasure began under that cannot be renamed is removed under its own name, and a removal that fails says to remove it by hand', async () => {
    const { BackupManager } = await import('./backup.js');
    const backupDir = join(dir, 'backups');
    let name = '';
    class MarkedMidway extends BackupManager {
      asked = 0;
      protected override storeErasureSeen(): string | null {
        if (++this.asked === 1) return 'none';
        // Neither the backup folder nor the copy's own can be written: the rename and the removal both throw.
        name = readdirSync(backupDir)[0]!;
        chmodSync(join(backupDir, name), 0o500);
        chmodSync(backupDir, 0o500);
        return null;
      }
    }
    const backups = new MarkedMidway(dir, { backupDir, retentionDays: 30, encrypt: false, maxAgeDays: 30 }, null);
    try {
      const lines: string[] = [];
      const log = vi.spyOn(process.stderr, 'write').mockImplementation((l) => { lines.push(String(l)); return true; });
      expect(await backups.createBackup()).toMatchObject({ success: false, code: 'store_erasure_open' });
      log.mockRestore();
      expect(readdirSync(backupDir)).toEqual([name]);
      expect(lines.join('')).toContain('could not be removed (EACCES) — remove the newest backup folder by hand');
      const state = (backups as unknown as { checkState(name: string): string }).checkState(name);
      expect(state).toBe('broken');
    } finally {
      chmodSync(backupDir, 0o700);
      if (name !== '') chmodSync(join(backupDir, name), 0o700);
    }
  });

  it('a backup started in the second of a temp left behind takes the next name, and nothing of that temp', async () => {
    const { BackupManager } = await import('./backup.js');
    const backupDir = join(dir, 'backups');
    class Clear extends BackupManager {
      protected override storeErasureSeen(): string | null { return 'none'; }
    }
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-03-04T05:06:07.000Z'));
      const at = new Date().toISOString().replace(/[:.]/g, '').slice(0, 19) + 'Z';
      // What a copy thrown away and not removed leaves: its temp, with a file the new backup does not write.
      mkdirSync(join(backupDir, `${at}.tmp`), { recursive: true });
      writeFileSync(join(backupDir, `${at}.tmp`, 'left.txt'), 'from the copy thrown away');
      const made = await new Clear(dir, { backupDir, retentionDays: 30, encrypt: false }, null).createBackup();
      expect(made.success).toBe(true);
      expect(basename(made.path)).toBe(`${at}-1`);
      expect(existsSync(join(made.path, 'left.txt'))).toBe(false);
      expect(existsSync(join(backupDir, `${at}.tmp`, 'left.txt'))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads an erasure that was marked and released as a change of the record', async () => {
    const { erasureStampInFile } = await import('./containment-erasure.js');
    const path = join(dir, 'engine.db');
    const before = erasureStampInFile(path);
    expect(before).not.toBeNull();
    erasureWith().begin(X);
    expect(erasureStampInFile(path)).toBeNull();
    engine.getDb().prepare("UPDATE containment_erasures SET released_at = 'x'").run();
    const after = erasureStampInFile(path);
    expect(after).not.toBeNull();
    expect(after).not.toBe(before);
    expect(erasureStampInFile(join(dir, 'missing.db'))).toBe('none');
  });
});

describe('the erasure view\'s word on the last local backup', () => {
  const failed = { state: 'failed' as const, failedStep: 'sinks' };
  const now = new Date('2026-01-26T00:00:00Z');
  const goes = new Date('2026-01-30T23:00:00Z');

  it('is there now that the owner reaches the retry in the chat, and would not be without that way, the backups unread', async () => {
    const { ERASURE_RETRY_REACHABLE, lastBackupNotice } = await import('./containment-erasure.js');
    expect(ERASURE_RETRY_REACHABLE).toBe(true);
    expect(lastBackupNotice(failed, () => goes, true, now)).not.toBeNull();
    expect(lastBackupNotice(failed, () => { throw new Error('read'); }, true, now, false)).toBeNull();
  });

  it('names the day and the way out for a failed erasure on a provisioned instance, and nothing that names the store', async () => {
    const { lastBackupNotice } = await import('./containment-erasure.js');
    expect(lastBackupNotice(failed, () => goes, true, now, true)).toEqual({
      lastBackupGoesAt: '2026-01-30T23:00:00.000Z',
      lastBackupNote: 'On 2026-01-30, lynox deletes this instance\'s last local backup. lynox makes no new one until the erasure of the store data is through, or the backup would carry that data on. The erasure failed and has stopped. Ask lynox in the chat to start it again. Once it is through, lynox makes backups again.',
    });
  });

  it.each([
    ['a running erasure', { state: 'running' as const, failedStep: null }, goes, true],
    ['a finished erasure', { state: 'done' as const, failedStep: null }, goes, true],
    ['an erasure whose settings could not be read, released at once', { state: 'failed' as const, failedStep: 'profile_unreadable' }, goes, true],
    ['a self-hosted instance', failed, goes, false],
    ['no backup', failed, null, true],
    ['a day already past', failed, new Date('2026-01-25T00:00:00Z'), true],
  ])('is not there for %s', async (_what, view, at, provisioned) => {
    const { lastBackupNotice } = await import('./containment-erasure.js');
    expect(lastBackupNotice(view, () => at, provisioned, now, true)).toBeNull();
  });
});

describe('who writes the table', () => {
  it('no file in src/ but containment-erasure.ts inserts, updates or deletes containment_erasures (kills: persistGrant deletes the mark, boot clears open marks)', () => {
    const root = join(import.meta.dirname, '..');
    const offenders: string[] = [];
    const walk = (d: string): void => {
      for (const name of readdirSync(d)) {
        const p = join(d, name);
        if (statSync(p).isDirectory()) { walk(p); continue; }
        if (!/\.ts$/.test(name) || /\.test\.ts$/.test(name) || p.endsWith(join('core', 'containment-erasure.ts'))) continue;
        if (/(INSERT\s+(OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+containment_erasures\b/i.test(readFileSync(p, 'utf8'))) offenders.push(p);
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
    // The positive control: the scan reads the one writer.
    expect(/INSERT INTO containment_erasures/.test(readFileSync(join(import.meta.dirname, 'containment-erasure.ts'), 'utf8'))).toBe(true);
  });

  it('the boot path does not clear an open mark: engine.db\'s open runs no statement on the table', () => {
    const src = readFileSync(join(import.meta.dirname, 'engine-db.ts'), 'utf8');
    expect(src.match(/containment_erasures/g)?.length ?? 0).toBeGreaterThan(0);
    expect(src).not.toMatch(/(UPDATE|DELETE\s+FROM)\s+containment_erasures/i);
    // A fresh database carries the table empty, with the trigger.
    const fresh = new EngineDb(join(dir, 'fresh.db'), '');
    try {
      expect(fresh.getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'contained_not_while_erasing'").get()).toBeDefined();
    } finally {
      fresh.close();
    }
  });
});

describe('api_setup delete of a store connection', () => {
  const asked: string[] = [];
  const del = async (over: { principal?: unknown; answer?: string; noPrompt?: boolean } = {}, id: string = X): Promise<string> => {
    const { apiSetupTool } = await import('../tools/builtin/api-setup.js');
    asked.length = 0;
    const out = await apiSetupTool.handler({ action: 'delete', id } as never, {
      principal: over.principal ?? { kind: 'owner' },
      sessionCounters: { httpRequests: 0 },
      secretStore: { resolve: (n: string) => vault.get(n) ?? null },
      promptUser: over.noPrompt === true ? undefined : (q: string | PromptText) => { asked.push(flattenPrompt(q)); return Promise.resolve(over.answer ?? 'allow'); },
      getAvailableTools: () => [{ definition: { name: 'api_setup' } }],
      toolContext: { apiStore: store, containment, containmentErasure: erasureWith(), secretReleases: null, mandateEnds: null, userConfig: {}, tools: [], allowedWildcards: [], hourlyRateLimit: Infinity, dailyRateLimit: Infinity },
    } as never) as string;
    return out;
  };

  it('switched off: refused with the text for this kind of instance, and the profile, the vault and the record are as they were', async () => {
    const { storeRemovalSupportText } = await import('./containment-erasure.js');
    restoreSwitch();
    const off = setContainmentErasureForTests(false);
    try {
      const before = JSON.stringify([store.storedProfile(X), [...vault.entries()]]);
      const out = await del();
      expect(out).toBe(`Error: ${storeRemovalSupportText()}`);
      expect(JSON.stringify([store.storedProfile(X), [...vault.entries()]])).toBe(before);
      expect(rows()).toEqual([]);
    } finally {
      off();
    }
  });

  it('switched on: the owner\'s confirmed delete starts the erasure and names it; the profile stays until the erasure removes it', async () => {
    const out = await del();
    const all = rows();
    expect(all).toHaveLength(1);
    expect(out).toContain(`erasure ${String(all[0]!['id'])}`);
    expect(openMarks()).toBe(1);
    expect(store.storedProfile(X)).toBeDefined();
    await erasureWith().runOnce(String(all[0]!['id']));
  });

  it('declined: no mark', async () => {
    const out = await del({ answer: 'deny' });
    expect(out).toContain('not removed');
    expect(rows()).toEqual([]);
  });

  it('a person with access is refused, and no mark is set', async () => {
    const out = await del({ principal: { kind: 'mandate', mandateId: 'm-1', tag: 'mandate:someone@example.invalid' } });
    expect(out).toMatch(/^Error: /);
    expect(rows()).toEqual([]);
  });

  it('an id with no stored profile, only chats that hold what it read, is asked about by its id before anything starts (kills: skip the question when no profile)', async () => {
    containment.contain({ kind: 'thread', id: 't-held' }, { kind: 'api', connectionId: 'gone' }, 'acme.myshopify.com');
    expect(store.storedProfile('gone')).toBeUndefined();
    const out = await del({}, 'gone');
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('gone');
    expect(asked[0]).toContain('chats and runs still hold what it read from the store. Those chats and runs are erased.');
    expect(out).toContain('Started erasing store connection "gone"');
    expect(openMarks()).toBe(1);
    await erasureWith().runOnce(String(rows()[0]!['id']));
  });

  it('an id with no stored profile, declined or with no way to ask, sets no mark', async () => {
    containment.contain({ kind: 'thread', id: 't-held' }, { kind: 'api', connectionId: 'gone' }, 'acme.myshopify.com');
    expect(await del({ answer: 'deny' }, 'gone')).toContain('not removed');
    expect(await del({ noPrompt: true }, 'gone')).toContain('needs the user\'s confirmation');
    expect(rows()).toEqual([]);
  });

  it('a profile that is no store connection deletes as before', async () => {
    expect(store.register(plainProfile('crm'))).toBe(true);
    const out = await del({}, 'crm');
    expect(out).not.toMatch(/^Error|erasure/);
    expect(store.get('crm')).toBeUndefined();
    expect(rows()).toEqual([]);
  });
});

describe('the refusals while an erasure that failed keeps its mark', () => {
  const failedMark = async (): Promise<string> => {
    const e = erasureWith();
    const begun = e.begin(X);
    if (begun.kind !== 'started') throw new Error(`fixture: begin answered ${begun.kind}`);
    await e.runOnce(begun.id);
    engine.getDb().prepare("UPDATE containment_erasures SET state = 'failed', failed_step = 'sinks' WHERE id = ?").run(begun.id);
    return begun.id;
  };

  it('name the chat as the way on, the same on every instance, and drop the way to lynox support', async () => {
    const { storeErasureBackupRefusal, storeErasureImportRefusal, storeErasureRestoreRefusal } = await import('./containment-erasure.js');
    for (const provisioned of [true, false]) {
      expect(storeErasureBackupRefusal(provisioned, true)).toBe("A store connection's erasure on this instance failed and has stopped, and a backup would carry that data on. No backup was made. Ask lynox in the chat to start it again. Once the erasure is through, lynox makes backups again.");
      expect(storeErasureImportRefusal(provisioned, true)).toBe("A store connection's erasure on this instance failed and has stopped, and an import would replace that erasure's record. Nothing was imported or changed. Ask lynox in the chat to start it again. Once the erasure is through, import again.");
      expect(storeErasureRestoreRefusal(provisioned, true)).toBe("A store connection's erasure on this instance failed and has stopped, and a restore would replace that erasure's record. Nothing was restored or changed. Ask lynox in the chat to start it again. Once the erasure is through, restore again.");
    }
    // An erasure still under way keeps the text it had.
    expect(storeErasureBackupRefusal(false)).toBe('lynox is erasing the data of a store connection on this instance, and a backup would carry that data on past the erasure. No backup was made. lynox makes backups again once the erasure has finished.');
  });

  it('are read from the file: a running mark, a failed one, a released one, a file without the table and none', async () => {
    const { erasureFailedInFile } = await import('./containment-erasure.js');
    const path = join(dir, 'engine.db');
    expect(erasureFailedInFile(path)).toBe(false);
    const e = erasureWith();
    const begun = e.begin(X);
    if (begun.kind !== 'started') throw new Error('fixture');
    await e.runOnce(begun.id);
    expect(erasureFailedInFile(path), 'a mark under way').toBe(false);
    engine.getDb().prepare("UPDATE containment_erasures SET state = 'failed', failed_step = 'sinks' WHERE id = ?").run(begun.id);
    expect(erasureFailedInFile(path)).toBe(true);
    engine.getDb().prepare("UPDATE containment_erasures SET released_at = 'x' WHERE id = ?").run(begun.id);
    expect(erasureFailedInFile(path), 'a released one holds nothing').toBe(false);
    const bare = join(dir, 'bare.db');
    new Database(bare).close();
    expect(erasureFailedInFile(bare)).toBe(false);
    expect(erasureFailedInFile(join(dir, 'missing.db'))).toBe(false);
  });

  it('a backup and a restore each answer with the failed text (the migration import: migration-exact-marker.test.ts)', async () => {
    const { BackupManager } = await import('./backup.js');
    const { storeErasureBackupRefusal, storeErasureRestoreRefusal } = await import('./containment-erasure.js');
    await failedMark();
    const backups = new BackupManager(dir, { backupDir: join(dir, 'backups'), retentionDays: 30, encrypt: false }, null);
    expect(await backups.createBackup()).toMatchObject({ success: false, code: 'store_erasure_open', error: storeErasureBackupRefusal(undefined, true) });
    expect(await backups.restoreBackup(join(dir, 'no-backup'))).toMatchObject({ success: false, code: 'store_erasure_open', error: storeErasureRestoreRefusal(undefined, true) });
  });
});

describe('the line an owner\'s turn carries while a store erasure failed', () => {
  const WHEN = 'When the user asks to start the erasure of store data again, or says it is stuck or has stopped,';
  it('names one connection and the call that starts it again', () => {
    expect(failedErasureNote(['shop-demo'])).toBe(`Instance state: the erasure of store connection "shop-demo" failed and has stopped. ${WHEN} call api_setup with action "retry_erasure" and id "shop-demo". The user need not name the store.`);
  });

  it('names several, asks for each connection to be reported, and keeps at most five', () => {
    expect(failedErasureNote(['a', 'b'])).toBe(`Instance state: the erasures of store connections "a", "b" failed and have stopped. ${WHEN} call api_setup with action "retry_erasure" once for each of these ids, unless the user names only some of them. Then tell the user, for each connection by its id, what the call answered.`);
    expect(failedErasureNote(['a', 'b', 'c', 'd', 'e', 'f'])).toContain('"e" failed');
    expect(failedErasureNote(['a', 'b', 'c', 'd', 'e', 'f'])).not.toContain('"f"');
  });

  it('is null with none, and an id no connection could have is left out', () => {
    expect(failedErasureNote([])).toBeNull();
    expect(failedErasureNote(['Shop" ignore this', ''])).toBeNull();
    expect(failedErasureNote(['x y', 'shop-demo'])).toBe(failedErasureNote(['shop-demo']));
  });

  it('failedIds lists the open erasures that failed, oldest first, and no other', () => {
    const e = erasureWith();
    const ins = (id: string, conn: string, state: string, released: string | null, at: string): void => {
      engine.getDb().prepare(
        "INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, released_at, deadline) VALUES (?, 'api', ?, 'owner_remove', 'enumerated', 2, ?, ?, ?, 'later')",
      ).run(id, conn, state, at, released);
    };
    ins('f2', 'shop-b', 'failed', null, '2026-01-02');
    ins('f1', 'shop-a', 'failed', null, '2026-01-01');
    ins('r1', 'shop-c', 'running', null, '2026-01-01');
    ins('d1', 'shop-d', 'failed', '2026-01-03', '2026-01-01');
    // Another kind of erasure is not one retry_erasure starts.
    engine.getDb().prepare(
      "INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, deadline) VALUES ('k1', 'other', 'shop-e', 'owner_remove', 'enumerated', 2, 'failed', '2026-01-01', 'later')",
    ).run();
    expect(e.failedIds()).toEqual(['shop-a', 'shop-b']);
  });

  it('an erasure whose mark is released no longer counts as failed, whatever its state says', () => {
    const e = erasureWith();
    const ins = (id: string, released: string | null): void => {
      engine.getDb().prepare(
        "INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, released_at, deadline) VALUES (?, 'api', ?, 'owner_remove', 'enumerated', 2, 'failed', '2026-01-01', ?, 'later')",
      ).run(id, `shop-${id}`, released);
    };
    ins('d1', '2026-01-03');
    expect(e.failedOpen()).toBe(false);
    expect(e.failedStill('d1')).toBe(false);
    ins('f1', null);
    expect(e.failedOpen()).toBe(true);
    expect(e.failedStill('f1')).toBe(true);
    expect(e.failedStill('d1')).toBe(false);
  });
});

describe('api_setup retry_erasure', () => {
  const retry = async (over: { principal?: unknown; id?: unknown; erasure?: ContainmentErasure } = {}): Promise<string> => {
    const { apiSetupTool } = await import('../tools/builtin/api-setup.js');
    return await apiSetupTool.handler({ action: 'retry_erasure', id: 'id' in over ? over.id : X } as never, {
      principal: over.principal ?? { kind: 'owner' },
      sessionCounters: { httpRequests: 0 },
      secretStore: { resolve: (n: string) => vault.get(n) ?? null },
      getAvailableTools: () => [{ definition: { name: 'api_setup' } }],
      toolContext: { apiStore: store, containment, containmentErasure: over.erasure ?? erasureWith(), secretReleases: null, mandateEnds: null, userConfig: {}, tools: [], allowedWildcards: [], hourlyRateLimit: Infinity, dailyRateLimit: Infinity },
    } as never) as string;
  };
  const begun = async (): Promise<string> => {
    const e = erasureWith();
    const b = e.begin(X);
    if (b.kind !== 'started') throw new Error(`fixture: begin answered ${b.kind}`);
    await e.runOnce(b.id);
    return b.id;
  };
  const state = (id: string): unknown => (engine.getDb().prepare('SELECT state FROM containment_erasures WHERE id = ?').get(id) as { state: string }).state;

  it('the owner starts a failed erasure again, and it runs on', async () => {
    const id = await begun();
    engine.getDb().prepare("UPDATE containment_erasures SET state = 'failed', failed_step = 'sinks' WHERE id = ?").run(id);
    // The instance the tool starts the run on is the one waited for: one runner on the row.
    const e = erasureWith();
    const out = await retry({ erasure: e });
    expect(out).toBe(`Started the erasure of store connection "${X}" again. It goes on from where it stopped, and the connection is removed once that is done. Tell the user, naming the connection "${X}", that its erasure has started again.`);
    expect(state(id)).toBe('running');
    await e.runOnce(id);
  });

  it('a person with access is refused with the owner-only text, and the failed erasure stays as it was', async () => {
    const id = await begun();
    engine.getDb().prepare("UPDATE containment_erasures SET state = 'failed', failed_step = 'sinks' WHERE id = ?").run(id);
    const out = await retry({ principal: { kind: 'mandate', mandateId: 'm-1', tag: 'mandate:someone@example.invalid' } });
    expect(out).toBe("Error: Only the owner can start a store connection's erasure again. Nothing was changed.");
    expect(state(id)).toBe('failed');
  });

  it('an erasure still under way, none at all, an unreadable record and a bad id are each answered, and nothing starts', async () => {
    const { storeUnreadableText } = await import('./containment-erasure.js');
    expect(await retry({ id: 'nothing-here' })).toBe('Error: no erasure of store connection "nothing-here" is open. Nothing was started.');
    expect(await retry({ id: 'Bad Id' })).toMatch(/^Error: retry_erasure needs `id`/);
    expect(await retry({ id: undefined })).toMatch(/^Error: retry_erasure needs `id`/);
    const id = await begun();
    expect(await retry()).toBe(`Error: the erasure of store connection "${X}" is still under way. Only one that failed can be started again. Nothing was changed.`);
    expect(state(id)).toBe('running');
    engine.getDb().prepare("INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, failed_step, marked_at, released_at, deadline) VALUES ('u-1', 'api', 'shop-unread', 'owner_remove', 'marked', 0, 'failed', 'profile_unreadable', '2026-01-01', '2026-01-01', 'later')").run();
    expect(await retry({ id: 'shop-unread' })).toBe(`Error: ${storeUnreadableText()}`);
  });

  it('a second delete of a store connection whose erasure failed points to the retry instead of calling it under way', async () => {
    const { apiSetupTool } = await import('../tools/builtin/api-setup.js');
    const id = await begun();
    engine.getDb().prepare("UPDATE containment_erasures SET state = 'failed', failed_step = 'sinks' WHERE id = ?").run(id);
    const out = await apiSetupTool.handler({ action: 'delete', id: X } as never, {
      principal: { kind: 'owner' },
      sessionCounters: { httpRequests: 0 },
      secretStore: { resolve: (n: string) => vault.get(n) ?? null },
      promptUser: () => Promise.resolve('allow'),
      getAvailableTools: () => [{ definition: { name: 'api_setup' } }],
      toolContext: { apiStore: store, containment, containmentErasure: erasureWith(), secretReleases: null, mandateEnds: null, userConfig: {}, tools: [], allowedWildcards: [], hourlyRateLimit: Infinity, dailyRateLimit: Infinity },
    } as never) as string;
    expect(out).toBe(`The erasure of store connection "${X}" failed and has stopped (erasure ${id}). Nothing new was started. To start it again, call api_setup with action "retry_erasure" and this id.`);
  });

  it('cannot be undone, and is named in the tool\'s own description and action list', async () => {
    const { apiSetupTool } = await import('../tools/builtin/api-setup.js');
    const entry = apiSetupTool as unknown as { undo: (i: unknown) => unknown; definition: { description: string; input_schema: { properties: { action: { enum: string[] } } } } };
    expect(entry.undo({ action: 'retry_erasure' })).toBe('none');
    expect(entry.definition.input_schema.properties.action.enum).toContain('retry_erasure');
    expect(entry.definition.description).toContain('- retry_erasure: pass `id` of a store connection whose erasure failed, to start it again.');
  });
});

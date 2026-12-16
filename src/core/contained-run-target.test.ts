/**
 * The target lock of a contained bulk run (engine.db v98, `contained_store_host`): a contained run
 * writes only to the store of its one connection, at the host the credential funnel checked when it
 * contained the run. The host record and its migration, the unknown host and the three ways a chat
 * comes to hold it, the boot step that restores it, and the lock where a run would send something:
 * before its writer is built, before its preview builds a client, and per target in memory.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { EngineDb } from './engine-db.js';
import { BulkLedger, BULK_HALT_REASONS, type BulkRunForPreview, type PlannedTarget } from './bulk-ledger.js';
import { runBulkEffect, keyLeavesHost, type TargetWriter } from './bulk-apply.js';
import { runBulkPreview } from './bulk-preview.js';
import { BulkHostBudget } from './bulk-external.js';
import { listReadContract, parseListSource } from './bulk-list.js';
import { OWNER_PRINCIPAL } from './request-principal.js';
import {
  Containment, STORE_HOST_UNKNOWN, StoreAttachHostError, containRunFromRun, restoreUnknownHosts, runTargetLock, containThreadFrom,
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
/** With history.db's copy, as the engine builds it. */
let chats: Containment;
let ledger: BulkLedger;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-target-lock-'));
  engineDb = new EngineDb(join(dir, 'engine.db'), '');
  mirrorDb = new Database(':memory:');
  mirrorDb.exec(HISTORY_MARKERS_DDL);
  mirror = new ContainmentMirror(mirrorDb);
  chats = new Containment(engineDb.getDb(), mirror);
  ledger = new BulkLedger(engineDb, mirror);
});
afterEach(() => {
  engineDb.close();
  mirrorDb.close();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const db = (): Database.Database => engineDb.getDb();
const hosts = (kind: 'thread' | 'bulk_run', id: string): string[] =>
  (db().prepare('SELECT host FROM contained_store_host WHERE container_kind = ? AND container_id = ? ORDER BY host').all(kind, id) as { host: string }[]).map((r) => r.host);
const targets = (): PlannedTarget[] => [0, 1].map((i) => ({ key: `k${String(i)}`, before: { absent: false, value: `v${String(i)}` }, after: `w${String(i)}` }));
const cleanRun = (targetSystem: 'workspace' | 'data_store' = 'workspace'): string =>
  ledger.recordDryRun({ createdBy: undefined, planningThread: undefined, principal: OWNER_PRINCIPAL, targetSystem, scope: 'mem', targets: targets(), ...(targetSystem === 'data_store' ? { targetCollection: 'c' } : {}) }).id;
const externalRun = (host: string, planningThread?: string): string => {
  const out = ledger.recordExternalPlan({
    createdBy: planningThread, planningThread, principal: OWNER_PRINCIPAL, host,
    targets: [{ key: `https://${host}/admin/api/2025-10/products/1.json`, after: { status: 'draft' } }],
    contract: { version: 1, grants: [] } as never,
  });
  if (!out.ok) throw new Error(out.reason);
  return out.status.id;
};

describe('the host record (v98)', () => {
  it('is written once: no row becomes another host, the unknown one included', () => {
    chats.contain({ kind: 'thread', id: 't1' }, X, ACME);
    expect(hosts('thread', 't1')).toEqual([ACME]);
    db().prepare("INSERT INTO contained_store_host VALUES ('thread', 't2', 'api', 'shop-x', '?', datetime('now'))").run();
    expect(() => db().prepare("UPDATE contained_store_host SET host = ? WHERE container_id = 't2'").run(ACME)).toThrow(/written once/);
    expect(hosts('thread', 't2')).toEqual([STORE_HOST_UNKNOWN]);
  });

  it('refuses every host row for a connection whose erasure is open, the unknown host included, as `contained` does; another connection is not held back', () => {
    db().prepare("INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, deadline) VALUES ('e1', 'api', 'shop-x', 'owner_remove', 'marked', 0, 'running', 'now', 'later')").run();
    expect(() => db().prepare("INSERT INTO contained_store_host VALUES ('thread', 't1', 'api', 'shop-x', 'acme.myshopify.com', datetime('now'))").run()).toThrow(/being erased/);
    expect(() => db().prepare("INSERT INTO contained_store_host VALUES ('thread', 't1', 'api', 'shop-x', '?', datetime('now'))").run()).toThrow(/being erased/);
    expect(hosts('thread', 't1')).toEqual([]);
    db().prepare("INSERT INTO contained_store_host VALUES ('thread', 't1', 'api', 'shop-y', 'acme.myshopify.com', datetime('now'))").run();
  });

  it('the migration gives a run the host its own target names, and every other row the unknown host, once', () => {
    const path = join(dir, 'v97.db');
    new EngineDb(path, '').close();
    const raw = new Database(path);
    raw.exec(`DROP INDEX IF EXISTS idx_bulk_runs_planning_thread; ALTER TABLE bulk_runs DROP COLUMN planning_thread_id; DROP INDEX IF EXISTS idx_bulk_runs_created_by; DROP TABLE IF EXISTS planner_origin; ALTER TABLE bulk_runs DROP COLUMN target_collection_id; DROP TRIGGER contained_store_host_not_while_erasing; DROP TRIGGER contained_store_host_written_once; DROP TABLE contained_store_host;
      ALTER TABLE triggers DROP COLUMN created_from_chat; ALTER TABLE workflows DROP COLUMN created_from_chat;
      DELETE FROM schema_version WHERE version >= 98;`);
    const insertRun = raw.prepare(`INSERT INTO bulk_runs (id, created_by, rule_hash, target_system, undo, phase, targets_total, atomic) VALUES (?, NULL, 'h', ?, 'none', 'planned', 0, 0)`);
    insertRun.run('r-http', `http:${ACME}`);
    insertRun.run('r-ws', 'workspace');
    const insertContained = raw.prepare("INSERT INTO contained VALUES (?, ?, 'api', 'shop-x', '2026-12-01 00:00:00')");
    insertContained.run('thread', 't-old');
    insertContained.run('bulk_run', 'r-http');
    insertContained.run('bulk_run', 'r-ws');
    insertContained.run('bulk_run', 'r-gone');
    // A connection whose erasure is open still gets its rows' hosts.
    raw.prepare("INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, deadline) VALUES ('e1', 'api', 'shop-x', 'owner_remove', 'marked', 0, 'running', 'now', 'later')").run();
    raw.close();
    const shape = (e: EngineDb): unknown => e.getDb().prepare('SELECT container_kind, container_id, connection_id, host, first_at FROM contained_store_host ORDER BY container_id').all();
    const e = new EngineDb(path, '');
    const first = shape(e);
    expect(first).toEqual([
      { container_kind: 'bulk_run', container_id: 'r-gone', connection_id: 'shop-x', host: '?', first_at: '2026-12-01 00:00:00' },
      { container_kind: 'bulk_run', container_id: 'r-http', connection_id: 'shop-x', host: ACME, first_at: '2026-12-01 00:00:00' },
      { container_kind: 'bulk_run', container_id: 'r-ws', connection_id: 'shop-x', host: '?', first_at: '2026-12-01 00:00:00' },
      { container_kind: 'thread', container_id: 't-old', connection_id: 'shop-x', host: '?', first_at: '2026-12-01 00:00:00' },
    ]);
    // The migrated run writes to its store; the chat of before reads on and feeds no run.
    expect(runTargetLock(e.getDb(), 'r-http', `http:${ACME}`)).toEqual({ kind: 'held', host: ACME });
    expect(runTargetLock(e.getDb(), 'r-ws', 'workspace')).toEqual({ kind: 'refused', cause: 'unknown_host' });
    e.close();
    const again = new EngineDb(path, '');
    expect(shape(again)).toEqual(first);
    again.close();
  });
});

describe('a container gets the host the funnel checked, or the unknown host', () => {
  it('a chat first contained here, with a copy that can be read and does not hold it, gets the real host', () => {
    chats.contain({ kind: 'thread', id: 't1' }, X, ACME);
    expect(hosts('thread', 't1')).toEqual([ACME]);
    expect(chats.holds({ kind: 'thread', id: 't1' }, X, ACME)).toBe(true);
    // A second read of the same store adds nothing.
    chats.contain({ kind: 'thread', id: 't1' }, X, ACME);
    expect(hosts('thread', 't1')).toEqual([ACME]);
  });

  it('a chat whose row stood without a host, or whose copy holds it already, or cannot be read, gets the unknown host beside the host it reads at', () => {
    db().prepare("INSERT INTO contained VALUES ('thread', 'rolled-back', 'api', 'shop-x', datetime('now'))").run();
    chats.contain({ kind: 'thread', id: 'rolled-back' }, X, ACME);
    expect(hosts('thread', 'rolled-back')).toEqual([STORE_HOST_UNKNOWN, ACME]);

    mirror.write('copied', X);
    chats.contain({ kind: 'thread', id: 'copied' }, X, ACME);
    expect(hosts('thread', 'copied')).toEqual([STORE_HOST_UNKNOWN, ACME]);

    const broken = { connections: () => { throw new Error('disk I/O error'); }, write: () => undefined } as unknown as ContainmentMirror;
    new Containment(db(), broken).contain({ kind: 'thread', id: 'unreadable' }, X, ACME);
    expect(hosts('thread', 'unreadable')).toEqual([STORE_HOST_UNKNOWN, ACME]);

    new Containment(db(), null).contain({ kind: 'thread', id: 'no-copy' }, X, ACME);
    expect(hosts('thread', 'no-copy')).toEqual([STORE_HOST_UNKNOWN, ACME]);
  });

  it('a chat at the unknown host is bound to the host it reads at, a second read adds nothing; a run at it holds nothing, its real host beside it included', () => {
    new Containment(db(), null).contain({ kind: 'thread', id: 't1' }, X, ACME);
    expect(chats.holds({ kind: 'thread', id: 't1' }, X, ACME)).toBe(false); // the copy does not hold it
    mirror.write('t1', X);
    expect(chats.holds({ kind: 'thread', id: 't1' }, X, ACME)).toBe(true);
    chats.contain({ kind: 'thread', id: 't1' }, X, ACME);
    expect(hosts('thread', 't1')).toEqual([STORE_HOST_UNKNOWN, ACME]);
    expect(chats.attachRefusal({ kind: 'thread', id: 't1' }, X, OTHER)).toBe('other_host');

    db().prepare("INSERT INTO contained VALUES ('bulk_run', 'r1', 'api', 'shop-x', datetime('now'))").run();
    db().prepare("INSERT INTO contained_store_host VALUES ('bulk_run', 'r1', 'api', 'shop-x', '?', datetime('now'))").run();
    expect(chats.holds({ kind: 'bulk_run', id: 'r1' }, X, ACME)).toBe(false);
    // A run's row without any host is not held either, and stays without one.
    db().prepare("INSERT INTO contained VALUES ('bulk_run', 'r2', 'api', 'shop-x', datetime('now'))").run();
    chats.contain({ kind: 'bulk_run', id: 'r2' }, X, ACME);
    expect(hosts('bulk_run', 'r2')).toEqual([]);
    expect(chats.holds({ kind: 'bulk_run', id: 'r2' }, X, ACME)).toBe(false);
    // A run that holds the connection at its real host and at the unknown host beside it (an
    // undo of a run with both, or a copy from a chat with both) holds it nowhere, the real host
    // included. Control: the same run without the unknown host holds it there.
    db().prepare("INSERT INTO contained VALUES ('bulk_run', 'r3', 'api', 'shop-x', datetime('now'))").run();
    db().prepare("INSERT INTO contained_store_host VALUES ('bulk_run', 'r3', 'api', 'shop-x', 'acme.myshopify.com', datetime('now'))").run();
    expect(chats.holds({ kind: 'bulk_run', id: 'r3' }, X, ACME)).toBe(true);
    db().prepare("INSERT INTO contained_store_host VALUES ('bulk_run', 'r3', 'api', 'shop-x', '?', datetime('now'))").run();
    expect(chats.holds({ kind: 'bulk_run', id: 'r3' }, X, ACME)).toBe(false);
  });

  it('a container that holds the connection at another host, or a run that holds another connection, is refused', () => {
    chats.contain({ kind: 'thread', id: 't1' }, X, ACME);
    expect(chats.attachRefusal({ kind: 'thread', id: 't1' }, X, OTHER)).toBe('other_host');
    expect(() => chats.contain({ kind: 'thread', id: 't1' }, X, OTHER)).toThrow(StoreAttachHostError);
    expect(hosts('thread', 't1')).toEqual([ACME]);
    // A chat may read a second connection; a run may not.
    expect(chats.attachRefusal({ kind: 'thread', id: 't1' }, Y, OTHER)).toBeNull();
    chats.contain({ kind: 'bulk_run', id: 'r1' }, X, ACME);
    expect(chats.attachRefusal({ kind: 'bulk_run', id: 'r1' }, X, ACME)).toBeNull();
    expect(chats.attachRefusal({ kind: 'bulk_run', id: 'r1' }, X, OTHER)).toBe('other_host');
    expect(chats.attachRefusal({ kind: 'bulk_run', id: 'r1' }, Y, ACME)).toBe('second_connection');
    expect(() => chats.contain({ kind: 'bulk_run', id: 'r1' }, Y, ACME)).toThrow(StoreAttachHostError);
    // A chat at the unknown host alone is not refused: it reads on.
    db().prepare("INSERT INTO contained VALUES ('thread', 't-old', 'api', 'shop-x', datetime('now'))").run();
    db().prepare("INSERT INTO contained_store_host VALUES ('thread', 't-old', 'api', 'shop-x', '?', datetime('now'))").run();
    expect(chats.attachRefusal({ kind: 'thread', id: 't-old' }, X, OTHER)).toBeNull();
  });
});

describe('the unknown host stays, on each way a chat comes to it', () => {
  const threads = { getThread: () => ({ skip_extraction: 1 }), updateThread: () => undefined } as never;

  const atUnknownAlone = (id: string): void => {
    db().prepare("INSERT INTO contained VALUES ('thread', ?, 'api', 'shop-x', datetime('now'))").run(id);
    db().prepare("INSERT INTO contained_store_host VALUES ('thread', ?, 'api', 'shop-x', '?', datetime('now'))").run(id);
    mirror.write(id, X);
  };

  it('1: a chat at the unknown host that reads a chat at a real host holds both, and plans no run', () => {
    atUnknownAlone('old');
    expect(hosts('thread', 'old')).toEqual([STORE_HOST_UNKNOWN]);
    chats.contain({ kind: 'thread', id: 'src' }, X, ACME);
    containThreadFrom({ containment: chats, threadStore: threads }, 'src', 'old');
    expect(hosts('thread', 'old')).toEqual([STORE_HOST_UNKNOWN, ACME]);
    expect(() => externalRun(ACME, 'old')).toThrow(expect.objectContaining({ targetCause: 'connections' }) as Error);
  });

  it('2: a chat at a real host that reads a chat at the unknown host holds both, and plans no run', () => {
    chats.contain({ kind: 'thread', id: 'new' }, X, ACME);
    atUnknownAlone('old');
    containThreadFrom({ containment: chats, threadStore: threads }, 'old', 'new');
    expect(hosts('thread', 'new')).toEqual([STORE_HOST_UNKNOWN, ACME]);
    expect(() => externalRun(ACME, 'new')).toThrow(expect.objectContaining({ targetCause: 'connections' }) as Error);
  });

  it('a reader gets the unknown host for a connection its source holds in the copy alone', () => {
    mirror.write('src', X);
    containThreadFrom({ containment: chats, threadStore: threads }, 'src', 'reader');
    expect(hosts('thread', 'reader')).toEqual([STORE_HOST_UNKNOWN]);
  });

  it.each([
    ['a row without a host, as a rollback to before the host record leaves it', (): void => { db().prepare("INSERT INTO contained VALUES ('thread', 'reader', 'api', 'shop-x', datetime('now'))").run(); }],
    ['history.db\'s copy alone, as a boot restore that failed leaves it', (): void => { mirror.write('reader', X); }],
  ])('a reader that holds the connection by %s keeps the unknown host when it reads a chat at a real host, and plans no run', (_how, setUp) => {
    setUp();
    chats.contain({ kind: 'thread', id: 'src' }, X, ACME);
    containThreadFrom({ containment: chats, threadStore: threads }, 'src', 'reader');
    expect(hosts('thread', 'reader')).toEqual([STORE_HOST_UNKNOWN, ACME]);
    expect(() => externalRun(ACME, 'reader')).toThrow(expect.objectContaining({ targetCause: 'connections' }) as Error);
  });

  it('control: a reader that held nothing gets the source\'s host alone, and plans to it', () => {
    chats.contain({ kind: 'thread', id: 'src' }, X, ACME);
    containThreadFrom({ containment: chats, threadStore: threads }, 'src', 'reader');
    expect(hosts('thread', 'reader')).toEqual([ACME]);
    expect(() => externalRun(ACME, 'reader')).not.toThrow();
  });

  it('3: the boot writes a chat the copy holds and engine.db lost back at the unknown host, once; its next read binds it there, and it plans no run', () => {
    mirror.write('lost', X);
    expect(restoreUnknownHosts(mirror, db())).toBe(1);
    expect(restoreUnknownHosts(mirror, db())).toBe(0);
    expect(hosts('thread', 'lost')).toEqual([STORE_HOST_UNKNOWN]);
    chats.contain({ kind: 'thread', id: 'lost' }, X, ACME);
    expect(chats.holds({ kind: 'thread', id: 'lost' }, X, ACME)).toBe(true);
    expect(hosts('thread', 'lost')).toEqual([STORE_HOST_UNKNOWN, ACME]);
    expect(() => externalRun(ACME, 'lost')).toThrow(expect.objectContaining({ targetCause: 'connections' }) as Error);
  });

  it('3: a boot whose copy cannot be read writes nothing and throws nothing; the chat it would have restored, once its copy reads again, plans no run', () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const broken = { allRows: () => { throw new Error('disk I/O error'); }, connections: () => { throw new Error('disk I/O error'); } } as unknown as ContainmentMirror;
    mirror.write('lost', X);
    expect(restoreUnknownHosts(broken, db())).toBe(0);
    expect(err.mock.calls.map((c) => String(c[0])).join('')).toMatch(/history\.db's copy could not be read at boot/);
    expect(hosts('thread', 'lost')).toEqual([]);
    // The copy reads again: the chat it holds feeds no run, though engine.db has no row of it.
    expect(() => externalRun(ACME, 'lost')).toThrow(expect.objectContaining({ targetCause: 'unknown_host' }) as Error);
    expect(db().prepare('SELECT COUNT(*) AS n FROM bulk_runs').get()).toEqual({ n: 0 });
  });
});

describe('a copy that cannot be read plans no run', () => {
  it('a plan from a chat while history.db\'s copy cannot be read is refused by that read; control: the same plan with a copy that reads is planned', () => {
    const broken = { connections: () => { throw new Error('disk I/O error'); } } as unknown as ContainmentMirror;
    expect(() => new BulkLedger(engineDb, broken).recordExternalPlan({
      createdBy: 'chat', planningThread: 'chat', principal: OWNER_PRINCIPAL, host: ACME,
      targets: [{ key: `https://${ACME}/admin/api/2025-10/products/1.json`, after: { status: 'draft' } }],
      contract: { version: 1, grants: [] } as never,
    })).toThrow(/disk I\/O error/);
    expect(() => externalRun(ACME, 'chat')).not.toThrow();
  });
});

describe('runTargetLock', () => {
  it('a run that is not contained has no lock', () => {
    expect(runTargetLock(db(), 'r0', 'workspace')).toEqual({ kind: 'clean' });
  });

  it('a run contained for one connection at a known host writes only there', () => {
    chats.contain({ kind: 'bulk_run', id: 'r1' }, X, ACME);
    expect(runTargetLock(db(), 'r1', `http:${ACME}`)).toEqual({ kind: 'held', host: ACME });
    expect(runTargetLock(db(), 'r1', `http:${ACME.toUpperCase()}.`)).toEqual({ kind: 'held', host: ACME });
    expect(runTargetLock(db(), 'r1', `http:${OTHER}`)).toEqual({ kind: 'refused', cause: 'target' });
    expect(runTargetLock(db(), 'r1', 'workspace')).toEqual({ kind: 'refused', cause: 'target' });
    expect(runTargetLock(db(), 'r1', 'data_store')).toEqual({ kind: 'refused', cause: 'target' });
    expect(runTargetLock(db(), 'r1', 'http:')).toEqual({ kind: 'refused', cause: 'target' });
    expect(runTargetLock(db(), 'r1', 'mail')).toEqual({ kind: 'refused', cause: 'target' });
  });

  it('two connections, one connection at two hosts, the unknown host, a row without a host, or a record it cannot read: refused', () => {
    const run = (id: string, rows: [string, string | null][]): void => {
      for (const [conn, host] of rows) {
        db().prepare("INSERT OR IGNORE INTO contained VALUES ('bulk_run', ?, 'api', ?, datetime('now'))").run(id, conn);
        if (host !== null) db().prepare("INSERT INTO contained_store_host VALUES ('bulk_run', ?, 'api', ?, ?, datetime('now'))").run(id, conn, host);
      }
    };
    run('two', [['shop-x', ACME], ['shop-y', ACME]]);
    run('two-hosts', [['shop-x', ACME], ['shop-x', OTHER]]);
    run('unknown', [['shop-x', '?']]);
    run('no-host', [['shop-x', null]]);
    expect(runTargetLock(db(), 'two', `http:${ACME}`)).toEqual({ kind: 'refused', cause: 'connections' });
    expect(runTargetLock(db(), 'two-hosts', `http:${ACME}`)).toEqual({ kind: 'refused', cause: 'connections' });
    expect(runTargetLock(db(), 'unknown', `http:${ACME}`)).toEqual({ kind: 'refused', cause: 'unknown_host' });
    expect(runTargetLock(db(), 'no-host', `http:${ACME}`)).toEqual({ kind: 'refused', cause: 'unknown_host' });
    db().exec('DROP TRIGGER contained_store_host_not_while_erasing; DROP TRIGGER contained_store_host_written_once; DROP TABLE contained_store_host;');
    expect(runTargetLock(db(), 'r1', `http:${ACME}`)).toEqual({ kind: 'refused', cause: 'unreadable' });
  });

  it('an undo has the hosts of the run it undoes, the unknown host included; a source row without a host gives the unknown host', () => {
    db().prepare("INSERT INTO contained VALUES ('bulk_run', 'src', 'api', 'shop-x', datetime('now'))").run();
    db().prepare("INSERT INTO contained_store_host VALUES ('bulk_run', 'src', 'api', 'shop-x', '?', datetime('now'))").run();
    db().prepare("INSERT INTO contained_store_host VALUES ('bulk_run', 'src', 'api', 'shop-x', ?, datetime('now'))").run(ACME);
    db().prepare("INSERT INTO contained VALUES ('bulk_run', 'bare', 'api', 'shop-x', datetime('now'))").run();
    db().transaction(() => { containRunFromRun(db(), 'src', 'undo-1'); containRunFromRun(db(), 'bare', 'undo-2'); })();
    expect(hosts('bulk_run', 'undo-1')).toEqual([STORE_HOST_UNKNOWN, ACME]);
    expect(hosts('bulk_run', 'undo-2')).toEqual([STORE_HOST_UNKNOWN]);
    expect(runTargetLock(db(), 'undo-1', `http:${ACME}`)).toEqual({ kind: 'refused', cause: 'connections' });
  });
});

describe('the lock before anything is sent', () => {
  const approved = (id: string): void => {
    const ok = ledger.approve(id, { checksum: ledger.computeChecksum(id)!, maxTargets: 2 });
    if (!ok.ok) throw new Error(ok.reason);
  };

  it('a contained run whose target is not its store halts before its writer is built, and names the cause in the log only', async () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const id = cleanRun();
    approved(id);
    // Contained past its planning, as an attach would contain it.
    chats.contain({ kind: 'bulk_run', id }, X, ACME);
    let built = 0;
    const out = await runBulkEffect(id, 'bulk_apply', { ledger, trailFor: () => null, writerFor: () => { built++; return null; } });
    expect(out.status).toBe('refused');
    expect(built).toBe(0);
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.containedTarget);
    expect(err.mock.calls.map((c) => String(c[0])).join('')).toContain(`run ${id} may not write to its target`);
    expect(err.mock.calls.map((c) => String(c[0])).join('')).toContain('(cause: target)');
    expect(out.summary).not.toContain('cause');
  });

  it('a lock that cannot be read halts the same way', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const id = cleanRun();
    approved(id);
    db().exec('DROP TRIGGER contained_store_host_not_while_erasing; DROP TRIGGER contained_store_host_written_once; DROP TABLE contained_store_host;');
    let built = 0;
    await runBulkEffect(id, 'bulk_apply', { ledger, trailFor: () => null, writerFor: () => { built++; return null; } });
    expect(built).toBe(0);
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.containedTarget);
  });

  it('control: a run that is not contained builds its writer and writes', async () => {
    const id = cleanRun();
    approved(id);
    const state = new Map<string, string>([['k0', 'v0'], ['k1', 'v1']]);
    let built = 0;
    const writer: TargetWriter = {
      read: async (k) => ({ absent: false, value: state.get(k)! }),
      write: async (k, a) => { state.set(k, a.absent ? '' : String(a.value)); return 'ok'; },
    };
    const out = await runBulkEffect(id, 'bulk_apply', { ledger, trailFor: () => null, writerFor: () => { built++; return writer; } });
    expect(built).toBe(1);
    expect(out.status).not.toBe('refused');
    expect(state.get('k0')).toBe('w0');
  });

  it('a Shopify list run at a host its connection does not hold builds no client in its preview, and halts by name', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const preview = async (containAt: string): Promise<{ status: string; built: number; halt: string | null }> => {
      const src = parseListSource(ACME, { form: 'shopify', after: { seo_title: 'New title' } }, 'PATCH', () => null);
      const out = ledger.recordExternalListPlan({ createdBy: undefined, principal: OWNER_PRINCIPAL, host: ACME, source: src, readContract: listReadContract(ACME, src) });
      if (!out.ok) throw new Error(out.reason);
      const id = out.status.id;
      const started = ledger.resumePreview(id, Date.now(), { listChecksum: ledger.listStartChecksum(id)! });
      if (!started.ok) throw new Error(started.reason);
      chats.contain({ kind: 'bulk_run', id }, X, containAt);
      let built = 0;
      const result = await runBulkPreview(id, {
        ledger, budget: new BulkHostBudget(100_000, 0), sleep: async () => {}, shopifyEnabled: () => true,
        clientFor: (_run: BulkRunForPreview) => { built++; return null; },
      });
      const halt = ledger.getStatus(id)!.haltReason;
      // Let the next run plan: a run still reading holds the external slot.
      if (halt === null) ledger.halt(id, BULK_HALT_REASONS.stoppedByOwner);
      return { status: result.status, built, halt };
    };
    expect(await preview(OTHER)).toEqual({ status: 'halted', built: 0, halt: BULK_HALT_REASONS.containedTarget });
    // Control: the same run contained at its own host asks for a client.
    expect((await preview(ACME)).built).toBeGreaterThan(0);
  });
});

describe('keyLeavesHost: the per-target belt', () => {
  it.each([
    ['gid://shopify/Product/1', false],
    ['/admin/api/2025-10/products/1.json', false],
    [`https://${ACME}/admin/api/2025-10/products/1.json`, false],
    [`https://${ACME.toUpperCase()}./x`, false],
    [`https://${OTHER}/admin/api/2025-10/products/1.json`, true],
    [`HTTP://${OTHER}/x`, true],
    ['https://[::1/x', true],
    // Spellings the web parser reads to another host: a backslash, one slash, a leading space, a tab.
    [`https:\\\\${OTHER}\\x`, true],
    [`https:/${OTHER}/x`, true],
    [` https://${OTHER}/x`, true],
    [`ht\ttps://${OTHER}/x`, true],
    [`https:\\\\${ACME}\\x`, false],
    ['mailto:someone@other.myshopify.com', false],
  ])('%s leaves: %s', (key, leaves) => {
    expect(keyLeavesHost(key, ACME)).toBe(leaves);
  });
});

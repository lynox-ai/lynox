import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { RunHistory } from './run-history.js';
import { ThreadStore } from './thread-store.js';

/**
 * The chat client's message key on `runs` (v77): `insertRun` records it with its author, and
 * `getLatestRunByClientKey` reads it back only for the same thread, key and author. Driven on the
 * real migration path.
 */
const KEY = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const MANDATE = 'mandate:helper@example.invalid';

const histories: RunHistory[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const h of histories.splice(0)) { try { h.close(); } catch { /* closed by the test */ } }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function history(): RunHistory {
  const h = new RunHistory(':memory:');
  histories.push(h);
  return h;
}

const turn = (h: RunHistory, sessionId: string, clientKey?: string, clientAuthor?: string): string => h.insertRun({
  sessionId, taskText: 'hello', modelTier: 'balanced', modelId: 'test-model',
  ...(clientKey !== undefined ? { clientKey } : {}),
  ...(clientAuthor !== undefined ? { clientAuthor } : {}),
});

describe('runs.client_key (v77)', () => {
  it('records the key and its author\'s digest on the run, and NULL on a run without a key', () => {
    const h = history();
    const keyed = turn(h, 'thread-a', KEY, 'owner');
    const plain = turn(h, 'thread-a', undefined, 'owner');
    const row = (id: string): unknown => h.getDb().prepare('SELECT client_key, client_author FROM runs WHERE id = ?').get(id);
    expect(row(keyed)).toEqual({ client_key: KEY, client_author: h.chatTurnAuthorDigest('owner') });
    // An author without a key is not recorded: the column describes the key's sender.
    expect(row(plain)).toEqual({ client_key: null, client_author: null });
  });

  it('stores no author tag in clear: neither the owner\'s nor a mandate\'s address', () => {
    const h = history();
    turn(h, 'thread-a', KEY, 'owner');
    turn(h, 'thread-a', KEY, MANDATE);
    const stored = (h.getDb().prepare('SELECT client_author FROM runs').all() as Array<{ client_author: string }>).map((r) => r.client_author);
    expect(stored).toHaveLength(2);
    for (const value of stored) {
      expect(value).toMatch(/^[0-9a-f]{64}$/);
      expect(value).not.toContain('owner');
      expect(value).not.toContain('helper');
      expect(value).not.toContain('example');
    }
  });

  it('keeps the owner and a mandate apart, and two mandates with different addresses', () => {
    const h = history();
    const other = 'mandate:other@example.invalid';
    const digests = new Set(['owner', MANDATE, other].map((t) => h.chatTurnAuthorDigest(t)));
    expect(digests.size).toBe(3);
    for (const [author, status] of [['owner', 'completed'], [MANDATE, 'failed'], [other, 'aborted']] as const) {
      h.updateRun(turn(h, 'thread-a', KEY, author), { status });
    }
    expect(h.getLatestRunByClientKey('thread-a', KEY, 'owner')?.status).toBe('completed');
    expect(h.getLatestRunByClientKey('thread-a', KEY, MANDATE)?.status).toBe('failed');
    expect(h.getLatestRunByClientKey('thread-a', KEY, other)?.status).toBe('aborted');
  });

  it('the runs this class hands out carry no client_author', () => {
    const h = history();
    const id = turn(h, 'thread-a', KEY, MANDATE);
    h.updateRun(id, { status: 'completed' });
    const outputs: unknown[] = [
      h.getRun(id), h.getRecentRuns(10), h.getRecentRuns(10, 0, { sessionId: 'thread-a' }), h.searchRuns('hello'),
      h.getRunsBySession('thread-a'), h.getRunWithDescendants(id), h.getBatchRuns(id),
    ];
    expect(JSON.stringify(h.getRun(id)), 'control: the run is read').toContain(KEY);
    for (const out of outputs) expect(JSON.stringify(out)).not.toContain('client_author');
  });

  it('reads the newest run of the key in its thread, with its status', () => {
    const h = history();
    const first = turn(h, 'thread-a', KEY, 'owner');
    h.updateRun(first, { status: 'failed' });
    const second = turn(h, 'thread-a', KEY, 'owner');
    h.updateRun(second, { status: 'completed' });
    expect(h.getLatestRunByClientKey('thread-a', KEY, 'owner')).toEqual({ id: second, status: 'completed' });
  });

  it('a run of another author in the same thread is not read: a mandate does not see the owner\'s turn by its key', () => {
    const h = history();
    const owners = turn(h, 'thread-a', KEY, 'owner');
    h.updateRun(owners, { status: 'completed' });
    expect(h.getLatestRunByClientKey('thread-a', KEY, MANDATE)).toBeNull();
    // Nor an unknown author, compared null-safely.
    expect(h.getLatestRunByClientKey('thread-a', KEY, null)).toBeNull();
    // The owner still reads its own.
    expect(h.getLatestRunByClientKey('thread-a', KEY, 'owner')).toEqual({ id: owners, status: 'completed' });
  });

  it('a run of another thread is not read, whoever asks', () => {
    const h = history();
    h.updateRun(turn(h, 'thread-a', KEY, 'owner'), { status: 'completed' });
    expect(h.getLatestRunByClientKey('thread-b', KEY, 'owner')).toBeNull();
    expect(h.getLatestRunByClientKey('thread-b', KEY, MANDATE)).toBeNull();
  });

  it('reads nothing for a key no run carries', () => {
    const h = history();
    turn(h, 'thread-a', KEY, 'owner');
    expect(h.getLatestRunByClientKey('thread-a', 'cccccccc-3333-4333-8333-cccccccccccc', 'owner')).toBeNull();
  });

  it('the lookup uses the thread index', () => {
    const h = history();
    const plan = h.getDb().prepare('EXPLAIN QUERY PLAN SELECT id, status FROM runs WHERE session_id = ? AND client_key = ? AND client_author IS ? ORDER BY rowid DESC LIMIT 1')
      .all('thread-a', KEY, 'owner') as Array<{ detail: string }>;
    expect(plan.map((p) => p.detail).join(' ')).toContain('idx_runs_client_key');
  });

  it('upgrades a v76 store: the columns arrive NULL on every older row, and the older rows match no key', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-mig77-'));
    dirs.push(dir);
    const path = join(dir, 'history.db');
    const before = new RunHistory(path);
    const old = turn(before, 'thread-a');
    new ThreadStore(before.getDb()).createThread('thread-a');
    new ThreadStore(before.getDb()).appendMessages('thread-a', [{ role: 'user', content: 'old' }], 0);
    before.close();
    // Back to v76: the columns and the index gone, as on a store written before them.
    const raw = new Database(path);
    raw.exec('DROP INDEX idx_runs_client_key; ALTER TABLE runs DROP COLUMN client_author; ALTER TABLE runs DROP COLUMN client_key; ALTER TABLE thread_messages DROP COLUMN client_key; ALTER TABLE deleted_threads DROP COLUMN cleanup_json; DELETE FROM schema_version WHERE version >= 77;');
    raw.close();

    const upgraded = new RunHistory(path);
    histories.push(upgraded);
    expect((upgraded.getDb().prepare('SELECT MAX(version) v FROM schema_version').get() as { v: number }).v).toBe(84);
    expect(upgraded.getDb().prepare('SELECT client_key, client_author FROM runs WHERE id = ?').get(old)).toEqual({ client_key: null, client_author: null });
    expect(upgraded.getDb().prepare('SELECT client_key FROM thread_messages WHERE thread_id = ?').get('thread-a')).toEqual({ client_key: null });
    expect(upgraded.getLatestRunByClientKey('thread-a', KEY, null)).toBeNull();
  });
});

describe('the key of the author digests (chat_turn_author_secret, v77)', () => {
  it('is made once and stays the same when the database is opened again', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-turn-author-'));
    dirs.push(dir);
    const path = join(dir, 'history.db');
    const first = new RunHistory(path);
    const before = first.chatTurnAuthorDigest('owner');
    const secret = first.getDb().prepare('SELECT secret FROM chat_turn_author_secret').all();
    expect(secret).toHaveLength(1);
    first.close();
    const second = new RunHistory(path);
    histories.push(second);
    expect(second.chatTurnAuthorDigest('owner')).toBe(before);
    expect(second.getDb().prepare('SELECT secret FROM chat_turn_author_secret').all()).toEqual(secret);
  });

  it('after an erasure, a turn recorded then is still found by its key when the database is opened again', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-turn-author-erase-'));
    dirs.push(dir);
    const path = join(dir, 'history.db');
    const first = new RunHistory(path);
    first.chatTurnAuthorDigest('owner');
    first.deleteAllData();
    expect(first.getDb().prepare('SELECT secret FROM chat_turn_author_secret').all(), 'control: the erasure took the secret').toHaveLength(0);
    first.updateRun(turn(first, 'thread-a', KEY, 'owner'), { status: 'completed' });
    first.close();
    const second = new RunHistory(path);
    histories.push(second);
    expect(second.getLatestRunByClientKey('thread-a', KEY, 'owner')?.status).toBe('completed');
  });

  it('gives another digest under another secret, so a digest from one database matches nothing in another', () => {
    const a = history();
    const b = history();
    expect(a.chatTurnAuthorDigest('owner')).not.toBe(b.chatTurnAuthorDigest('owner'));
  });
});

describe('thread_messages.client_key (v77)', () => {
  it('appendMessages writes the key on the rows of a keyed call, and NULL otherwise', () => {
    const h = history();
    const store = new ThreadStore(h.getDb());
    store.createThread('t');
    store.appendMessages('t', [{ role: 'user', content: 'keyed' }], 0, undefined, 'owner', undefined, KEY);
    store.appendMessages('t', [{ role: 'assistant', content: 'answer' }], 1);
    expect(store.getMessages('t').map((r) => r.client_key)).toEqual([KEY, null]);
  });

  it('appendDisplayNotes writes the key on a keyed user row only', () => {
    const h = history();
    const store = new ThreadStore(h.getDb());
    store.createThread('t');
    store.appendDisplayNotes('t', [
      { role: 'user', content: 'refused', clientKey: KEY },
      { role: 'assistant', content: { _lynox_note: { code: 'content_refused' } }, clientKey: KEY },
      { role: 'user', content: 'no key' },
    ], 0);
    expect(store.getMessages('t').map((r) => [r.client_key, r.display_only])).toEqual([[KEY, 1], [null, 1], [null, 1]]);
  });

  it('a table built without the column still takes rows from a call without a key', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE threads (id TEXT PRIMARY KEY, message_count INTEGER NOT NULL DEFAULT 0, updated_at TEXT);
      CREATE TABLE thread_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL, content_json TEXT NOT NULL, usage_json TEXT, display_only INTEGER NOT NULL DEFAULT 0, author TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    `);
    const store = new ThreadStore(db);
    store.appendMessages('t', [{ role: 'user', content: 'hello' }], 0);
    store.appendDisplayNotes('t', [{ role: 'user', content: 'note' }], 1);
    expect(store.getMessages('t')).toHaveLength(2);
    db.close();
  });
});

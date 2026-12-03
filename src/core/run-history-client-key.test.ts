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
  it('records the key and its author on the run, and NULL on a run without a key', () => {
    const h = history();
    const keyed = turn(h, 'thread-a', KEY, 'owner');
    const plain = turn(h, 'thread-a', undefined, 'owner');
    const row = (id: string): unknown => h.getDb().prepare('SELECT client_key, client_author FROM runs WHERE id = ?').get(id);
    expect(row(keyed)).toEqual({ client_key: KEY, client_author: 'owner' });
    // An author without a key is not recorded: the column describes the key's sender.
    expect(row(plain)).toEqual({ client_key: null, client_author: null });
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
    raw.exec('DROP INDEX idx_runs_client_key; ALTER TABLE runs DROP COLUMN client_author; ALTER TABLE runs DROP COLUMN client_key; ALTER TABLE thread_messages DROP COLUMN client_key; DELETE FROM schema_version WHERE version >= 77;');
    raw.close();

    const upgraded = new RunHistory(path);
    histories.push(upgraded);
    expect((upgraded.getDb().prepare('SELECT MAX(version) v FROM schema_version').get() as { v: number }).v).toBe(77);
    expect(upgraded.getDb().prepare('SELECT client_key, client_author FROM runs WHERE id = ?').get(old)).toEqual({ client_key: null, client_author: null });
    expect(upgraded.getDb().prepare('SELECT client_key FROM thread_messages WHERE thread_id = ?').get('thread-a')).toEqual({ client_key: null });
    expect(upgraded.getLatestRunByClientKey('thread-a', KEY, null)).toBeNull();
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

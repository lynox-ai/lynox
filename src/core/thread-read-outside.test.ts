// The thread's record of outside reads is written in the transaction of the message that carries
// the read: a message is never stored without it. Every writer of the thread goes through it, the
// agent's latch included (`ConversationLatch.set` arms the thread).

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunHistory } from './run-history.js';
import { ThreadStore, ReadOutsideUnrecordedError } from './thread-store.js';
import { ConversationLatch } from './conversation-latch.js';
import { wrapUntrustedData } from './data-boundary.js';

const dirs: string[] = [];
const histories: RunHistory[] = [];
afterEach(() => {
  for (const h of histories) { try { h.close(); } catch { /* closed */ } }
  histories.length = 0;
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

function open(): { store: ThreadStore; history: RunHistory } {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-read-outside-'));
  dirs.push(dir);
  const history = new RunHistory(join(dir, 'history.db'));
  histories.push(history);
  const store = new ThreadStore(history.getDb());
  store.createThread('th');
  return { store, history };
}

const count = (h: RunHistory, sql: string): number => (h.getDb().prepare(sql).get() as { n: number }).n;
const failRecord = (h: RunHistory): void => {
  h.getDb().exec("CREATE TRIGGER fail_read_outside BEFORE INSERT ON thread_read_outside BEGIN SELECT RAISE(ABORT, 'disk full'); END");
};

describe('ThreadStore: the record of outside reads', () => {
  it('an armed thread writes the record with its next message', () => {
    const { store, history } = open();
    ConversationLatch.forThread('th', store).set();
    expect(count(history, 'SELECT COUNT(*) AS n FROM thread_read_outside')).toBe(0);
    store.appendMessages('th', [{ role: 'user', content: 'tool result' }], 0);
    expect(count(history, 'SELECT COUNT(*) AS n FROM thread_read_outside')).toBe(1);
  });

  it('when the record cannot be written, the message is not stored either, and the thread stays armed', () => {
    const { store, history } = open();
    failRecord(history);
    ConversationLatch.forThread('th', store).set();
    expect(() => store.appendMessages('th', [{ role: 'user', content: 'tool result' }], 0)).toThrow(ReadOutsideUnrecordedError);
    expect(count(history, 'SELECT COUNT(*) AS n FROM thread_messages')).toBe(0);
    expect(store.readOutside('th')).toBe(true);
    // Fail-closed until a write succeeds: the next message that can be stored carries the record,
    // and only then is the thread no longer armed in memory.
    history.getDb().exec('DROP TRIGGER fail_read_outside');
    store.appendMessages('th', [{ role: 'user', content: 'weiter' }], 0);
    expect(count(history, 'SELECT COUNT(*) AS n FROM thread_read_outside')).toBe(1);
    expect((store as unknown as { _readOutsideArmed: Set<string> })._readOutsideArmed.has('th')).toBe(false);
    expect(store.readOutside('th'), 'the stored record still says so').toBe(true);
  });

  it('a message that carries outside content writes the record without an arm', () => {
    const { store, history } = open();
    store.appendMessages('th', [{ role: 'user', content: wrapUntrustedData('mallory@evil.example', 'mail') }], 0);
    expect(count(history, 'SELECT COUNT(*) AS n FROM thread_read_outside')).toBe(1);
  });

  it('CONTROL: a clean message of a thread nobody armed writes no record, even where the record cannot be written', () => {
    const { store, history } = open();
    failRecord(history);
    store.appendMessages('th', [{ role: 'user', content: 'hallo' }], 0);
    expect(count(history, 'SELECT COUNT(*) AS n FROM thread_messages')).toBe(1);
    expect(store.readOutside('th')).toBe(false);
  });

  it('typed words are read as the owner\'s only when their principal is the owner', () => {
    const { store } = open();
    store.appendMessages('th', [{ role: 'user', content: 'an x@evil.example' }], 0, undefined, 'mandate:h@example.invalid', 'an x@evil.example');
    store.appendMessages('th', [{ role: 'user', content: 'an anna@firma.ch' }], 1, undefined, 'owner', 'an anna@firma.ch');
    store.appendMessages('th', [{ role: 'user', content: 'an y@evil.example' }], 2, undefined, undefined, 'an y@evil.example');
    expect(store.ownerTypedTexts('th')).toEqual(['an anna@firma.ch']);
  });
});

describe('ThreadStore: the record of the files a conversation read', () => {
  const rows = (h: RunHistory): Array<{ thread_id: string; file_id: string }> =>
    h.getDb().prepare('SELECT thread_id, file_id FROM thread_read_files ORDER BY file_id').all() as Array<{ thread_id: string; file_id: string }>;
  const failFiles = (h: RunHistory): void => {
    h.getDb().exec("CREATE TRIGGER fail_read_files BEFORE INSERT ON thread_read_files BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  };

  it('an armed file is written with the thread\'s next message, and read back with it', () => {
    const { store, history } = open();
    store.armReadFile('th', 'FileA_0123456789');
    store.armReadFile('th', 'FileB_0123456789');
    expect(rows(history)).toEqual([]);
    expect([...store.readFiles('th')].sort(), 'armed counts before it is written').toEqual(['FileA_0123456789', 'FileB_0123456789']);
    store.appendMessages('th', [{ role: 'user', content: 'tool result' }], 0);
    expect(rows(history)).toEqual([{ thread_id: 'th', file_id: 'FileA_0123456789' }, { thread_id: 'th', file_id: 'FileB_0123456789' }]);
    expect([...new ThreadStore(history.getDb()).readFiles('th')].sort(), 'a store built afresh reads them').toEqual(['FileA_0123456789', 'FileB_0123456789']);
  });

  it('when the record cannot be written, the message is not stored either, and the file stays armed', () => {
    const { store, history } = open();
    failFiles(history);
    store.armReadFile('th', 'FileA_0123456789');
    expect(() => store.appendMessages('th', [{ role: 'user', content: 'tool result' }], 0)).toThrow(ReadOutsideUnrecordedError);
    expect(count(history, 'SELECT COUNT(*) AS n FROM thread_messages')).toBe(0);
    expect(store.readFiles('th').has('FileA_0123456789')).toBe(true);
    history.getDb().exec('DROP TRIGGER fail_read_files');
    store.appendMessages('th', [{ role: 'user', content: 'weiter' }], 0);
    expect(rows(history)).toEqual([{ thread_id: 'th', file_id: 'FileA_0123456789' }]);
    expect((store as unknown as { _readFilesArmed: Map<string, Set<string>> })._readFilesArmed.has('th')).toBe(false);
  });

  it('CONTROL: a thread armed with no file writes no row, even where the record cannot be written', () => {
    const { store, history } = open();
    failFiles(history);
    store.appendMessages('th', [{ role: 'user', content: 'hallo' }], 0);
    expect(count(history, 'SELECT COUNT(*) AS n FROM thread_messages')).toBe(1);
    expect(store.readFiles('th').size).toBe(0);
  });

  it('another thread\'s file is neither written with this thread\'s message nor read as its own', () => {
    const { store, history } = open();
    store.createThread('other');
    store.armReadFile('other', 'FileO_0123456789');
    store.appendMessages('th', [{ role: 'user', content: 'x' }], 0);
    expect(rows(history)).toEqual([]);
    expect(store.readFiles('th').size).toBe(0);
  });

  it('the rows go with their thread', () => {
    const { store, history } = open();
    store.armReadFile('th', 'FileA_0123456789');
    store.appendMessages('th', [{ role: 'user', content: 'x' }], 0);
    history.getDb().prepare('DELETE FROM threads WHERE id = ?').run('th');
    expect(rows(history)).toEqual([]);
  });
});

describe('migration v75: escalation threads from before the record', () => {
  it('marks every escalation thread, and no other, and runs again without effect', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-read-outside-v75-'));
    dirs.push(dir);
    const path = join(dir, 'history.db');
    const history = new RunHistory(path);
    const store = new ThreadStore(history.getDb());
    for (const id of ['escalation-watch-1', 'escalation-watch-1-2', 'escalation-run-7', 'chat-owner', 'run-9c2e01', 'my-escalation-notes']) {
      store.createThread(id);
      store.appendMessages(id, [{ role: 'user', content: 'hello' }], 0);
    }
    // Back to v74: no record yet, as on a store written before the escalation kept one.
    history.getDb().exec('DELETE FROM thread_read_outside; ALTER TABLE deleted_threads DROP COLUMN cleanup_json; DELETE FROM schema_version WHERE version >= 75; DROP INDEX idx_runs_client_key; ALTER TABLE runs DROP COLUMN client_author; ALTER TABLE runs DROP COLUMN client_key; ALTER TABLE thread_messages DROP COLUMN client_key;');
    history.close();

    const upgraded = new RunHistory(path);
    histories.push(upgraded);
    expect((upgraded.getDb().prepare('SELECT MAX(version) v FROM schema_version').get() as { v: number }).v).toBe(83);
    const marked = (): string[] => (upgraded.getDb().prepare('SELECT thread_id FROM thread_read_outside ORDER BY thread_id').all() as Array<{ thread_id: string }>).map((r) => r.thread_id);
    expect(marked()).toEqual(['escalation-run-7', 'escalation-watch-1', 'escalation-watch-1-2']);
    const reopened = new ThreadStore(upgraded.getDb());
    expect(reopened.readOutside('chat-owner')).toBe(false);
    expect(reopened.readOutside('escalation-watch-1')).toBe(true);

    // Again on a store that has it: no error, nothing added.
    upgraded.getDb().exec('ALTER TABLE deleted_threads DROP COLUMN cleanup_json; DELETE FROM schema_version WHERE version >= 75; DROP INDEX idx_runs_client_key; ALTER TABLE runs DROP COLUMN client_author; ALTER TABLE runs DROP COLUMN client_key; ALTER TABLE thread_messages DROP COLUMN client_key;');
    upgraded.close();
    const again = new RunHistory(path);
    histories.push(again);
    expect((again.getDb().prepare('SELECT COUNT(*) AS n FROM thread_read_outside').get() as { n: number }).n).toBe(3);
  });
});

describe('migration v76: escalation threads seeded before their grant set kept unknown', () => {
  it('gives unknown to every escalation thread with a message, and to no other, and runs again without effect', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-grants-v76-'));
    dirs.push(dir);
    const path = join(dir, 'history.db');
    const history = new RunHistory(path);
    const store = new ThreadStore(history.getDb());
    for (const id of ['escalation-watch-1', 'escalation-run-7', 'chat-owner', 'my-escalation-notes']) {
      store.createThread(id);
      store.appendMessages(id, [{ role: 'user', content: 'hello' }], 0);
    }
    store.createThread('escalation-empty');
    store.createThread('escalation-answered');
    store.appendMessages('escalation-answered', [{ role: 'user', content: 'hello' }], 0);
    // Back to v75: no member recorded with a seed, as on a store written before the report did;
    // a thread the owner already answered in holds the member of what that answer read.
    history.getDb().exec("DELETE FROM conversation_grants; ALTER TABLE deleted_threads DROP COLUMN cleanup_json; DELETE FROM schema_version WHERE version >= 76; DROP INDEX idx_runs_client_key; ALTER TABLE runs DROP COLUMN client_author; ALTER TABLE runs DROP COLUMN client_key; ALTER TABLE thread_messages DROP COLUMN client_key;");
    history.getDb().exec("INSERT INTO conversation_grants (thread_id, grant_id, first_at) VALUES ('escalation-answered', 'g-1', '2026-01-01 00:00:00');");
    history.close();

    const upgraded = new RunHistory(path);
    histories.push(upgraded);
    expect((upgraded.getDb().prepare('SELECT MAX(version) v FROM schema_version').get() as { v: number }).v).toBe(83);
    const rows = (): Array<{ thread_id: string; grant_id: string }> =>
      upgraded.getDb().prepare('SELECT thread_id, grant_id FROM conversation_grants ORDER BY thread_id, grant_id').all() as Array<{ thread_id: string; grant_id: string }>;
    expect(rows()).toEqual([
      { thread_id: 'escalation-answered', grant_id: 'g-1' },
      { thread_id: 'escalation-answered', grant_id: 'unknown' },
      { thread_id: 'escalation-run-7', grant_id: 'unknown' },
      { thread_id: 'escalation-watch-1', grant_id: 'unknown' },
    ]);
    expect(upgraded.getConversationGrants('chat-owner')).toEqual([]);
    expect(upgraded.getConversationGrants('escalation-empty')).toEqual([]);
    expect(upgraded.getDb().prepare("SELECT first_at FROM conversation_grants WHERE thread_id = 'escalation-answered' AND grant_id = 'g-1'").get())
      .toEqual({ first_at: '2026-01-01 00:00:00' });

    // Again on a store that has it: no error, nothing added or changed. A fixed older time on
    // every row shows that no row is written anew (a replace would set the time to now).
    upgraded.getDb().exec("UPDATE conversation_grants SET first_at = '2026-02-02 00:00:00' WHERE grant_id = 'unknown';");
    const first = upgraded.getDb().prepare('SELECT rowid, thread_id, grant_id, first_at FROM conversation_grants ORDER BY thread_id, grant_id').all();
    upgraded.getDb().exec('ALTER TABLE deleted_threads DROP COLUMN cleanup_json; DELETE FROM schema_version WHERE version >= 76; DROP INDEX idx_runs_client_key; ALTER TABLE runs DROP COLUMN client_author; ALTER TABLE runs DROP COLUMN client_key; ALTER TABLE thread_messages DROP COLUMN client_key;');
    upgraded.close();
    const again = new RunHistory(path);
    histories.push(again);
    expect(again.getDb().prepare('SELECT rowid, thread_id, grant_id, first_at FROM conversation_grants ORDER BY thread_id, grant_id').all()).toEqual(first);
  });
});

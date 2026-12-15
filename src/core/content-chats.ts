import type Database from 'better-sqlite3';

/**
 * Which chats wrote the words of a saved plan (`trigger`) or workflow (`workflow`): its title, its
 * name, its instruction, its steps. A plan or workflow written from a chat carries that chat's
 * words, so a reader who may not read the chat may not read them either (`planChatUnreadable`),
 * whether or not it ever ran from there.
 *
 * Append-only: every write from a chat adds the chat, a write from no chat adds nothing, and only
 * the deletion of the plan or workflow removes its entries, in the transaction that deletes it, so
 * a later row under the same id starts without them. The thread ids are never sent to a reader.
 */
export type ContentChatKind = 'workflow' | 'trigger';

/**
 * The chats a write comes from: the one chat it is made in, or several — a write made in the run of
 * a plan comes also from the chats that wrote that plan (`sourceChatsOf`) — or none.
 */
export type WritingChats = string | readonly string[] | undefined;

/** Record that the chats `threadIds` wrote into the row `rowId`. A write from no chat records nothing. */
export function recordContentChat(db: Database.Database, kind: ContentChatKind, rowId: string, threadIds: WritingChats): void {
  if (rowId === '') return;
  const chats = typeof threadIds === 'string' ? [threadIds] : (threadIds ?? []);
  const insert = db.prepare('INSERT OR IGNORE INTO content_chats (kind, row_id, thread_id) VALUES (?, ?, ?)');
  for (const threadId of chats) {
    if (typeof threadId === 'string' && threadId !== '') insert.run(kind, rowId, threadId);
  }
}

/** Whether `threadIds` names at least one chat: a write that records one (`recordContentChat`). */
export function fromSomeChat(threadIds: WritingChats): boolean {
  const chats = typeof threadIds === 'string' ? [threadIds] : (threadIds ?? []);
  return chats.some((t) => typeof t === 'string' && t !== '');
}

/**
 * Mark the row `rowId` as created from a chat (engine.db v100), when `existed` says the write
 * created it and `threadIds` names a chat. Called in the transaction that writes the row.
 */
export function markCreatedFromChat(db: Database.Database, kind: ContentChatKind, rowId: string, existed: boolean, threadIds: WritingChats): void {
  if (existed || !fromSomeChat(threadIds)) return;
  db.prepare(`UPDATE ${kind === 'trigger' ? 'triggers' : 'workflows'} SET created_from_chat = 1 WHERE id = ?`).run(rowId);
}

/** Remove what is recorded for the row `rowId`: called in the transaction that deletes the row. */
export function dropContentChats(db: Database.Database, kind: ContentChatKind, rowId: string): void {
  db.prepare('DELETE FROM content_chats WHERE kind = ? AND row_id = ?').run(kind, rowId);
}

/** The chats recorded for the row `rowId`, each once. Throws what the read throws. */
export function readContentChats(db: Database.Database, kind: ContentChatKind, rowId: string): string[] {
  return (db.prepare('SELECT thread_id AS id FROM content_chats WHERE kind = ? AND row_id = ? ORDER BY thread_id')
    .all(kind, rowId) as Array<{ id: string }>).map((r) => r.id);
}

/** The rows of kind `kind` that some chat wrote into, each once. Throws what the read throws. */
export function readContentChatRows(db: Database.Database, kind: ContentChatKind): string[] {
  return (db.prepare('SELECT DISTINCT row_id AS id FROM content_chats WHERE kind = ? ORDER BY row_id')
    .all(kind) as Array<{ id: string }>).map((r) => r.id);
}

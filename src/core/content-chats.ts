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

/** Record that the chat `threadId` wrote into the row `rowId`. A write from no chat records nothing. */
export function recordContentChat(db: Database.Database, kind: ContentChatKind, rowId: string, threadId: string | undefined): void {
  if (typeof threadId !== 'string' || threadId === '' || rowId === '') return;
  db.prepare('INSERT OR IGNORE INTO content_chats (kind, row_id, thread_id) VALUES (?, ?, ?)').run(kind, rowId, threadId);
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

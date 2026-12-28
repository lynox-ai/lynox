import type Database from 'better-sqlite3';
import type { BetaMessageParam } from '@anthropic-ai/sdk/resources/beta/messages/messages.js';
import { containsUntrustedMarker } from './data-boundary.js';

export interface ThreadRecord {
  id: string;
  title: string;
  model_tier: string;
  /** Provenance of `model_tier` — a
   *  {@link import('../types/index.js').ThreadModelSource} value ('user' |
   *  'default' | 'unknown'). ADVISORY-ONLY: never gates a tier/cost decision. */
  model_tier_source: string;
  context_id: string;
  message_count: number;
  total_tokens: number;
  total_cost_usd: number;
  summary: string | null;
  summary_up_to: number;
  is_archived: number; // SQLite boolean
  is_favorite: number; // SQLite boolean
  skip_extraction: number; // SQLite boolean — disable KG extraction for this thread
  /** Slice B3: 1 = the agent opened/bumped this thread with context the user
   *  hasn't seen yet (a failed run, a watcher finding). Floats to the top of the
   *  thread list until opened. SQLite boolean. */
  is_unread: number;
  /** Context-Hierarchy Scoping (Slice A): this thread's anchor subject — a
   *  project/customer subject id (engine.db `subjects`). Soft ref (subjects live in
   *  a different DB → no FK). NULL = un-anchored. Drives the default subject_id on
   *  this thread's memory writes (Slice B) + the retrieval walk-up weight (Slice C). */
  primary_subject_id: string | null;
  /** Who created the thread (v57): a `principalTag`. NULL on every thread from before the
   *  column and on threads the engine itself opens, and NULL is the owner's (`ownedBy`). */
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface ThreadMessageRecord {
  id: number;
  thread_id: string;
  seq: number;
  role: string;
  content_json: string;
  /** JSON-encoded token/cost rollup, or null. Only the final assistant
   *  message of a run carries it — see `ThreadStore.setMessageUsage`. */
  usage_json: string | null;
  /** 1 = display-only row (B-full failed-turn note + failed user message):
   *  rendered in the UI but excluded from the model's API context. 0 = an
   *  ordinary API message. See migration v32. */
  display_only: number;
  /** Who wrote this message (v73): the `runAuthorTag` of the run whose typed turn it is. NULL
   *  for every row the engine writes itself and for every row from before the column, and NULL
   *  is unknown, never the owner. A trigger's turn carries `trigger:<id>`, never `owner`.
   *  `owner` names who sent the row, not who wrote every word in it: the row holds the whole
   *  user content, so a context preamble (an opened mail, a run's result) and uploaded files
   *  stand in it too. A reader that needs the owner's own words separates them structurally. */
  author: string | null;
  /** The key the chat client gave the message this row holds (v77, `ChatRunIdempotency`), on
   *  user rows only, or null. It lets the client recognise its own message among the thread's
   *  rows; the turn's status is read from `runs`, never from here. Absent on a store whose
   *  table was built without the column. */
  client_key?: string | null | undefined;
  created_at: string;
}

/** A display-only row to persist for a failed turn — never enters the model's
 *  API context. `note` carries a structured marker the render projection turns
 *  into a localized failure note; a plain user message has no `note`. */
export interface DisplayNoteInput {
  role: 'user' | 'assistant';
  /** Raw content, JSON-serialized as-is. Either ordinary message content
   *  (the failed user message text/blocks) or a structured failure-note
   *  marker (`{ _lynox_note: { code, detail } }`) the render projection
   *  turns into a localized note. */
  content: unknown;
  /** The chat client's key of the message (v77), on the user row of a turn that carried one. */
  clientKey?: string | undefined;
}

/**
 * The largest page {@link ThreadStore.listThreadsForExport} will return.
 *
 * Exported because an exhaustive caller has to know it: such a walk stops when a
 * page comes back SHORT, so a caller that asks for more than this gets a short
 * page on the first call and concludes it has everything. Two independent
 * constants that merely happen to be equal is the version of this that breaks
 * silently the day one of them moves.
 */
export const EXPORT_PAGE_MAX = 500;

/**
 * {@link ThreadStore.createThread} refused an id because a thread under it was deleted.
 *
 * A caller that may meet a deleted id decides what happens instead: the web UI answers 410 and
 * the browser starts a new chat, an escalation opens its next thread, a worker continues in a new
 * one. Nothing retries the same id, because it will be refused every time.
 */
export class ThreadDeletedError extends Error {
  constructor(readonly threadId: string) {
    super('This conversation was deleted.');
    this.name = 'ThreadDeletedError';
  }
}

/**
 * The record that a thread's conversation took in content from outside could not be written, so
 * the message that carries the read was not stored either (`ThreadStore.appendMessages`). The turn
 * ends with this error: a conversation whose record is behind its messages would read as clean on
 * its next resume.
 */
/** The key of a set of allowed link targets: a conversation's, or a run's that has none. */
export function allowedTargetsKey(of: { thread: string } | { run: string }): string {
  return 'thread' in of ? `thread:${of.thread}` : `run:${of.run}`;
}

export class ReadOutsideUnrecordedError extends Error {
  constructor(cause: unknown) {
    super('This conversation could not be saved.', { cause });
    this.name = 'ReadOutsideUnrecordedError';
  }
}

export class ThreadStore {
  private readonly db: Database.Database;
  /** Threads whose next message carries the record of outside reads (`armReadOutside`). */
  private readonly _readOutsideArmed = new Set<string>();
  /** Per thread, the files read whose record its next message carries (`armReadFile`). */
  private readonly _readFilesArmed = new Map<string, Set<string>>();

  constructor(db: Database.Database) {
    this.db = db;
  }

  // ── Thread CRUD ──

  createThread(id: string, opts?: {
    title?: string | undefined;
    model_tier?: string | undefined;
    /** Provenance of `model_tier` (P1). Absent → the schema DEFAULT
     *  `'unknown'` (a programmatic creator that did not observe the origin). */
    model_tier_source?: string | undefined;
    context_id?: string | undefined;
    /** Who opens it: a `principalTag`. Like the provenance, only a NEW thread takes it —
     *  a resume never changes who created a thread. */
    created_by?: string | undefined;
  }): void {
    // A deleted thread stays deleted: its id is refused here, for every writer, rather than in
    // each caller. Before this, OR IGNORE re-created an empty row under the id for anyone still
    // holding it, and the conversation came back. Checked in the same transaction as the insert.
    this.db.transaction(() => {
      if (this.isDeleted(id)) throw new ThreadDeletedError(id);
      // OR IGNORE: on a resume the thread already exists, so this INSERT is a
      // no-op — the provenance stamped here only takes effect for a genuinely NEW
      // thread; a resumed thread keeps its original `model_tier_source`.
      this.db.prepare(`
        INSERT OR IGNORE INTO threads (id, title, model_tier, model_tier_source, context_id, created_by)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        id,
        opts?.title ?? '',
        opts?.model_tier ?? 'balanced',
        opts?.model_tier_source ?? 'unknown',
        opts?.context_id ?? '',
        opts?.created_by ?? null,
      );
    })();
  }

  /** Whether a thread under `id` was deleted with {@link deleteThread}; {@link createThread} refuses such an id. */
  isDeleted(id: string): boolean {
    return this.db.prepare('SELECT 1 FROM deleted_threads WHERE id = ?').get(id) !== undefined;
  }

  getThread(id: string): ThreadRecord | undefined {
    return this.db.prepare('SELECT * FROM threads WHERE id = ?').get(id) as ThreadRecord | undefined;
  }

  listThreads(opts?: {
    limit?: number | undefined;
    includeArchived?: boolean | undefined;
  }): ThreadRecord[] {
    const limit = Math.min(opts?.limit ?? 50, 200);
    const includeArchived = opts?.includeArchived ?? false;
    // Slice B3: unread (agent-escalated) threads float to the very top, then the
    // existing favorite/recency order.
    const sql = includeArchived
      ? 'SELECT * FROM threads WHERE message_count > 0 ORDER BY is_unread DESC, is_favorite DESC, updated_at DESC LIMIT ?'
      : 'SELECT * FROM threads WHERE is_archived = 0 AND message_count > 0 ORDER BY is_unread DESC, is_favorite DESC, updated_at DESC LIMIT ?';
    return this.db.prepare(sql).all(limit) as ThreadRecord[];
  }

  /**
   * Every thread row, for an exhaustive read — the GDPR Art. 15 export.
   *
   * ⚠ Deliberately NOT `listThreads` with an offset, and the three differences are
   * each a defect that version had:
   *
   *  · **`message_count > 0` is gone.** That filter belongs to the thread OVERVIEW:
   *    a started, empty thread should not appear in the sidebar. But a thread row
   *    carries `title` — written by the user or composed from their conversation —
   *    and `primary_subject_id`, which names a person. An export driven by the
   *    listing omitted all of it, and `message_count` is a rollup counter, so a
   *    missed update hides a thread that HAS messages (`escalation.ts` creates the
   *    row and appends in two separate transactions; anything between them leaves
   *    a titled thread at 0).
   *  · **`is_archived` is not consulted.** Archiving is a UI gesture, not consent
   *    to be left out of a data-subject access request.
   *  · **The key is `id`, not the sort order.** `OFFSET` over `updated_at DESC` is
   *    not a snapshot: a thread that receives a message mid-walk moves to the front
   *    and shifts the window, so one row is returned twice and another never. `id`
   *    is the primary key and immutable, so a walk over `id > last` cannot repeat
   *    or skip an existing row however the table is written during it. A row
   *    INSERTED mid-walk may or may not appear — unavoidable without a snapshot,
   *    and not a loss.
   *
   * ⚠ One caveat on that last guarantee, because it was stated unconditionally and
   * is not. SQLite permits NULL in a non-INTEGER `PRIMARY KEY`, so several NULL ids
   * can coexist; `ORDER BY id ASC` puts them first and `WHERE id > NULL` matches
   * nothing, so a page that ENDS on a NULL id breaks the walk and silently drops
   * every remaining thread. Those two facts are not cause and effect: it takes at
   * least `EXPORT_PAGE_MAX` NULL-id rows for a page to end on one — with two, the
   * page ends on a real id and nothing is lost. And it is not reachable from this
   * codebase at all (`createThread` takes a `string` and is the only insert path),
   * only through a foreign or restored `history.db`. The guarantee therefore
   * belongs to our writes rather than to the primary key.
   *
   * Pass the previous page's last `id` as `after`; omit it for the first page.
   */
  listThreadsForExport(opts: { after?: string | undefined; limit: number }): ThreadRecord[] {
    const limit = Math.max(1, Math.min(opts.limit, EXPORT_PAGE_MAX));
    const after = opts.after;
    return (after === undefined
      ? this.db.prepare('SELECT * FROM threads ORDER BY id ASC LIMIT ?').all(limit)
      : this.db.prepare('SELECT * FROM threads WHERE id > ? ORDER BY id ASC LIMIT ?').all(after, limit)
    ) as ThreadRecord[];
  }

  /**
   * GDPR Art. 17: drop EVERY thread row and its messages, in one transaction.
   *
   * Not a loop over {@link listThreads} — deliberately, and the difference is the
   * whole point of the method. That listing is a UI read: it caps at 200 rows and
   * filters `message_count > 0`. An erasure driven by it therefore left behind
   * (a) every thread past the cap and (b) every thread whose rollup counter is 0,
   * whose `title` is user-written text and whose `primary_subject_id` names a
   * person. A store is the only place that can answer "all of it" for its own
   * tables; a caller can only ever delete what some listing chose to return.
   *
   * `thread_messages` is deleted explicitly rather than relying on the
   * `ON DELETE CASCADE`: the cascade needs `foreign_keys = ON` on the connection
   * that runs the DELETE, and a row whose parent thread never existed (writes made
   * while the pragma was off, e.g. mid-migration) is not reachable by any cascade
   * at all. Returns the number of thread rows removed.
   */
  deleteAllThreads(): number {
    return this.db.transaction(() => {
      this.db.prepare('DELETE FROM thread_messages').run();
      this.db.prepare("DELETE FROM allowed_link_targets WHERE key LIKE 'thread:%'").run();
      return this.db.prepare('DELETE FROM threads').run().changes;
    })();
  }

  /**
   * Record-on-spine R2b: threads anchored to a subject (`idx_threads_subject`),
   * most-recent activity first. Reads whatever thread source this store wraps — in
   * production `this._threadStore` is the LIVE history.db handle the anchor writes
   * go to (`set_thread_context`), so the footprint stays correct across the S2
   * cutover with no flip-branching here.
   */
  listBySubjectId(subjectId: string, limit = 50): ThreadRecord[] {
    const safeLimit = Math.max(1, Math.min(limit, 500));
    return this.db.prepare(
      'SELECT * FROM threads WHERE primary_subject_id = ? ORDER BY updated_at DESC LIMIT ?',
    ).all(subjectId, safeLimit) as ThreadRecord[];
  }

  updateThread(id: string, updates: {
    title?: string | undefined;
    summary?: string | undefined;
    summary_up_to?: number | undefined;
    message_count?: number | undefined;
    total_tokens?: number | undefined;
    total_cost_usd?: number | undefined;
    is_archived?: boolean | undefined;
    is_favorite?: boolean | undefined;
    skip_extraction?: boolean | undefined;
    is_unread?: boolean | undefined;
    /** Mid-thread re-pick (P1, §5.1b). The ONLY sanctioned writer of
     *  these two is the re-pick endpoint (`PATCH /api/sessions/:id/model`) via
     *  `Session.repickModel`. They are whitelisted so the *shape* carries them —
     *  a test (`thread-store-write-restriction.test.ts`) asserts NO agent-reachable
     *  caller forwards a caller-shaped `updates` map, so widening the shape cannot
     *  open source-forgery through an existing agent tool (S4 / RI2, structural). */
    model_tier?: string | undefined;
    model_tier_source?: string | undefined;
    /** Slice A: set (string) or clear (null) the thread's anchor subject.
     *  `undefined` leaves it unchanged (whitelist semantics — null is a real clear). */
    primary_subject_id?: string | null | undefined;
  }): boolean {
    // `true` when a row matched: `updated_at` is set on every update, so a match is a write.
    const sets: string[] = [];
    const params: unknown[] = [];

    if (updates.title !== undefined) { sets.push('title = ?'); params.push(updates.title); }
    if (updates.summary !== undefined) { sets.push('summary = ?'); params.push(updates.summary); }
    if (updates.summary_up_to !== undefined) { sets.push('summary_up_to = ?'); params.push(updates.summary_up_to); }
    if (updates.message_count !== undefined) { sets.push('message_count = ?'); params.push(updates.message_count); }
    if (updates.total_tokens !== undefined) { sets.push('total_tokens = ?'); params.push(updates.total_tokens); }
    if (updates.total_cost_usd !== undefined) { sets.push('total_cost_usd = ?'); params.push(updates.total_cost_usd); }
    if (updates.is_archived !== undefined) { sets.push('is_archived = ?'); params.push(updates.is_archived ? 1 : 0); }
    if (updates.is_favorite !== undefined) { sets.push('is_favorite = ?'); params.push(updates.is_favorite ? 1 : 0); }
    if (updates.skip_extraction !== undefined) { sets.push('skip_extraction = ?'); params.push(updates.skip_extraction ? 1 : 0); }
    if (updates.is_unread !== undefined) { sets.push('is_unread = ?'); params.push(updates.is_unread ? 1 : 0); }
    if (updates.model_tier !== undefined) { sets.push('model_tier = ?'); params.push(updates.model_tier); }
    if (updates.model_tier_source !== undefined) { sets.push('model_tier_source = ?'); params.push(updates.model_tier_source); }
    // null is a real value here (clear the anchor); only `undefined` means "skip".
    if (updates.primary_subject_id !== undefined) { sets.push('primary_subject_id = ?'); params.push(updates.primary_subject_id); }

    if (sets.length === 0) return false;

    sets.push("updated_at = datetime('now')");
    params.push(id);
    return this.db.prepare(`UPDATE threads SET ${sets.join(', ')} WHERE id = ?`).run(...params).changes > 0;
  }

  /** Slice B3: clear the unread flag (the user opened the escalated thread).
   *  Does NOT bump updated_at — reading shouldn't re-sort the list. */
  markThreadRead(id: string): void {
    this.db.prepare('UPDATE threads SET is_unread = 0 WHERE id = ?').run(id);
  }

  /**
   * Retroactive-merge support: repoint every thread anchored to `fromSubjectId`
   * onto `toSubjectId`. history.db carries the LIVE thread anchor (engine.db's
   * `threads` is an empty mirror), so a subject merge must repoint it HERE — else
   * the thread stays anchored to the now-archived duplicate and keeps attaching new
   * memories to it. Returns the ids of the threads it repointed (for the merge
   * ledger's rollback); empty when nothing was anchored to the dup. Does NOT bump
   * updated_at — a structural repoint shouldn't re-sort the user's thread list.
   */
  repointPrimarySubject(fromSubjectId: string, toSubjectId: string): string[] {
    const affected = this.db
      .prepare('SELECT id FROM threads WHERE primary_subject_id = ?')
      .all(fromSubjectId) as Array<{ id: string }>;
    if (affected.length === 0) return [];
    this.db
      .prepare('UPDATE threads SET primary_subject_id = ? WHERE primary_subject_id = ?')
      .run(toSubjectId, fromSubjectId);
    return affected.map(r => r.id);
  }

  /** Reverse {@link repointPrimarySubject}: set the named threads back to `toSubjectId`. */
  restorePrimarySubject(threadIds: readonly string[], toSubjectId: string): void {
    const stmt = this.db.prepare('UPDATE threads SET primary_subject_id = ? WHERE id = ?');
    for (const id of threadIds) stmt.run(toSubjectId, id);
  }

  /**
   * Delete one thread and remember its id, so {@link createThread} never opens it again.
   */
  deleteThread(id: string): void {
    this.db.transaction(() => {
      this.db.prepare('INSERT OR IGNORE INTO deleted_threads (id) VALUES (?)').run(id);
      this.db.prepare('DELETE FROM threads WHERE id = ?').run(id);
      this.db.prepare('DELETE FROM allowed_link_targets WHERE key = ?').run(allowedTargetsKey({ thread: id }));
    })();
  }

  // ── Message Persistence ──

  /**
   * `author` is recorded on every message of this call (see `ThreadMessageRecord.author`). Only
   * the run's own typed turn passes one; every other writer leaves it out, and the rows are NULL.
   * `clientKey` likewise (`ThreadMessageRecord.client_key`): only the typed turn of a run whose
   * client sent a key passes it. Without one the statement is the one from before the column.
   * With `keyOn`, the key goes only on the row of that very message (held by identity), and the
   * other rows of the call stay without one: a run whose typed turn was not stored ahead of it
   * writes that turn later together with the rows after it (`Agent.currentUserTurn`).
   *
   * A thread armed with {@link armReadOutside}, or a call whose messages carry outside content,
   * writes the thread's record of outside reads (`thread_read_outside`) in the same transaction:
   * if that write fails, no message is stored and this throws {@link ReadOutsideUnrecordedError}.
   * The same holds for the files the thread is armed with by {@link armReadFile} (`thread_read_files`).
   */
  appendMessages(threadId: string, messages: BetaMessageParam[], startSeq: number, threadUpdates?: {
    message_count?: number | undefined;
    total_tokens?: number | undefined;
    total_cost_usd?: number | undefined;
  }, author?: string | undefined, typedText?: string | undefined, clientKey?: string | undefined, keyOn?: BetaMessageParam | undefined): void {
    const insert = clientKey !== undefined
      ? this.db.prepare(`
      INSERT INTO thread_messages (thread_id, seq, role, content_json, author, client_key)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
      : this.db.prepare(`
      INSERT INTO thread_messages (thread_id, seq, role, content_json, author)
      VALUES (?, ?, ?, ?, ?)
    `);
    // The words the person typed into the first message of this call, apart from what the route
    // put around them (v74). In the same transaction as the message, so neither is ever there
    // without the other.
    const insertTyped = typedText !== undefined
      ? this.db.prepare('INSERT OR REPLACE INTO thread_typed_text (thread_id, seq, text, principal) VALUES (?, ?, ?, ?)')
      : undefined;
    const recordRead = this._readOutsideArmed.has(threadId)
      || messages.some((m) => containsUntrustedMarker(typeof m.content === 'string' ? m.content : JSON.stringify(m.content)));
    // A copy: a file armed while this call runs stays armed for the next message.
    const readFiles = [...(this._readFilesArmed.get(threadId) ?? [])];

    // Share one transaction (and one fsync under WAL) between the insert
    // batch and the rollup updateThread — better-sqlite3 includes any
    // statement run inside the batch lambda in the same atomic boundary.
    // P1 from /pr-review #456 — was two fsyncs per checkpoint, now one.
    const batch = this.db.transaction((msgs: BetaMessageParam[], start: number) => {
      for (let i = 0; i < msgs.length; i++) {
        const msg = msgs[i]!;
        const values: Array<string | number | null> = [threadId, start + i, msg.role, JSON.stringify(msg.content), author ?? null];
        if (clientKey !== undefined) values.push(keyOn === undefined || msg === keyOn ? clientKey : null);
        insert.run(...values);
      }
      if (insertTyped !== undefined && msgs.length > 0) insertTyped.run(threadId, start, typedText ?? '', author ?? null);
      if (recordRead && msgs.length > 0) {
        try {
          this.db.prepare('INSERT OR IGNORE INTO thread_read_outside (thread_id) VALUES (?)').run(threadId);
        } catch (err) {
          throw new ReadOutsideUnrecordedError(err);
        }
      }
      if (readFiles.length > 0 && msgs.length > 0) {
        try {
          const insertRead = this.db.prepare('INSERT OR IGNORE INTO thread_read_files (thread_id, file_id) VALUES (?, ?)');
          for (const id of readFiles) insertRead.run(threadId, id);
        } catch (err) {
          throw new ReadOutsideUnrecordedError(err);
        }
      }
      if (threadUpdates) this.updateThread(threadId, threadUpdates);
    });

    batch(messages, startSeq);
    // Disarmed only once the record is stored. A failed write leaves the thread armed, so every
    // later message of it tries the record again and is refused with it until one succeeds: the
    // turns of a conversation whose read is not on record are not stored (fail-closed).
    if (recordRead && messages.length > 0) this._readOutsideArmed.delete(threadId);
    if (readFiles.length > 0 && messages.length > 0) {
      const armed = this._readFilesArmed.get(threadId);
      for (const id of readFiles) armed?.delete(id);
      if (armed?.size === 0) this._readFilesArmed.delete(threadId);
    }
  }

  /**
   * What the owner typed in this thread: the typed words (v74) of every message whose author is
   * the owner. A message with no typed words recorded, and every message of anyone else, gives
   * nothing. Only the words: what the route loaded around them, and every upload, is not in here.
   */
  ownerTypedTexts(threadId: string): string[] {
    const rows = this.db.prepare(
      `SELECT text FROM thread_typed_text WHERE thread_id = ? AND principal = 'owner' ORDER BY seq`,
    ).all(threadId) as Array<{ text: string }>;
    return rows.map(r => r.text);
  }

  /** Records one link target an answer under `key` may show as a link (v78). Only ever inserted. */
  addAllowedTarget(key: string, source: 'listed' | 'read', address: string): void {
    // A run still going when its chat was deleted writes nothing back: the rows went with the chat.
    if (key.startsWith('thread:') && this.isDeleted(key.slice('thread:'.length))) return;
    this.db.prepare('INSERT OR IGNORE INTO allowed_link_targets (key, address, source) VALUES (?, ?, ?)').run(key, address, source);
  }

  /** Every link target recorded under `key` (v78), oldest first. None: the empty set. */
  allowedTargets(key: string): Array<{ address: string; source: 'listed' | 'read' }> {
    return this.db.prepare('SELECT address, source FROM allowed_link_targets WHERE key = ? ORDER BY at, address')
      .all(key) as Array<{ address: string; source: 'listed' | 'read' }>;
  }

  /**
   * Arm a thread whose conversation took in content from outside: its next message is written
   * together with the record (`thread_read_outside`, v74), or not at all. Only ever set.
   */
  armReadOutside(threadId: string): void {
    this._readOutsideArmed.add(threadId);
  }

  /** Whether the thread is armed or its record is written. */
  readOutside(threadId: string): boolean {
    if (this._readOutsideArmed.has(threadId)) return true;
    return this.db.prepare('SELECT 1 FROM thread_read_outside WHERE thread_id = ?').get(threadId) !== undefined;
  }

  /**
   * Arm a thread with a Google file its conversation read: its next message is written together
   * with the record (`thread_read_files`, v82), or not at all. Only ever added.
   */
  armReadFile(threadId: string, fileId: string): void {
    let armed = this._readFilesArmed.get(threadId);
    if (armed === undefined) this._readFilesArmed.set(threadId, armed = new Set());
    armed.add(fileId);
  }

  /** The files the thread is armed with or whose record is written. */
  readFiles(threadId: string): Set<string> {
    const rows = this.db.prepare('SELECT file_id FROM thread_read_files WHERE thread_id = ?').all(threadId) as Array<{ file_id: string }>;
    return new Set([...rows.map((r) => r.file_id), ...(this._readFilesArmed.get(threadId) ?? [])]);
  }

  /**
   * Record a host the owner allowed for further reads in this thread (`thread_read_host_yes`,
   * v83). Written at once: the answer is the person's, and a reload must still find it. Throws when
   * the thread row does not exist (the foreign key); the caller keeps it for the run only then.
   */
  addReadHostYes(threadId: string, host: string): void {
    this.db.prepare('INSERT OR IGNORE INTO thread_read_host_yes (thread_id, host) VALUES (?, ?)').run(threadId, host);
  }

  /** The hosts recorded for this thread by {@link addReadHostYes}. */
  readHostYes(threadId: string): Set<string> {
    const rows = this.db.prepare('SELECT host FROM thread_read_host_yes WHERE thread_id = ?').all(threadId) as Array<{ host: string }>;
    return new Set(rows.map((r) => r.host));
  }

  /**
   * Record a host of saved connections the owner allowed for further reads in this thread, with the
   * connections that read from it (`thread_connection_host_yes`, v84). Written by the engine from
   * the host its question named, on the button's own answer.
   */
  addConnectionHostYes(threadId: string, host: string, profileIds: readonly string[]): void {
    const insert = this.db.prepare('INSERT OR IGNORE INTO thread_connection_host_yes (thread_id, host, profile_id) VALUES (?, ?, ?)');
    this.db.transaction(() => { for (const id of profileIds) insert.run(threadId, host, id); })();
  }

  /** The connections recorded for `host` in this thread by {@link addConnectionHostYes}. */
  connectionHostYes(threadId: string, host: string): Set<string> {
    const rows = this.db.prepare('SELECT profile_id FROM thread_connection_host_yes WHERE thread_id = ? AND host = ?').all(threadId, host) as Array<{ profile_id: string }>;
    return new Set(rows.map((r) => r.profile_id));
  }

  /**
   * Append display-only rows (B-full) for a failed turn. These are persisted
   * with display_only=1 so they render on reload but are never fed back into
   * the model's API context. `startSeq` must be the thread's total message
   * count (MAX(seq)+1) so the rows sort AFTER the surviving API messages.
   */
  appendDisplayNotes(threadId: string, notes: DisplayNoteInput[], startSeq: number): void {
    if (notes.length === 0) return;
    const insert = this.db.prepare(`
      INSERT INTO thread_messages (thread_id, seq, role, content_json, display_only)
      VALUES (?, ?, ?, ?, 1)
    `);
    // A key goes only on a user row (`DisplayNoteInput.clientKey`); a call without one keeps the
    // statement from before the column.
    const keyed = notes.some((n) => n.role === 'user' && n.clientKey !== undefined)
      ? this.db.prepare(`
      INSERT INTO thread_messages (thread_id, seq, role, content_json, display_only, client_key)
      VALUES (?, ?, ?, ?, 1, ?)
    `)
      : null;
    const batch = this.db.transaction((items: DisplayNoteInput[], start: number) => {
      for (let i = 0; i < items.length; i++) {
        const n = items[i]!;
        if (keyed !== null && n.role === 'user' && n.clientKey !== undefined) keyed.run(threadId, start + i, n.role, JSON.stringify(n.content), n.clientKey);
        else insert.run(threadId, start + i, n.role, JSON.stringify(n.content));
      }
    });
    batch(notes, startSeq);
  }

  /**
   * Convert a failed run's persisted footprint to display-only (B-full). The
   * agent rolls its in-memory API context back to before the failed turn; this
   * mirrors that on disk so any rows the run eager-persisted (the user message
   * + partial assistant iterations) still render on reload but never re-enter
   * the model's context. Only flips rows currently display_only=0. Returns how
   * many rows were flipped and whether a user message was among them (so the
   * caller knows whether the failed user turn already survives in display
   * history or still needs to be appended).
   */
  markDisplayOnlyFrom(threadId: string, fromSeq: number): { marked: number; hadUserMessage: boolean } {
    const rows = this.db.prepare(
      "SELECT role FROM thread_messages WHERE thread_id = ? AND seq >= ? AND display_only = 0",
    ).all(threadId, fromSeq) as Array<{ role: string }>;
    if (rows.length === 0) return { marked: 0, hadUserMessage: false };
    this.db.prepare(
      'UPDATE thread_messages SET display_only = 1 WHERE thread_id = ? AND seq >= ? AND display_only = 0',
    ).run(threadId, fromSeq);
    return { marked: rows.length, hadUserMessage: rows.some((r) => r.role === 'user') };
  }

  /**
   * The disk side of a stop that keeps its completed prefix (run-stop.ts): of the
   * API rows from `fromSeq` on, the first `keep` stay in the model's context and
   * the rest (the unfinished step) turn display-only. Returns how many flipped.
   *
   * `before` = API rows from `fromSeq` that precede the question: when the durable
   * write of the question failed, rows an earlier failed persist left unwritten
   * land first (`Agent.takeInterruptKeep` counts them). A count, not a content
   * match: engine rows after the question (a continuation prompt) can carry any
   * text, the question's included.
   */
  markDisplayOnlyAfterApiRows(threadId: string, fromSeq: number, keep: number, before = 0): { marked: number } {
    const rows = this.db.prepare(
      'SELECT seq FROM thread_messages WHERE thread_id = ? AND seq >= ? AND display_only = 0 ORDER BY seq ASC',
    ).all(threadId, fromSeq) as Array<{ seq: number }>;
    const cut = Math.max(0, before) + Math.max(0, keep);
    const first = rows[cut];
    if (first === undefined) return { marked: 0 };
    this.db.prepare(
      'UPDATE thread_messages SET display_only = 1 WHERE thread_id = ? AND seq >= ? AND display_only = 0',
    ).run(threadId, first.seq);
    return { marked: rows.length - cut };
  }

  /** Display-only assistant rows that are notes — the rows `hydrateApiMessages`
   *  (run-stop.ts) reads stops from. The LIKE only narrows; each row is parsed. */
  getDisplayNoteRows(threadId: string): ThreadMessageRecord[] {
    return this.db.prepare(
      `SELECT * FROM thread_messages WHERE thread_id = ? AND display_only = 1 AND role = 'assistant' AND content_json LIKE '%_lynox_note%' ORDER BY seq ASC`,
    ).all(threadId) as ThreadMessageRecord[];
  }

  getMessages(threadId: string, opts?: {
    fromSeq?: number | undefined;
    limit?: number | undefined;
    /** Exclude display-only rows — used when hydrating the model's API
     *  context (session resume) so failed-turn notes never re-enter the
     *  prompt. The render path leaves this false to show full history. */
    apiOnly?: boolean | undefined;
  }): ThreadMessageRecord[] {
    const fromSeq = opts?.fromSeq ?? 0;
    const limit = opts?.limit ?? 10_000;
    const apiClause = opts?.apiOnly ? ' AND display_only = 0' : '';
    return this.db.prepare(
      `SELECT * FROM thread_messages WHERE thread_id = ? AND seq >= ?${apiClause} ORDER BY seq ASC LIMIT ?`,
    ).all(threadId, fromSeq, limit) as ThreadMessageRecord[];
  }

  /** Total row count (incl. display-only). Use for the next seq when
   *  appending so seqs stay globally monotonic across both kinds. */
  getMessageCount(threadId: string): number {
    const row = this.db.prepare(
      'SELECT COUNT(*) as cnt FROM thread_messages WHERE thread_id = ?',
    ).get(threadId) as { cnt: number } | undefined;
    return row?.cnt ?? 0;
  }

  /** Count of API rows only (display_only=0). This is the count the caller
   *  slices `agent.messages` against — display-only rows are absent from the
   *  agent's in-memory array, so using the total here would misalign the
   *  "which messages are new" computation once a failed turn has persisted
   *  a note. Equals getMessageCount() until the first display note exists. */
  getApiMessageCount(threadId: string): number {
    const row = this.db.prepare(
      'SELECT COUNT(*) as cnt FROM thread_messages WHERE thread_id = ? AND display_only = 0',
    ).get(threadId) as { cnt: number } | undefined;
    return row?.cnt ?? 0;
  }

  /** Next seq to assign when appending — `MAX(seq)+1`, NOT `COUNT(*)`.
   *  Count-based seq reuses values after any row deletion (seq collision +
   *  silent reorder on the `ORDER BY seq` load). MAX+1 stays strictly
   *  monotonic and crash-safe regardless of deletions. Equals getMessageCount()
   *  on an append-only thread; diverges (safely) once a row is ever removed. */
  getNextSeq(threadId: string): number {
    const row = this.db.prepare(
      'SELECT COALESCE(MAX(seq), -1) + 1 AS next FROM thread_messages WHERE thread_id = ?',
    ).get(threadId) as { next: number } | undefined;
    return row?.next ?? 0;
  }

  /**
   * Attach a JSON token/cost rollup to a thread's most recent assistant
   * message. Called once per run at run-end so the per-message usage footer
   * survives a thread resume. Self-targets the highest-seq NON-display
   * assistant row, so neither a trailing tool_result carrier nor a B-full
   * failure note can divert the stamp; a no-op when the thread has no
   * assistant message yet.
   */
  setMessageUsage(threadId: string, usageJson: string): void {
    this.db.prepare(
      `UPDATE thread_messages SET usage_json = ?
       WHERE id = (
         SELECT id FROM thread_messages
         WHERE thread_id = ? AND role = 'assistant' AND display_only = 0
         ORDER BY seq DESC LIMIT 1
       )`,
    ).run(usageJson, threadId);
  }
}

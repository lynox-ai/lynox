/**
 * The hosts of saved connections the owner allowed for further reads in one chat
 * (`thread_connection_host_yes`, v84).
 *
 * A read after content from outside asks about the read host of a saved connection the owner may
 * allow (`ApiStore.connectionsForChatYes`). The question's second button then records the host here,
 * with the connections that read from it, in the thread the question was asked in. Nothing a call
 * does, no text the model writes and no word the owner types adds one. Unlike `ReadHostYes`, which
 * covers only a plain read without a query, a host recorded here counts as a read host the owner
 * chose, for every read of it in this chat, as a connection accepted when it was saved in this chat
 * counts: the owner chose the connection, not a page. A watch is never covered (it reads outside the
 * chat), and the data check still asks about an address or headers that look like data.
 *
 * A row counts only while one of its connections still reads from the host and none there came from
 * a mandate (`ApiStore.chatYesHolds`), checked at each read.
 *
 * A thread whose row could not be written keeps the host for this object's life only, in that
 * thread: the person's answer still holds for the run that asked.
 */

/** Where a thread's connection hosts are recorded (`ThreadStore`). */
export interface ConnectionHostYesStore {
  addConnectionHostYes(threadId: string, host: string, profileIds: readonly string[]): void;
  connectionHostYes(threadId: string, host: string): ReadonlySet<string>;
}

export class ConnectionHostYes {
  private readonly _unwritten = new Map<string, Map<string, Set<string>>>();

  /** `store`: read at each use, so a store that opens later is found. */
  constructor(private readonly _store: () => ConnectionHostYesStore | null | undefined) {}

  /** Records `host` with the connections `profileIds` for further reads in `threadId`. */
  add(threadId: string, host: string, profileIds: readonly string[]): void {
    try {
      const store = this._store();
      if (store !== null && store !== undefined) {
        store.addConnectionHostYes(threadId, host, profileIds);
        return;
      }
    } catch { /* kept below, for this object's life */ }
    let hosts = this._unwritten.get(threadId);
    if (hosts === undefined) this._unwritten.set(threadId, hosts = new Map());
    let ids = hosts.get(host);
    if (ids === undefined) hosts.set(host, ids = new Set());
    for (const id of profileIds) ids.add(id);
  }

  /** The connections recorded with `host` in `threadId`. A record that cannot be read holds none. */
  profileIds(threadId: string, host: string): ReadonlySet<string> {
    const ids = new Set(this._unwritten.get(threadId)?.get(host) ?? []);
    try {
      for (const id of this._store()?.connectionHostYes(threadId, host) ?? []) ids.add(id);
    } catch { /* what could not be read holds nothing */ }
    return ids;
  }
}

/**
 * The hosts the owner allowed for further reads in one chat (`thread_read_host_yes`, v83).
 *
 * Under `guarded`, a read after content from outside asks about a host no source names, also one
 * the owner typed (`typedHostNamesRead`). The question then offers a second button: yes for this
 * host in this chat. Only that answer adds a host here, with the host the question named, in the
 * thread the question was asked in (`Agent._acceptanceThreadId`). Nothing a call does, no text the
 * model writes and no word the owner types adds one, and a host counts only as itself: neither a
 * subdomain nor another host follows from it. One record per thread: another thread, and so a
 * conversation started from an export or a copy of this one, finds none of it.
 *
 * A thread whose row could not be written keeps the host for this object's life only, in that
 * thread: the person's answer still holds for the run that asked.
 */

/** Where a thread's hosts are recorded (`ThreadStore`). */
export interface ReadHostYesStore {
  addReadHostYes(threadId: string, host: string): void;
  readHostYes(threadId: string): ReadonlySet<string>;
}

export class ReadHostYes {
  private readonly _unwritten = new Map<string, Set<string>>();

  /** `store`: read at each use, so a store that opens later is found. */
  constructor(private readonly _store: () => ReadHostYesStore | null | undefined) {}

  /** Records `host` for further reads in `threadId`. */
  add(threadId: string, host: string): void {
    try {
      const store = this._store();
      if (store !== null && store !== undefined) {
        store.addReadHostYes(threadId, host);
        return;
      }
    } catch { /* kept below, for this object's life */ }
    let hosts = this._unwritten.get(threadId);
    if (hosts === undefined) this._unwritten.set(threadId, hosts = new Set());
    hosts.add(host);
  }

  /** Whether `host` itself was allowed for further reads in `threadId`. A record that cannot be read allows nothing. */
  has(threadId: string, host: string): boolean {
    if (this._unwritten.get(threadId)?.has(host) === true) return true;
    try {
      return this._store()?.readHostYes(threadId).has(host) === true;
    } catch {
      return false;
    }
  }
}

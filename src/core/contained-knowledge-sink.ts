/**
 * Two sinks a store connection's erasure runs (`containment-erasure.ts`) for what its contained
 * chats learned: the knowledge they wrote, and the subjects those writes created. A user's own
 * delete of one chat runs neither (`connectionOnly`): there the knowledge stays, marked as from a
 * deleted chat (`memory-source`).
 *
 * The knowledge goes before the transactions, the subjects after the commit: a chat anchored on a
 * subject it created, or whose memories link it, holds that subject until the chat itself is
 * gone. Both run over all the erased chats at once, so a subject one of them created and another
 * wrote about goes too, and an entry two of them said is not handed on to either one's wording.
 */
import { lstatSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { CONTAINED_SUBJECTS_SINK, type ContainedSink, type ContainedSinkCtx, type ContainedSinkRegistry, type ContainedSinkReport } from './contained-sinks.js';
import type { KnowledgeStore } from './knowledge-store.js';
import type { RecordProbe, SubjectExternalRefs, ThreadAnchorProbe } from './subject-store.js';
import { processErrorText } from './error-egress.js';
import { ContainedSinkError } from './thread-erasure.js';

/** The names of these sinks, in the order they are registered. */
export const CONTAINED_KNOWLEDGE_SINKS = ['contained-knowledge', 'contained-subjects'] as const;

/** The stores these sinks reach. Each getter answers `null` when its store is not open. */
export interface ContainedKnowledgeStores {
  /** The durable store (`durableStoreForRemoval`); may throw when engine.db is on disk but did not open. */
  readonly durableStore: () => Promise<Pick<KnowledgeStore, 'deleteByThreads' | 'recordLinkedMints' | 'threadMintIds' | 'reapThreadMints'> | null>;
  /** The legacy memories and their engine.db copies; a memory's id is its copy's. */
  readonly knowledgeLayer: () => {
    purgeThread(threadId: string): number;
    getDb(): { getMemoryIdsByThread(threadId: string): string[] };
  } | null;
  /** The chats, asked whether one is anchored on a subject. */
  readonly threadStore: () => ThreadAnchorProbe | null;
  /** The tables, asked whether a row links a subject. */
  readonly recordStore: () => RecordProbe | null;
  /** The directory the merge ledgers are in (`~/.lynox/sweeps`). */
  readonly sweepsDir: () => string;
}

/** What the sinks load before anything is erased: the subject module is not loaded at boot. */
interface Loaded {
  readonly makeRefs: typeof import('./subject-store.js').makeSubjectExternalRefs;
  readonly isLedgerName: (name: string) => boolean;
}

export function registerContainedKnowledgeSinks(registry: ContainedSinkRegistry, stores: ContainedKnowledgeStores): void {
  for (const sink of containedKnowledgeSinks(stores)) registry.register(sink);
}

function containedKnowledgeSinks(stores: ContainedKnowledgeStores): ContainedSink[] {
  // Loaded before anything is erased, so the step after the commit does not await. A store that
  // could not be reached fails that step, not the preparation: the user's delete of a chat
  // prepares every sink too, and runs neither of these.
  let durable: Awaited<ReturnType<ContainedKnowledgeStores['durableStore']>> = null;
  let durableError: unknown = null;
  let loaded: Loaded | null = null;
  const needLoaded = (): Loaded => {
    if (loaded === null) throw new Error('the subject module was not loaded');
    return loaded;
  };
  /**
   * What outside engine.db holds a subject (`makeSubjectExternalRefs`), or `null` when the chat
   * or the table store is not open: then no subject can be told to be free.
   */
  const subjectRefs = (): SubjectExternalRefs | null => needLoaded().makeRefs(stores.threadStore(), stores.recordStore());
  const load = async (): Promise<Loaded> => {
    if (loaded === null) {
      const [{ makeSubjectExternalRefs }, { isMergeLedgerFileName }] = await Promise.all([import('./subject-store.js'), import('./subject-merge-runner.js')]);
      loaded = { makeRefs: makeSubjectExternalRefs, isLedgerName: isMergeLedgerFileName };
    }
    return loaded;
  };
  return [
    {
      // What the contained chats wrote into memory: the durable entries (an entry another chat
      // outside them also said stays, in that chat's words) and the legacy memories with their
      // engine.db copies. Nothing is deleted unless the subjects can be checked afterwards: without
      // that, the step after the commit could never take the subjects these writes created.
      //
      // A legacy memory's subjects are recorded as the chat's (`subject_mints`) before the memory
      // goes, as the durable store records the ones its writes create: the memories' own purge
      // asks while the chat is still there, and a chat anchored on such a subject keeps it. This
      // also records a subject that existed before the chat and that the chat only linked: the
      // chat may have folded the store's spellings into its aliases, so it is reaped if nothing
      // holds it, and named to the owner if something does. A subject another chat created keeps
      // that chat's record and is not recorded again (one record per subject).
      name: 'contained-knowledge',
      reads: ['threads'],
      connectionOnly: true,
      target: { kind: 'own', store: 'knowledge' },
      async prepare(): Promise<void> {
        await load();
      },
      async erase(ctx: ContainedSinkCtx): Promise<number> {
        const threads = ctx.containerIds.threads;
        if (threads.length === 0) return 0;
        if (subjectRefs() === null) throw new ContainedSinkError(['the subjects cannot be checked: the chat or table store is not open']);
        let removed = 0;
        const store = await stores.durableStore();
        if (store !== null) removed += store.deleteByThreads(threads).removed;
        const layer = stores.knowledgeLayer();
        if (layer !== null) {
          for (const t of threads) {
            if (store !== null) store.recordLinkedMints(t, layer.getDb().getMemoryIdsByThread(t));
            removed += layer.purgeThread(t);
          }
        }
        return removed;
      },
    },
    {
      // The subjects the contained chats' writes created, once the chats are gone. Their merge
      // records go first (`~/.lynox/sweeps/merge-*.json`): a record names a subject's name, its
      // aliases and its details as they were before the merge. Then each subject nothing else
      // holds goes. One something else holds stays, as does one a subject they did not create
      // was merged into, and the one a subject they created was merged into: each keeps what the
      // chats wrote into it, and is named to the owner (`kept`) to be checked by hand.
      name: CONTAINED_SUBJECTS_SINK,
      reads: ['threads'],
      connectionOnly: true,
      target: { kind: 'afterCommit' },
      async prepare(): Promise<void> {
        await load();
        try {
          durable = await stores.durableStore();
          durableError = null;
        } catch (err: unknown) {
          durable = null;
          durableError = err;
        }
      },
      afterCommit(ctx: ContainedSinkCtx): ContainedSinkReport {
        const threads = ctx.containerIds.threads;
        if (durableError !== null) throw new ContainedSinkError([`durable knowledge: ${processErrorText(durableError)}`]);
        if (durable === null || threads.length === 0) return { count: 0, kept: [] };
        const refs = subjectRefs();
        if (refs === null) throw new ContainedSinkError(['the subjects cannot be checked: the chat or table store is not open']);
        const minted = durable.threadMintIds(threads);
        if (minted.length === 0) return { count: 0, kept: [] };
        removeMergeLedgers(stores.sweepsDir(), minted, needLoaded().isLedgerName);
        // The names go into the erasure's record in the reap's own transaction, so a process that
        // ends after the reap still has them when the erasure runs again and finds no record left.
        const recordKept = ctx.recordKept;
        const { reaped, kept } = durable.reapThreadMints(threads, refs, recordKept === undefined ? undefined : (ids) => recordKept(CONTAINED_SUBJECTS_SINK, ids));
        return { count: reaped.length, kept };
      },
    },
  ];
}

/**
 * Deletes the merge ledgers in `dir` that name one of `subjectIds` anywhere in their before-image.
 * Read as text, so a ledger that does not parse is still found. Throws when the directory or a
 * ledger could not be read or deleted; one that is gone already is not a failure.
 */
function removeMergeLedgers(dir: string, subjectIds: readonly string[], isLedgerName: (name: string) => boolean): void {
  let names: string[];
  try {
    // A directory that is a link is not read, as the debug capture's files are not. The merge
    // writes through one all the same, so its records may be behind it: the step stays owed.
    // Anything else that is not a directory holds no records.
    const at = lstatSync(dir);
    if (at.isSymbolicLink()) throw new ContainedSinkError(['merge records: the folder is a link, not read']);
    if (!at.isDirectory()) return;
    names = readdirSync(dir);
  } catch (err: unknown) {
    if (err instanceof ContainedSinkError) throw err;
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new ContainedSinkError([`merge records: ${processErrorText(err)}`]);
  }
  const quoted = subjectIds.map((id) => JSON.stringify(id));
  const failed: string[] = [];
  for (const name of names) {
    if (!isLedgerName(name)) continue;
    const path = join(dir, name);
    try {
      const text = readFileSync(path, 'utf8');
      if (!quoted.some((q) => text.includes(q))) continue;
      unlinkSync(path);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') failed.push(`merge records: ${processErrorText(err)}`);
    }
  }
  if (failed.length > 0) throw new ContainedSinkError(failed);
}

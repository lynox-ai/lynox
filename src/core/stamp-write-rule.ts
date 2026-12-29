/**
 * The write rule for stamped data, one for the DataStore's tables and the artifact store's
 * reports. A table or a report a chat contained for store connections writes carries those
 * connections (its stamp); nothing written by any other chat is ever stamped afterwards.
 *
 * - The owner writes anything; the stamp stays as it is.
 * - A writer without a chat (a task, a workflow step without one, a helper) writes clean data only.
 * - A chat contained for store connections writes only into what it creates now or what is
 *   stamped already, and its connections join the stamp (a union that only grows). A chat with a
 *   connection whose host is not known, or was erased, writes nothing.
 * - A chat that writes into stamped data and is not contained for all of its stamp (a clean
 *   chat, or one contained for another store) is contained for the stamp first
 *   (`containThreadFromStamp`): a write answers with what is there (a count, a conflict, the size
 *   it replaced), so writing it is reading it.
 * - Nothing stamped by a connection that is being erased is written by a chat.
 * - A stamp that cannot be read refuses every write, except the owner's delete: removing takes
 *   nothing along, so the owner's erasure of everything still reaches such data.
 */
import {
  STAMP_HOST_UNKNOWN,
  containThreadFromStamp,
  normalizeStamp,
  type Containment,
  type Stamp,
  type StampAccess,
} from './containment.js';
import type { ThreadStore } from './thread-store.js';
import { isProvisionedInstance } from './wire-capture.js';

/** What the write rule reads of the engine, asked at each write. */
export interface StampGate {
  readonly containment: () => Containment | null;
  readonly threadStore: () => Pick<ThreadStore, 'getThread' | 'updateThread'> | null;
  /**
   * Whether the shell runs apart from the engine (the shell sidecar), so no command reaches the data
   * dir. Stamped data is kept only then: a shell in the engine's own container reaches every file
   * of it, and matching command text is not a boundary. Required, so no store forgets to ask.
   */
  readonly isolated: () => boolean;
}

/** Why a write was refused by the rule for stamped data. */
export type StampedWriteRefusal =
  /** The stamp cannot be read. */
  | 'unreadable'
  /** A task, a workflow step or a helper without a chat, on stamped data. */
  | 'no_chat'
  /** The writing chat could not be contained for the stamp. */
  | 'not_stampable'
  /** The writing chat holds a store connection whose host is not known, or was erased. */
  | 'host_unknown'
  /** A contained chat, on clean data. */
  | 'clean_target'
  /** A connection of the stamp is being erased. */
  | 'erasing'
  /** The stamp changed between the check and the write. */
  | 'changed'
  /** A contained chat, on a CRM table name. */
  | 'shared_name'
  /** A contained chat, with a `subject` column. */
  | 'subject_column'
  /** A report that would be stamped, of a type other than markdown or mermaid. */
  | 'type'
  /** The write would leave stamped data on an instance whose shell is not isolated. */
  | 'no_isolation'
  /** One of lynox's own CRM tables carries a stamp row, which no write gives it (`DataStore.readStampOf`). */
  | 'corrupt_stamp'
  /**
   * A writer without a chat, on stamped data or on data that does not exist: one answer for both,
   * so the answer does not tell which names are stamped (the read rule's `hidden`).
   */
  | 'hidden'
  /**
   * A writer without a chat creating under a name that is taken, stamped or not: one answer for
   * both, which does not say the name exists.
   */
  | 'name_taken';

/** What is written: a DataStore table or a report (an artifact). */
export type StampedWriteSubject = 'table' | 'report';

/**
 * What the write does to the data: makes it, changes it, or removes from it (records, or the
 * whole table). Named by the store method that writes, never taken from its caller.
 */
export type StampedWriteOp = 'create' | 'write' | 'delete';

const TEXT: Readonly<Record<StampedWriteRefusal, (s: StampedWriteSubject) => string>> = {
  unreadable: (s) => `This ${s} cannot be written: lynox cannot read where the data it is written from came from. Nothing was written. Tell the user.`,
  no_chat: (s) => `This ${s} holds data read through a store connection, so only a chat can write to it. Nothing was written.`,
  not_stampable: (s) => `This ${s} holds data read through a store connection, and this chat could not be marked as reading it. Nothing was written.`,
  host_unknown: () => 'This chat read data through a store connection whose store lynox does not know or which was removed, so it cannot write tables or reports. Tell the user to start a new chat for them and read the data there again through a store that is connected.',
  clean_target: (s) => `This chat read data through a store connection, so it writes only to ${s}s it creates itself. Create a new ${s} for it.`,
  erasing: (s) => `A store connection whose data this ${s} holds is being removed. Nothing was written.`,
  changed: (s) => `The ${s} changed while it was being written. Nothing was written. Try again.`,
  shared_name: () => 'This chat read data through a store connection, so it cannot use a contacts, companies, people, deals or interactions table. Choose another name.',
  subject_column: () => 'This chat read data through a store connection, so its tables cannot have a subject column. Use a string column.',
  type: () => 'A report with data read through a store connection is kept as markdown or mermaid only. Nothing was written.',
  corrupt_stamp: (s) => `This ${s} is one of lynox's own and carries a mark of store data it should never carry, so lynox does not change it. Nothing was written. Tell the user that lynox does not change this ${s} because its records look damaged, and that the owner should check it or ask lynox support.`,
  hidden: (s) => `No ${s} with this name can be written here: it does not exist, or it holds data read through a store connection and can only be written in a chat. Nothing was written. Tell the user to check the name, or to work with this ${s} in a chat.`,
  name_taken: (s) => `No ${s} can be created under this name here. Nothing was written. If the list of ${s}s shows a ${s} with this name, write to that ${s}. Otherwise choose another name.`,
  no_isolation: (s) => `This ${s} would hold data read through a store connection, and this instance does not keep such data, because its shell does not run apart from lynox. Nothing was written. Tell the user that on this instance a chat that read store data cannot save tables or reports, and give them the result here in the chat instead.`,
};

/** Thrown by a write the rule for stamped data refuses; nothing was written. */
export class StampedWriteRefused extends Error {
  constructor(readonly refusal: StampedWriteRefusal, subject: StampedWriteSubject) {
    super(TEXT[refusal](subject));
    this.name = 'StampedWriteRefused';
  }
}

/** Whether two stored stamps are the same: both clean, both unreadable, or the same connections. */
export function sameStamp(a: Stamp | null | 'unreadable', b: Stamp | null | 'unreadable'): boolean {
  if (a === null || b === null || a === 'unreadable' || b === 'unreadable') return a === b;
  return a.length === b.length && a.every((c, i) => c.kind === b[i]!.kind && c.connectionId === b[i]!.connectionId && c.host === b[i]!.host);
}

/**
 * What the data carries after a write by `writer`, or `null` while it stays clean. `current` is its
 * stamp now (`null` for clean data or data that does not exist yet); `op`: what the write does.
 * For the owner's delete of data whose stamp cannot be read it is `null`: nothing is stamped.
 * Decided before anything is written or counted; a chat is contained here when the rule says so.
 * Throws {@link StampedWriteRefused}; containing the chat throws its own error.
 */
export function stampAfterWrite(
  gate: StampGate | null,
  subject: StampedWriteSubject,
  current: Stamp | null | 'unreadable',
  writer: StampAccess,
  op: StampedWriteOp,
): Stamp | null {
  const stamp = stampByRule(gate, subject, current, writer, op);
  // Stamped data is kept only where the shell cannot reach it. The owner's removal leaves less of
  // it, so they can still clear what an instance kept before it lost its isolation. A chat's removal
  // is refused too: what it removes and how much answers its filter with what is there.
  const ownerRemoval = op === 'delete' && writer.kind === 'owner';
  if (stamp !== null && !ownerRemoval && gate?.isolated() !== true) throw new StampedWriteRefused('no_isolation', subject);
  return stamp;
}

/** {@link stampAfterWrite} before the check that the instance may keep stamped data at all. */
function stampByRule(
  gate: StampGate | null,
  subject: StampedWriteSubject,
  current: Stamp | null | 'unreadable',
  writer: StampAccess,
  op: StampedWriteOp,
): Stamp | null {
  const refuse = (r: StampedWriteRefusal): never => { throw new StampedWriteRefused(r, subject); };
  if (current === 'unreadable') {
    // Removing takes nothing along: the owner may delete what cannot be told; no one else may.
    if (writer.kind === 'owner' && op === 'delete') return null;
    return refuse('unreadable');
  }
  if (writer.kind === 'owner') return current;
  if (writer.kind === 'headless') return current !== null ? refuse('no_chat') : null;
  const containment = gate?.containment() ?? null;
  if (containment === null) {
    // Without the store no chat can be told apart. Where the dispatch counts every chat as contained
    // for it (a provisioned instance, `threadIsContained`), the store does too and refuses its write:
    // a chat that read a store in an earlier boot would otherwise write that data clean. Elsewhere a
    // chat is clean, and cannot be stamped.
    if (isProvisionedInstance()) refuse('unreadable');
    return current !== null ? refuse('not_stampable') : null;
  }
  if (current !== null && current.some((c) => containment.erasing(c))) refuse('erasing');
  let own = containment.writerStamp(writer.threadId);
  if (own === STAMP_HOST_UNKNOWN) refuse('host_unknown');
  if (current !== null && (own === 'clean' || !containment.holdsStamp(writer.threadId, current))) {
    containThreadFromStamp({ containment, threadStore: gate?.threadStore() ?? null }, writer.threadId, current);
    own = containment.writerStamp(writer.threadId);
    if (own === 'clean') refuse('not_stampable');
    if (own === STAMP_HOST_UNKNOWN) refuse('host_unknown');
  }
  if (own === 'clean') return null;
  if (own === STAMP_HOST_UNKNOWN) return refuse('host_unknown');
  if (current === null && op !== 'create') refuse('clean_target');
  const next = current === null ? own : normalizeStamp([...current, ...own]);
  if (next.some((c) => containment.erasing(c))) refuse('erasing');
  return next;
}

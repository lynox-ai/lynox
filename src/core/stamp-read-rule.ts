/**
 * The read rule for stamped data, one for the DataStore's tables and the artifact store's reports
 * (the write rule is `stamp-write-rule.ts`). A table or a report a chat contained for store
 * connections wrote carries those connections (its stamp); whoever reads it reads them.
 *
 * - The owner reads anything.
 * - A chat that reads stamped data by its name or id is contained for the stamp first
 *   (`containThreadFromStamp`); when that fails, nothing is read.
 * - A reader without a chat (a workflow step without one, a bulk run applying, a helper or a
 *   mandate over HTTP) reads clean data only, and stamped data read by name answers it exactly as
 *   data that does not exist, so no read tells it which stamped names there are (the write side
 *   is the write rule's). A task runs in its own
 *   session and reads as that chat, which is contained like any reading chat; so is a mandate's
 *   chat, while the same mandate over HTTP reads without one. A bulk run's planning reads are the
 *   planning chat's: it is contained like any reading chat, since the dry run shows it what it read.
 * - A list, or anything that spans many tables or reports, leaves stamped data out for every
 *   reader but the owner and a chat that holds the stamp already, so a chat that only looks
 *   around is never contained by it. The names and titles of stamped data are stamped too.
 * - Nothing stamped by a connection that is being erased is read by a chat.
 * - A stamp that cannot be read refuses every read but the owner's, and leaves the data out of
 *   every list but the owner's.
 * - A CRM table with a stamp row (`corrupt`: only a damaged or restored datastore has one) is
 *   listed and described (`getCollectionInfo`) to everyone, since its name and shape are lynox's
 *   own, and its rows are read by the owner alone; every
 *   other reader is refused openly, so the CRM starts, its reads fail visibly, and a lookup through
 *   it is seen to fail rather than to find nothing.
 * - On an instance whose shell is not isolated (`StampGate.isolated`) no stamped data is kept, and
 *   what is there anyway (a restored backup, a sidecar switched off) is read by the owner alone,
 *   so no chat takes it further.
 */
import {
  containThreadFromStamp,
  type Stamp,
  type StampAccess,
} from './containment.js';
import type { StampGate, StampedWriteSubject } from './stamp-write-rule.js';

/** Who reads: a chat, the owner, or a reader without a chat, as for the write rule. */
export type StampReader = StampAccess;

/**
 * A stamp as the read rule sees it: none, a stamp, one that cannot be read, or `corrupt` — a stamp
 * row on one of lynox's own CRM tables, which no write gives them (`DataStore.readStampOf`).
 */
export type ReadStamp = Stamp | null | 'unreadable' | 'corrupt';

/** Why a read was refused by the rule for stamped data. */
export type StampedReadRefusal =
  /** The stamp cannot be read. */
  | 'unreadable'
  /**
   * A reader without a chat, on stamped data or on data that does not exist: one answer for both,
   * so the answer does not tell which names are stamped.
   */
  | 'hidden'
  /** The reading chat could not be contained for the stamp. */
  | 'not_stampable'
  /** A connection of the stamp is being erased. */
  | 'erasing'
  /** The instance's shell is not isolated, so stamped data is the owner's alone. */
  | 'no_isolation'
  /** One of lynox's own CRM tables carries a stamp row, which no write gives it. */
  | 'corrupt_stamp';

const TEXT: Readonly<Record<StampedReadRefusal, (s: StampedWriteSubject) => string>> = {
  unreadable: (s) => `This ${s} cannot be read: lynox cannot read where its data came from. Nothing was shown. Do not try to read it another way. Tell the user that lynox could not check where this ${s}'s data came from and so did not open it.`,
  hidden: (s) => `No ${s} with this name can be read here: it does not exist, or it holds data read through a store connection and can only be read in a chat. Nothing was shown. Tell the user to check the name, or to work with this ${s} in a chat.`,
  not_stampable: (s) => `This ${s} holds data read through a store connection, and this chat could not be marked as reading it. Nothing was shown. Do not try to read it another way. Tell the user that lynox could not open this ${s} in this chat.`,
  erasing: (s) => `A store connection whose data this ${s} holds is being removed, so it cannot be read any more. Nothing was shown. Tell the user that this ${s} goes with that connection.`,
  corrupt_stamp: (s) => `This ${s} is one of lynox's own and carries a mark of store data it should never carry, so lynox does not read it. Nothing was shown. Tell the user that lynox does not open this ${s} because its records look damaged, and that the owner should check it or ask lynox support.`,
  no_isolation: (s) => `This ${s} holds data read through a store connection, and on this instance such data can only be opened outside a chat, by the owner. Nothing was shown. Tell the user that the owner can open it on its page in lynox, not in a chat.`,
};

/**
 * What a helper or a mandate over HTTP is told for stamped data by name, and for a name that does
 * not exist: one answer for both, like {@link StampedReadRefusal} `hidden` for a run.
 */
export function hiddenOverHttp(s: StampedWriteSubject): string {
  return `No ${s} with this name can be opened here. It does not exist, or only the owner can open it.`;
}

/**
 * What a helper or a mandate over HTTP is told for one of lynox's own CRM tables that carries a
 * stamp row (`corrupt`): openly, since every reader sees the table listed.
 */
export function corruptOverHttp(s: StampedWriteSubject): string {
  return `This ${s} is one of lynox's own, and its records look damaged, so only the owner can open it. Ask the owner to check it.`;
}

/**
 * What the owner's data exports say about the tables and reports they carry that hold data read
 * through a store connection (stamped, or with a stamp that cannot be read): the owner reads them
 * in lynox, so the owner's own copy holds them too.
 */
export const STORE_CONNECTION_EXPORT_NOTE = 'These tables and reports hold data read through a store connection. In lynox they can be read as usual, and they are deleted there when that store connection is removed. That deletion does not reach this copy: you are responsible for it.';

/** Thrown by a read the rule for stamped data refuses; nothing was read. */
export class StampedReadRefused extends Error {
  constructor(readonly refusal: StampedReadRefusal, subject: StampedWriteSubject) {
    super(TEXT[refusal](subject));
    this.name = 'StampedReadRefused';
  }
}

/**
 * Whether a list shows data carrying `stamp` to `reader`: clean data to everyone; stamped data to
 * the owner and to a chat that holds the stamp already (none of whose connections is being
 * erased); data whose stamp cannot be read to the owner alone. Contains nobody.
 */
export function listShows(gate: StampGate | null, stamp: ReadStamp, reader: StampReader): boolean {
  if (reader.kind === 'owner' || stamp === null || stamp === 'corrupt') return true;
  if (stamp === 'unreadable' || reader.kind === 'headless' || gate?.isolated() !== true) return false;
  const containment = gate?.containment() ?? null;
  if (containment === null || stamp.some((c) => containment.erasing(c))) return false;
  return containment.holdsStamp(reader.threadId, stamp);
}

/**
 * Whether a read that spans many tables and returns their rows (a subject's records) takes a
 * table carrying `stamp`: as a list does ({@link listShows}), except that a `corrupt` CRM table's
 * rows are the owner's alone. Contains nobody.
 */
export function spanShows(gate: StampGate | null, stamp: ReadStamp, reader: StampReader): boolean {
  if (stamp === 'corrupt') return reader.kind === 'owner';
  return listShows(gate, stamp, reader);
}

/**
 * Admit a read by name or id of data carrying `stamp`, before anything is read: a chat is
 * contained for the stamp here when it does not hold it yet. Throws {@link StampedReadRefused},
 * also when containing the chat fails.
 */
export function admitRead(
  gate: StampGate | null,
  subject: StampedWriteSubject,
  stamp: ReadStamp,
  reader: StampReader,
): void {
  const refuse = (r: StampedReadRefusal): never => { throw new StampedReadRefused(r, subject); };
  if (reader.kind === 'owner' || stamp === null) return;
  if (stamp === 'corrupt') return refuse('corrupt_stamp');
  if (reader.kind === 'headless') return refuse('hidden');
  if (stamp === 'unreadable') return refuse('unreadable');
  if (gate?.isolated() !== true) return refuse('no_isolation');
  const containment = gate?.containment() ?? null;
  if (containment === null) return refuse('not_stampable');
  if (stamp.some((c) => containment.erasing(c))) return refuse('erasing');
  if (containment.holdsStamp(reader.threadId, stamp)) return;
  try {
    containThreadFromStamp({ containment, threadStore: gate?.threadStore() ?? null }, reader.threadId, stamp);
  } catch (err: unknown) {
    // Its own errors name lynox's inner steps; the chat is told it was not opened, nothing more.
    // The operator gets the class of the failure, no id: a chat left half-contained has a trace.
    process.stderr.write(`⚠ read rule: containing a reading chat failed (${err instanceof Error ? err.name : typeof err}) — refused\n`);
    return refuse('not_stampable');
  }
  if (!containment.holdsStamp(reader.threadId, stamp)) refuse('not_stampable');
}

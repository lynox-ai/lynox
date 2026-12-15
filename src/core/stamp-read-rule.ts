/**
 * The read rule for stamped data, one for the DataStore's tables and the artifact store's reports
 * (the write rule is `stamp-write-rule.ts`). A table or a report a chat contained for store
 * connections wrote carries those connections (its stamp); whoever reads it reads them.
 *
 * - The owner reads anything.
 * - A chat that reads stamped data by its name or id is contained for the stamp first
 *   (`containThreadFromStamp`); when that fails, nothing is read.
 * - A reader without a chat (a task, a workflow step without one, a helper) reads clean data only.
 *   A bulk run's planning reads are the planning chat's: it is contained like any reading chat,
 *   since the dry run shows it what it read.
 * - A list, or anything that spans many tables or reports, leaves stamped data out for every
 *   reader but the owner and a chat that holds the stamp already, so a chat that only looks
 *   around is never contained by it. The names and titles of stamped data are stamped too.
 * - Nothing stamped by a connection that is being erased is read by a chat.
 * - A stamp that cannot be read refuses every read but the owner's, and leaves the data out of
 *   every list but the owner's.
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

/** Why a read was refused by the rule for stamped data. */
export type StampedReadRefusal =
  /** The stamp cannot be read. */
  | 'unreadable'
  /** A task, a workflow step or a helper without a chat, on stamped data. */
  | 'no_chat'
  /** The reading chat could not be contained for the stamp. */
  | 'not_stampable'
  /** A connection of the stamp is being erased. */
  | 'erasing'
  /** The instance's shell is not isolated, so stamped data is the owner's alone. */
  | 'no_isolation';

const TEXT: Readonly<Record<StampedReadRefusal, (s: StampedWriteSubject) => string>> = {
  unreadable: (s) => `This ${s} cannot be read: lynox cannot read where its data came from. Nothing was shown. Tell the user.`,
  no_chat: (s) => `This ${s} holds data read through a store connection, so only a chat or the owner can read it. Nothing was shown. Tell the user to open it in a chat.`,
  not_stampable: (s) => `This ${s} holds data read through a store connection, and this chat could not be marked as reading it. Nothing was shown. Tell the user.`,
  erasing: (s) => `A store connection whose data this ${s} holds is being removed, so it cannot be read any more. Nothing was shown.`,
  no_isolation: (s) => `This ${s} holds data read through a store connection, and on this instance only the owner can open such data, because its shell does not run apart from lynox. Nothing was shown. Tell the user to open it themselves.`,
};

/**
 * What the owner's data export says about the tables it leaves out: those holding data read through
 * a store connection, which go with that connection, and those whose stamp cannot be read.
 */
export const STAMPED_TABLES_EXPORT_NOTE = 'Tables with data read through a store connection are not in this export: they are removed when that connection is removed, and a copy here would outlast that.';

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
export function listShows(gate: StampGate | null, stamp: Stamp | null | 'unreadable', reader: StampReader): boolean {
  if (reader.kind === 'owner' || stamp === null) return true;
  if (stamp === 'unreadable' || reader.kind === 'headless' || gate?.isolated() !== true) return false;
  const containment = gate?.containment() ?? null;
  if (containment === null || stamp.some((c) => containment.erasing(c))) return false;
  return containment.holdsStamp(reader.threadId, stamp);
}

/**
 * Admit a read by name or id of data carrying `stamp`, before anything is read: a chat is
 * contained for the stamp here when it does not hold it yet. Throws {@link StampedReadRefused};
 * containing the chat throws its own error.
 */
export function admitRead(
  gate: StampGate | null,
  subject: StampedWriteSubject,
  stamp: Stamp | null | 'unreadable',
  reader: StampReader,
): void {
  const refuse = (r: StampedReadRefusal): never => { throw new StampedReadRefused(r, subject); };
  if (reader.kind === 'owner') return;
  if (stamp === 'unreadable') return refuse('unreadable');
  if (stamp === null) return;
  if (reader.kind === 'headless') return refuse('no_chat');
  if (gate?.isolated() !== true) return refuse('no_isolation');
  const containment = gate?.containment() ?? null;
  if (containment === null) return refuse('not_stampable');
  if (stamp.some((c) => containment.erasing(c))) return refuse('erasing');
  if (containment.holdsStamp(reader.threadId, stamp)) return;
  containThreadFromStamp({ containment, threadStore: gate?.threadStore() ?? null }, reader.threadId, stamp);
  if (!containment.holdsStamp(reader.threadId, stamp)) refuse('not_stampable');
}

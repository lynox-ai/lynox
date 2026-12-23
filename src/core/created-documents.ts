// === Documents this conversation created ===
//
// The Google files (documents, spreadsheets, uploaded files) that a create call in this
// conversation made, by the ID the provider's answer gave. Once foreign content is in the
// conversation, a write to exactly such an ID passes the origin check without a question
// (`ToolEntry.writeTargetsWhenLatched`): the file is one lynox made here, so no outside text chose
// it. Only a create's answer adds to it: an ID a list or a search returned, or one a read
// document names, is never noted, since a list also shows files someone else shared. A file
// created into a folder is not noted either, and a file lynox moved is forgotten: it lies where
// the model put it, and a folder someone else shared makes it readable to them.
//
// Kept apart from `OwnerKnownTargets` on purpose: that reader is derived from the owner's words
// alone and has no way to add a target. This set belongs to the conversation, as
// `SearchResultAddresses` does: every agent the session builds for it, and every sub-agent and
// workflow step it starts, share one holder. A reloaded thread starts with no created file, which
// asks more, not less.
//
// The same holder keeps the files a call read (`noteRead`), which work the other way: a write to
// one of them is asked about. Those are kept in the conversation's thread too (`ReadFilesRecord`),
// since a reload otherwise finds only the reads its loaded history still holds, and a compaction
// summarizes those away.

/** The shape of a Google file ID; anything else is never noted. */
const FILE_ID = /^[A-Za-z0-9_-]{10,}$/;

/**
 * Whether a value is a bare Google file ID: letters, digits, `_` and `-`, at least ten. A path
 * (`./<id>`, `x/../<id>`) or a query (`<id>?x=1`) is none: put into an address it reaches the same
 * file, or another request, under a value no exact comparison matches.
 */
export function isFileId(v: unknown): v is string {
  return typeof v === 'string' && FILE_ID.test(v);
}

/**
 * Where a conversation's thread keeps the files it read (`ThreadStore`, `thread_read_files`). A file
 * noted is written together with the thread's next message, or that message is not stored.
 */
export interface ReadFilesRecord {
  /** Arm the record with a file: the thread's next message is written with it. */
  arm(id: string): void;
  /** Every file the record holds or is armed with. May throw: then nothing is known. */
  read(): ReadonlySet<string>;
}

/**
 * The record of the thread `threadId()` names in the store `store()` gives, both read on each use
 * (the store may come later than the conversation). No store: the reads are kept in memory only.
 */
export function threadReadFilesRecord(
  store: () => { armReadFile(threadId: string, fileId: string): void; readFiles(threadId: string): ReadonlySet<string> } | null | undefined,
  threadId: () => string,
): ReadFilesRecord {
  return {
    arm: (id) => store()?.armReadFile(threadId(), id),
    read: () => store()?.readFiles(threadId()) ?? new Set<string>(),
  };
}

export class CreatedDocuments {
  private readonly _ids = new Set<string>();

  /** `record`: the conversation's thread, which keeps the files read beyond this object's life. */
  constructor(private readonly _record?: ReadFilesRecord) {}

  /** Notes the ID a create call's answer gave. A value in another shape is left out. */
  note(id: unknown): void {
    if (isFileId(id)) this._ids.add(id);
  }

  /** Forgets a file a move took elsewhere; any value, the call's input as the model wrote it. */
  forget(id: unknown): void {
    if (isFileId(id)) this._ids.delete(id);
  }

  /** Whether a create call in this conversation made the file with exactly this ID. */
  has(id: string): boolean {
    return this._ids.has(id);
  }

  // The files a call in this conversation read (`ToolEntry.documentRead`), with the title the read
  // gave where it gave one. Once foreign content is in the conversation, a write to such a file is
  // asked about even when the owner typed its ID: what it says may have chosen itself as the place
  // the write goes, and whoever can open it reads what lands there. Nothing a call does removes an
  // ID. A reloaded thread finds them in its record (`ReadFilesRecord`), without the title the live
  // read had, and notes again the reads its history still holds (`Agent.loadMessages`).
  private readonly _read = new Map<string, string | undefined>();

  /**
   * Notes a file a call read, by the ID the call named. A value in another shape is left out. A
   * title replaces none it is given with, and is kept to {@link READ_TITLE_MAX} code points: it is
   * the file's own text, chosen by whoever owns the file.
   */
  noteRead(id: unknown, title?: unknown): void {
    if (!isFileId(id)) return;
    // Cut by code point, so a character outside the basic plane is never split in two.
    const named = typeof title === 'string' && title.trim() !== '' ? Array.from(title.trim()).slice(0, READ_TITLE_MAX).join('') : undefined;
    this._read.set(id, named ?? this._read.get(id));
    this._record?.arm(id);
  }

  /**
   * Whether a call in this conversation read the file with exactly this ID, by this object or by
   * the thread's record. A record that cannot be read counts as having read every file.
   */
  wasRead(id: string): boolean {
    if (this._read.has(id)) return true;
    if (this._record === undefined) return false;
    try {
      return this._record.read().has(id);
    } catch {
      return true;
    }
  }

  /** The title the read of this file gave, if one did. */
  readTitle(id: string): string | undefined {
    return this._read.get(id);
  }
}

/** URLs with a scheme, for the file a read fetches. */
const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>"'`]+/giu;
/** A file ID in the path of a Google address, by host: the document, spreadsheet or file it fetches. */
const READ_PATHS: ReadonlyArray<readonly [host: string, path: RegExp]> = [
  ['docs.google.com', /^\/(?:a\/[^/]+\/)?(?:document|spreadsheets|presentation)\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{10,})(?:\/|$)/],
  ['drive.google.com', /^\/(?:file\/(?:u\/\d+\/)?d|drive\/(?:u\/\d+\/)?folders)\/([A-Za-z0-9_-]{10,})(?:\/|$)/],
  ...['docs.googleapis.com', 'content-docs.googleapis.com'].map((h) => [h, /^\/v\d+\/documents\/([A-Za-z0-9_-]{10,})(?:[/:]|$)/] as const),
  ...['sheets.googleapis.com', 'content-sheets.googleapis.com'].map((h) => [h, /^\/v\d+\/spreadsheets\/([A-Za-z0-9_-]{10,})(?:[/:]|$)/] as const),
  ...['www.googleapis.com', 'content.googleapis.com', 'drive.googleapis.com'].map((h) => [h, /^\/(?:upload\/)?drive\/v\d+\/files\/([A-Za-z0-9_-]{10,})(?:[/:]|$)/] as const),
];

/**
 * The Google files the addresses in a read's input fetch: an address on docs.google.com,
 * drive.google.com (in its path, or as `id=` in its query) or Google's Docs, Sheets and Drive APIs.
 * Wider than what makes an ID the owner's (`OwnerKnownTargets`): here a file too many is noted, which
 * asks more.
 */
export function fileIdsInReadText(text: string): string[] {
  const ids: string[] = [];
  for (const m of text.matchAll(URL_IN_TEXT)) {
    let url: URL;
    try {
      url = new URL(m[0].replace(/[.,;:!?)\]}>'"]+$/u, ''));
    } catch {
      continue;
    }
    // `URL` gives the host in lower case already; a trailing dot names the same host.
    const host = url.hostname.replace(/\.$/, '');
    for (const [h, path] of READ_PATHS) {
      const id = h === host ? path.exec(url.pathname)?.[1] : undefined;
      if (id !== undefined) ids.push(id);
    }
    const query = host === 'drive.google.com' || host === 'docs.google.com' ? url.searchParams.get('id') : null;
    if (query !== null && isFileId(query)) ids.push(query);
  }
  return ids;
}

/** The longest title {@link CreatedDocuments.noteRead} keeps. */
export const READ_TITLE_MAX = 120;

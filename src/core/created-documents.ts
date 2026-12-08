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
// asks more, not less; the reads it notes again come from its loaded history (`Agent.loadMessages`).
//
// The same holder keeps the files a call read (`noteRead`), which work the other way: a write to
// one of them is asked about.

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

export class CreatedDocuments {
  private readonly _ids = new Set<string>();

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
  // ID; a reloaded thread notes again the reads its history still holds (`Agent.loadMessages`).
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
  }

  /** Whether a call in this conversation read the file with exactly this ID. */
  wasRead(id: string): boolean {
    return this._read.has(id);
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

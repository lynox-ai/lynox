// === Owner-known send targets ===
//
// Whether the owner of the instance named a send target, rather than text the model read
// somewhere (a mail, a page, a run's result, a helper's turn). Read per conversation, derived
// from its sources at the moment a call is checked, never collected as a set: nothing a call
// does, an answer to a question included, adds to what counts as known.
//
// Sources:
//  1. the words the owner typed in this thread (`ThreadStore.ownerTypedTexts`): only messages
//     whose author is the owner, and only the typed words, never a loaded context or an upload;
//  2. contacts last written by the owner from a turn that had read nothing from outside
//     (`CRM.contactOrigin`: `_written_by = owner`, `_written_untrusted` empty);
//  3. recipients of an earlier send whose every recipient was owner-known (`mail_sent_log`);
//  plus, for one run only, the instruction of a trigger the owner set up and nobody else changed
//  (`withInstruction`).
//
// Matching is by exact normalized token (`send-target.ts`): a host never matches a subdomain or a
// suffix, an address never a substring, a document ID never part of another. A document ID counts
// from the typed words and the instruction only, as a bare token or in the address of the document
// on docs.google.com or of the file or folder on drive.google.com; a calendar ID counts from them
// only too, as the address it is written as (an address the owner typed as a recipient therefore
// counts as a calendar as well); contacts and the send log are mail sources and name neither. A source that throws says nothing; no source's failure
// makes a target known.

import type { RowSource } from './data-store.js';
import { normalizeHostName, normalizeHostTarget, normalizeMailTarget, type SendTarget } from './send-target.js';

/** `unreadable`: no source knew the target, and at least one could not be read. */
export type OwnerKnownVerdict = 'known' | 'foreign' | 'unreadable';

/** The read-only face every holder gets: there is no way to add a target. */
export interface OwnerKnownReader {
  known(target: SendTarget): OwnerKnownVerdict;
  /**
   * Every host the owner named in the typed words (and the counted instruction), in ASCII form,
   * for the shell's egress set. Contacts and the send log are mail sources and name no host.
   * A source that throws names nothing.
   */
  typedHosts?(): string[];
  /**
   * Whether the instruction of the trigger whose run this is names the target word for word (its
   * ID, or an address that holds it), not the owner's other sources. A source that throws names
   * nothing.
   */
  namedInInstruction?(target: SendTarget): boolean;
  /**
   * Whether the owner wrote the address out in full, as sent, in their own messages or the counted
   * instruction. A source that throws names nothing.
   */
  typedAddress?(address: string): boolean;
}

export interface OwnerKnownSources {
  /** The owner's typed words in this conversation's thread. Absent: no thread to read. */
  readonly ownerTexts?: (() => readonly string[]) | undefined;
  /** Where the contact with this address came from; `null` when there is none. */
  readonly contactOrigin?: ((address: string) => RowSource | null) | undefined;
  /** Whether an earlier send whose every recipient was owner-known went to this address. */
  readonly sentToOwnerKnown?: ((address: string) => boolean) | undefined;
}

/** The author tag a contact must carry to count (`principalTag` of the owner). */
const OWNER_TAG = 'owner';

/** Every mail address in a text, normalized; anything that does not normalize is left out. */
const MAIL_IN_TEXT = /[^\s<>()[\]{},;:"'`]+@[^\s<>()[\]{},;:"'`]+/gu;
/** URLs with a scheme, for their host. */
const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`]+/giu;
/** A bare host name: labels joined by dots, at least one dot. */
const HOST_IN_TEXT = /(?<![\p{L}\p{N}@.-])[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?(?:\.[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?)+(?![\p{L}\p{N}@-])/gu;

/** A bare token in the shape of a Google file ID; compared exactly, so a word of that shape is harmless. */
const DOCUMENT_ID_IN_TEXT = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g;
/**
 * The path of a document or a spreadsheet on docs.google.com, for its ID: `/document/d/<id>`, with
 * an account index (`/u/<n>/`) or a Workspace domain (`/a/<domain>/`) where Google puts one.
 */
const DOCS_PATH = /^\/(?:a\/[^/]+\/)?(?:document|spreadsheets)\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{10,})(?:\/|$)/;
const DOCS_HOST = 'docs.google.com';
/** The path of a file or a folder on drive.google.com, for its ID: `/file/d/<id>`, or
 *  `/drive/folders/<id>` with an account index (`/drive/u/<n>/folders/<id>`) where Google puts one. */
const DRIVE_PATH = /^\/(?:file\/d|drive\/(?:u\/\d+\/)?folders)\/([A-Za-z0-9_-]{10,})(?:\/|$)/;
const DRIVE_HOST = 'drive.google.com';

/** The ID the address of a document, a spreadsheet or a Drive file or folder holds, on Google's own host, or `null`. */
function documentIdOfUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    const host = normalizeHostName(parsed.hostname);
    if (host === DOCS_HOST) return DOCS_PATH.exec(parsed.pathname)?.[1] ?? null;
    if (host === DRIVE_HOST) return DRIVE_PATH.exec(parsed.pathname)?.[1] ?? null;
    return null;
  } catch {
    return null;
  }
}

/** Punctuation a sentence puts right after a token, which is not part of it. */
const TRAILING = new Set(['.', ',', ';', ':', '!', '?', ')', ']', '}', '>', "'", '"']);

/** The token without its trailing punctuation. A loop from the end, not an anchored pattern: a
 *  pattern ending in `+$` restarts at every punctuation character of a long run, in time quadratic
 *  in it, and step text has no length cap. */
function trimTrailing(token: string): string {
  let end = token.length;
  while (end > 0 && TRAILING.has(token[end - 1]!)) end--;
  return token.slice(0, end);
}

/**
 * The send targets a text names, as exact tokens: each mail address, the host of each URL, and
 * each bare host name that is not part of an address or a URL; and each document ID, from the
 * address of a document or a spreadsheet on docs.google.com or as a bare token outside any
 * address or URL.
 */
export function targetsInText(text: string): { mail: Set<string>; host: Set<string>; document: Set<string> } {
  const mail = new Set<string>();
  const host = new Set<string>();
  const document = new Set<string>();
  let rest = text.replace(URL_IN_TEXT, (url) => {
    const trimmed = trimTrailing(url);
    const target = normalizeHostTarget(trimmed);
    if (target !== null) host.add(target.value);
    const id = documentIdOfUrl(trimmed);
    if (id !== null) document.add(id);
    return ' ';
  });
  rest = rest.replace(MAIL_IN_TEXT, (addr) => {
    const target = normalizeMailTarget(trimTrailing(addr));
    if (target !== null) mail.add(target.value);
    return ' ';
  });
  for (const m of rest.matchAll(HOST_IN_TEXT)) {
    const name = normalizeHostName(m[0]);
    if (name !== null) host.add(name);
  }
  for (const m of rest.matchAll(DOCUMENT_ID_IN_TEXT)) document.add(m[0]);
  return { mail, host, document };
}

/** Whether `target` is among the tokens of `texts`. */
function namedIn(texts: readonly string[], target: SendTarget): boolean {
  for (const text of texts) {
    const found = targetsInText(text);
    // A calendar ID is written as an address: the owner names it as one.
    const tokens = target.kind === 'mail' || target.kind === 'calendar' ? found.mail : target.kind === 'document' ? found.document : found.host;
    if (tokens.has(target.value)) return true;
  }
  return false;
}

/** Punctuation that may close a sentence or a bracket right after an address. */
const CLOSING = /[)\]>"'.,;:!?»“”]/u;

/**
 * Whether `text` holds `address` as a whole: after it come only the text's end or white space,
 * possibly behind a run of punctuation that closes a sentence or a bracket. A cut-off start of a
 * longer address the owner wrote does not count, also where the cut falls before a comma or colon
 * inside it (`?ids=1,2` is not `?ids=1`).
 */
function writtenOut(text: string, address: string): boolean {
  for (let at = text.indexOf(address); at !== -1; at = text.indexOf(address, at + 1)) {
    let end = at + address.length;
    while (end < text.length && CLOSING.test(text[end]!)) end += 1;
    if (end === text.length || /\s/u.test(text[end]!)) return true;
  }
  return false;
}

export class OwnerKnownTargets implements OwnerKnownReader {
  private constructor(
    private readonly _sources: OwnerKnownSources,
    private readonly _instruction: string | undefined,
  ) {}

  /** A reader over these sources. Missing sources know nothing. */
  static of(sources: OwnerKnownSources): OwnerKnownTargets {
    return new OwnerKnownTargets(sources, undefined);
  }

  /** A reader that knows nothing: every target is foreign. */
  static none(): OwnerKnownTargets {
    return new OwnerKnownTargets({}, undefined);
  }

  /**
   * The same sources plus the instruction of the trigger whose run this is, for that run only.
   * The caller decides whether the instruction counts (`ownerInstructionCounts`).
   */
  withInstruction(instruction: string | undefined): OwnerKnownTargets {
    return new OwnerKnownTargets(this._sources, instruction);
  }

  known(target: SendTarget): OwnerKnownVerdict {
    let unreadable = false;
    const ask = (fn: () => boolean): boolean => {
      try {
        return fn();
      } catch {
        unreadable = true;
        return false;
      }
    };
    const { ownerTexts, contactOrigin, sentToOwnerKnown } = this._sources;
    if (this._instruction !== undefined && ask(() => namedIn([this._instruction ?? ''], target))) return 'known';
    if (ownerTexts !== undefined && ask(() => namedIn(ownerTexts(), target))) return 'known';
    if (target.kind === 'mail') {
      if (contactOrigin !== undefined && ask(() => {
        const origin = contactOrigin(target.value);
        return origin !== null && origin.writtenBy === OWNER_TAG && !origin.untrusted;
      })) return 'known';
      if (sentToOwnerKnown !== undefined && ask(() => sentToOwnerKnown(target.value))) return 'known';
    }
    return unreadable ? 'unreadable' : 'foreign';
  }

  namedInInstruction(target: SendTarget): boolean {
    if (this._instruction === undefined) return false;
    try {
      return namedIn([this._instruction], target);
    } catch {
      return false;
    }
  }

  /**
   * Whether the owner wrote `address` out in full, as it is sent, in their own messages or in the
   * instruction of their trigger. A source that cannot be read names nothing.
   */
  typedAddress(address: string): boolean {
    if (address === '') return false;
    const texts: string[] = this._instruction !== undefined ? [this._instruction] : [];
    try {
      if (this._sources.ownerTexts !== undefined) texts.push(...this._sources.ownerTexts());
    } catch {
      return false;
    }
    return texts.some((text) => writtenOut(text, address));
  }

  typedHosts(): string[] {
    const texts: string[] = this._instruction !== undefined ? [this._instruction] : [];
    try {
      if (this._sources.ownerTexts !== undefined) texts.push(...this._sources.ownerTexts());
    } catch {
      // Unreadable: the thread names nothing.
    }
    const hosts = new Set<string>();
    for (const text of texts) for (const host of targetsInText(text).host) hosts.add(host);
    return [...hosts];
  }
}

// Compile guard: the face every holder gets has no way to add a target. A method named `add` (or
// any writer) on it fails the build here.
type NoWriter = 'add' extends keyof OwnerKnownReader ? never : 'set' extends keyof OwnerKnownReader ? never : true;
export const OWNER_KNOWN_READER_HAS_NO_WRITER: NoWriter = true;

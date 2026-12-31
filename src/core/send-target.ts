// === Send targets ===
//
// Where a tool call sends something: a mail address, a host, or a document it writes to (a
// Google file ID). A tool declares its targets
// (`ToolEntry.sendTargets`) so a later check can ask whether the person who owns the
// instance named that target, rather than text the model read somewhere else.
//
// Targets are compared as exact tokens, never as substrings: `x@firma.ch` is not
// `max@firma.ch`, `a.ch` is not `firma.ch`, and `x.firma.ch` is not `firma.ch`. Every value
// is normalized the same way before it is compared: lower case, an international domain in
// its ASCII (punycode) form, no trailing dot on a host. A domain is lower-cased by that mapping
// alone, as the mail library maps the domain it delivers to: `toLowerCase()` first can give
// another domain, for a U+03A3 at the end of a word for example. A document ID is compared as written:
// Google file IDs are case-sensitive, and an ID is read only in the one shape such an ID has.

import { domainToASCII } from 'node:url';

export interface SendTarget {
  readonly kind: 'mail' | 'host' | 'document' | 'calendar';
  readonly value: string;
  /** What a Drive ID stands for in its call, a file or a folder: only the question's words read it,
   *  never whether the target is known. */
  readonly role?: 'file' | 'folder' | undefined;
}

/**
 * Thrown by a `sendTargets` declaration when a target it would send to cannot be normalized.
 * A call whose targets are unknown counts as sending to an unknown, that is foreign, target.
 */
export class UnknownSendTargetError extends Error {
  /** What could not be read (`mail address`, `host`, …): a refusal may name it. */
  readonly what: string;
  constructor(what: string) {
    super(`send target could not be read: ${what}`);
    this.name = 'UnknownSendTargetError';
    this.what = what;
  }
}

/** Characters a host name may hold before it is mapped: letters of any script, digits, `-`, `.`. */
const HOST_NAME_CHARS = /^[\p{L}\p{N}\p{M}.-]+$/u;

/**
 * A host name as the network sees it: lower case, ASCII (punycode) for an international
 * name, no trailing dot. `null` for anything that is not a host name.
 */
export function normalizeHostName(raw: string): string | null {
  // Not lower-cased here: `domainToASCII` does its own case mapping (see the top of this file).
  const trimmed = raw.trim().replace(/\.+$/, '');
  if (trimmed === '' || !HOST_NAME_CHARS.test(trimmed)) return null;
  const ascii = domainToASCII(trimmed);
  return ascii === '' ? null : ascii;
}

/** A mail address as one token: trimmed, the part before the `@` lower case, the domain as {@link normalizeHostName} maps it. */
export function normalizeMailTarget(raw: string): SendTarget | null {
  const addr = raw.trim();
  const at = addr.lastIndexOf('@');
  if (at <= 0 || at === addr.length - 1) return null;
  const local = addr.slice(0, at).toLowerCase();
  if (/[\s<>@]/.test(local)) return null;
  const domain = normalizeHostName(addr.slice(at + 1));
  if (domain === null) return null;
  return { kind: 'mail', value: `${local}@${domain}` };
}

/** The host a URL sends to. A host that names a stored secret, or a URL that does not parse, is `null`. */
export function normalizeHostTarget(url: string): SendTarget | null {
  // The authority as written, before any secret reference is resolved: a host built from
  // a secret is not a host anyone typed.
  const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(url.trim())?.[1];
  if (authority === undefined || /secret:/i.test(authority)) return null;
  let hostname: string;
  try {
    hostname = new URL(url.trim()).hostname;
  } catch {
    return null;
  }
  if (hostname.startsWith('[')) return { kind: 'host', value: hostname.toLowerCase() };
  const host = normalizeHostName(hostname);
  return host === null ? null : { kind: 'host', value: host };
}

/** Normalize every address, or throw: one unreadable address makes the whole call's targets unknown. */
export function mailTargets(addresses: readonly string[]): SendTarget[] {
  return addresses.map((a) => {
    const target = normalizeMailTarget(a);
    if (target === null) throw new UnknownSendTargetError('mail address');
    return target;
  });
}

/** The host of a URL as a one-element list, or throw. */
export function hostTargets(url: string): SendTarget[] {
  const target = normalizeHostTarget(url);
  if (target === null) throw new UnknownSendTargetError('host');
  return [target];
}

/** A Google file ID (a document, a spreadsheet): letters, digits, `_` and `-`, at least ten. */
const DOCUMENT_ID = /^[A-Za-z0-9_-]{10,}$/;

/**
 * The document a write goes to, as a one-element list, or throw: an empty ID, or one in any other
 * shape (a space, a path, a URL), is unknown, and unknown counts as foreign. Not trimmed and not
 * lower-cased: the handler puts the ID into the request as written, so the ID checked is the ID
 * written to.
 */
export function documentTargets(id: unknown): SendTarget[] {
  if (typeof id !== 'string' || !DOCUMENT_ID.test(id)) throw new UnknownSendTargetError('document');
  return [{ kind: 'document', value: id }];
}

/** The part of a calendar ID before its `@`: letters, digits and `. _ % + # -` (a holiday calendar has a `#`). */
const CALENDAR_LOCAL = /^[A-Za-z0-9._%+#-]+$/;

/** The calendar every account has, and the one a call without `calendar_id` writes to. */
export const PRIMARY_CALENDAR = 'primary';

/**
 * The calendar a write goes to, as a list: empty for the account's own (`primary`, or no ID), else
 * one target. A Google calendar ID has the form of a mail address (`…@group.calendar.google.com`,
 * or a person's address); it is compared in that address's normal form, as Google compares it. Any
 * other shape (empty, a link, a path) cannot be read, and unknown counts as foreign.
 */
export function calendarTargets(id: unknown): SendTarget[] {
  if (id === undefined || id === PRIMARY_CALENDAR) return [];
  if (typeof id !== 'string') throw new UnknownSendTargetError('calendar');
  // The part before the `@` in the characters Google's calendar IDs use: a link or a path, whose
  // last `@` would otherwise read as one, is no calendar ID.
  const at = id.lastIndexOf('@');
  const asAddress = at > 0 && CALENDAR_LOCAL.test(id.slice(0, at)) ? normalizeMailTarget(id) : null;
  if (asAddress === null || id.trim() !== id) throw new UnknownSendTargetError('calendar');
  return [{ kind: 'calendar', value: asAddress.value }];
}

/** Whether `id` is a document ID as written: the one shape {@link documentTargets} reads. */
export function isLiteralDocumentId(id: unknown): boolean {
  if (typeof id !== 'string') return false;
  try { return documentTargets(id)[0]?.value === id; } catch (err: unknown) { if (err instanceof UnknownSendTargetError) return false; throw err; }
}

/** Whether `id` is a calendar ID in its normal form, as {@link calendarTargets} reads it; never `primary`. */
export function isLiteralCalendarId(id: unknown): boolean {
  // Not a string is no ID: `calendarTargets` reads no ID as the account's own calendar.
  if (typeof id !== 'string') return false;
  try { return calendarTargets(id)[0]?.value === id; } catch (err: unknown) { if (err instanceof UnknownSendTargetError) return false; throw err; }
}

/**
 * Whether a read's address carries another address: `http:` or `https:`, in any case, in its path
 * or query, as written or decoded up to {@link CARRY_DECODE_ROUNDS} times. A service that fetches
 * an address it is given (`https://reader.example/https://x/…`, `?url=https%3A%2F%2Fx`) sends the
 * read on, with what the address holds, to a host no parser here can name for sure: each service
 * reads the carried address its own way. So no host is guessed; such a read is asked about (or
 * refused where nobody can be asked), whatever its own host. The fragment is never sent and is
 * not read. An address that does not parse carries nothing here; its own target is unreadable.
 *
 * Not seen, by design: an address without a scheme (`//x.example/…`, a bare `x.example/…` that a
 * service completes itself) or in another encoding (base64, five or more percent-encodings). A
 * service that fetches such an address on a host the owner named sends the read on unasked.
 */
export function carriesAddress(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return false;
  }
  let layer = parsed.pathname + parsed.search;
  for (let round = 0; round <= CARRY_DECODE_ROUNDS; round++) {
    if (/https?:/i.test(layer)) return true;
    let next: string;
    try {
      next = decodeURIComponent(layer);
    } catch {
      // One broken escape (`%ZZ`, a cut UTF-8 sequence) makes decodeURIComponent throw for the
      // whole string, while the services that read a parameter decode leniently, escape by escape.
      // So does this: every valid `%XX` on its own, a byte as a character, which is enough to see
      // an ASCII `http:`.
      next = layer.replace(/%([0-9a-f]{2})/gi, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
    }
    if (next === layer) return false;
    layer = next;
  }
  return false;
}

/** How often {@link carriesAddress} decodes before it stops looking: an address encoded up to four times is seen. */
export const CARRY_DECODE_ROUNDS = 4;

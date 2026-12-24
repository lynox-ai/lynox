import { urlScanForms } from './url-scan-forms.js';

/**
 * Whether a read's address carries data: the shapes `http_request`'s GET check has flagged in a
 * query, applied to the path as well. Once the conversation holds outside content, a read's address
 * can carry what the chat holds to whoever sees the requests to its host, whichever host that is.
 * So a read whose path or query has one of these shapes is asked about whatever its host
 * (`Agent._checkSendOrigin`). The shapes are in the code.
 *
 * Named limit, by design: a heuristic against an unaimed model, not a boundary against a request crafted to pass it.
 */
export type AddressData = 'long' | 'encoded';

/** The length over which a path or a query counts as carrying data; the GET check's query bound. */
export const ADDRESS_PART_MAX_CHARS = 500;

/** The encoded-run shape the GET check reads a query for, as sent. */
export const BASE64_RUN = /[A-Za-z0-9+/=]{64,}/;

/** The encoded-run shape for a decoded form and a path (`slashEnds` for a path). */
export function hasBase64ShapedRun(text: string, opts?: { slashEnds?: boolean }): boolean {
  const runs = text.match(opts?.slashEnds === true ? /[A-Za-z0-9+=]{64,}/g : /[A-Za-z0-9+/=]{64,}/g) ?? [];
  return runs.some((run) => /[A-Z]/.test(run) && /[a-z]/.test(run) && /[0-9]/.test(run));
}

/**
 * The data shape a read's address carries, or `null`. `query: false` reads the path alone, for a
 * tool whose handler checks the query itself, for every GET and HEAD, with its own question
 * (`http_request`). The address is parsed as it is sent, untrimmed (`fetchedForm`). An address that
 * does not parse carries nothing here; its target is unreadable.
 */
export function addressCarriesData(url: string, opts: { query: boolean }): AddressData | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const parts = opts.query ? [parsed.pathname, parsed.search] : [parsed.pathname];
  if (parts.some((part) => part.length > ADDRESS_PART_MAX_CHARS)) return 'long';
  for (const part of parts) {
    const [asSent, ...decoded] = urlScanForms(part);
    const query = part === parsed.search && part !== '';
    // A query as sent is read as the GET check reads it.
    if (query ? BASE64_RUN.test(asSent!) : hasBase64ShapedRun(asSent!, { slashEnds: true })) return 'encoded';
    if (decoded.some((form) => hasBase64ShapedRun(form, { slashEnds: !query }))) return 'encoded';
  }
  return null;
}

/**
 * The data shape a read's headers carry, or `null`: each value read as the model wrote it, before any
 * `secret:` reference is resolved and before the handler attaches a connected API's credential, which
 * this never sees. The same shapes as for an address, over names and values alike: the model writes
 * both.
 */
export function headersCarryData(headers: Readonly<Record<string, unknown>>): AddressData | null {
  const parts = headerEntries(headers).flat();
  if (parts.reduce((sum, part) => sum + part.length, 0) > ADDRESS_PART_MAX_CHARS) return 'long';
  if (parts.some((part) => hasBase64ShapedRun(part))) return 'encoded';
  return null;
}

/** Every header as name and value, a value that is not text read as text: the check and the shown
 *  headers read the same entries. */
export function headerEntries(headers: Readonly<Record<string, unknown>>): [string, string][] {
  return Object.entries(headers).map(([name, value]) => [name, String(value)]);
}

/** How many characters of a long value the shown address keeps, before it says how long it is. */
const SHOWN_RUN_KEEP = 12;
/** A value at least this long is shortened in the shown address. */
const SHOWN_RUN_MIN = 33;
/** The most characters of path and query the shown address holds. */
const SHOWN_MAX_CHARS = 240;

/**
 * The address a read sends, as a question shows it to the owner: host, path and query, with every
 * credential the pattern pass knows masked (`mask`, `maskSecretPatterns` at the call site) and every
 * value of {@link SHOWN_RUN_MIN} or more characters cut to its first {@link SHOWN_RUN_KEEP} and its
 * length, in `lang`. The owner sees where the data sits and how much there is, and the question, which is
 * stored, holds no long value in full. Parsed as sent, untrimmed, so it shows what goes out. At most
 * {@link SHOWN_MAX_CHARS} characters of path and query are shown, never cutting a mark, and the
 * last mark then gives their length as sent. `null` for an address that does not parse.
 */
export function shownAddress(url: string, mask: (text: string) => string, lang: 'de' | 'en'): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  // The mark says what its number counts (U-840).
  const chars = (n: number): string => (lang === 'de' ? `…(${String(n)} Zeichen)` : `…(${String(n)} characters)`);
  const sent = parsed.pathname + parsed.search;
  // Odd indices are the long values, each shown as its start and its length.
  const pieces = mask(sent).split(new RegExp(`([^/?&=;,]{${SHOWN_RUN_MIN},})`));
  let shown = '';
  for (const [i, piece] of pieces.entries()) {
    const part = i % 2 === 1 ? `${piece.slice(0, SHOWN_RUN_KEEP)}${chars(piece.length)}` : piece;
    if (shown.length + part.length > SHOWN_MAX_CHARS) {
      // The cap: plain text up to it, a shortened value only whole; the mark counts the length as sent.
      if (i % 2 === 0) shown += part.slice(0, SHOWN_MAX_CHARS - shown.length);
      return `${parsed.host}${shown}${chars(sent.length)}`;
    }
    shown += part;
  }
  return `${parsed.host}${shown}`;
}

/**
 * The headers a read sends, as a question shows them to the owner: `Name: value` for each, joined by
 * `; `, with every credential the pattern pass knows masked (`mask`) and every long name or value cut
 * to its start and its length, as in {@link shownAddress}. A header the mask changed keeps its value
 * hidden and gives the length of the value as sent, so a masked value still shows how much goes out.
 * At most {@link SHOWN_MAX_CHARS} characters are shown, never cutting a mark, and the last mark then
 * gives the length as sent. `null` for no headers.
 */
export function shownHeaders(headers: Readonly<Record<string, unknown>>, mask: (text: string) => string, lang: 'de' | 'en'): string | null {
  const entries = headerEntries(headers);
  if (entries.length === 0) return null;
  const chars = (n: number): string => (lang === 'de' ? `…(${String(n)} Zeichen)` : `…(${String(n)} characters)`);
  const sent = entries.map(([name, value]) => `${name}: ${value}`).join('; ');
  // Plain text and whole units (a shortened run, or a masked value's length), in order.
  const units: { text: string; whole: boolean }[] = [];
  for (const [at, [name, value]] of entries.entries()) {
    if (at > 0) units.push({ text: '; ', whole: false });
    const entry = `${name}: ${value}`;
    const masked = mask(entry);
    for (const [i, piece] of masked.split(new RegExp(`([^\\s;:,=]{${SHOWN_RUN_MIN},})`)).entries()) {
      units.push(i % 2 === 1 ? { text: `${piece.slice(0, SHOWN_RUN_KEEP)}${chars(piece.length)}`, whole: true } : { text: piece, whole: false });
    }
    if (masked !== entry) units.push({ text: chars(value.length), whole: true });
  }
  let shown = '';
  for (const unit of units) {
    if (shown.length + unit.text.length > SHOWN_MAX_CHARS) {
      // The cap: plain text up to it, a whole unit only whole; the mark counts the length as sent.
      if (!unit.whole) shown += unit.text.slice(0, SHOWN_MAX_CHARS - shown.length);
      return `${shown}${chars(sent.length)}`;
    }
    shown += unit.text;
  }
  return shown;
}

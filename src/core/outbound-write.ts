/**
 * What an outbound write is, decided once for the two ways a write leaves the engine to an
 * API host: `http_request` and a bulk run's `send()`.
 *
 * - The EFFECTIVE method: the strongest of the request's method and the method-override
 *   forms a server may honour instead of it. An override only ever raises the method.
 * - The normalized path: the form a server may route on, so that a path the table below
 *   names cannot be reached through an encoding of it.
 * - The outbound-effect table: paths that send something to a third party or issue it
 *   bindingly. A write to one is never remembered and never covered by a grant: each one is
 *   asked on its own, like a DELETE.
 *
 * Pure, so the rules are asserted directly; the callers apply them.
 */
import { createHash } from 'node:crypto';
import { singleLine } from './prompt-value.js';
import { printCodePoint } from './hidden-chars.js';
import { approvalOrigin, normalizeApprovalHost } from './untrusted-epoch.js';

/**
 * The two methods this engine reads with; everything else may change something. The one
 * answer to "does this request only read?": every outbound gate calls it, and
 * `tests/read-method-one-source.test.ts` lists each remaining line that compares a method with GET or HEAD
 * with the other question it asks.
 *
 * An exact match, on purpose: no trim, no case fold. Each caller normalises the way its own
 * question needs (the effective method, the upper-cased input, or the raw one the exfiltration
 * check reads), and folding here would change what those callers decide. `null` and
 * `undefined` (an override that is not a method, no method at all) are not reads.
 */
export function isReadMethod(method: string | null | undefined): method is 'GET' | 'HEAD' {
  return method === 'GET' || method === 'HEAD';
}

/** DELETE over every other write over the two reads. */
function rank(method: string): number {
  if (isReadMethod(method)) return 0;
  return method === 'DELETE' ? 2 : 1;
}

/** Header names a server may read as the request's method, compared as `headerLetters` reads them. */
const OVERRIDE_HEADERS = new Set(['x-http-method-override', 'x-http-method', 'x-method-override']);

/**
 * A header name by its letters and digits alone, in lower case. A proxy or a CGI bridge in
 * front of the server may map other spellings of a name onto one (`Content.Type`, `Content Type`,
 * `ContentType`), so a name is read as the header its letters and digits spell, whatever stands
 * between them. A CGI-style server (PHP-FPM, and Symfony and Laravel behind it) maps `-` and `_`
 * alike to the same `HTTP_X_…` variable, so `X_HTTP_Method_Override` reaches it as the override header.
 */
function headerLetters(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** {@link OVERRIDE_HEADERS} as {@link headerLetters} reads them. */
const OVERRIDE_HEADER_LETTERS: ReadonlySet<string> = new Set([...OVERRIDE_HEADERS].map(headerLetters));

/** Whether a server may read a header of this name as the request's Content-Type, any spelling. */
export function readsAsContentType(raw: string): boolean {
  return headerLetters(raw) === 'contenttype';
}

/** Whether a server may read a header of this name as the request's Content-Encoding, any spelling. */
export function readsAsContentEncoding(raw: string): boolean {
  return headerLetters(raw) === 'contentencoding';
}

/** Whether a server may read a header of this name as a method override, any spelling. */
function readsAsOverride(raw: string): boolean {
  return OVERRIDE_HEADER_LETTERS.has(headerLetters(raw));
}

/**
 * The values of every header a server may read as the Content-Type ({@link readsAsContentType}), as sent.
 * One sent under another spelling (`Content_Type`) only adds readings: a server may take it or the
 * transport's own Content-Type, so where a reading would be left out for a type, it is left out
 * only when no such spelling is sent ({@link contentTypeAliased}).
 */
function contentTypeValues(headers: Readonly<Record<string, string>> | undefined): string[] {
  return Object.entries(headers ?? {}).filter(([name]) => readsAsContentType(name)).map(([, value]) => value);
}

/** Whether a header a server may read as the Content-Type is sent under another spelling than `content-type`. */
function contentTypeAliased(headers: Readonly<Record<string, string>> | undefined): boolean {
  return Object.keys(headers ?? {}).some((name) => readsAsContentType(name) && name.trim().toLowerCase() !== 'content-type');
}

/**
 * What an override may say: a method name from the registered set (RFC 9110 and the WebDAV
 * family). A shape check is not enough — `my-secret-value` is a valid token — and a value
 * that passes is shown in the question and the refusals. Anything else is refused, never shown.
 * Which of them only read is answered by `isReadMethod` above, never by this set.
 */
const KNOWN_METHODS = new Set([
  'GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'TRACE', 'CONNECT',
  'PROPFIND', 'PROPPATCH', 'MKCOL', 'COPY', 'MOVE', 'LOCK', 'UNLOCK', 'SEARCH', 'REPORT',
  'MERGE', 'MKACTIVITY', 'CHECKOUT', 'PURGE', 'LINK', 'UNLINK', 'NOTIFY', 'SUBSCRIBE', 'UNSUBSCRIBE', 'M-SEARCH',
]);

/** A value no override may hold: a `_method` field in a JSON body that is not a string. */
const NOT_A_METHOD = '\0';

/**
 * Whether a form or query name (after its `%XX` escapes) may reach some server as a
 * method override. Parsers disagree, so this reads the name every way a common one does and
 * counts it when any reading names the override. That reads more names than any one parser,
 * never fewer:
 * - it ends at a NUL (PHP `parse_str`, measured on PHP 8.3);
 * - leading brackets and whitespace are dropped (Rack 2's nested-query parser, Express's `qs`
 *   for `[_method]`; PHP drops leading spaces);
 * - it ends at the first bracket (`_method[]`, `_method[0]`, `_method[x]y` in PHP and `qs`;
 *   `_method]` in Rack 2; `_method[` on purpose, though no parser named here reads it so), so
 *   a name whose brackets follow another one, such as `data[_method]`, stays that other field;
 * - `.` and whitespace read as `_` (PHP: `.method` reaches Laravel as `_method`); a name that
 *   starts with a dot is read once more with its leading dots dropped and cut at the next dot
 *   (`qs` with `allowDots` reads `._method` and `._method.` as `_method`);
 * - the case is dropped, and the override header names count as field names too (ASP.NET MVC
 *   reads `X-HTTP-Method-Override` from the form and the query).
 */
function isOverrideFieldName(key: string): boolean {
  const name = key.split('\0', 1)[0]!.replace(/^[\s[\]]+/, '');
  const base = name.split(/[[\]]/, 1)[0]!;
  const dotted = base.startsWith('.') ? [base.replace(/^\.+/, '').split('.', 1)[0]!] : [];
  return [base, ...dotted].some((reading) => {
    const read = reading.replace(/[.\s]/g, '_').toLowerCase();
    return read === '_method' || OVERRIDE_HEADERS.has(read);
  });
}

/**
 * Whether a body that does not parse as JSON holds `_method` as a key: `"_method":`, once its
 * `\uXXXX` escapes are read. A value or a longer name that only contains the word is not one.
 */
function namesMethodKey(body: string): boolean {
  return methodKeysWritten(body) > 0;
}

/**
 * How many times the text writes a `_method` key in any case, `"_method"` followed by a colon
 * after optional whitespace, once its `\uXXXX` escapes are read.
 */
function methodKeysWritten(body: string): number {
  const unescaped = body.replace(/\\u([0-9a-f]{4})/gi, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return unescaped.match(/"_method"\s*:/gi)?.length ?? 0;
}

/** How many keys named `_method` (any case) the parsed value holds, at any depth. */
function methodKeysParsed(value: unknown): number {
  if (value === null || typeof value !== 'object') return 0;
  let count = 0;
  for (const [name, inner] of Object.entries(value)) {
    if (name.toLowerCase() === '_method') count++;
    count += methodKeysParsed(inner);
  }
  return count;
}

/**
 * Whether the request names a `Content-Encoding` other than `identity`. A server that inflates
 * the body reads a field this module, which reads the body as written, cannot see.
 */
function encodedBody(headers: Record<string, string>): boolean {
  return Object.entries(headers)
    .filter(([name]) => readsAsContentEncoding(name))
    .some(([, value]) => value.split(',').some((coding) => !['', 'identity'].includes(coding.trim().toLowerCase())));
}

/**
 * Charsets a server decodes the body's UTF-8 bytes in without turning any of them into ASCII the
 * gate did not read: UTF-8 itself, and single-byte supersets of ASCII whose bytes above 0x7F all
 * decode to characters above 0x7F. Not `ascii`: a decoder may drop the high bit.
 */
const ASCII_READING_CHARSETS = new Set(['utf-8', 'utf8', 'iso-8859-1', 'latin1', 'windows-1252']);

/**
 * Whether the Content-Type names a charset this module cannot read the body in. The body goes out
 * as UTF-8; a server that decodes it as UTF-16 (or UTF-32, UTF-7) reads other characters,
 * a `_method` field among them, than the ones written.
 */
function foreignCharset(contentType: string): boolean {
  // Every `charset` parameter counts, wherever it stands: one parser takes the last, another
  // finds the first by searching for the word, and the RFC 2231 forms (`charset*=`, `charset*0=`)
  // are ones too.
  for (const match of contentType.matchAll(/charset\s*(?:\*\d+)?\*?\s*=\s*("?)([^";,\s]*)\1/g)) {
    if (!ASCII_READING_CHARSETS.has(match[2]!)) return true;
  }
  return false;
}

/**
 * The two forms a line of a part's header block may have to be read here, each spelled one way:
 * `Content-Disposition: form-data; name="<name>"`, with an optional `; filename="<file>"`, or
 * `Content-Type: <type>/<subtype>`. One space after the colon and after each `;`, nothing else.
 * A name is letters, digits, `_` and brackets, the characters WooCommerce's and WordPress's field
 * names are made of (`meta_data[0][key]`); a file name holds no `;`, `=`, `:`, quote, backslash
 * or control character. So a reader that cuts the line, or takes the last `name=` in it, reads
 * the same name. Anything else is not read ({@link multipartParts}).
 */
const STRICT_PART_DISPOSITION = /^content-disposition: form-data; name="([a-z0-9_[\]]{1,128})"(?:; filename="[^;=:"\\\x00-\x1f\x7f]{0,255}")?$/i;
const STRICT_PART_TYPE = /^content-type: [a-z0-9!#$&^_.+-]{1,64}\/[a-z0-9!#$&^_.+-]{1,64}$/i;
/**
 * The longest header line read: far below the 5 KB a PHP server reads a line in. The two strict
 * forms already keep a line under about 440 characters, so this is a second wall that a line
 * they accept never reaches.
 */
const PART_HEADER_LINE_MAX = 1024;

/**
 * Whether a Content-Type declares a multipart body, of any subtype (`multipart/form-data`,
 * `multipart/mixed`, …), in any case and with any space before the slash. A server parses such a
 * body by its boundary whether or not a part names itself with a Content-Disposition.
 */
function declaresMultipart(contentType: string): boolean {
  return /multipart\s*\//i.test(contentType);
}
/** A first line `--<boundary>`, the boundary in RFC 2046's characters. */
const FIRST_BOUNDARY = /^--([0-9a-z'()+_,./:=?-]{1,70})\r\n/i;
const PART_DISPOSITION_WORD = /content-disposition/i;

/**
 * The part names of a multipart body. One rule, and no list of the forms servers accept: a body
 * declared as multipart (`declared` holds its Content-Types, {@link declaresMultipart}), or one with
 * no Content-Type that mentions a Content-Disposition, is read only when it is a multipart body in
 * one strict shape, and then every Content-Disposition in it, wherever it stands, is a line of a part's
 * header block that was read. Otherwise it is `unread`, and the caller counts every field (or the
 * strongest method) as set. The strict shape:
 * - the body opens with `--<boundary>` and CRLF, and each part ends at CRLF `--<boundary>`; the
 *   last delimiter is followed by `--`;
 * - each header block ends at the first empty line, its lines are split at CRLF only, none is
 *   longer than {@link PART_HEADER_LINE_MAX}, and each is exactly {@link STRICT_PART_DISPOSITION}
 *   or {@link STRICT_PART_TYPE}: any other line makes the body unread;
 * - each part has exactly one Content-Disposition line: a part without one is named by some
 *   servers from another header (Rack: its Content-ID), so it makes the body unread too.
 * The boundary is the body's own first line; under a Content-Type each boundary it names must be
 * that line's, so a server cuts the body where this reads it.
 */
function multipartParts(body: string, declared: readonly string[] | null): { names: string[]; unread: boolean } {
  const unread = { names: [], unread: true };
  if (body === '' || (declared === null && !PART_DISPOSITION_WORD.test(body))) return { names: [], unread: false };
  const boundary = FIRST_BOUNDARY.exec(body)?.[1];
  if (boundary === undefined) return unread;
  // A server cuts the body at the boundary its Content-Type names. Every boundary parameter of
  // every Content-Type, read loosely, is the first line's, or the body is not read here.
  if (declared !== null) {
    const named = declared.flatMap((type) => [...type.matchAll(/boundary\s*(?:\*\d*)?\*?\s*=\s*"?([^";,\s]*)/gi)].map((m) => m[1]));
    if (named.length === 0 || named.some((b) => b !== boundary)) return unread;
  }
  const delimiter = `\r\n--${boundary}`;
  const names: string[] = [];
  const readAt = new Set<number>();
  // Each segment follows a delimiter: a part opens with CRLF, the closing delimiter with `--`.
  const segments = `\r\n${body}`.split(delimiter).slice(1);
  let offset = 0;
  let closed = false;
  for (const segment of segments) {
    const start = offset;
    offset += delimiter.length + segment.length;
    if (closed) continue;
    if (segment.startsWith('--')) { closed = true; continue; }
    if (!segment.startsWith('\r\n')) return unread;
    const end = segment.indexOf('\r\n\r\n');
    if (end === -1) return unread;
    // Where the block's first line stands in `body`: the CRLF put in front of it shifts each
    // segment by two, and the segment's own CRLF by two back.
    let lineAt = start + delimiter.length;
    let dispositions = 0;
    for (const line of segment.slice(2, end).split('\r\n')) {
      if (line.length > PART_HEADER_LINE_MAX) return unread;
      const disposition = STRICT_PART_DISPOSITION.exec(line);
      if (disposition !== null) {
        dispositions++;
        readAt.add(lineAt);
        names.push(disposition[1]!);
      } else if (!STRICT_PART_TYPE.test(line)) {
        return unread;
      }
      lineAt += line.length + 2;
    }
    // A part a server names some other way (a Content-ID, its type), or names twice.
    if (dispositions !== 1) return unread;
  }
  if (!closed) return unread;
  for (const m of body.matchAll(new RegExp(PART_DISPOSITION_WORD.source, 'gi'))) if (!readAt.has(m.index)) return unread;
  return { names, unread: false };
}

/**
 * The longest URL a request may have, in bytes, checked on the URL as given before the handler
 * parses or reads it: the gates parse and read a URL on every call site, at a cost in its length
 * (measured at the handler). The tool's guard hooks parse it earlier, in time linear in its length. A query the question shows whole ({@link SHOWN_BODY_MAX_BYTES}) still fits,
 * with 16 KiB for the rest of the URL; no server takes a URL near this length.
 */
export const URL_MAX_BYTES = 80 * 1024;

/**
 * The most of a write's body the gate reads for a method override, in bytes sent. Every reading
 * (JSON, form, multipart, escapes) costs time in the size of the body, and the gate reads a body
 * about ten times per call: measured at the handler, a body of 1 MB built to be slow to read held
 * the event loop for about 0.85 s, one of 256 KB for about 0.15 s. A body over
 * it counts as unreadable (`bodyOverrides`): it is gated as a DELETE, so it is asked, or refused
 * where no one can be asked. It never counts as a read. Four times what a question shows whole
 * (`SHOWN_BODY_MAX_BYTES`): a write the owner's contract grants may still send a larger body.
 */
export const GATE_READ_MAX_BYTES = 256 * 1024;

/**
 * The `_method` fields of a request body, as a server that parses the body may read them
 * (Rack's MethodOverride and Laravel read the form or the JSON body; Express's method-override
 * reads whatever its body parser produced). Only top-level fields are read as overrides: a field
 * of that name inside a nested object, or a form key such as `data[_method]`, is ordinary data.
 *
 * Servers do not agree on which parser a Content-Type selects, so the body is read both as JSON
 * and as a form. A value from a parser the Content-Type names is `declared`, and one that is not
 * a method is refused like any other override; a value only the other parser finds counts when
 * it is a method. The form reading is left out only for a body declared as JSON alone that parses
 * as JSON: no server reads that as a form. `unreadable` is set when a server may read an
 * override this module cannot: a body that looks like JSON (by its type or its first character),
 * does not parse and holds a `"_method":` key; JSON that names the same `_method` key twice (in
 * any case, at any depth); any body under a multipart type ({@link multipartMayOverride}); or a body
 * sent with a `Content-Encoding` other than `identity`, or in a charset outside a fixed list of
 * UTF-8 and single-byte ASCII supersets; and a body larger than {@link GATE_READ_MAX_BYTES}, which
 * is not read at all.
 * The caller gates such a request as the strongest method.
 */
type BodyOverrideReading = { declared: string[]; other: string[]; unreadable: boolean };

/**
 * The last readings of `bodyOverrides`, by a SHA-256 of the body and the headers: the gate reads
 * one call's body about ten times, and a form full of escapes costs `URLSearchParams` about
 * 0.1 s per 256 KB. Keyed by digest, so no body (which may carry a secret) is
 * kept. Callers only read the arrays.
 */
const BODY_READING_CACHE: Array<{ key: string; reading: BodyOverrideReading }> = [];
const BODY_READING_CACHE_SIZE = 8;

function bodyOverrides(body: string, headers: Record<string, string>): BodyOverrideReading {
  // Not read past the bound: the readings below cost time in the size of the body, on every call
  // site of the gate. A body over it counts as unreadable and is asked as the strongest method.
  if (body.length > GATE_READ_MAX_BYTES || sentBytes(body) > GATE_READ_MAX_BYTES) return { declared: [], other: [], unreadable: true };
  const key = createHash('sha256').update(JSON.stringify(Object.entries(headers))).update('\0').update(body).digest('base64');
  const cached = BODY_READING_CACHE.find((entry) => entry.key === key)?.reading;
  const reading = cached ?? bodyOverridesRead(body, headers);
  if (cached === undefined) {
    BODY_READING_CACHE.unshift({ key, reading });
    BODY_READING_CACHE.length = Math.min(BODY_READING_CACHE.length, BODY_READING_CACHE_SIZE);
  }
  return reading;
}

/**
 * Whether a body under a multipart type may carry a method override: always, unless it is empty.
 * Servers name a multipart part by rules of their own (PHP, Rack, others each differently), and the
 * gate does not rebuild any of them to find a `_method` part. So every such body counts as one a
 * server may read an override from, and the write is gated as the strongest method. A multipart
 * write under a POST grant is therefore asked, or refused where no one can be asked. The tool
 * sends a body as text, so this touches no file upload. The part names are still read for the
 * fields a write changes ({@link multipartParts}).
 */
function multipartMayOverride(body: string, contentType: string): boolean {
  return body !== '' && declaresMultipart(contentType);
}

function bodyOverridesRead(body: string, headers: Record<string, string>): BodyOverrideReading {
  const types = contentTypeValues(headers);
  const contentType = types.join(', ').toLowerCase();
  let json: string[] | null;
  // A key JSON names twice: `JSON.parse` keeps the last one, and a parser that keeps the first
  // one reads another method. The parsed value holds fewer `_method` keys than the text writes.
  let duplicateKey = false;
  try {
    const parsed: unknown = JSON.parse(body);
    duplicateKey = methodKeysWritten(body) > methodKeysParsed(parsed);
    json = parsed === null || typeof parsed !== 'object'
      ? []
      : Object.entries(parsed)
        .filter(([name]) => name.toLowerCase() === '_method')
        .map(([, value]) => (typeof value === 'string' ? value : NOT_A_METHOD));
  } catch {
    json = null;
  }
  const jsonDeclared = contentType.includes('json');
  const formDeclared = contentType.includes('application/x-www-form-urlencoded');
  // Declared as JSON leaves the form reading out; a Content-Type under another spelling does not.
  const form = jsonDeclared && !contentTypeAliased(headers) && !formDeclared && json !== null
    ? []
    : [...new URLSearchParams(body)].filter(([name]) => isOverrideFieldName(name)).map(([, value]) => value);
  const looksJson = jsonDeclared || /^\s*[[{"]/.test(body);
  return {
    declared: [...(jsonDeclared ? json ?? [] : []), ...(formDeclared ? form : [])],
    other: [...(jsonDeclared ? [] : json ?? []), ...(formDeclared ? [] : form)],
    // A multipart type may follow a form type (`application/x-www-form-urlencoded, multipart/…`),
    // and a server that takes the first one reads the form: the multipart check is added to the
    // two readings, not put in their place.
    unreadable: (looksJson && json === null && namesMethodKey(body)) || duplicateKey ||
      multipartMayOverride(body, contentType) ||
      (body !== '' && (encodedBody(headers) || foreignCharset(contentType))),
  };
}

/**
 * The method a write is gated as. Every override form the request carries is read — the
 * three header names, a `_method` query parameter and a top-level `_method` field of the body —
 * and the strongest one wins over the method when it is at least as strong: POST with an
 * override DELETE is a DELETE, POST with an override PATCH is asked as a PATCH, and POST with an
 * override GET stays a POST. A server that ignores the override loses nothing by this; one that
 * honours it is gated on what it does. A body whose override a server may read but this module
 * cannot is gated as a DELETE (see `bodyOverrides`).
 *
 * `null` when an override carries something that is not a method token: the value would
 * otherwise reach the question, the refusals and the approval key verbatim (any words, or a
 * resolved secret in upper case, which no exact-match mask finds). The caller refuses the
 * request without naming the value.
 */
export function effectiveWriteMethod(method: string, headers: Record<string, string>, url: string, body?: BodyReadings): string | null {
  return strongestNamed(method, headers, url, body, 'DELETE');
}

/**
 * `effectiveWriteMethod` as the question and the refusals show it: the strongest write the request
 * names, without the strongest method an unread body is gated as (`bodyOverrideUnread`). For
 * display only; every check reads `effectiveWriteMethod`.
 */
export function writeMethodShown(method: string, headers: Record<string, string>, url: string, body?: BodyReadings): string | null {
  return strongestNamed(method, headers, url, body, null);
}

function strongestNamed(method: string, headers: Record<string, string>, url: string, body: BodyReadings | undefined, unreadAs: string | null): string | null {
  let effective = method.trim().toUpperCase();
  // The schema offers six methods, but nothing below may rely on the model having kept to it.
  if (!KNOWN_METHODS.has(effective)) return null;
  for (const raw of overrideCandidates(method, headers, url, body, unreadAs)) {
    const m = raw.trim().toUpperCase();
    if (m === '') continue;
    if (!KNOWN_METHODS.has(m)) return null;
    if (rank(m) > 0 && rank(m) >= rank(effective)) effective = m;
  }
  return effective;
}

/**
 * The body as the gate reads it: one string, or several readings of it. When the sender rewrites
 * the body after the gate (a repair of malformed JSON), the body as given and the body as sent
 * are both passed, and each override either names counts.
 */
export type BodyReadings = string | readonly string[];

/**
 * Every override value the request carries, raw: the three header names, then each query
 * parameter a server may read as an override (`isOverrideFieldName`), then each body reading's
 * (see `bodyOverrides`) unless the sent method is one that sends no body.
 */
function overrideCandidates(method: string, headers: Record<string, string>, url: string, body?: BodyReadings, unreadAs: string | null = 'DELETE'): string[] {
  const candidates: string[] = [];
  for (const [name, value] of Object.entries(headers)) {
    if (readsAsOverride(name)) candidates.push(value);
  }
  // Every query a receiving server may read (`urlQueryStrings`: a `%3F` in the path that a proxy
  // decodes included), each split every way a server may split it (`queryReadings`): one that
  // also splits on `;` reads `?x=1;_method=DELETE` as an override, where `searchParams` sees a
  // single field `x`. An unparsable URL gives none, and is refused before it is sent.
  for (const search of urlQueryStrings(url)) {
    // A path too costly to read for queries may still hold an override: pass the marker on as a
    // candidate, which is no method, so the request is refused rather than gated as sent.
    if (search === UNREAD_QUERY) {
      candidates.push(search);
      continue;
    }
    for (const params of queryReadings(search)) {
      for (const [name, value] of params) {
        if (isOverrideFieldName(name)) candidates.push(value);
      }
    }
  }
  // A GET or HEAD sends no body, so nothing in one can override it.
  if (body !== undefined && !isReadMethod(method.trim().toUpperCase())) {
    for (const reading of typeof body === 'string' ? [body] : body) {
      const fromBody = bodyOverrides(reading, headers);
      candidates.push(...fromBody.declared);
      candidates.push(...fromBody.other.filter((value) => KNOWN_METHODS.has(value.trim().toUpperCase())));
      if (fromBody.unreadable && unreadAs !== null) candidates.push(unreadAs);
    }
  }
  return candidates;
}

/**
 * Every write a server may run this request as, sorted: the method that is sent and each
 * override, whichever one a server reads. `effectiveWriteMethod` picks the strongest, and among
 * writes of the same rank (POST, PUT, PATCH) that is only the last one named — a server that
 * ignores the overrides runs the sent method, one that reads another header than the last runs
 * that. A check that holds for the gated method alone holds for one of these, not for the
 * request. Call it after `effectiveWriteMethod` has accepted the request: values that are not
 * a method are not repeated here.
 */
export function writeMethodsNamed(method: string, headers: Record<string, string>, url: string, body?: BodyReadings): string[] {
  const named = new Set<string>();
  for (const raw of [method, ...overrideCandidates(method, headers, url, body)]) {
    const m = raw.trim().toUpperCase();
    if (KNOWN_METHODS.has(m) && rank(m) > 0) named.add(m);
  }
  return [...named].sort();
}

/**
 * Whether the request is gated as the strongest method because its body may carry a method
 * override this module cannot read (`bodyOverrides`), not because it names one. The question and
 * the refusals then say that the method could not be read, never that the request deletes.
 */
export function bodyOverrideUnread(method: string, headers: Record<string, string>, url: string, body?: BodyReadings): boolean {
  return overrideCandidates(method, headers, url, body, UNREAD_BODY).includes(UNREAD_BODY);
}

/** The marker `bodyOverrideUnread` looks for: no method, and no value a request can carry. */
const UNREAD_BODY = '\0unread-body';

/**
 * `writeMethodsNamed` as the question and the refusals show it: the writes the request names,
 * without the strongest method an unread body is gated as (`bodyOverrideUnread`). For display
 * only; every check reads `writeMethodsNamed`.
 */
export function writeMethodsShown(method: string, headers: Record<string, string>, url: string, body?: BodyReadings): string[] {
  const named = new Set<string>();
  for (const raw of [method, ...overrideCandidates(method, headers, url, body, null)]) {
    const m = raw.trim().toUpperCase();
    if (KNOWN_METHODS.has(m) && rank(m) > 0) named.add(m);
  }
  return [...named].sort();
}

/**
 * Everything the write gates read off a request's headers, as they read it: the method it is
 * gated as, every write it names, and a header that re-targets it. A sender that adds headers
 * after the gates ran (the engine attaching a profile's credential) compares this before and
 * after, and refuses on any difference. The slot-name denylist (`isRequestShapingHeaderName`)
 * keeps such a slot from being attached, and today it refuses every name this reading reacts
 * to; the comparison is what still holds when the two drift apart. A gate that starts to read a
 * header through another function belongs in here too.
 */
export function gateReading(method: string, headers: Record<string, string>, url: string, body?: BodyReadings): string {
  return JSON.stringify([
    effectiveWriteMethod(method, headers, url, body),
    writeMethodsNamed(method, headers, url, body),
    retargetingHeader(headers) ?? null,
  ]);
}

/** Headers a server or a proxy in front of it may route on instead of the URL, by name. */
const RETARGETING_HEADERS = new Set(['host', 'x-host', 'x-http-host-override', 'forwarded']);

/**
 * …and by family: a proxy fills the `X-Forwarded-*` set (host, server, prefix, proto, port)
 * and a front end reads `X-Original-*` / `X-Rewrite-*` to route on, so a new member of a
 * family is caught without being named here, the bare family word included. `X-Forwarded-For` names the client, not the
 * target. Not a `*-host` suffix: that would catch `X-RapidAPI-Host`, which does route, but
 * only among the APIs behind the one gateway host the write is approved for, and RapidAPI
 * asks for it on its calls. Left out on purpose, as an accepted exception.
 *
 * Names, families and the client header are all compared by their letters and digits
 * (`headerLetters`), so a spelling a proxy maps onto a routing header (`X.Forwarded.Host`,
 * `XForwardedHost`) is one. A family is a prefix of those letters, so a name whose letters
 * only start the same way (`X-Origin-Allowed`) counts as well: a sender may not tell which
 * names a server in front maps together, and a write is refused rather than routed past
 * the address the owner approved.
 */
const RETARGETING_FAMILIES = ['x-forwarded', 'x-original', 'x-rewrite'];

/** {@link RETARGETING_HEADERS}, {@link RETARGETING_FAMILIES} and the client header as {@link headerLetters} reads them. */
const RETARGETING_HEADER_LETTERS: ReadonlySet<string> = new Set([...RETARGETING_HEADERS].map(headerLetters));
const RETARGETING_FAMILY_LETTERS: readonly string[] = RETARGETING_FAMILIES.map(headerLetters);
const CLIENT_ADDRESS_LETTERS = headerLetters('x-forwarded-for');

/**
 * The re-targeting headers a front end may read a PATH from: the whole `X-Original-*`,
 * `X-Rewrite-*` and `X-Forwarded-*` families ({@link RETARGETING_FAMILIES}), each as its letters
 * start, but for the `X-Forwarded-*` members that name only a host, a scheme, a port or the client
 * ({@link HOST_ONLY_FORWARDED_LETTERS}). On a read they can move it onto another route than the
 * one its URL names, a plugin's door among them. A header that names only a host (`Host`,
 * `X-Forwarded-Host`, `Forwarded`) leaves the path the gate read ({@link doorReadReasons}).
 */
const HOST_ONLY_FORWARDED_LETTERS: ReadonlySet<string> = new Set(
  ['host', 'proto', 'port', 'for', 'server', 'ssl', 'scheme'].map((member) => headerLetters(`x-forwarded-${member}`)),
);

/** The first header that can re-target a read onto another path, by name. */
export function pathRetargetingHeader(headers: Readonly<Record<string, string>>): string | undefined {
  return Object.keys(headers).find((raw) => {
    const name = headerLetters(raw);
    return RETARGETING_FAMILY_LETTERS.some((family) => name.startsWith(family)) && !HOST_ONLY_FORWARDED_LETTERS.has(name);
  });
}

export function isRetargetingHeaderName(raw: string): boolean {
  const name = headerLetters(raw);
  if (RETARGETING_HEADER_LETTERS.has(name)) return true;
  return name !== CLIENT_ADDRESS_LETTERS && RETARGETING_FAMILY_LETTERS.some((family) => name.startsWith(family));
}

/**
 * Whether a header name changes how a server reads the request rather than who sent it: a
 * method override, a header that re-targets it, or the `Content-Type` and `Content-Encoding`
 * that decide how its body is read. The gate reads all three before the engine attaches a profile's credential, so a
 * credential slot of one of these names would change the request after it was checked.
 */
export function isRequestShapingHeaderName(raw: string): boolean {
  return readsAsOverride(raw) || isRetargetingHeaderName(raw) || readsAsContentType(raw) || readsAsContentEncoding(raw);
}

/** The first header the request sets that re-targets it away from its URL, by its name. */
export function retargetingHeader(headers: Record<string, string>): string | undefined {
  return Object.keys(headers).find(isRetargetingHeaderName);
}

/**
 * The path as a server may route it: percent-decoded exactly once, split at `/` and at `\`,
 * each segment cut at its first `;` (matrix parameters), lower-case, empty segments dropped
 * (`//`), no trailing slash. `.` and `..` are resolved for a caller that passes a raw path;
 * the WHATWG parser behind `URL.pathname` has already resolved the literal and the `%2e`
 * forms, so one left after the decoding came from an encoded slash.
 *
 * `ambiguous` is set when what the path routes to is not known here, and a caller treats it
 * as a hit: the decoding fails, a `%` is left after it (a double encoding such as `%2573`),
 * a dot segment is left after it, or it holds a control character, a space or a non-ASCII
 * character (a router may strip the first two, and an upper-casing one reads `ſend` as SEND).
 */
export function normalizeWritePath(pathname: string): { path: string; ambiguous: boolean } {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return { path: pathname.toLowerCase(), ambiguous: true };
  }
  let ambiguous = decoded.includes('%') || /[^\x21-\x7e]/u.test(decoded);
  const out: string[] = [];
  for (const raw of decoded.split(/[/\\]/)) {
    const segment = raw.split(';')[0]!.toLowerCase();
    if (segment === '' || segment === '.') { if (segment === '.') ambiguous = true; continue; }
    if (segment === '..') { ambiguous = true; out.pop(); continue; }
    out.push(segment);
  }
  return { path: `/${out.join('/')}`, ambiguous };
}

/**
 * Whether a URL is a GraphQL endpoint, read from the URL alone: a path segment `graphql`
 * (`GRAPHQL_SEGMENT`, as `normalizeWritePath` routes it), or a host label that starts with
 * `graphql`. A path whose routing is not known here (`ambiguous`, a decoding error included)
 * counts when any way of decoding it names `graphql`, and a URL that does not parse counts.
 *
 * Only the URL, so that every caller can ask it, those that never see a body included. A
 * GraphQL API on another path (`/api`, `/v2`) is not recognised and is handled as any POST is.
 */
/**
 * A path segment a server routes to its GraphQL endpoint: `graphql`, with format suffixes a
 * router strips or matches on (`graphql.json`, Rails' `(.:format)`, `graphql.tar.gz`, Spring's
 * `graphql..json`), and with trailing dots, which IIS drops. Read from the decoded, lower-cased
 * segment.
 */
const GRAPHQL_SEGMENT = /^graphql(?:\.[a-z0-9]*)*$/i;

export function isGraphqlEndpoint(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return true;
  }
  if (parsed.hostname.toLowerCase().split('.').some((label) => label.startsWith('graphql'))) return true;
  // A URL too costly to read every way (`READING_BUDGET_CHARS`) counts, like one that does not parse.
  // That is the stricter answer where GraphQL means "check the body for a mutation", not where it
  // lets a POST without one count as a read (containment, bulk-external): there it is no wider than
  // a literal /graphql segment, which whoever writes the path could set for a few bytes anyway.
  return withinReadingBudget(() => isGraphqlPathOrQuery(url, parsed), () => true);
}

function isGraphqlPathOrQuery(url: string, parsed: URL): boolean {
  // WPGraphQL answers on any path that carries the query key `graphql` (`/?graphql`,
  // `/index.php?graphql`), with or without a value; PHP reads `graphql[]` and ` graphql` (leading
  // spaces dropped) as the same key.
  if (urlQueryStrings(url).some((search) => queryReadings(search).some((params) => [...params.keys()].some((key) => queryKeyName(key) === 'graphql')))) return true;
  const { path, ambiguous } = normalizeWritePath(parsed.pathname);
  // A path whose routing is not known here (a double encoding, an escape that does not decode,
  // a character a router may strip) is read every way a server may decode it, and any reading
  // that names `graphql` anywhere counts. Not every such path: an encoded space is a REST path.
  if (ambiguous) return [parsed.pathname, ...serverReadings(parsed.pathname)].some((reading) => reading.toLowerCase().includes('graphql'));
  // A decoded `?` or `#` in a segment (`/graphql%3Fquery=…`) is where a proxy that splits the
  // URL again ends the path, so the segment is read up to it as well.
  return path.split('/').some((segment) => GRAPHQL_SEGMENT.test(segment) || GRAPHQL_SEGMENT.test(segment.split(/[?#]/)[0]!));
}

/**
 * The query strings a server may read from a URL: its own, and the rest after each `?` that a
 * reading of the path decodes (`/graphql%3Fquery=…`), which a proxy that splits the URL again
 * hands on as a query string. Each without its `?`; a URL that does not parse gives none. The
 * readings are taken only for a path with an escape in it: a `?` decodes only from one, and the
 * escapes that assemble one (`%%33F`, `%3%46`) cannot be listed.
 */
export function urlQueryStrings(url: string): string[] {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return [];
  }
  const out = [parsed.search.slice(1)];
  if (!parsed.pathname.includes('%')) return out;
  // A path too costly to read every way (`READING_BUDGET_CHARS`) may decode a `?`: it counts as
  // carrying a query string of its own.
  return withinReadingBudget(() => {
    for (const reading of serverReadings(parsed.pathname)) {
      for (let at = reading.indexOf('?'); at !== -1; at = reading.indexOf('?', at + 1)) out.push(reading.slice(at + 1).split('#')[0]!);
    }
    return out;
  }, () => [...out, UNREAD_QUERY]);
}

/** The query string `urlQueryStrings` names for a path it could not read every way. */
const UNREAD_QUERY = '(unread)';

/**
 * Why `effectiveWriteMethod` gave `null` for a request sent with a known method, when the reason
 * is the path: too costly to read every way, it may hide an override that cannot be ruled out.
 * The caller names this reason on its own; a method that is not a method keeps the other text.
 */
export function overrideUnreadInPath(method: string, url: string): boolean {
  return KNOWN_METHODS.has(method.trim().toUpperCase()) && urlQueryStrings(url).includes(UNREAD_QUERY);
}

/** An operation that writes: `mutation` or `subscription` as a GraphQL name anywhere in the document. */
const GRAPHQL_WRITE_OPERATION = /\b(?:mutation|subscription)\b/i;

const GRAPHQL_BODY_KEYS = new Set(['query', 'operationName', 'variables', 'extensions']);

const GRAPHQL_CONTENT_TYPE = /^\s*application\/json\s*(?:;\s*charset\s*=\s*(?:"utf-8"|utf-8)\s*)?$/i;

/**
 * Whether any object in a JSON text names one key twice, keys compared as decoded (`"query"` and
 * `"qu\u0065ry"` are the same key). `JSON.parse` keeps the last of them; a server's parser may
 * keep the first, and then it runs a document the gate never read. The text must already parse.
 * A loop, not a recursion: nesting depth costs no stack.
 */
function jsonRepeatsAKey(text: string): boolean {
  const frames: { keys: Set<string> | null; expectKey: boolean }[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      const top = frames[frames.length - 1];
      if (top?.keys && top.expectKey) {
        const key = JSON.parse(text.slice(i, j + 1)) as string;
        if (top.keys.has(key)) return true;
        top.keys.add(key);
        top.expectKey = false;
      }
      i = j + 1;
      continue;
    }
    if (c === '{') frames.push({ keys: new Set(), expectKey: true });
    else if (c === '[') frames.push({ keys: null, expectKey: false });
    else if (c === '}' || c === ']') frames.pop();
    else if (c === ',') { const top = frames[frames.length - 1]; if (top?.keys) top.expectKey = true; }
    i++;
  }
  return false;
}

/**
 * A write to a GraphQL endpoint, read as the server will run it — or refused when that cannot be
 * told from the request. Refused: a media type other than `application/json` (a missing one and
 * two headers that differ only in case included), a body that is not exactly one JSON object, a
 * key named twice in any object, a top-level key other than `query`, `operationName`,
 * `variables` and `extensions`, an `extensions.persistedQuery` (the server may run a stored
 * document instead of `query`), and a `query` that is not a string. Anything that throws while
 * reading is a refusal too.
 *
 * `mutates` is the word `mutation` or `subscription` anywhere in `query`, as a GraphQL name.
 * Searched in the whole document, not in its first operation: `query A{…} mutation B{…}` with
 * `operationName: "B"` runs B. A false hit (the word in a string or a field name) only means the
 * write is asked again.
 */
/**
 * Whether a body is one JSON object that cannot be a GraphQL request: none of the keys a GraphQL
 * request sends (`query`, `operationName`, `variables`, `extensions`) and no key a persisted
 * query names its document by (`id`, `documentId`, `doc_id`, `queryId`). A write to a file whose name reads as a GraphQL path sends such a body; it is
 * refused all the same, with a note of its own.
 */
export function jsonObjectNotGraphql(body: unknown): boolean {
  if (typeof body !== 'string') return false;
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
    // Keys compared without case: some servers bind the body to their fields that way.
    const named = new Set([...GRAPHQL_BODY_KEYS, 'id', 'documentId', 'doc_id', 'queryId'].map((key) => key.toLowerCase()));
    return !Object.keys(parsed).some((key) => named.has(key.toLowerCase()));
  } catch {
    return false;
  }
}

export function graphqlWrite(headers: Readonly<Record<string, string>>, body: unknown): { refusal: string } | { mutates: boolean } {
  const types = contentTypeValues(headers);
  if (types.length !== 1 || contentTypeAliased(headers) || !GRAPHQL_CONTENT_TYPE.test(types[0]!)) {
    return { refusal: 'a write to a GraphQL endpoint must send one Content-Type header, application/json' };
  }
  if (typeof body !== 'string') return { refusal: 'a write to a GraphQL endpoint must send a JSON object body' };
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { refusal: 'a write to a GraphQL endpoint must send exactly one JSON object, not a batch' };
    }
    if (jsonRepeatsAKey(body)) return { refusal: 'the body names a key twice' };
    const fields = parsed as Record<string, unknown>;
    const other = Object.keys(fields).find((key) => !GRAPHQL_BODY_KEYS.has(key));
    if (other !== undefined) return { refusal: 'the body carries a field other than query, operationName, variables and extensions' };
    const extensions = fields['extensions'];
    if (extensions !== undefined && (typeof extensions !== 'object' || extensions === null || Array.isArray(extensions) || Object.hasOwn(extensions, 'persistedQuery'))) {
      return { refusal: 'the body asks for a persisted query, which the server runs instead of the document it shows' };
    }
    const query = fields['query'];
    if (typeof query !== 'string') return { refusal: 'the body has no query string' };
    return { mutates: GRAPHQL_WRITE_OPERATION.test(query) };
  } catch {
    return { refusal: 'the body is not JSON this check can read' };
  }
}

/**
 * Whether a request that is not a write carries a GraphQL write in its URL: any `query`
 * parameter that names `mutation` or `subscription`. Some servers run a document sent this way;
 * the question could not show it, so such a request is refused rather than asked. Each query
 * string is read every way a server may (`queryReadings`), and each key as a server may name it
 * (`queryKeyName`).
 */
export function graphqlUrlWrites(url: string): boolean {
  try {
    new URL(url);
    // A URL too costly to read every way (`READING_BUDGET_CHARS`) counts as carrying a mutation.
    return withinReadingBudget(
      // `UNREAD_QUERY` cannot come back inside this budget (the inner read shares it and throws to
      // the `() => true` below); checked all the same, so no later change lets it read as no mutation.
      () => urlQueryStrings(url).some((search) => search === UNREAD_QUERY || queryReadings(search).some((params) => [...params].some(([key, value]) => queryKeyName(key) === 'query' && GRAPHQL_WRITE_OPERATION.test(value)))),
      () => true,
    );
  } catch {
    return true;
  }
}

/**
 * Whether a text names a GraphQL operation that writes, read as its grammar has it: `mutation` or
 * `subscription`, an optional name, and then `(`, `{` or `@`, with blanks, commas, a byte-order
 * mark and `#` comments between them (blanks read as JavaScript's `\s`, wider than GraphQL's).
 * Narrower than `GRAPHQL_WRITE_OPERATION`, so a REST body with the word in it
 * (`{"subscription":"premium"}`) is no hit; a miss of this one fails open, so it is used only where
 * the endpoint is not known to speak GraphQL.
 *
 * Read from each occurrence of the word on its own, comments in place and not stripped first: a
 * `#` inside a string (`query{a(s:"#")} mutation{b}`) would otherwise hide the mutation. A loop, not
 * a pattern: a comment is skipped by a jump to the end of its line, so each run of ignored text is
 * walked by at most the two words before it, and the time is linear in the text. (A pattern took
 * quadratic time on `mutation#` repeated with no line break.)
 */
export function namesGraphqlWrite(text: string): boolean {
  let lineEnds: Int32Array | undefined;
  const lineEnd = (from: number): number => {
    if (lineEnds === undefined) {
      lineEnds = new Int32Array(text.length + 1);
      let next = text.length;
      lineEnds[text.length] = next;
      for (let i = text.length - 1; i >= 0; i--) {
        if (text[i] === '\n' || text[i] === '\r') next = i;
        lineEnds[i] = next;
      }
    }
    return lineEnds[from]!;
  };
  const skipIgnored = (from: number): number => {
    let i = from;
    while (i < text.length) {
      const c = text[i]!;
      if (c === '#') i = lineEnd(i);
      else if (/[\s,\uFEFF]/.test(c)) i++;
      else break;
    }
    return i;
  };
  const keyword = /\b(?:mutation|subscription)\b/gi;
  const name = /[_A-Za-z]\w*/y;
  for (let m = keyword.exec(text); m !== null; m = keyword.exec(text)) {
    let i = skipIgnored(m.index + m[0].length);
    name.lastIndex = i;
    if (name.exec(text) !== null) i = skipIgnored(name.lastIndex);
    if (i < text.length && '({@'.includes(text[i]!)) return true;
  }
  return false;
}

/** Keys a persisted query names its stored document by; the server runs that document, which the request does not show. */
const PERSISTED_QUERY_KEYS = new Set(['documentid', 'doc_id', 'queryid', 'persistedquery']);

/**
 * Whether a request body may carry a GraphQL write to an API whose URL does not say it speaks
 * GraphQL (`api.monday.com/v2`, `/api`, `/query`), read as such a server reads it:
 *  - every body as form pairs (`queryReadings`, `queryKeyName`): a `query` that names a write, or a
 *    key that names a persisted query. Whatever else the body parses as: a server that takes the
 *    form media type reads `{"a":"&query=mutation{x}&"}` as a form;
 *  - a body that parses as JSON: the value of a `query` key at any depth (a batch included) that
 *    names a write, a key that names a persisted query, or a key named twice in one object
 *    (`jsonRepeatsAKey`: a server may keep the first). A `query` that is an object (a search API's)
 *    is no GraphQL document;
 *  - a body that does not parse as JSON but may be read as JSON by a server more lenient than
 *    `JSON.parse` (a byte-order mark before it, a value after it, a JSON media type): refused, as no
 *    reading here can tell what that server runs;
 *  - any other body as a whole, as a document (`application/graphql`);
 *  - a multipart body with an `operations` part, the GraphQL upload form, whose escapes no reading
 *    here undoes.
 * Other fields of a JSON body are not read: a description that says „Mutation (…)" is no request a
 * server runs. A body that is not a string, or that throws while it is read, counts as one; so does
 * a body over {@link GATE_READ_MAX_BYTES}, which the gate does not read.
 *
 * For grants, not for questions: a question shows the body; a grant lets it go unseen.
 */
export function bodyMayWriteGraphql(body: unknown, headers: Readonly<Record<string, string>> | undefined): boolean {
  if (body === undefined || body === '') return false;
  if (typeof body !== 'string') return true;
  if (body.length > GATE_READ_MAX_BYTES || sentBytes(body) > GATE_READ_MAX_BYTES) return true;
  try {
    const contentType = contentTypeValues(headers).join(',');
    if (/multipart/i.test(contentType) && /\boperations\b/i.test(body)) return true;
    for (const params of queryReadings(body)) {
      for (const [key, value] of params) {
        const name = queryKeyName(key);
        if (PERSISTED_QUERY_KEYS.has(name)) return true;
        if (name === 'query' && namesGraphqlWrite(value)) return true;
      }
    }
    let parsed: unknown;
    let json = true;
    try {
      parsed = JSON.parse(body);
    } catch {
      json = false;
    }
    if (!json) return /json/i.test(contentType) || /^[\s\uFEFF]*[[{]/.test(body) || namesGraphqlWrite(body);
    if (jsonRepeatsAKey(body)) return true;
    // A loop, not a recursion: a deeply nested body costs no stack.
    const pending: unknown[] = [parsed];
    while (pending.length > 0) {
      const node = pending.pop();
      if (Array.isArray(node)) {
        for (const item of node) pending.push(item);
      } else if (typeof node === 'object' && node !== null) {
        for (const [key, value] of Object.entries(node)) {
          const name = key.trim().toLowerCase();
          if (PERSISTED_QUERY_KEYS.has(name)) return true;
          if (name === 'query' && typeof value === 'string' && namesGraphqlWrite(value)) return true;
          pending.push(value);
        }
      }
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * Whether a URL's query strings carry what a GraphQL server on any path may run: a `query` that
 * names a write, or a key that names a persisted query, read every way a server may
 * (`urlQueryStrings`, `queryReadings`, `queryKeyName`). Some servers read `query` from the URL
 * before the body (express-graphql, graphene-django). For grants, as `bodyMayWriteGraphql`.
 */
export function urlMayWriteGraphql(url: string): boolean {
  try {
    // A path too costly to read may hide a `query` that names a write: it counts as one.
    return urlQueryStrings(url).some((search) => search === UNREAD_QUERY || queryReadings(search).some((params) => [...params].some(([key, value]) => {
      const name = queryKeyName(key);
      return PERSISTED_QUERY_KEYS.has(name) || (name === 'query' && namesGraphqlWrite(value));
    })));
  } catch {
    return true;
  }
}

/**
 * A query key as the servers that may receive it name it: PHP ends a key at a NUL, drops leading
 * spaces and reads `name[...]` as `name` (a newline inside the brackets included), ASP.NET compares
 * keys without case. So ` query`, `QUERY`, `query[]` and `query%00x` are all `query`.
 */
export function queryKeyName(key: string): string {
  return key.split('\0')[0]!.trimStart().toLowerCase().replace(/\[[\s\S]*$/, '');
}

/**
 * A query string as the servers that may receive it parse it: split on `&` alone, and on `;` as
 * well (Rack before 3, Python's `parse_qs` before 3.9.2, Java servlet containers on request);
 * each with `%uXXXX` decoded, as IIS/System.Web does, and without. A reading that cannot decode a
 * `%u` escape (a lone surrogate) keeps it as U+FFFD, which names nothing.
 */
export function queryReadings(search: string): URLSearchParams[] {
  const separated = [search, search.replace(/;/g, '&')];
  const decoded = separated.map((text) => text.replace(/%u([0-9a-f]{4})/gi, (_, hex: string) => {
    try {
      return encodeURIComponent(String.fromCharCode(parseInt(hex, 16)));
    } catch {
      return '%EF%BF%BD';
    }
  }));
  return [...new Set([...separated, ...decoded])].map((text) => new URLSearchParams(text));
}

/**
 * Paths on an API host that send to a third party or issue something bindingly. Keyed by the
 * HOST and not by a connected profile: a call reaches a host with a preset profile, with a
 * token profile or with none, and the table holds for each of them. Matched per segment, for
 * every write method.
 *
 * bexio, read from its OpenAPI specification 3.0.0 (every documented write, each judged by what
 * it sets off): `send` mails an invoice, reminder or quote to its recipient; `issue`, `reissue`,
 * `revert_issue` / `revertIssue` and `cancel` issue, re-issue, withdraw or cancel a binding
 * document; `bookings/{status}` books a bill or an expense or sets it back to draft; `accept`
 * and `reject` decide a quote; `mark_as_sent` marks an invoice, reminder or quote as sent and
 * `mark_as_unsent` a reminder as not sent, neither sending anything; `payments` and
 * `outgoing-payments` create, edit, cancel or delete a payment out to a recipient. Not named:
 * the writes that create or copy a draft (`copy`, `invoice`, `order`, `delivery` from a quote or
 * order), record an incoming payment (`kb_invoice/{id}/payment`), archive, reactivate or restore,
 * and the `actions` of bills and expenses, whose only action in the specification is
 * `DUPLICATE`. An order's `repetition`, a payment in the body of a bill and an employee's `iban`
 * and `email` are held from a bulk run by {@link OUTBOUND_EFFECT_FIELDS}; a write note still
 * treats them as ordinary writes, and on this host a connected account asks for every write.
 */
export const OUTBOUND_EFFECT_PATHS: readonly { readonly host: string; readonly segments: readonly string[] }[] = [
  {
    host: 'api.bexio.com',
    segments: [
      'send', 'issue', 'reissue', 'revert_issue', 'revertissue', 'cancel', 'accept', 'reject',
      'bookings', 'mark_as_sent', 'mark_as_unsent', 'payments', 'outgoing-payments',
    ],
  },
];

/** Whether a write to `url` with `method` is one the table names. A read never is. */
export function isOutboundEffectWrite(url: string, method: string): boolean {
  if (isReadMethod(method.toUpperCase())) return false;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  const host = normalizeApprovalHost(parsed.hostname);
  const entry = OUTBOUND_EFFECT_PATHS.find((e) => e.host === host);
  if (!entry) return false;
  const { path, ambiguous } = normalizeWritePath(parsed.pathname);
  if (ambiguous) return true;
  // A segment is cut into its runs of letters and digits, and it matches when consecutive runs,
  // written together, spell an action without its separators: `send.json`, `send:x`, `_send`,
  // `x.send`, `mark-as-sent`, `markAsSent`, `outgoing_payments`. Which of these a provider's
  // router still reads as the action is not documented, so every such form counts. `sender`,
  // `send2` and `resend` do not: a run is never cut. Spelling stops past the longest action, so a
  // long segment costs linear time, not cubic.
  const actions = new Set(entry.segments.map((s) => s.replace(/[^a-z0-9]/gu, '')));
  const longest = Math.max(...[...actions].map((a) => a.length));
  return path.split('/').some((segment) => {
    const runs = segment.split(/[^a-z0-9]+/u);
    for (let i = 0; i < runs.length; i++) {
      let spelled = '';
      for (let j = i; j < runs.length; j++) {
        spelled += runs[j];
        if (spelled.length > longest) break;
        if (actions.has(spelled)) return true;
      }
    }
    return false;
  });
}

/** What a field of {@link OUTBOUND_EFFECT_FIELDS} sets off at the provider. */
export type OutboundEffectClass = 'third_party_mail' | 'money' | 'credential' | 'data_to_third_party';

interface OutboundEffectField {
  /** Bound to a host, or `undefined` for software that runs on the customer's own host. */
  readonly host?: string;
  /** Tested against the path as {@link normalizeWritePath} gives it. */
  readonly path: RegExp;
  /** The top-level body fields that set it off, lower-case, or `any` for every write. */
  readonly fields: readonly string[] | 'any';
  /**
   * WooCommerce also reads the body's `meta_data` entries, and a key its data store keeps for itself
   * reaches the object's own setter or is stored as the object's own field (`WC_Data::update_meta_data`,
   * the order store's `_customer_user`). `reserved`: such a key (a leading `_`), or one that names a
   * field above, counts; `any`: every entry counts, where the store's own keys carry no mark (a
   * customer's role and sign-in sessions). An entry or a `meta_data` the check cannot read counts too.
   * Read only after every entry's fields, so a field of the body names its own effect.
   */
  readonly meta?: 'reserved' | 'any';
  /**
   * The entry counts only for a deletion: a request whose strongest method, its overrides
   * included, is DELETE, or whose override cannot be read (`effectiveWriteMethod`). A deletion
   * carries no body, so no field of it can be read.
   */
  readonly deleteOnly?: true;
  readonly effect: OutboundEffectClass;
  /**
   * What it does, as a fixed text, never the caller's words. The http tool shows it in the
   * owner's question and names it to the model when the write is refused, in German from
   * `EFFECT_SAYS_DE` (`dialog-text.ts`); a bulk run acts only on whether an entry matches.
   */
  readonly says: string;
}

// WooCommerce runs on the customer's host and WordPress may serve its REST API under another
// prefix (`rest_url_prefix`) or behind `/index.php`, so its entries match the route's own
// segments anywhere in the path: every `wc` namespace, versioned (`wc/v3`; `wc/v4` exists
// behind a flag) or not (`wc-analytics` inherits the orders controller with its write route),
// with any number of hyphenated parts (`wc-admin-email` serves the email settings' routes).
// A path WordPress may decode once more than this does, or read up to a trailing newline, does
// not normalize cleanly; a bulk run never plans one (`externalTargetKey`).
const WOO = (resource: string, id = '/\\d+'): RegExp => new RegExp(`/wc(?:-[a-z0-9]+)*(?:/v\\d+)?/${resource}${id}$`);
/** The route that creates one as well (`POST orders`): a new order, customer or webhook sets off the same effect as a changed one. A new product's stock sends no back-in-stock notice. */
const WOO_OR_NEW = '(?:/\\d+)?';
/** A WordPress user, by id or as `me`, and the route that creates one (WordPress core, `wp/v2`). */
const WP_USERS = /\/wp\/v2\/users(?:\/(?:\d+|me))?$/;
/** A user's application passwords, every route under them. */
const WP_APPLICATION_PASSWORDS = /\/wp\/v2\/users\/(?:\d+|me)\/application-passwords(?:\/.*)?$/;
/** The site's plugins, every route under them (WordPress core, `wp/v2`). */
const WP_PLUGINS = /\/wp\/v2\/plugins(?:\/.*)?$/;
/** WooCommerce.com's routes on the shop, every route under them (`wccom-site/v3`). */
const WCCOM_SITE = /\/wccom-site\/v\d+(?:\/.*)?$/;
/** WooCommerce's email editor, every route under it (`woocommerce-email-editor/v1`). */
const WC_EMAIL_EDITOR = /\/woocommerce-email-editor\/v\d+(?:\/.*)?$/;
/** WooCommerce's shop emails as WordPress serves them, every route under them (`wp/v2/woo_email`). */
const WP_WOO_EMAIL = /\/wp\/v2\/woo_email(?:\/.*)?$/;
/** WordPress's block templates, every route under them (`wp/v2/templates`). */
const WP_TEMPLATES = /\/wp\/v2\/templates(?:\/.*)?$/;
/**
 * WordPress's XML-RPC endpoint, in any directory, with a path after it, which PHP still serves it
 * with, and with trailing dots, which IIS drops.
 */
const WP_XMLRPC = /\/xmlrpc\.php\.*(?:\/.*)?$/;
/** WordPress's abilities route, every route under it (`wp-abilities/v1`). */
const WP_ABILITIES = /\/wp-abilities\/v\d+(?:\/.*)?$/;
/**
 * The routes that serve the site's abilities over MCP, every route under them: the MCP adapter
 * plugin's default route and its own namespace, and WooCommerce's own route, which served them
 * before WooCommerce 11.3.
 */
const WP_MCP = /\/(?:mcp\/mcp-adapter-[a-z0-9-]+|mcp-adapter\/v\d+\/[^/]+|woocommerce\/mcp)(?:\/.*)?$/;
/** What WooCommerce's checkout sets off, by its store route or by the classic checkout ({@link WriteRequestReading.classicCheckout}). */
export const STORE_CHECKOUT_SAYS = 'WooCommerce\'s store checkout can place an order and take its payment with the payment method the request names, and the customer and the shop then get the order by email';
/** A door through which a plugin of its own may place an order or take a payment ({@link WriteRequestReading.pluginDoors}). */
export type PluginDoor = 'wc_ajax' | 'admin_ajax' | 'rest';
/** Why a write through a plugin's own door ({@link PluginDoor}) is held, by the door. */
export const PLUGIN_DOOR_SAYS: Readonly<Record<PluginDoor, string>> = {
  wc_ajax: 'WooCommerce plugins can place orders and take payments through their own wc-ajax actions, and lynox does not tell which ones do',
  admin_ajax: 'Plugins on a WooCommerce shop can place orders and take payments through their own admin-ajax actions, and lynox does not tell which ones do',
  rest: 'Plugins on a WooCommerce shop can place orders and take payments through REST routes of their own, and lynox does not tell which ones do',
};
/** The way out of a write held at a plugin's door, for a run that cannot ask. */
export const PLUGIN_DOOR_WAY = 'To make this write, ask lynox in the chat, and lynox will ask you first.';
/** The way out of a read held at a plugin's door ({@link doorReadReasons}), for a run that cannot ask. */
export const PLUGIN_DOOR_READ_WAY = 'To make this request, ask lynox in the chat, and lynox will ask you first.';
/** Jetpack's connection of the site to WordPress.com, every route under it. */
const WP_JETPACK = /\/jetpack\/v\d+(?:\/.*)?$/;
/** The product fields a stock status follows from in WooCommerce (see {@link OUTBOUND_EFFECT_FIELDS}). */
const WOO_STOCK_FIELDS: readonly string[] = ['stock_status', 'in_stock', 'stock_quantity', 'manage_stock', 'backorders', 'inventory_delta', 'type', 'variations'];
const WOO_STOCK_SAYS = 'WooCommerce sets the product\'s stock status from this field, and a back-in-stock notice can email customers who signed up for it';

/**
 * Fields whose VALUE sets off an effect at the provider that reaches someone else, moves
 * money or changes access — where the path is an ordinary resource, so
 * {@link OUTBOUND_EFFECT_PATHS} cannot see it. Read from the providers' sources and
 * specifications (WooCommerce 11.1.2, bexio OpenAPI 3.0.0), measured where the register row
 * says so; the routes beside WooCommerce's own from WordPress 6.8.1, WooCommerce 11.3.2 and the
 * Stripe, WooPayments, PayPal and Square plugins for WooCommerce. A bulk run never writes one;
 * there is no one to ask.
 */
export const OUTBOUND_EFFECT_FIELDS: readonly OutboundEffectField[] = [
  { path: WOO('orders', WOO_OR_NEW), fields: ['status'], effect: 'third_party_mail', says: 'WooCommerce emails the customer and the shop when an order changes status' },
  // `payment_complete` is the v4 order route's action for the same (WooCommerce's `rest-api-v4`
  // feature, src/Internal/RestApi/Routes/V4/Orders/ActionController.php).
  { path: WOO('orders', WOO_OR_NEW), fields: ['set_paid', 'payment_complete'], effect: 'money', says: 'WooCommerce completes the payment, reduces stock and emails the customer' },
  { path: WOO('orders', WOO_OR_NEW), fields: ['customer_id'], effect: 'data_to_third_party', says: 'WooCommerce moves the order, with its addresses, into another customer\'s account' },
  { path: WOO('customers', WOO_OR_NEW), fields: ['password', 'email'], effect: 'credential', says: 'WooCommerce changes how the customer signs in; a changed email address also receives the password reset' },
  // Deleting a customer deletes the WordPress user behind it (`WC_Customer::delete`), as the users route does.
  { path: WOO('customers'), fields: 'any', deleteOnly: true, effect: 'credential', says: 'WooCommerce deletes this customer\'s account, so they can no longer sign in, and hands their content to another user or deletes it' },
  // The order store keeps the order's customer, key and payment date under `_` keys of its own,
  // and the customer store keeps a user's role and sign-in sessions under keys with no mark at all.
  { path: WOO('orders', WOO_OR_NEW), fields: [], meta: 'reserved', effect: 'data_to_third_party', says: 'WooCommerce keeps this meta entry as the order\'s own data: its customer, its key or its payment' },
  { path: WOO('customers', WOO_OR_NEW), fields: [], meta: 'any', effect: 'credential', says: 'WooCommerce keeps a customer\'s meta entries as the account\'s own data, its role and its sign-in sessions included' },
  // A batch write saves each object in it as a single write would; a bulk run writes one target
  // per request, so none is read entry by entry.
  { path: WOO('(?:products(?:/\\d+/variations)?|orders|customers|webhooks)/batch', ''), fields: 'any', effect: 'third_party_mail', says: 'a WooCommerce batch write saves each object in it as a single write would, stock, order status, sign-in and webhook fields included' },
  { path: WOO('webhooks', WOO_OR_NEW), fields: 'any', effect: 'data_to_third_party', says: 'a WooCommerce webhook decides where the shop sends its order and customer data' },
  // On save WooCommerce derives a product's stock status from its quantity, its backorders and
  // whether it manages stock, and a change of status runs the hook its back-in-stock notices
  // (and plugins) send customer mail from. `inventory_delta` changes the quantity under another
  // name; `in_stock` sets the status in the older API versions; `type` sets it for external and
  // grouped products. A variation is saved the same way and runs its own hook; the oldest API also
  // saves a product's `variations` list, each with its own stock fields.
  { path: WOO('products'), fields: WOO_STOCK_FIELDS, meta: 'reserved', effect: 'third_party_mail', says: WOO_STOCK_SAYS },
  { path: WOO('products/\\d+/variations'), fields: WOO_STOCK_FIELDS, meta: 'reserved', effect: 'third_party_mail', says: WOO_STOCK_SAYS },
  // Routes next to the ones above that set off the same effects. A refund pays the amount back,
  // by default through the payment gateway; an order action emails the order to the customer; a
  // note marked for the customer is emailed to them. A WordPress user, administrators included,
  // signs in with their email and password, and their role decides what they may do; an
  // application password is a credential of its own.
  { path: WOO('orders/\\d+/refunds', WOO_OR_NEW), fields: 'any', effect: 'money', says: 'WooCommerce pays this refund back, by default through the payment gateway' },
  { path: WOO('orders/\\d+/actions/[a-z_]+', WOO_OR_NEW), fields: 'any', effect: 'third_party_mail', says: 'WooCommerce emails the order, or a message about it, to the customer' },
  { path: WOO('orders/\\d+/notes', WOO_OR_NEW), fields: ['customer_note'], effect: 'third_party_mail', says: 'WooCommerce emails a note marked for the customer to the customer' },
  // The same two on the v4 routes, which name the order in the body: `refunds` creates a refund
  // and emails the customer, and pays it back through the gateway only with `api_refund` (which
  // v4 defaults to false; its `refunds/preview` only computes one), and `order-notes` emails a
  // note marked `is_customer_note` to the customer. A refund's DELETE is held as on the v3 route.
  { path: WOO('refunds', WOO_OR_NEW), fields: 'any', effect: 'money', says: 'WooCommerce records this refund, emails the customer and, if the request asks for it, pays the amount back through the payment gateway' },
  { path: WOO('order-notes', ''), fields: ['is_customer_note'], effect: 'third_party_mail', says: 'WooCommerce emails a note marked for the customer to the customer' },
  // An order's fulfillments (WooCommerce's fulfillments feature): creating, updating or deleting
  // one with `notify_customer` emails the customer, on the v3 route below the order and on the v4
  // route that names the order in the body; a DELETE takes the field in the query.
  { path: WOO('(?:orders/\\d+/)?fulfillments', WOO_OR_NEW), fields: ['notify_customer'], effect: 'third_party_mail', says: 'WooCommerce emails the customer about this shipment of their order' },
  // The shop's settings decide where its order mail goes (an email group's recipient), and a
  // payment gateway's settings decide where its payments go. Every settings group counts, not
  // only the email groups: an extension registers groups of its own, and a list of named ones
  // would let each new one through, and a route counts at any depth below `settings`. The admin's
  // payments settings (`wc-admin/settings/payments/…`) reorder the gateways and connect or reset
  // WooPayments' account: an entry of their own before the settings', so their reason names that.
  // The settings batch routes set the same values for several at once.
  // The admin's options route (`wc-admin/options`) writes stored options themselves: newer
  // WooCommerce versions only a fixed list of them, the payment gateways' among them, older ones
  // every stored option, the ones that open sign-up and set the role a new account gets included.
  { path: WOO('settings/payments(?:/[^/]+)*', ''), fields: 'any', effect: 'money', says: 'WooCommerce\'s payments settings decide which payment methods the shop offers and in which order, and connect, disconnect or reset its WooPayments account' },
  { path: WOO('settings(?:/[^/]+)+', ''), fields: 'any', effect: 'data_to_third_party', says: 'WooCommerce\'s settings decide, among other things, where the shop sends its order mail, with the order\'s and the customer\'s data' },
  { path: WOO('payment_gateways(?:/[^/]+)?', ''), fields: 'any', effect: 'money', says: 'a WooCommerce payment gateway\'s settings decide how and to whom the shop\'s payments go' },
  // WooCommerce's test helper writes and deletes any stored option under a namespace of its own,
  // and its other routes install a WooCommerce build from any address, complete a checkout without
  // a payment and turn the shop's mail off: every write under it counts. It stands before the
  // admin's options route, whose pattern its namespace also matches.
  { path: /\/wc-admin-test-helper(?:\/.*)?$/, fields: 'any', effect: 'money', says: 'WooCommerce\'s test helper writes or deletes any stored option, installs a WooCommerce build from any address, completes a checkout without a payment or turns the shop\'s mail off' },
  { path: WOO('options', ''), fields: 'any', effect: 'money', says: 'WooCommerce\'s stored options decide where the shop\'s payments go, and on older WooCommerce versions a write here can change any stored option, among them whether anyone may sign up and which role a new account gets, administrator included' },
  // Settings outside WooCommerce's own routes that set the same. WordPress's settings route
  // writes the site's admin address (`email`), at once and without the confirmation the admin
  // screen asks for, and WooCommerce sends its new, cancelled and failed order mail to that
  // address where an email has no recipient of its own. It also writes the WordPress address
  // (`url`, the `siteurl` option), where the site's sign-in and admin pages are served and from
  // which its pages load their scripts, the payment pages' included; the shop's checkout and its
  // payment return links are built from the home address and stay. Payment
  // plugins register routes of their own under WooCommerce's namespace, each of them a gateway's
  // settings, keys or account: Stripe's (`wc_stripe`, its account keys and webhooks included),
  // WooPayments (`payments`, its payout schedule and account onboarding included), PayPal's
  // (`wc_paypal`, the merchant's credentials included) and Square's (`wc_square`). Every write
  // under them counts.
  { path: /\/wp\/v2\/settings$/, fields: ['email'], effect: 'data_to_third_party', says: 'WordPress changes the site\'s admin address, which receives the shop\'s order mail when an email has no recipient of its own' },
  { path: /\/wp\/v2\/settings$/, fields: ['url'], effect: 'credential', says: 'WordPress changes the address of the site\'s sign-in and admin pages and of the scripts its pages load, the payment pages included, so the shop\'s administrators sign in at the new address from then on' },
  { path: WOO('(?:wc_stripe|payments|wc_paypal|wc_square)(?:/.*)?', ''), fields: 'any', effect: 'money', says: 'a payment plugin\'s settings decide with which account and keys the shop takes its payments, and where they are paid out' },
  { path: WP_USERS, fields: ['email', 'password', 'roles'], effect: 'credential', says: 'WordPress changes how this user signs in and what they may do' },
  // Deleting a user ends their sign-in and hands their content to another user or deletes it,
  // with or without `reassign`, and the request carries no body the entry above could read.
  { path: WP_USERS, fields: 'any', deleteOnly: true, effect: 'credential', says: 'WordPress deletes this user, who can no longer sign in, and hands their posts to another user or deletes them' },
  { path: WP_APPLICATION_PASSWORDS, fields: 'any', effect: 'credential', says: 'WordPress issues or changes a password that signs in as this user' },
  // Code that runs on the shop. WordPress's plugins route installs a plugin from the plugin
  // directory, activates it and deactivates or deletes one; WooCommerce's admin routes install and
  // activate plugins, in one call during onboarding as well, activate an installed plugin from the
  // marketing overview, install a theme from the theme directory or from an uploaded file and
  // switch the site to it. An active plugin or theme runs with every right the site has and can
  // register routes of its own this table does not know. Beside them, the admin's plugins routes
  // connect the shop to WooCommerce.com and store that account's keys, and return the link that
  // starts a connection to WooPayments or Square.
  // Every write under them counts; reading the list of plugins keeps its flow, as every read does.
  { path: WP_PLUGINS, fields: 'any', effect: 'credential', says: 'WordPress installs, activates, deactivates or deletes a plugin, and an active plugin\'s code runs on the shop with every right the site has' },
  { path: WOO('(?:plugins|onboarding/plugins|themes|onboarding/themes|marketing/overview/activate-plugin)(?:/.*)?', ''), fields: 'any', effect: 'credential', says: 'WooCommerce connects the shop to a WooCommerce.com account, or installs or activates a plugin or a theme, whose code then runs on the shop with every right the site has' },
  // The shop's store currency and its account at WooCommerce.com. The onboarding profile's
  // currency route sets the store currency, its number format and the weight and size units to
  // those of a country. The marketplace routes connect and disconnect the shop's WooCommerce.com
  // subscriptions, activate a subscribed plugin or theme and switch its automatic updates.
  // WooCommerce.com's own routes on the shop (`wccom-site`) install a product, reset that
  // installer and disconnect the shop; they take the site's usual sign-in as well, from a user
  // with the rights each route checks. The email editor sends a preview of a shop email to an
  // address the request names and resets, rewrites or restores an email's content. Every write
  // under them counts. Where the shop has turned on the block email editor, WordPress serves each
  // shop email as a post. Its `woocommerce_data` field sets the email's recipient, its copies and
  // whether it is sent; the editor's own page adds an `email_data` field that saves nothing today.
  // Which fields such a post takes is WooCommerce's to extend, so every write under its route
  // counts, its content and its autosave included: an autosave can write a draft's content and
  // status onto the email itself, and publishing it makes it the email its type sends.
  { path: WOO('onboarding/profile/update-store-currency-and-measurement-units', ''), fields: 'any', effect: 'money', says: 'WooCommerce switches the store currency, its number format and its weight and size units to those of a country, and every price then shows its stored amount in that currency, rounded to that country\'s number of decimals' },
  // WooCommerce's blueprint import runs a step the request names: it sets site options (any but a
  // short list; the sender of the shop's emails can be set), installs and activates plugins and
  // themes and runs SQL. It accepts a step while the shop is in coming-soon mode, which a route of the store's
  // launch setup switches on. Every write under either counts.
  { path: WOO('blueprint(?:/.*)?', ''), fields: 'any', effect: 'credential', says: 'WooCommerce\'s blueprint route can import a step that sets the site\'s options, the sender of every shop email included, installs and activates plugins and themes whose code then runs with every right the site has, or changes the site\'s database' },
  { path: WOO('launch-your-store(?:/.*)?', ''), fields: 'any', effect: 'money', says: 'WooCommerce\'s store launch route can put the shop into coming-soon mode, which hides it from its customers and lets a blueprint be imported, or delete the shop\'s WooPayments test orders' },
  // WooCommerce's mobile app routes sign the app in to the shop: they issue an application
  // password for the user and revoke it. Every write under them counts.
  { path: WOO('mobile-app(?:/.*)?', ''), fields: 'any', effect: 'credential', says: 'WooCommerce\'s mobile app route can issue a new password with which another device signs in as the user this request is signed in with' },
  { path: WOO('marketplace(?:/.*)?', ''), fields: 'any', effect: 'credential', says: 'WooCommerce connects or disconnects the shop\'s WooCommerce.com subscriptions, switches their automatic updates, or activates a subscribed plugin or theme, whose code then runs on the shop with every right the site has' },
  { path: WCCOM_SITE, fields: 'any', effect: 'credential', says: 'WooCommerce.com\'s routes on the shop disconnect the shop from WooCommerce.com, reset the installation of a WooCommerce.com product, or install one, whose code then runs on the shop with every right the site has' },
  { path: WC_EMAIL_EDITOR, fields: 'any', effect: 'third_party_mail', says: 'WooCommerce\'s email editor sends a preview of a shop email to the address the request names, or resets, rewrites or restores an email\'s content' },
  { path: WP_WOO_EMAIL, fields: 'any', effect: 'data_to_third_party', says: 'WooCommerce changes what this shop email says, who receives it or a copy of it, or whether it is sent at all, and an order email carries the order\'s and the customer\'s data' },
  // With the block email editor on, WooCommerce adds a `woocommerce_data` field to WordPress's
  // templates, and a write of it to its email template sets the sender name and address of every
  // shop email (src/Internal/EmailEditor/TemplateApiController.php). A template holds the text and
  // links around what is rendered in it, a shop email included. Which template that is cannot be
  // told from the request: WordPress finds a template by a slug it cleans up first and under any
  // theme part of its id, the owner and extensions can give shop emails a template of any name, and
  // a new one replaces a registered template with the same slug. So every write under the route
  // counts, a page or theme template's included; a read keeps its flow.
  { path: WP_TEMPLATES, fields: ['woocommerce_data'], effect: 'data_to_third_party', says: 'WooCommerce changes the sender name and address of every shop email, so customers who answer an order email write to the new address' },
  { path: WP_TEMPLATES, fields: 'any', effect: 'third_party_mail', says: 'WordPress changes, creates or deletes a block template, which sets the text and links around the site\'s pages or the shop\'s emails rendered in it' },
  // WordPress signs in an application password on its XML-RPC endpoint as on the REST API, and XML-RPC
  // is on by default. Its post methods write and publish a post of any type, a shop email included,
  // which this reading does not follow into the XML body: every write there counts. A read, by GET,
  // keeps its flow.
  // WordPress's abilities route runs an ability a plugin registered, and WooCommerce registers
  // abilities that change an order's status, add a note for the customer, and create, update or
  // delete a product, its stock fields included (src/Internal/Abilities). A read-only ability runs
  // by GET and keeps its flow; every other run counts, whichever plugin registered the ability, and
  // so does every write to a route that serves the abilities over MCP.
  { path: WP_ABILITIES, fields: 'any', effect: 'third_party_mail', says: 'WordPress\'s abilities route can run an ability a plugin registered, such as WooCommerce changing a product\'s stock, or changing an order\'s status or adding a customer note to it, which can email the customer' },
  { path: WP_MCP, fields: 'any', effect: 'third_party_mail', says: 'An MCP route on the site can run an ability a plugin registered, such as WooCommerce changing a product\'s stock, or changing an order\'s status or adding a customer note to it, which can email the customer' },
  // The site's connection to WordPress.com (Jetpack, which WooCommerce ships): its writes register
  // the site, connect a user's account to it or move the connection to another owner, and
  // WordPress.com then acts on the site with that user's rights. Every write under it counts.
  { path: WP_JETPACK, fields: 'any', effect: 'credential', says: 'A write to Jetpack can connect the site to WordPress.com or change whose account the connection runs under, and WordPress.com can then act on the site with that user\'s rights' },
  // WooCommerce's store checkout places an order and takes its payment with the payment method the
  // request names, for a new order or one awaiting payment, and the store batch route runs checkout
  // requests as well. The cart's own routes act on the cart of the signed-in user and keep their flow.
  { path: WOO('store(?:/v\\d+)?/(?:checkout(?:/\\d+)?|batch)', ''), fields: 'any', effect: 'money', says: STORE_CHECKOUT_SAYS },
  // PayPal's routes in WooCommerce: one creates a payment order at PayPal for an order, the other
  // takes a webhook as PayPal's word that a payment was approved or completed, which captures the
  // payment and completes the order.
  { path: WOO('(?:paypal-webhooks|paypal-buttons/create-order)', ''), fields: 'any', effect: 'money', says: 'WooCommerce creates a payment at PayPal for an order, or takes a message as PayPal\'s word that a payment was approved or completed and then completes the order\'s payment and emails the customer' },
  // The system status tools: one resets the shop's user roles and their rights, others delete tax
  // rates or sessions, and a plugin may add a tool of its own.
  { path: WOO('system_status/tools/[a-z0-9_-]+', ''), fields: 'any', effect: 'credential', says: 'WooCommerce runs a system tool, which can reset the shop\'s user roles and their rights, delete its tax rates or sessions, or run a tool a plugin added' },
  // An admin note's action runs what the note offers: in WooCommerce itself that installs and
  // activates plugins, or turns on sending the shop's usage data to WooCommerce.com, and a plugin
  // may hook its own. The note's id is read without its sign, as WooCommerce reads it.
  { path: WOO('admin/notes/-?\\d+/action/\\d+', ''), fields: 'any', effect: 'credential', says: 'WooCommerce runs an admin note\'s action, which can install and activate plugins, start sending the shop\'s usage data to WooCommerce.com, or do what a plugin\'s note offers' },
  // The onboarding profile is sent to WooCommerce.com, and an address set in it with marketing
  // agreed is signed up for WooCommerce's marketing mail.
  { path: WOO('onboarding/profile', ''), fields: 'any', effect: 'data_to_third_party', says: 'WooCommerce can send the shop\'s onboarding profile to WooCommerce.com, and an email address set in it with marketing agreed is signed up for WooCommerce\'s marketing mail' },
  // An order's receipt is written as a file readable at a public address without a sign-in, for as
  // long as the request names.
  { path: WOO('orders/\\d+/receipt', ''), fields: 'any', effect: 'data_to_third_party', says: 'WooCommerce makes a receipt of the order, with the customer\'s details, readable by anyone at a public address for as long as the request names' },
  { path: WP_XMLRPC, fields: 'any', effect: 'third_party_mail', says: 'WordPress\'s XML-RPC endpoint writes and publishes posts of any type with the site\'s sign-in, a shop email included, which WooCommerce then sends as written' },
  // The legacy API (`/wc-api/`) and WordPress's batch route take what the entries above read at the top
  // level of the body one level further in (`{"order":{"status":…}}`, `requests[].body` under
  // `requests[].path`), which this reading does not follow: every write there counts. The legacy
  // API is also reached by its query variables on any path (`namesLegacyApi`). WordPress's batch route is
  // matched on every host: WordPress lets a site rename the prefix it serves it under.
  { path: /\/wc-api(?:\/|$)/, fields: 'any', effect: 'money', says: 'the legacy WooCommerce API sets order status and payment, customer sign-in, webhooks and stock from fields nested in the body' },
  { path: /\/batch\/v\d+$/, fields: 'any', effect: 'data_to_third_party', says: 'each request of a batch runs against the route it names' },
  { host: 'api.bexio.com', path: /^\/4\.0\/banking\/payments\/[^/]+$/, fields: 'any', effect: 'money', says: 'bexio pays this amount out on this date' },
  { host: 'api.bexio.com', path: /^\/2\.0\/kb_order\/\d+\/repetition$/, fields: 'any', effect: 'money', says: 'bexio invoices this order again on this schedule' },
  // The specification does not say whether a bill's payment runs when the bill is created or
  // when it is booked, nor what bexio does with an employee's email address; both count.
  { host: 'api.bexio.com', path: /^\/4\.0\/purchase\/bills(?:\/[^/]+)?$/, fields: ['payment'], effect: 'money', says: 'bexio pays this bill: from which account, how much, when and to whom' },
  { host: 'api.bexio.com', path: /^\/4\.0\/payroll\/employees(?:\/[^/]+)?$/, fields: ['iban'], effect: 'money', says: 'bexio payroll pays this employee\'s salary into this account' },
  { host: 'api.bexio.com', path: /^\/4\.0\/payroll\/employees(?:\/[^/]+)?$/, fields: ['email'], effect: 'data_to_third_party', says: 'bexio payroll reaches this employee at this address' },
];

/** What {@link OUTBOUND_EFFECT_FIELDS} says a write sets off: the table's field (null where every
 *  write to the route counts), the class and the fixed text, never the caller's words. */
export type OutboundEffectHit = { field: string | null; effect: OutboundEffectClass; says: string };

/**
 * What a write of `body` to `url` would set off ({@link OUTBOUND_EFFECT_FIELDS}), or null. The
 * bulk run's reading of a planned after-state: the same reading the http tool takes
 * ({@link readWriteRequest}), of the body as the run sends it, so the two never judge a request
 * apart.
 */
export function outboundEffectField(url: string, body: unknown, allows?: PluginDoorAllows): OutboundEffectHit | null {
  // A planned after-state is written, never deleted.
  return effectOfReading(readWriteRequest(url, body === undefined ? undefined : JSON.stringify(body), BULK_SENT_HEADERS, allows), false);
}

/** The headers a bulk run sends a write's body with (`bulk-external.ts`). */
export const BULK_SENT_HEADERS: Readonly<Record<string, string>> = Object.freeze({ 'content-type': 'application/json' });

/**
 * Whether a write of `body` to `url` with `method` sets a field of {@link OUTBOUND_EFFECT_FIELDS},
 * on a host with or without a connected account. The http tool and a bulk run's send both ask
 * this, on the body as it goes out. A read never does.
 */
export function isOutboundEffectFieldWrite(
  url: string, method: string, body: BodyReadings | undefined, headers?: Readonly<Record<string, string>>, allows?: PluginDoorAllows,
): boolean {
  return outboundEffectOfWrite(url, method, body, headers, allows) !== null;
}

/** What a write with `method` of `body` to `url` sets off, as {@link isOutboundEffectFieldWrite}
 *  reads it, with the fixed text that says why; null for a read or a write that sets off nothing. */
export function outboundEffectOfWrite(
  url: string, method: string, body: BodyReadings | undefined, headers?: Readonly<Record<string, string>>, allows?: PluginDoorAllows,
): OutboundEffectHit | null {
  if (isReadMethod(method.toUpperCase())) return null;
  return effectOfReading(readWriteRequest(url, body, headers, allows), deletes(method, headers, url, body));
}

/** Whether a write deletes, as {@link OutboundEffectField.deleteOnly} reads it. */
function deletes(method: string, headers: Readonly<Record<string, string>> | undefined, url: string, body: BodyReadings | undefined): boolean {
  const effective = effectiveWriteMethod(method, { ...headers }, url, body);
  return effective === null || effective === 'DELETE';
}

/** More distinct reasons than this, and the question says the general note instead of a list. */
export const EFFECT_REASONS_MAX = 3;

/**
 * Paths WordPress serves no route of its own at, where a `rest_route` alone decides the route: the
 * site's root, `/index.php` and the bare REST prefix, as {@link normalizeWritePath} gives them.
 */
const ROUTE_FREE_PATHS: ReadonlySet<string> = new Set(['/', '/index.php', '/wp-json']);

/**
 * Whether a reading may land on more than one route: its distinct routes, a `rest_route` that names
 * the path's own route (under the default prefix) counted once, and without a path WordPress routes
 * by `rest_route` alone ({@link ROUTE_FREE_PATHS}) where exactly one `rest_route` route remains
 * beside it.
 */
function mayReachTwoRoutes(reading: WriteRequestReading): boolean {
  const [path, ...named] = reading.routes;
  const others = [...new Set(named)].filter((route) => route !== path && `/wp-json${route}` !== path);
  return others.length > 1 || (others.length === 1 && !ROUTE_FREE_PATHS.has(path ?? ''));
}

/** The key `wc-ajax` where a query or a form names it, as written, with the separator before it. */
const WC_AJAX_KEY = /(^|[?&])wc-ajax=/g;
/** A URL with its `wc-ajax` key under the plain stand-in `wc_ajax`, for {@link outboundEffectReasons} only. */
function wcAjaxKeyPlain(url: string): string {
  return url.replace(WC_AJAX_KEY, '$1wc_ajax=');
}
/** Bodies with their `wc-ajax` key under the plain stand-in `wc_ajax`, as {@link wcAjaxKeyPlain}. */
function wcAjaxBodyPlain(body: BodyReadings | undefined): BodyReadings | undefined {
  if (body === undefined) return undefined;
  if (typeof body === 'string') return body.replace(WC_AJAX_KEY, '$1wc_ajax=');
  const plain = body.map((text) => text.replace(WC_AJAX_KEY, '$1wc_ajax='));
  return plain.every((text, i) => text === body[i]) ? body : plain;
}

/**
 * Why a write the field table holds is held, as the owner's question and the model are told: the
 * fixed reasons, each once, in table order; empty where it is not held by the table, or where
 * more than {@link EFFECT_REASONS_MAX} reasons would apply (the general note says it then). Never
 * a reason that could point away from where the write lands, so one reason alone, in this order:
 * - a request that may reach more than one route ({@link mayReachTwoRoutes}), or whose route is not
 *   known (a `rest_route` not read, a name that may be one): that WordPress may route it elsewhere;
 * - a request WooCommerce's legacy API may take: that;
 * - a request a part of which was not read: that what it sets is not known.
 * Otherwise every entry it meets, which all sit on the one route it reaches. A request that
 * reads every field only because of the key `wc-ajax`, which is not plain but is read, is told
 * by what it meets as written; where it meets no entry, door or checkout, it is empty (held, as
 * {@link outboundEffectOfWrite} decides, with the general note).
 * Display only: whether a write is held stays {@link outboundEffectOfWrite}'s.
 */
export function outboundEffectReasons(
  url: string, method: string, body: BodyReadings | undefined, headers?: Readonly<Record<string, string>>, allows?: PluginDoorAllows,
): readonly string[] {
  if (isReadMethod(method.toUpperCase())) return [];
  const written = readWriteRequest(url, body, headers, allows);
  const deleting = deletes(method, headers, url, body);
  if (effectOfReading(written, deleting) === null) return [];
  if (mayReachTwoRoutes(written) || written.unclearWhy === 'route') return [UNCLEAR_SAYS.route];
  if (written.unclearWhy === 'legacy_api') return [UNCLEAR_SAYS.legacy_api];
  let reading = written;
  // What a part not read sets is not known; the classic checkout and a plugin's door, read by
  // name, still are. That is told only where a part is in fact not read: `wc-ajax`, the key that
  // names the door, is not plain, but it is read. Under the plain stand-in `wc_ajax`, a request
  // that still reads every field has a part not read; one that does not is told by the entries it
  // meets on that reading, with the door and the checkout of the request as written.
  if (written.everyField) {
    const plainUrl = wcAjaxKeyPlain(url);
    const plainBody = wcAjaxBodyPlain(body);
    const plain = plainUrl === url && plainBody === body ? written : readWriteRequest(plainUrl, plainBody, headers, allows);
    if (plain.everyField) {
      const named = [...(written.classicCheckout ? [STORE_CHECKOUT_SAYS] : written.pluginDoors.map((d) => PLUGIN_DOOR_SAYS[d])), UNCLEAR_SAYS.part_unread];
      return named.length > EFFECT_REASONS_MAX ? [] : named;
    }
    reading = { ...plain, classicCheckout: written.classicCheckout, pluginDoors: written.pluginDoors };
  }
  const reasons: string[] = [];
  for (const entry of entriesOnPath(reading, deleting)) {
    const { fields, meta } = entry;
    const hit = fields === 'any' || fields.some((f) => reading.fields.has(f))
      || (meta !== undefined && reading.metaValues.some((v) => metaDataField(v, fields, meta) !== null));
    if (hit && !reasons.includes(entry.says)) reasons.push(entry.says);
  }
  if (reading.classicCheckout && !reasons.includes(STORE_CHECKOUT_SAYS)) reasons.push(STORE_CHECKOUT_SAYS);
  // A route of the table that serves the tools already says what a tool call there does.
  if (reading.toolCall && reasons.length === 0) reasons.push(TOOL_CALL_SAYS);
  if (reading.unclear) {
    const unclear = UNCLEAR_SAYS[reading.unclearWhy ?? 'route'];
    if (!reasons.includes(unclear)) reasons.push(unclear);
  }
  // A plugin's door is named only where nothing more precise is: an entry, the checkout, a tool
  // call or what is not read says more.
  if (reasons.length === 0) for (const door of reading.pluginDoors) reasons.push(PLUGIN_DOOR_SAYS[door]);
  return reasons.length > EFFECT_REASONS_MAX ? [] : reasons;
}

/**
 * Whether the headers declare the body as JSON and nothing else: at least one Content-Type, and
 * each is `application/json`, with at most a UTF-8 charset. PHP fills its form fields only for a
 * form or multipart type, and reads a Content-Type given twice (sent joined by a comma) up to its
 * first comma, so such a body that parses as JSON is read as JSON alone. A form or multipart type
 * beside it, a list in one header, any other parameter or no header at all: read every way.
 * The http tool rewrites a connected account's headers to one of these two values or refuses
 * the call, so the headers as written and as rewritten are judged alike here.
 */
function declaredJsonAlone(headers: Readonly<Record<string, string>> | undefined): boolean {
  if (headers === undefined) return false;
  const types = contentTypeValues(headers);
  return !contentTypeAliased(headers) && types.length > 0 && types.every((t) => /^[ \t]*application\/json[ \t]*(?:;[ \t]*charset[ \t]*=[ \t]*"?utf-8"?[ \t]*)?$/i.test(t));
}

/** A write request as the servers that may receive it read it ({@link readWriteRequest}). */
interface WriteRequestReading {
  readonly host: string;
  /** The service as an approval names it ({@link approvalOrigin}): the key of the owner's doors. */
  readonly origin: string;
  /** The routes it may reach: its path, normalized, and each `rest_route` it carries. */
  readonly routes: readonly string[];
  /** The path does not normalize cleanly ({@link normalizeWritePath}). */
  readonly ambiguous: boolean;
  /**
   * What it does cannot be named here, for the reason {@link unclearWhy} gives: its route, where
   * the request may reach WordPress (a path a server decodes once more or hands to a query parser,
   * or a `rest_route` whose value is not read); the name of WooCommerce's legacy API in it; or a
   * body declared as multipart that was not read in full, on any path.
   */
  readonly unclear: boolean;
  /** Why it is {@link unclear}, or null. */
  readonly unclearWhy: UnclearWhy | null;
  /** The field names it may set, lower case. */
  readonly fields: ReadonlySet<string>;
  /** A part of it was not read (too large, or too costly): every field of the table counts. */
  readonly everyField: boolean;
  /**
   * Each `meta_data` value it may carry, as WooCommerce reads it ({@link OutboundEffectField.meta}):
   * a JSON body's value as it is; a form, query or multipart name that may be one as `null`, which
   * reads as an entry that cannot be read.
   */
  readonly metaValues: readonly unknown[];
  /**
   * It calls a tool of an MCP server, on any host: a JSON-RPC request with the method
   * `tools/call`, alone or in a batch, or a body not read that names that method. A WordPress
   * site serves its abilities over MCP on routes a plugin may name freely, and a tool there runs
   * the same abilities as the abilities route; elsewhere a tool's effect is not known either.
   * Another JSON-RPC method keeps its flow.
   */
  readonly toolCall: boolean;
  /**
   * It may run WooCommerce's classic checkout, on any host ({@link namesClassicCheckout}): the
   * checkout form's fields, the checkout's admin-ajax action, the pay form of an order awaiting
   * payment, or the checkout's `wc-ajax` request. These are read by name on any path, so they
   * count wherever they are sent.
   */
  readonly classicCheckout: boolean;
  /**
   * The doors of a plugin of its own it goes through, on any host ({@link pluginDoorsOf}): a
   * `wc-ajax` action, an admin-ajax or admin-post action, or a REST route outside the namespaces
   * WordPress and WooCommerce serve themselves. A payment plugin places an order or takes a payment
   * through any of them, and which action or route does is not read, so every one counts.
   */
  readonly pluginDoors: readonly PluginDoor[];
  /**
   * Every door it goes through, the ones the owner let be treated like other writes included, each
   * with its name where that is read exactly ({@link pluginDoorNameOf}), else null.
   */
  readonly doorKeys: readonly { readonly door: PluginDoor; readonly name: string | null }[];
}

/**
 * The text of a body as a server that detects JSON's encoding reads it: UTF-32 or UTF-16 by the
 * NUL bytes among its first bytes, otherwise UTF-8 (without a byte order mark). The body leaves as
 * UTF-8, so text written with NUL between its characters arrives as UTF-16 or UTF-32; a UTF-16 or
 * UTF-32 byte order mark (bytes FE and FF) cannot arrive that way, a UTF-8 one can.
 */
function decodedJsonText(text: string): string {
  const bytes = Buffer.from(text, 'utf8');
  const at = (i: number): number => bytes[i] ?? -1;
  const utf32 = (from: number, bigEndian: boolean): string => {
    let out = '';
    for (let i = from; i + 3 < bytes.length; i += 4) {
      const code = bigEndian ? bytes.readUInt32BE(i) : bytes.readUInt32LE(i);
      out += code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd';
    }
    return out;
  };
  const utf16 = (from: number, bigEndian: boolean): string => {
    const even = Buffer.from(bytes.subarray(from, from + ((bytes.length - from) & ~1)));
    return (bigEndian ? even.swap16() : even).toString('utf16le');
  };
  if (at(0) === 0xef && at(1) === 0xbb && at(2) === 0xbf) return text.slice(1);
  if (bytes.length >= 4) {
    if (at(0) === 0) return at(1) !== 0 ? utf16(0, true) : utf32(0, true);
    if (at(1) === 0) return at(2) !== 0 || at(3) !== 0 ? utf16(0, false) : utf32(0, false);
  } else if (bytes.length === 2) {
    if (at(0) === 0) return utf16(0, true);
    if (at(1) === 0) return utf16(0, false);
  }
  return text;
}

/** A JSON string token, whole: on text that parses as JSON, matched from the start, these align. */
const JSON_STRING_TOKEN = /"(?:[^"\\]+|\\.)*"/g;

/**
 * A key or value folded as a server that matches keys without regard to case folds it: Unicode
 * simple folding also takes the long s and the Kelvin sign for `s` and `k`.
 */
const foldedName = (value: string): string => value.toUpperCase().toLowerCase();

/**
 * Whether JSON that parses calls a tool: a key spelled `jsonrpc` in any case, and a key spelled
 * `method` in any case whose value is `tools/call` in any case ({@link foldedName}). Every key counts, a repeated one
 * and one at any depth too, since a server may keep a repeated key's first value or match a key
 * without regard to case; a batch is covered with it.
 */
function jsonCallsTool(json: string): boolean {
  let rpc = false;
  const methods: string[] = [];
  const tokens = [...json.matchAll(JSON_STRING_TOKEN)];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    const colonAt = /\s*:\s*/y;
    colonAt.lastIndex = token.index + token[0].length;
    const colon = colonAt.exec(json);
    if (colon === null) continue;
    const key = foldedName(JSON.parse(token[0]) as string);
    if (key === 'jsonrpc') rpc = true;
    const next = tokens[i + 1];
    if (key === 'method' && next !== undefined && next.index === token.index + token[0].length + colon[0].length) {
      methods.push(JSON.parse(next[0]) as string);
    }
  }
  return rpc && methods.some((method) => foldedName(method.trim()) === 'tools/call');
}

/**
 * Whether a body that does not parse names `tools/call`: its NUL bytes dropped and its JSON string
 * escapes resolved (`\uXXXX`, and a backslash before any other character), as a lenient server
 * decodes it. In doubt, a body that names it is held.
 */
function namesToolCall(text: string): boolean {
  const unescaped = text.replace(/\0/g, '').replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16))).replace(/\\(.)/gs, '$1');
  return /tools\/call/i.test(unescaped);
}

/**
 * Whether a body calls a tool of an MCP server ({@link WriteRequestReading.toolCall}): JSON that
 * parses as sent, or once decoded by its encoding, by its keys; a body that parses neither way by
 * what it names, read both ways. A body decoded by its encoding is read with its NUL bytes dropped
 * as well, as a server that drops them reads it. A reading that fails holds.
 */
function bodyCallsTool(text: string): boolean {
  const parses = (candidate: string): boolean => {
    try { JSON.parse(candidate); return true; } catch { return false; }
  };
  try {
    if (parses(text)) return jsonCallsTool(text);
    const decoded = decodedJsonText(text);
    const stripped = text.replace(/\0/g, '');
    if (stripped !== decoded && stripped !== text && parses(stripped) && jsonCallsTool(stripped)) return true;
    if (decoded !== text && parses(decoded)) return jsonCallsTool(decoded);
    return namesToolCall(text) || namesToolCall(decoded);
  } catch {
    return true;
  }
}

/**
 * WordPress's own path segments, its core or batch namespace (`wp/v2`, `batch/v1`), a
 * WooCommerce namespace, or WooCommerce.com's or the email editor's (`wccom-site/v3`,
 * `woocommerce-email-editor/v1`): a path a WordPress site serves, under its own REST prefix or a
 * renamed one, the routes that run the site's abilities (`wp-abilities/v1`, the MCP adapter's
 * and WooCommerce's MCP routes), and Jetpack's connection to WordPress.com (`jetpack/v4`). Each namespace the field table names is here, so a path of it that does not
 * normalize cleanly is held wherever it is served. A version counts where a slash, a space or a
 * line break follows it or the path ends: WordPress matches a route up to a final line break. A
 * `&` or `=` right after it does not count, and WordPress does not reach that route either, since
 * it encodes the path's part before it reads the route from it. A path of another API that holds
 * `wp/v1`, `batch/v1`, `wccom-site/v1` or `woocommerce-email-editor/v1` is read as WordPress's
 * too; that costs at most a question, where its path does not normalize cleanly or holds a
 * character a query parser splits on (`&`, `=`, `+`, `;`, a line break). WordPress's XML-RPC
 * endpoint (`xmlrpc.php`, with trailing dots) counts where a slash, a space or a line break follows it
 * or the path ends.
 */
const WORDPRESS_SHAPED = /(?:^|\/)(?:wp-json|index\.php)(?:\/|$)|(?:^|\/)xmlrpc\.php\.*(?:[/\s]|$)|\/wc(?:-[a-z0-9]+)*(?:\/|$)|\/(?:wp|batch|wccom-site|woocommerce-email-editor|wp-abilities|mcp-adapter|jetpack)\/v\d+(?:[/\s]|$)|\/(?:woocommerce\/mcp|mcp\/mcp-adapter-[a-z0-9-]+)(?:[/\s]|$)/i;

/**
 * Whether a bulk target's address is one a WordPress site may serve, read as
 * {@link readWriteRequest} reads a path: {@link WORDPRESS_SHAPED} on the path as sent and as
 * {@link normalizeWritePath} gives it, under any REST prefix, any WooCommerce namespace and in any
 * case. A path whose routing is not known here counts. A key that is no https address (a row of the
 * workspace, a Shopify GID) does not.
 */
export function isWordPressShapedKey(key: string): boolean {
  let parsed: URL;
  try { parsed = new URL(key); } catch { return false; }
  if (parsed.protocol !== 'https:') return false;
  const { path, ambiguous } = normalizeWritePath(parsed.pathname);
  if (ambiguous) return true;
  let decoded: string;
  try { decoded = decodeURIComponent(parsed.pathname); } catch { return true; }
  return path === '/' || WORDPRESS_SHAPED.test(decoded) || WORDPRESS_SHAPED.test(path);
}

/**
 * Read a write request the way a server that receives it may: one reading, shared by every
 * caller of {@link OUTBOUND_EFFECT_FIELDS}, so the http tool and a bulk run cannot read the same
 * request two ways. Over-reads on purpose, never under-reads:
 * - routes: the path, and the value of every `rest_route` parameter in the query, a form body or
 *   a JSON body (WordPress dispatches by that parameter over the path, `?rest_route=/wc/v3/…`);
 * - fields: every query string a server may read ({@link urlQueryStrings}, {@link queryReadings}),
 *   each body reading as JSON (its own keys), as a
 *   form and as multipart; a form, query or part name only where it is plain, and every field
 *   where one is not ({@link fieldNameRead}): how PHP renames a name is not rebuilt here; every
 *   field, and a route not read, for a body whose headers declare a content encoding or a charset
 *   it is not read in;
 * - unclear, with its reason: where the request may reach WordPress, a path that does not
 *   normalize cleanly, or holds a character a query parser splits on once WordPress rewrites the
 *   path into `rest_route=` (`&`, `=`, `+`, `;`, a line break), a `rest_route` whose value is not a
 *   plain route ({@link PLAIN_ROUTE}), and one whose value is not read (a multipart part, a query
 *   or body not read, a name that is not plain and may be `rest_route`); on any path, the name of WooCommerce's
 *   legacy API ({@link namesLegacyApi}), and a body declared as multipart not read in full.
 */
export function readWriteRequest(
  url: string, body: BodyReadings | undefined, headers?: Readonly<Record<string, string>>, allows: PluginDoorAllows = pluginDoorAllowSnapshot(),
): WriteRequestReading {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return { host: '', origin: '', routes: [], ambiguous: true, unclear: true, unclearWhy: 'route', fields: new Set(), everyField: true, metaValues: [], toolCall: false, classicCheckout: false, pluginDoors: [], doorKeys: [] }; }
  const { path, ambiguous } = normalizeWritePath(parsed.pathname);
  let decoded: string;
  try { decoded = decodeURIComponent(parsed.pathname); } catch { decoded = parsed.pathname; }
  let unclear = ambiguous || /[&=+;\r\n]/.test(decoded);
  let everyField = false;
  // A part not read may name a `rest_route`; it counts where the request may reach WordPress.
  let routeUnread = false;
  // A body declared as multipart, which a server parses as such, that was not read in full (too
  // large, or a part not read) may name any field, on any path.
  let partUnread = false;
  // A name that is not plain may be read as `rest_route` (`fieldNameRead`): the request may reach
  // WordPress, wherever it is sent.
  let routeNamed = false;
  const routes = [path];
  const fields = new Set<string>();
  const jsonBodies: unknown[] = [];
  const metaValues: unknown[] = [];
  let toolCall = false;
  let wcAjaxInBody = false;
  let restRouteUnread = false;
  // The bodies a server may read as a form, as the door's name is read from them (`pluginDoorNameOf`).
  const formBodies: FormBody[] = [];
  const addRoute = (value: string): void => {
    const route = normalizeWritePath(value.startsWith('/') ? value : `/${value}`);
    routes.push(route.path);
    if (route.ambiguous || !PLAIN_ROUTE.test(value)) unclear = true;
  };
  /**
   * A form, query or part name: what it sets, or, for a name that is not plain, every field. Only
   * PHP renames a name, and PHP reads a body as a form or as parts only under a type that says so
   * (`phpParses` false): there a name that is not plain names nothing, and a plain one itself.
   */
  const readName = (key: string, phpParses = true): 'rest_route' | 'other' => {
    const read = fieldNameRead(key);
    if (read === 'none') return 'other';
    if (read === 'unread' || read === 'unread_route') {
      if (!phpParses) return 'other';
      everyField = true;
      if (read === 'unread_route') { routeUnread = true; routeNamed = true; }
      return 'other';
    }
    fields.add(key);
    // A form or query `meta_data` is not read entry by entry; its value counts as an entry not read.
    if (key === 'meta_data') metaValues.push(null);
    return key === 'rest_route' ? 'rest_route' : 'other';
  };
  const readNamed = (params: URLSearchParams, phpParses = true): void => {
    for (const [key, value] of params) if (readName(key, phpParses) === 'rest_route') addRoute(value);
  };
  for (const search of urlQueryStrings(url)) {
    if (search === UNREAD_QUERY) { everyField = true; routeUnread = true; continue; }
    for (const params of queryReadings(search)) readNamed(params);
  }
  const jsonAlone = declaredJsonAlone(headers);
  // A server parses a body as multipart only under a multipart type, and then always in the strict
  // shape here; without a Content-Type it may guess, so a body that mentions a part header is read
  // as one then too.
  const types = contentTypeValues(headers);
  const declaredMultipart = types.some(declaresMultipart);
  const mayBeMultipart = types.length === 0 || declaredMultipart || contentTypeAliased(headers);
  // The types under which PHP fills its form fields from the body: a form, or parts. WordPress's
  // REST API parses a body whose type it does not know as a form too, with PHP's `parse_str`.
  // Read the other way round, so that what is not known counts: a body is not read as a form only
  // where every type is one WordPress knows ({@link wordpressContentType}) and none is the form
  // type. A Content-Type sent under another spelling may be any of them.
  const aliased = contentTypeAliased(headers);
  const phpReadsForm = aliased || types.length === 0 || types.some((t) => {
    const known = wordpressContentType(t);
    return known === null || known.includes('application/x-www-form-urlencoded');
  });
  const phpReadsParts = aliased || declaredMultipart;
  const declaredUnread = encodedBody({ ...headers }) || foreignCharset(types.join(', ').toLowerCase());
  for (const text of body === undefined ? [] : typeof body === 'string' ? [body] : body) {
    // A body is read here as UTF-8 text, as sent. One whose headers declare a content encoding
    // other than identity, or a charset it is not read in ({@link foreignCharset}), may be read by
    // its server as other text, with other fields: every field of the table counts, and a route
    // it names is not read. It is still read as written below; that only adds fields.
    if (text !== '' && declaredUnread) { everyField = true; routeUnread = true; }
    // The form and multipart readings cost time in the size of the body; a body over the bound is
    // read only as JSON, and only when it is declared as JSON alone. Otherwise it is not read.
    const large = text.length > GATE_READ_MAX_BYTES || sentBytes(text) > GATE_READ_MAX_BYTES;
    let parses = false;
    toolCall ||= bodyCallsTool(text);
    if (!large || jsonAlone) {
      try { jsonBodies.push(JSON.parse(text) as unknown); parses = true; } catch { /* not JSON: read as a form below */ }
    }
    // Declared as JSON alone and parsing as JSON: no server here reads it as a form.
    if (jsonAlone && parses) continue;
    // WordPress reads its query variables from a form body too, `wc-ajax` among them.
    wcAjaxInBody ||= WC_AJAX_WORD.test(text);
    // A body too large to take apart may still name a `rest_route`, which WordPress reads from a
    // form body on any path: the route it names is not known, so a plugin's may be among them.
    if (large) { everyField = true; routeUnread = true; partUnread ||= declaredMultipart; restRouteUnread ||= REST_ROUTE_WORD.test(text); formBodies.push({ text, whole: false }); continue; }
    for (const params of queryReadings(text)) readNamed(params, phpReadsForm);
    const parts = mayBeMultipart ? multipartParts(text, declaredMultipart ? types : null) : { names: [], unread: false };
    formBodies.push({ text, whole: !parts.unread && parts.names.length === 0 });
    if (parts.unread) { everyField = true; routeUnread = true; partUnread ||= declaredMultipart; }
    // A part's value is not read: a part named `rest_route` names a route not read.
    for (const name of parts.names) if (readName(name, phpReadsParts) === 'rest_route') routeUnread = true;
  }
  for (const json of jsonBodies) {
    if (!isObjectValue(json)) continue;
    for (const [key, value] of Object.entries(json)) {
      if (key.toLowerCase() === 'rest_route' && typeof value === 'string') addRoute(value);
    }
  }
  for (const json of jsonBodies) for (const name of jsonFieldNames(json)) fields.add(name);
  for (const json of jsonBodies) metaValues.push(...jsonMetaValues(json));
  // Only a request that may reach WordPress is unclear for these reasons: elsewhere a `+` or `;`
  // in a path is plain data, and a write there keeps its grant.
  // A path that does not normalize cleanly is read every way a server may decode it: WordPress
  // decodes its path once more when its rewrite does not match the path as sent.
  const wordpress = path === '/' || WORDPRESS_SHAPED.test(decoded) || fields.has('rest_route') || routeNamed ||
    routes.slice(1).some((r) => WORDPRESS_SHAPED.test(r)) ||
    (ambiguous && withinReadingBudget(() => [...serverReadings(parsed.pathname)].some((r) => WORDPRESS_SHAPED.test(r)), () => true));
  const legacyApi = namesLegacyApi(url, parsed, body);
  const routeUnclear = (unclear || routeUnread) && wordpress;
  const unclearWhy: UnclearWhy | null = legacyApi ? 'legacy_api' : partUnread ? 'part_unread' : routeUnclear ? 'route' : null;
  const classicCheckout = namesClassicCheckout(url, parsed, body);
  const origin = approvalOrigin(parsed);
  // The one place the owner's doors are read: each door the request goes through is named
  // (`pluginDoorNameOf`), and a door whose name the owner let be treated like any other write on
  // this shop no longer holds it. A door whose name is not read exactly, or that takes payments,
  // holds it whatever the owner allowed.
  const doorKeys = pluginDoorsOf(url, parsed, routes, wcAjaxInBody, restRouteUnread)
    .map((door) => ({ door, name: pluginDoorNameOf(door, { url, parsed, path, ambiguous, routes, restRouteUnread, formBodies }) }));
  const pluginDoors = doorKeys
    .filter(({ door, name }) => name === null || isPaymentDoorName(name) || !allows.has(pluginDoorAllowKey(origin, door, name)))
    .map(({ door }) => door);
  return { host: normalizeApprovalHost(parsed.hostname), origin, routes, ambiguous, unclear: unclearWhy !== null, unclearWhy, fields, everyField, metaValues, toolCall, classicCheckout, pluginDoors, doorKeys };
}

/**
 * `wc-api` anywhere in the URL or a body, in any case, each character as written or escaped
 * (`%2d`, `%252d`, `%u002d`, `\u002d`). WooCommerce's legacy API takes its route from query
 * variables of that name on any path, in a query or a form body; the request is not taken apart
 * to find them, so a value that only mentions the word counts too. The URL is read as written and
 * as parsed, which is the form that is sent.
 */
const LEGACY_API_WORD = new RegExp(escapedWord('wc-api'), 'i');

/**
 * A word as a pattern that reads each of its characters as written or escaped (`%2d`, `%252d`,
 * `%u002d`, `-`), a letter in either case; an `_` also as each character PHP turns into one
 * in a field name (`.`, a space, `+` for a space in a form, `[`), each as written or escaped,
 * unless `renamed` is false: a value is not renamed.
 */
function escapedWord(word: string, renamed = true): string {
  const escaped = (chars: readonly string[]): string => {
    // A letter escaped in either case: `%41` is `A`.
    const hex = `(?:${[...new Set(chars.flatMap((c) => [c, c.toUpperCase()]))].map((l) => l.charCodeAt(0).toString(16).padStart(2, '0')).join('|')})`;
    return `%(?:25)*${hex}|%u00${hex}|\\\\u00${hex}`;
  };
  return [...word].map((c) => (c === '_' && renamed
    ? `(?:[_. +[]|${escaped(['_', '.', ' ', '+', '['])})`
    : `(?:${c.replace(/[-.]/g, '\\$&')}|${escaped([c])})`)).join('');
}

/**
 * The names of WooCommerce's classic checkout ({@link WriteRequestReading.classicCheckout}) in a
 * URL or a body: the checkout form's fields (`woocommerce_checkout_place_order`,
 * `woocommerce_checkout_update_totals`), the checkout's admin-ajax action (`woocommerce_checkout`,
 * a value, so only with its `_`) and the pay form's field (`woocommerce_pay`), each as a whole
 * name, and not where it is the key
 * inside a bracket (`x[woocommerce_pay]`), which PHP keeps under another field. Read as
 * {@link LEGACY_API_WORD} is: the request is not taken apart, so a value that only mentions one
 * counts too.
 */
const CLASSIC_CHECKOUT_WORD = new RegExp(
  `(?<!\\[)(?:${escapedWord('woocommerce_checkout', false)}|${escapedWord('woocommerce_checkout')}(?:${escapedWord('_place_order')}|${escapedWord('_update_totals')})|${escapedWord('woocommerce_pay')})(?![a-z0-9_])`,
  'i',
);
const WC_AJAX_WORD = new RegExp(escapedWord('wc-ajax'), 'i');
/** A `wc-ajax` action read as plain: any other may be the checkout once WordPress cleans it. */
const PLAIN_WC_AJAX = /^[a-z0-9_-]+$/;

/**
 * Whether a request may run WooCommerce's classic checkout, on any host and path: it names one of
 * {@link CLASSIC_CHECKOUT_WORD} anywhere in its URL, a query string a server may read in it, or a
 * body; or it names `wc-ajax` in one of those parts of its URL and
 * a query a server reads gives that key a value that is the checkout, or one that is not plain,
 * which WordPress may clean into the checkout. A query not read counts as the checkout.
 */
function namesClassicCheckout(url: string, parsed: URL, body: BodyReadings | undefined): boolean {
  const searches = urlQueryStrings(url);
  const urlTexts = [url, parsed.href, ...searches];
  if (urlTexts.some((text) => CLASSIC_CHECKOUT_WORD.test(text))) return true;
  for (const text of body === undefined ? [] : typeof body === 'string' ? [body] : body) if (CLASSIC_CHECKOUT_WORD.test(text)) return true;
  if (!urlTexts.some((text) => WC_AJAX_WORD.test(text))) return false;
  for (const search of searches) {
    if (search === UNREAD_QUERY) return true;
    for (const params of queryReadings(search)) {
      for (const [key, value] of params) {
        if (queryKeyName(key) !== 'wc-ajax') continue;
        const action = value.trim().toLowerCase();
        if (!PLAIN_WC_AJAX.test(action) || action === 'checkout') return true;
      }
    }
  }
  return false;
}
/** admin-ajax's and admin-post's endpoints, named anywhere in a URL, each character as written or escaped. */
const ADMIN_AJAX_WORD = new RegExp(`${escapedWord('admin-ajax')}|${escapedWord('admin-post')}`, 'i');
/**
 * WooCommerce's own resources under its versioned REST namespaces (`wc/v1` to `wc/v4`), as
 * WooCommerce 11.3 serves them. Its routes for a payment provider's buttons and standard checkout
 * are left out: they take a payment.
 */
const WC_CORE_RESOURCES = [
  'coupons', 'customers', 'data', 'marketplace', 'orders', 'payment_gateways', 'pickup-locations', 'products',
  'refunds', 'reports', 'settings', 'shipping', 'shipping_methods', 'system_status', 'taxes', 'variations',
  'webhooks', 'fulfillments', 'order-notes', 'shipping-zone-method', 'shipping-zones',
].join('|');
/**
 * A REST route WordPress or WooCommerce serves itself, in lower case and without its prefix: the
 * namespaces of WordPress 7.2 and WooCommerce 11.3, Jetpack's connection, and below WooCommerce's
 * versioned namespaces only its own resources ({@link WC_CORE_RESOURCES}): a plugin registers
 * routes of its own under those too. A route below one of those resources counts as the
 * resource's, a plugin's own included: the field table reads what those routes set. The store
 * cart's extensions route runs the update a plugin registered for it, so it counts as a plugin's.
 * A plugin's custom content under `wp/v2` is content and counts as WordPress's. WooCommerce's
 * point-of-sale and commerce-protocol namespaces are left out: they place orders. What the routes
 * here set off is the field table's.
 */
const CORE_REST_ROUTE = new RegExp(`^/(?:${[
  'wp/v2(?:/.*)?', 'batch/v1', 'oembed/1\\.0(?:/.*)?', 'wp-abilities/v1(?:/.*)?', 'wp-block-editor/v1(?:/.*)?', 'wp-site-health/v1(?:/.*)?',
  'wc/v[1-4]', `wc/v[1-4]/(?:${WC_CORE_RESOURCES})(?:/.*)?`, 'wc/store(?:/v1)?(?:/(?:batch|checkout|order|products|shopper-lists)(?:/.*)?|/cart(?:/(?!extensions(?:/|$)).*)?)?',
  'wc/private(?:/.*)?', 'wc-admin(?:-email)?(?:/.*)?', 'wc-analytics(?:/.*)?', 'wc-push-notifications(?:/.*)?', 'wc-site-health/v1(?:/.*)?',
  'wc-telemetry(?:/.*)?', 'wccom-site/v3(?:/.*)?', 'woocommerce-email-editor/v1(?:/.*)?', 'woocommerce(?:/mcp(?:/.*)?)?', 'jetpack/v4(?:/.*)?',
].join('|')})?$`);
/** A path under WordPress's REST prefix: the route after it (none for the prefix alone, which is WordPress's index). */
const REST_PREFIXED = /(?:^|\/)wp-json(\/.*)?$/;
/** `rest_route` named anywhere in a text, each character as written or escaped, as PHP may rename it. */
const REST_ROUTE_WORD = new RegExp(escapedWord('rest_route'), 'i');

/**
 * The plugin doors a write goes through ({@link WriteRequestReading.pluginDoors}), on any host:
 * - `wc-ajax` named anywhere in its URL or in a body a server may read as a form, whatever the
 *   action: WooCommerce runs a plugin's own action under that name as its own;
 * - admin-ajax's or admin-post's endpoint named in its URL, whatever the action;
 * - a REST route, under WordPress's prefix or as a `rest_route`, outside {@link CORE_REST_ROUTE},
 *   and a `rest_route` named in a body too large to take apart, whose route is not known.
 * A route under a renamed prefix is read only where its namespace is WordPress's or WooCommerce's.
 */
function pluginDoorsOf(url: string, parsed: URL, routes: readonly string[], wcAjaxInBody: boolean, restRouteUnread: boolean): PluginDoor[] {
  const doors: PluginDoor[] = [];
  const urlTexts = [url, parsed.href, ...urlQueryStrings(url)];
  if (wcAjaxInBody || urlTexts.some((text) => WC_AJAX_WORD.test(text))) doors.push('wc_ajax');
  if (urlTexts.some((text) => ADMIN_AJAX_WORD.test(text))) doors.push('admin_ajax');
  const restRoutes = routes.map((route, i) => (i === 0 ? REST_PREFIXED.exec(route)?.[1] : route));
  if (restRouteUnread || restRoutes.some((route) => route !== undefined && !CORE_REST_ROUTE.test(route))) doors.push('rest');
  return doors;
}

/**
 * Whether a write goes through a plugin's own door ({@link WriteRequestReading.pluginDoors}),
 * whatever else holds it: for the way out a run that cannot ask is told. A read never does.
 */
export function goesThroughPluginDoor(url: string, method: string, body: BodyReadings | undefined, headers?: Readonly<Record<string, string>>, allows?: PluginDoorAllows): boolean {
  return !isReadMethod(method.toUpperCase()) && readWriteRequest(url, body, headers, allows).pluginDoors.length > 0;
}

/**
 * The doors the owner lets be treated like any other write, each on one shop, as the engine read
 * them last ({@link setPluginDoorAllowSource}): keys of {@link pluginDoorAllowKey}. Read as one
 * snapshot per reading of a request ({@link readWriteRequest}), the same for the chat, a task, a
 * workflow and a bulk run.
 */
export type PluginDoorAllows = ReadonlySet<string>;

const NO_DOOR_ALLOWS: PluginDoorAllows = new Set<string>();
/** No door treated like other writes: what a reading takes for a call the owner's yes does not cover. */
export const NO_PLUGIN_DOOR_ALLOWS: PluginDoorAllows = NO_DOOR_ALLOWS;
let doorAllowSource: (() => PluginDoorAllows) | null = null;

/**
 * Where the owner's doors are read from: set by the engine when its database opens, and cleared
 * with `null`. Without a source, or when it fails, no door is allowed: every door holds.
 */
export function setPluginDoorAllowSource(source: (() => PluginDoorAllows) | null): void {
  doorAllowSource = source;
}

/** Clear the source, if it is still `source`: an engine that shuts down takes back only its own. */
export function releasePluginDoorAllowSource(source: () => PluginDoorAllows): void {
  if (doorAllowSource === source) doorAllowSource = null;
}

/** The owner's doors as they stand now ({@link PluginDoorAllows}); none when they cannot be read. */
export function pluginDoorAllowSnapshot(): PluginDoorAllows {
  try {
    return doorAllowSource?.() ?? NO_DOOR_ALLOWS;
  } catch {
    return NO_DOOR_ALLOWS;
  }
}

/** The key of one door on one shop in {@link PluginDoorAllows}. Compared exactly, never as a prefix. */
export function pluginDoorAllowKey(host: string, door: PluginDoor, name: string): string {
  return JSON.stringify([host, door, name]);
}

/**
 * Doors that take payments or place orders for payment providers: no answer lets them be treated
 * like other writes. Read from the door's name, in lower case and with `-` read as `_`: Stripe,
 * PayPal (its PayPal Payments plugin's `ppc-` actions and `ppcp` routes), Mollie, Payrexx and
 * TWINT, wherever the provider's name stands in it, and `ppc_`/`ppcp` at the start of a name or
 * of one of its segments. A conservative list of names, not read from the plugins: a door of
 * another payment plugin is not on it.
 */
const PAYMENT_DOOR_NAME = /stripe|paypal|mollie|payrexx|twint|(?:^|\/)ppc(?:p|_)/;

/** Whether a door's name is one of {@link PAYMENT_DOOR_NAME}'s. */
export function isPaymentDoorName(name: string): boolean {
  return PAYMENT_DOOR_NAME.test(name.toLowerCase().replace(/-/g, '_'));
}

/** A body a server may read as a form, for a door's name: `whole` when no part of it is left unread. */
interface FormBody { readonly text: string; readonly whole: boolean }

/** What {@link pluginDoorNameOf} reads a door's name from, as {@link readWriteRequest} read the request. */
interface DoorNameReading {
  readonly url: string;
  readonly parsed: URL;
  readonly path: string;
  readonly ambiguous: boolean;
  readonly routes: readonly string[];
  readonly restRouteUnread: boolean;
  readonly formBodies: readonly FormBody[];
}

/** `wc-ajax` named anywhere, each character as written or escaped, every time it stands in a text. */
const WC_AJAX_WORDS = new RegExp(escapedWord('wc-ajax'), 'gi');
/** admin-ajax's and admin-post's endpoints, every time they stand in a text. */
const ADMIN_AJAX_WORDS = new RegExp(ADMIN_AJAX_WORD.source, 'gi');
/** An admin-ajax action as a name: plain, as WordPress names its hooks. */
const PLAIN_DOOR_ACTION = /^[A-Za-z0-9_-]+$/;
/** A REST namespace as a name: plain segments. */
const PLAIN_NAMESPACE = /^[a-z0-9._-]+(?:\/[a-z0-9._-]+)*$/;
/**
 * The first segments WordPress's and WooCommerce's own routes stand under ({@link CORE_REST_ROUTE}):
 * several plugins register routes beneath them too, so a route there is never named, with or
 * without a version. So is any first segment `wp-` or `wc-` begins. WooCommerce's point-of-sale
 * and commerce-protocol namespaces (`wc/pos/v1` and the like) stand under `wc` and place orders,
 * as a payment provider's doors do: they are held, and never offered. `ucp` and `agent-readiness`
 * are named on their own as well, should such a namespace stand outside `wc`. So is `wpcom`:
 * Jetpack registers several of its modules there on a site of its own, memberships and payments
 * among them, so one yes for `wpcom/v2` would lift them all.
 */
const CORE_REST_FIRST_SEGMENTS: ReadonlySet<string> = new Set([
  'wp', 'batch', 'oembed', 'wc', 'wccom-site', 'woocommerce', 'woocommerce-email-editor', 'jetpack',
  'wpcom', 'ucp', 'agent-readiness',
]);
function isCoreRestFirstSegment(segment: string): boolean {
  return CORE_REST_FIRST_SEGMENTS.has(segment) || segment.startsWith('wp-') || segment.startsWith('wc-');
}

function countOf(words: RegExp, text: string): number {
  return text.match(words)?.length ?? 0;
}

/**
 * The value a query key has in one part of a request (its query, or one form body), as every
 * reading of it gives that key ({@link queryReadings}, keys as {@link queryKeyName} names them),
 * trimmed and otherwise as sent: WordPress runs an action's hook by its name as written, so
 * `ACME_X` is another hook than `acme_x`. `null` when the key stands more than once in the part.
 * `undefined` when it does not stand there.
 */
function valuesOfKey(search: string, key: string): Set<string> | null | undefined {
  if ([...new URLSearchParams(search).keys()].filter((k) => queryKeyName(k) === key).length > 1) return null;
  const values = new Set<string>();
  for (const params of queryReadings(search)) for (const [k, v] of params) if (queryKeyName(k) === key) values.add(v.trim());
  return values.size === 0 ? undefined : values;
}

/**
 * The one value of `key` across the request's query and the bodies read as forms, or null: when it
 * stands twice in one part, has two values in any reading, a part is not read whole, or it stands
 * nowhere. `words`, where given, must stand in each part exactly as often as the key does, so an
 * escaped or renamed spelling the key is not read under leaves no name.
 */
function oneValueOf(reading: DoorNameReading, key: string, words?: RegExp): string | null {
  const searches = urlQueryStrings(reading.url);
  // A path that decodes a `?` of its own carries a query a server may read too.
  if (searches.length !== 1) return null;
  const query = reading.parsed.search.slice(1);
  const found = new Set<string>();
  const take = (values: Set<string> | null | undefined): boolean => {
    if (values === null) return false;
    for (const v of values ?? []) found.add(v);
    return true;
  };
  if (!take(valuesOfKey(query, key))) return null;
  if (words !== undefined) {
    const inQuery = [...new URLSearchParams(query).keys()].filter((k) => queryKeyName(k) === key).length;
    if (countOf(words, reading.url) !== inQuery || countOf(words, reading.parsed.href) !== inQuery) return null;
  }
  for (const body of reading.formBodies) {
    const inBody = [...new URLSearchParams(body.text).keys()].filter((k) => queryKeyName(k) === key).length;
    if (!body.whole) { if (words === undefined || countOf(words, body.text) > 0) return null; continue; }
    if (words !== undefined && countOf(words, body.text) !== inBody) return null;
    if (!take(valuesOfKey(body.text, key))) return null;
  }
  if (found.size !== 1) return null;
  const [value] = [...found] as [string];
  return value;
}

/**
 * The name of a door a write goes through, read exactly, or null where it is not: the key the
 * owner's yes is stored under ({@link PluginDoorAllows}), with the shop it is on.
 * - `wc_ajax`: the action of its `wc-ajax` key, standing once in its query or a form body, the
 *   same in both where it stands in both, and nowhere else (an escaped or renamed spelling, or a
 *   body not read whole, leaves no name);
 * - `admin_ajax`: the `action` of a request to the path `admin-ajax.php`, named nowhere else in the
 *   URL, read from its query and its form bodies as for `wc_ajax`; admin-post's endpoint runs other
 *   hooks and is not named;
 * - `rest`: the namespace of its one REST route, under WordPress's prefix or as a `rest_route` but
 *   not both: the route's segments up to and including the first version segment (`v2`), else its
 *   first segment. A route under a first segment of WordPress's or WooCommerce's own
 *   ({@link isCoreRestFirstSegment}), where several plugins register routes, is not named; nor is a
 *   route that names a payment provider anywhere ({@link isPaymentDoorName}), so its door is held
 *   whatever was allowed for its namespace.
 * An action is compared as sent, escapes read and spaces trimmed: its hook's name is case-sensitive.
 * A REST route is read in lower case, as the door itself is ({@link normalizeWritePath}), so a
 * route escaped or in capitals is the same name. A WordPress network in subfolders of one host
 * shares that host, so its sites share one name.
 */
function pluginDoorNameOf(door: PluginDoor, reading: DoorNameReading): string | null {
  if (door === 'wc_ajax') {
    const action = oneValueOf(reading, 'wc-ajax', WC_AJAX_WORDS);
    return action !== null && PLAIN_DOOR_ACTION.test(action) ? action : null;
  }
  if (door === 'admin_ajax') {
    if (reading.ambiguous || !reading.path.endsWith('/admin-ajax.php')) return null;
    if (countOf(ADMIN_AJAX_WORDS, reading.url) !== 1 || countOf(ADMIN_AJAX_WORDS, reading.parsed.href) !== 1) return null;
    const action = oneValueOf(reading, 'action');
    return action !== null && PLAIN_DOOR_ACTION.test(action) ? action : null;
  }
  if (reading.restRouteUnread || reading.ambiguous) return null;
  const prefixed = REST_PREFIXED.exec(reading.routes[0] ?? '');
  const candidates = [...(prefixed === null ? [] : [prefixed[1] ?? '/']), ...reading.routes.slice(1)];
  if (candidates.length !== 1) return null;
  const segments = candidates[0]!.split('/').filter((segment) => segment !== '');
  if (segments.length === 0 || isCoreRestFirstSegment(segments[0]!) || isPaymentDoorName(segments.join('/'))) return null;
  const version = segments.findIndex((segment) => /^v\d+$/.test(segment));
  const namespace = (version === -1 ? segments.slice(0, 1) : segments.slice(0, version + 1)).join('/');
  if (!PLAIN_NAMESPACE.test(namespace) || CORE_REST_ROUTE.test(`/${namespace}`)) return null;
  return namespace;
}

/** One door on one shop: the key of the owner's yes ({@link PluginDoorAllows}), as the question offers it. */
export interface PluginDoorOnHost {
  /** The service as an approval names it ({@link approvalOrigin}). */
  readonly host: string;
  readonly door: PluginDoor;
  readonly name: string;
}

/**
 * The door a write may offer to treat like any other write on its shop ({@link PluginDoorOnHost}), or
 * null: it goes through exactly one door, whose name is read exactly, that is not a payment
 * provider's ({@link isPaymentDoorName}), and nothing but that door holds it (no path or field of
 * the table, no checkout, nothing unclear, no delete). What the http tool holds besides (a
 * connected account, a GraphQL mutation, a mandate's session) it checks itself.
 */
export function pluginDoorOffer(url: string, method: string, body: BodyReadings | undefined, headers?: Readonly<Record<string, string>>): PluginDoorOnHost | null {
  if (isReadMethod(method.toUpperCase()) || isOutboundEffectWrite(url, method)) return null;
  if (deletes(method, headers, url, body)) return null;
  const reading = readWriteRequest(url, body, headers, NO_DOOR_ALLOWS);
  if (reading.doorKeys.length !== 1) return null;
  const { door, name } = reading.doorKeys[0]!;
  if (name === null || isPaymentDoorName(name)) return null;
  if (effectOfReading({ ...reading, pluginDoors: [] }, false) !== null) return null;
  return { host: reading.origin, door, name };
}

/**
 * Why a read of `url` (a GET or a HEAD) can run a plugin's action, as a write there would
 * ({@link PLUGIN_DOOR_SAYS}, {@link UNCLEAR_SAYS}); none where it cannot. admin-ajax, admin-post and
 * wc-ajax call the action a request names for a GET as for a POST, and a handler that acts on
 * query values (a payment return that settles an order) runs on a read. WooCommerce's legacy API
 * (`wc-api`) runs its handler for a GET too. A plugin's REST route (any route outside
 * {@link CORE_REST_ROUTE}) runs a GET where the plugin registered one, a payment return among
 * them, and no list of names tells which plugins do: every such route read counts. WordPress's
 * and WooCommerce's own routes, which models read shops through, do not. A route is read under
 * `wp-json` or as a `rest_route`; under a prefix a site renamed, a plugin's route is not read
 * ({@link pluginDoorsOf}), and a read of it is not counted. Read with no
 * door allowed (a route WordPress may serve other than the one read counts, as for a write): the
 * owner's yes that treats a door like other writes is a yes for writes, and a read
 * through the door is not the same promise.
 */
export function doorReadReasons(url: string, headers?: Readonly<Record<string, string>>): readonly string[] {
  const reading = readWriteRequest(url, undefined, headers, NO_DOOR_ALLOWS);
  const says = new Set<string>();
  if (reading.unclearWhy === 'legacy_api') says.add(UNCLEAR_SAYS.legacy_api);
  // A route WordPress may serve that is not the one read (a key PHP renames to `rest_route`, a
  // path it decodes otherwise), as for a write ({@link outboundEffectReasons}): a plugin's may be it.
  if (reading.unclearWhy === 'route' || mayReachTwoRoutes(reading)) says.add(UNCLEAR_SAYS.route);
  for (const { door } of reading.doorKeys) says.add(PLUGIN_DOOR_SAYS[door]);
  return [...says];
}

function namesLegacyApi(url: string, parsed: URL, body: BodyReadings | undefined): boolean {
  if (LEGACY_API_WORD.test(url) || LEGACY_API_WORD.test(parsed.href)) return true;
  for (const text of body === undefined ? [] : typeof body === 'string' ? [body] : body) if (LEGACY_API_WORD.test(text)) return true;
  return false;
}

const isObjectValue = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The `meta_data` values of a parsed JSON body, under any case of the name. */
function jsonMetaValues(body: unknown): unknown[] {
  if (!isObjectValue(body)) return [];
  return Object.keys(body).filter((k) => k.toLowerCase() === 'meta_data').map((k) => body[k]);
}

/** The field names a parsed JSON body sets, lower case: its own keys. */
function jsonFieldNames(body: unknown): string[] {
  return isObjectValue(body) ? Object.keys(body).map((n) => n.toLowerCase()) : [];
}

/**
 * A Content-Type value as WordPress's REST API reads it (`WP_REST_Request::get_content_type`): the
 * part before its first `;`, trimmed, in lower case; null where that is empty, `0` or holds no
 * `/`, a type WordPress does not know, so it parses the body as a form.
 */
function wordpressContentType(value: string): string | null {
  const type = value.split(';', 1)[0]!.trim().toLowerCase();
  return type === '' || type === '0' || !type.includes('/') ? null : type;
}

/** A plain field name: lower-case letters, digits and `_`, which every server reads as written. */
const PLAIN_NAME = /^[a-z0-9_]+$/;
/** A plain route: `/`, then lower-case letters, digits, `_`, `/`, `.` and `-`. */
const PLAIN_ROUTE = /^\/[a-z0-9_/.-]*$/;

/**
 * How a form, query or multipart name is read, without rebuilding how PHP renames one (`.`,
 * whitespace, brackets, a NUL): a plain name ({@link PLAIN_NAME}) as itself; an empty name as
 * none, which PHP drops; any other name as one whose field is not known, so every field counts,
 * and as one that may be `rest_route` where its letters and digits, in any case, spell
 * `restroute` anywhere in it.
 */
function fieldNameRead(key: string): 'plain' | 'none' | 'unread' | 'unread_route' {
  if (key === '') return 'none';
  if (PLAIN_NAME.test(key)) return 'plain';
  return key.toLowerCase().replace(/[^a-z0-9]/g, '').includes('restroute') ? 'unread_route' : 'unread';
}

/** Why a reading is unclear ({@link WriteRequestReading}). */
type UnclearWhy = 'route' | 'legacy_api' | 'part_unread';
/** The fixed text a request that is unclear gets, by its reason, shown and named as the table's is. */
export const UNCLEAR_SAYS: Readonly<Record<UnclearWhy, string>> = {
  route: 'WordPress may route this request to another resource than its address names',
  legacy_api: 'WooCommerce\'s legacy API may act on this request',
  part_unread: 'a part of this request cannot be read here, so what it sets is not known',
};

/** The fixed text a write that calls a tool of an MCP server gets ({@link WriteRequestReading.toolCall}). */
export const TOOL_CALL_SAYS = 'A tool call to an MCP server runs a tool the server offers, with an effect lynox cannot read: on a WordPress site it can change a product\'s stock, or change an order\'s status or add a customer note to it, which can email the customer';

/**
 * The entries of {@link OUTBOUND_EFFECT_FIELDS} on a reading's routes, in table order. A path that
 * does not normalize cleanly counts for the entries bound to its host, as in
 * `isOutboundEffectWrite`; the host-less WooCommerce entries are caught by `unclear`.
 */
function entriesOnPath(reading: WriteRequestReading, deleting: boolean): readonly OutboundEffectField[] {
  return OUTBOUND_EFFECT_FIELDS.filter((entry) => (entry.deleteOnly !== true || deleting)
    && (entry.host === undefined || entry.host === reading.host)
    && (reading.routes.some((route) => entry.path.test(route)) || (reading.ambiguous && entry.host !== undefined)));
}

/** The first entry of {@link OUTBOUND_EFFECT_FIELDS} a reading meets, or null. */
function effectOfReading(reading: WriteRequestReading, deleting: boolean): OutboundEffectHit | null {
  const onPath = entriesOnPath(reading, deleting);
  for (const entry of onPath) {
    const fields = entry.fields;
    if (fields === 'any') return { field: null, effect: entry.effect, says: entry.says };
    const field = reading.everyField ? fields[0] : fields.find((f) => reading.fields.has(f));
    if (field !== undefined) return { field, effect: entry.effect, says: entry.says };
  }
  for (const entry of onPath) {
    const meta = entry.meta;
    if (meta === undefined || entry.fields === 'any') continue;
    const fields = entry.fields;
    // A part not read may carry an entry too.
    const metaField = reading.everyField ? 'meta_data' : reading.metaValues.map((v) => metaDataField(v, fields, meta)).find((f) => f !== null);
    if (metaField !== undefined) return { field: metaField, effect: entry.effect, says: entry.says };
  }
  if (reading.classicCheckout) return { field: null, effect: 'money', says: STORE_CHECKOUT_SAYS };
  if (reading.toolCall) return { field: 'method', effect: 'third_party_mail', says: TOOL_CALL_SAYS };
  if (reading.unclear) return { field: null, effect: 'data_to_third_party', says: UNCLEAR_SAYS[reading.unclearWhy ?? 'route'] };
  // A plugin's door last: what is more precise about the request says it first.
  const door = reading.pluginDoors[0];
  if (door !== undefined) return { field: null, effect: 'money', says: PLUGIN_DOOR_SAYS[door] };
  return null;
}

/**
 * The field a WooCommerce `meta_data` value sets, as {@link OutboundEffectField.meta} reads it, or
 * null. A key with a leading `_` is one the data store may keep for itself (the order store reads
 * `_customer_user` as the order's customer, and `_stock` is the product's quantity), so every such
 * key counts, as `meta_data`; a key that names one of `fields` counts as that field. What the check
 * cannot read counts as `meta_data` too: a value that is not a list, an entry that is not an
 * object, a key that is not text.
 */
function metaDataField(value: unknown, fields: readonly string[], meta: 'reserved' | 'any'): string | null {
  if (!Array.isArray(value)) return 'meta_data';
  if (meta === 'any' && value.length > 0) return 'meta_data';
  for (const item of value as unknown[]) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return 'meta_data';
    const key = (item as Record<string, unknown>)['key'];
    if (typeof key !== 'string') return 'meta_data';
    const name = key.trim().toLowerCase();
    const bare = name.replace(/^_+/, '');
    // The table's own name where the key names one of its fields, never the caller's text.
    const named = fields.find((f) => f === bare);
    if (named !== undefined) return named;
    if (bare !== name) return 'meta_data';
  }
  return null;
}

/** Percent-decode every `%XX` run the way a WHATWG server reads it: the bytes as UTF-8, a byte
 *  that is not valid UTF-8 as U+FFFD, and a malformed `%` (`%zz`) kept as it is. Not
 *  `decodeURIComponent`, which throws on the first invalid byte: a run it gave up on stayed
 *  encoded, so one `%FF` before an encoded secret hid the whole secret from the mask while the
 *  server still read it. `ignoreBOM`, so a leading `%EF%BB%BF` is decoded, not dropped. */
const UTF8_REPLACING = new TextDecoder('utf-8', { ignoreBOM: true });
function lenientDecode(text: string): string {
  return text.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) =>
    UTF8_REPLACING.decode(Uint8Array.from(run.slice(1).split('%'), (hex) => parseInt(hex, 16))));
}

/** The same runs read the way a server that does not assume UTF-8 reads them, in the two
 *  single-byte forms in use: ISO-8859-1, one byte one character (`%E9` is `é`, `%80` is
 *  U+0080), and windows-1252, which is what `TextDecoder('latin1')` really decodes and which
 *  reads `%80` as `€`. They differ only in 0x80-0x9F. */
function latin1Decode(text: string): string {
  return text.replace(/%[0-9a-fA-F]{2}/g, (byte) => String.fromCharCode(parseInt(byte.slice(1), 16)));
}
const WINDOWS_1252 = new TextDecoder('windows-1252');
function windows1252Decode(text: string): string {
  return text.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) =>
    WINDOWS_1252.decode(Uint8Array.from(run.slice(1).split('%'), (hex) => parseInt(hex, 16))));
}

/** `%uXXXX` read as the UTF-16 code unit it names, the way IIS and JavaScript's `unescape` read
 *  it; a surrogate pair written as two escapes becomes the one character. The hex digits in either
 *  case, and the `u` too, as {@link queryReadings} reads it: more than those two readers take, and
 *  a reading here only ever masks more. A `%u` without four hex digits after it is kept as it is. */
function percentUDecode(text: string): string {
  return text.replace(/%u([0-9a-f]{4})/gi, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/**
 * The steps a server may take on the way from the bytes it received to the value it uses:
 * percent-decoding as UTF-8 or in a single-byte charset, `%uXXXX`, and `+` as a space, each on
 * its own or after one another. Taken up to three deep, counted from the bytes as sent, so a
 * value encoded up to three times (`%2573…`), or with `+` read only partly, is read the way such
 * a server reads it. A step that changes nothing yields the text itself, so the readings may
 * hold it: callers pass text already masked.
 *
 * Only readings a server takes on its own are here. An encoding a sender chooses and no server
 * undoes by itself (base64, HTML entities, a fourth layer) is not: for those the mask is a hurdle,
 * not a boundary, and the boundary is the question showing the value that is sent.
 */
const READING_STEPS: ReadonlyArray<(text: string) => string> = [lenientDecode, latin1Decode, windows1252Decode, percentUDecode, (t) => t.replace(/\+/g, ' ')];
const READING_DEPTH = 3;

/**
 * The most characters the distinct readings of one part may produce (`serverReadings`, summed
 * over every text the part reads, each reading counted with {@link READING_OVERHEAD_CHARS} on
 * top), and so the most work its masking does: each reading is masked once more. A text with many
 * escapes of several kinds has up to 155 readings, each as long as the text. Measured at the
 * handler with 50 stored secrets: a URL path of 26 KB built that way took
 * 0.39 s and spent about 2 M; a German product text sent as a 30 KB form spent 0.5 M in 0.1 s, the
 * same text as JSON almost nothing. The budget lets such a form through to about 36 KB and stops
 * a path built to be slow after about 0.1 s.
 * Past the budget the part counts as unreadable (`withinReadingBudget`): it is not shown, and
 * where a hidden secret would refuse the write (a mandate's session, a connected account), it is
 * refused too. The URL-only checks (`isGraphqlEndpoint`, `graphqlUrlWrites`, `urlQueryStrings`)
 * read under the same budget and count such a URL as GraphQL with a query string.
 * Reading JSON text inside a value is not charged here. It has its own budget,
 * {@link JSON_TEXT_BUDGET_CHARS}, checked once before each JSON text is read; past it, each value
 * not yet read counts as holding a secret. Readings inside one JSON string are not bounded by a
 * budget.
 */
export const READING_BUDGET_CHARS = 600_000;
/** What one more distinct reading costs beyond its length: it is masked as a call of its own. */
const READING_OVERHEAD_CHARS = 64;
let readingBudgetLeft: number | null = null;
/** While JSON text is read (`jsonTextHides`): no reading is charged to this budget. */
let readingBudgetPaused = false;
/** The JSON text budget one part shares while it is read under {@link withinReadingBudget}. */
let jsonBudgetLeft: number | null = null;
class ReadingBudgetSpent extends Error {}

/**
 * Runs `read` with a budget of {@link READING_BUDGET_CHARS} for every reading it takes, and
 * `over` instead when the budget runs out. Synchronous: no other part reads while it runs. A call
 * inside one shares the budget of the outer one.
 */
function withinReadingBudget<T>(read: () => T, over: () => T): T {
  if (readingBudgetLeft !== null) return read();
  readingBudgetLeft = READING_BUDGET_CHARS;
  jsonBudgetLeft = JSON_TEXT_BUDGET_CHARS;
  try {
    return read();
  } catch (err) {
    if (err instanceof ReadingBudgetSpent) return over();
    throw err;
  } finally {
    readingBudgetLeft = null;
    jsonBudgetLeft = null;
  }
}

function serverReadings(text: string): Set<string> {
  const seen = new Set<string>();
  let frontier = [text];
  for (let depth = 0; depth < READING_DEPTH; depth++) {
    const next: string[] = [];
    for (const t of frontier) {
      for (const step of READING_STEPS) {
        const read = step(t);
        if (readingBudgetLeft !== null && !readingBudgetPaused && !seen.has(read)) {
          readingBudgetLeft -= read.length + READING_OVERHEAD_CHARS;
          if (readingBudgetLeft < 0) throw new ReadingBudgetSpent();
        }
        seen.add(read);
        next.push(read);
      }
    }
    // The same text read again gives the same readings: each is taken once.
    frontier = [...new Set(next)];
  }
  return seen;
}

/** Whether a server reading of `text` holds a secret `mask` knows. Asked of text the mask
 *  already ran over: a secret left after a reading was written in a form the mask did not see. */
function hidesEncodedSecret(text: string, mask: (text: string) => string, unread = true): boolean {
  const readings = serverReadings(text);
  for (const read of readings) {
    if (mask(read) !== read) return true;
  }
  return jsonTextHides(text, readings, mask, unread);
}

/**
 * How many times JSON text inside a value is read: a value that is JSON text, a string in it
 * that is JSON text again, and one more. A server that parses such a value reads its strings
 * unescaped, so a secret written there with an escape (`s…`) is one the mask did not see.
 * JSON text deeper than this counts as holding a secret (it is not read, so it is not shown),
 * and so does JSON text whose reading costs more than {@link JSON_TEXT_BUDGET_CHARS}.
 */
const JSON_TEXT_DEPTH = 3;
/** The most characters reading the JSON text inside one value may cost: each text parsed, and
 *  each server reading of a string in it, counted by its length and 32 characters on top (each
 *  is masked once more, or parsed). Under {@link withinReadingBudget} it is the budget of the
 *  whole part, shared by every value of it, so a part with many values does not get it many times. */
const JSON_TEXT_BUDGET_CHARS = 2_000_000;

/**
 * Whether JSON text in `text` holds a secret `mask` knows in one of its strings (keys and values,
 * a shadowed duplicate key's too), as that string or in a server reading of it, and so on down to
 * {@link JSON_TEXT_DEPTH}. JSON text is looked for in every server reading of `text` and of each
 * side of a `name=value` pair in it (a form body, a query; split before it is decoded, the way a
 * server splits it), whole, from each `=` or `&` to the next `&` (a form inside a decoded value),
 * and line by line (one JSON document per line, a multipart part). `readings` are those of
 * `text`, taken once by the caller. `unread` is what JSON text past the depth or the budget counts
 * as: `true` (holding a secret) for a decision, `false` for the reading a masked one is compared
 * with (`pathHoldsSecret`).
 */
function jsonTextHides(text: string, readings: Iterable<string>, mask: (text: string) => string, unread = true): boolean {
  // Read on its own budget: the part's share of it when the part is read under one, else a whole one.
  const shared = jsonBudgetLeft !== null;
  const paused = readingBudgetPaused;
  readingBudgetPaused = true;
  const budget = { left: jsonBudgetLeft ?? JSON_TEXT_BUDGET_CHARS };
  try {
    return jsonTextHidesRead(text, readings, mask, unread, budget);
  } finally {
    readingBudgetPaused = paused;
    if (shared) jsonBudgetLeft = budget.left;
  }
}

function jsonTextHidesRead(text: string, readings: Iterable<string>, mask: (text: string) => string, unread: boolean, budget: { left: number }): boolean {
  const ofText = [...readings];
  const literalSeen: LiteralsRead = { values: new Map(), literals: new Map() };
  for (const read of [...ofText, ...formSides(text).flatMap((side) => [...serverReadings(side)])]) {
    if (escapedLiteralHides(read, mask, literalSeen, 0)) return true;
  }
  const seen = new Set<string>();
  const hides = (t: string, ofT: Iterable<string>, depth: number): boolean => {
    for (const reads of [ofT, ...formSides(t).map(serverReadings)]) {
      for (const read of reads) {
        for (const candidate of jsonCandidates(read)) {
          budget.left -= 32;
          if (budget.left < 0) return unread;
          const strings = jsonStrings(candidate);
          if (strings.length > 0) budget.left -= candidate.length;
          for (const s of strings) {
            if (seen.has(s)) continue;
            seen.add(s);
            if (depth >= JSON_TEXT_DEPTH) {
              if (unread) return true;
              continue;
            }
            const ofS = serverReadings(s);
            for (const r of ofS) {
              // Charged here, checked by the next piece `hides` reads below: there always is one.
              budget.left -= r.length + 32;
              if (mask(r) !== r) return true;
            }
            if (hides(s, ofS, depth + 1)) return true;
          }
        }
      }
    }
    return false;
  };
  return hides(text, ofText, 0);
}

/** How many times a string literal inside a string literal is read by {@link escapedLiteralHides}. */
const LITERAL_READ_DEPTH = 3;

/**
 * What one {@link jsonTextHidesRead} call has read so far, each with the least depth it was read
 * at: the unescaped values, and the literals as written, quotes included. A value read at some
 * depth was read only as far as {@link LITERAL_READ_DEPTH} allows from there, so it is read again
 * when it comes up at a lesser depth, and skipped only at the same depth or deeper. A literal is
 * read the same way wherever it stands (its reading depends on its text alone, the quotes
 * included, see {@link unescapedLiteral}), so once it was read at a depth its value is in `values`
 * at that depth or a lesser one: skipping it before the unescape skips nothing that check would
 * not. Both are made anew for each call, since the mask is the call's own.
 */
interface LiteralsRead { readonly values: Map<string, number>; readonly literals: Map<string, number> }

/** Whether `key` was read at `depth` or a lesser one; if not, it is noted as read at `depth`. */
function readBefore(read: Map<string, number>, key: string, depth: number): boolean {
  const at = read.get(key);
  if (at !== undefined && at <= depth) return true;
  read.set(key, depth);
  return false;
}

/**
 * Whether a JSON string literal written anywhere in `text` holds a secret `mask` knows once it is
 * unescaped, as that string or in a server reading of it, and so on for literals inside it. Read
 * from the literals, not from a parse: a server's parser may take text `JSON.parse` refuses
 * (`NaN`, a comma at the end, text after the value), a JSON document over several lines inside a
 * larger text, or a form whose name has a space. It only decides: it costs no depth and no budget
 * of {@link jsonTextHides}, and text it cannot read (past its depth, a literal that does not parse)
 * counts as holding nothing, so it never makes text unshowable that holds no secret. Only a literal
 * with an escape is read: one without has its text as written, which the mask already saw.
 */
function escapedLiteralHides(text: string, mask: (text: string) => string, seen: LiteralsRead, depth: number): boolean {
  if (depth >= LITERAL_READ_DEPTH || !text.includes('\\')) return false;
  for (const piece of literalPieces(text)) {
    for (const literal of escapedLiterals(piece)) {
      // The same literal stands in several pieces (the text, its line, a part after `&`).
      if (readBefore(seen.literals, literal, depth)) continue;
      const value = unescapedLiteral(literal);
      if (readBefore(seen.values, value, depth)) continue;
      for (const read of serverReadings(value)) {
        if (mask(read) !== read) return true;
        if (escapedLiteralHides(read, mask, seen, depth + 1)) return true;
      }
    }
  }
  return false;
}

/** The quotes a literal may be written in: double, single (JSON5, YAML and some .NET parsers take
 *  single-quoted strings) and the backtick (template literals). */
const LITERAL_QUOTES = ['"', "'", '`'] as const;

/**
 * The quoted literals of `text` that hold an escape. A literal holds no quote of its own kind that
 * no backslash escapes, so its opening and its closing quote are two such quotes in a row, however
 * many stray quotes (in prose, in a comment, of another kind) stand around it. Every two such
 * quotes in a row are read as a literal, for each kind of quote, over the whole text: no line break
 * ends one, since a YAML double-quoted scalar or a template literal may run over several lines
 * (each line is read on its own as well, see {@link literalPieces}). Reading a span that is no
 * literal only ever finds more secrets, never fewer. The spans of one kind meet only at their
 * quotes, so the cost stays linear in the length of `text`.
 */
function escapedLiterals(text: string): string[] {
  const out = new Set<string>();
  for (const quote of LITERAL_QUOTES) {
    let open = -1;
    let from = 0;
    // run-group-starter: a synchronous scan over a string; it starts nothing that outlives the call.
    for (;;) {
      const at = text.indexOf(quote, from);
      if (at < 0) break;
      from = at + 1;
      if (escapedByBackslashes(text, at)) continue;
      if (open >= 0 && text.slice(open, at).includes('\\')) out.add(text.slice(open, at + 1));
      open = at;
    }
  }
  return [...out];
}

/** Whether the character at `at` stands behind an odd run of backslashes, so they escape it. The
 *  run read is the one right before `at`, so runs read for different quotes never overlap. */
function escapedByBackslashes(text: string, at: number): boolean {
  let run = 0;
  // run-group-starter: a synchronous scan over a string; it starts nothing that outlives the call.
  while (at - 1 - run >= 0 && text[at - 1 - run] === '\\') run++;
  return run % 2 === 1;
}

/**
 * The text of a quoted literal as a parser reads it: as JSON when it is JSON, otherwise
 * the way lenient parsers unescape (`\xHH`, `\UHHHHHHHH`, octal, `\'`, a line continuation,
 * and an escape none of them knows read as the character after the backslash). A literal one
 * unknown escape makes invalid JSON is still read, so a `\\u…` elsewhere in it is not lost.
 */
function unescapedLiteral(literal: string): string {
  try { return JSON.parse(literal) as string; } catch { /* not JSON: read it the lenient way */ }
  const SIMPLE: Record<string, string> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '0': '\0' };
  const code = (hex: string): string => {
    const point = parseInt(hex, 16);
    return Number.isFinite(point) && point <= 0x10ffff ? String.fromCodePoint(point) : '';
  };
  return literal.slice(1, -1).replace(
    /\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|x([0-9a-fA-F]{2})|([0-7]{1,3})|(\r\n|[\s\S]))/g,
    (_m, u?: string, bigU?: string, x?: string, octal?: string, other?: string) =>
      u !== undefined ? code(u)
        : bigU !== undefined ? code(bigU)
        : x !== undefined ? code(x)
        : octal !== undefined ? (octal === '0' ? '\0' : String.fromCharCode(parseInt(octal, 8)))
        : other === '\n' || other === '\r\n' || other === '\r' || other === '\u2028' || other === '\u2029' ? ''
        : SIMPLE[other!] ?? other!,
  );
}

/** Where the literals of `text` are read from, so a stray quote before one does not pair the
 *  quotes wrongly: the text, each line and each `&` piece of it, and each of those after its
 *  first `=` (a form value). Each character is in a handful of pieces, so the cost stays linear. */
function literalPieces(text: string): string[] {
  const out = [text];
  // Every line break a backslash in a literal may continue over: a line the tokenizer reads as
  // one literal is still read line by line.
  if (!/[\r\n\u2028\u2029&=]/.test(text)) return out;
  // Both cuts: at LF alone (a CR, U+2028 or U+2029 may sit inside a literal) and at every break.
  for (const segment of new Set([...text.split(/[\n&]/), ...text.split(/\r\n?|[\n\u2028\u2029&]/)])) {
    if (segment.includes('\\')) out.push(segment);
    const at = segment.indexOf('=');
    if (at >= 0 && segment.includes('\\', at)) out.push(segment.slice(at + 1));
  }
  return out;
}

/** Both sides of every `name=value` pair of `text` read as a form, the way a server splits it
 *  before it decodes; only a side that may read as JSON text (it starts with `{`, `[` or `"`, or
 *  with an escape or a space that may come before one). None when `text` has no `&` or `=`. */
function formSides(text: string): string[] {
  if (!/[&=]/.test(text)) return [];
  return text.split('&')
    .flatMap((pair) => {
      const at = pair.indexOf('=');
      return at < 0 ? [pair] : [pair.slice(0, at), pair.slice(at + 1)];
    })
    .filter((side) => /^[\s+]*[{["%]/.test(side));
}

/** The pieces of one reading that may be JSON text a server parses: the reading itself; from the
 *  start and after each `=` or `&` up to the next `&` (a form, also one inside a decoded value);
 *  from the start and after each line break up to the next one (one JSON document per line, a
 *  multipart part). Only a piece that starts like JSON text, after spaces. */
function jsonCandidates(read: string): string[] {
  const out = [read];
  if (!/[=&\n]/.test(read)) return out;
  // The next `&` and the next line break at or after each position, found in one pass from the
  // end, so a reading with many pieces costs its length, not its length per piece.
  const nextAmp = new Int32Array(read.length + 1);
  const nextBreak = new Int32Array(read.length + 1);
  nextAmp[read.length] = read.length;
  nextBreak[read.length] = read.length;
  for (let i = read.length - 1; i >= 0; i--) {
    nextAmp[i] = read[i] === '&' ? i : nextAmp[i + 1]!;
    nextBreak[i] = read[i] === '\n' ? i : nextBreak[i + 1]!;
  }
  // `named`: the text since the last `=`, `&` or line break is a name (no space, and not starting
  // the way JSON text starts; `meta[value]` is one), so a `=` after it ends a form's name, also one
  // inside a decoded value (`p=b=…`). Text with many `=` that are no form (`x = {`, `={={`) starts
  // no piece at each of them: the text between two such `=` starts with the piece before.
  let named = false;
  let since = 0;
  for (let i = 0; i < read.length; i++) {
    const c = read[i]!;
    const before = i === 0 ? '' : read[i - 1]!;
    if (/[\s{["]/.test(c)) {
      // A piece that runs from the start to the end is the reading itself, already in.
      if ((i === 0 || before === '&' || (before === '=' && named)) && (i > 0 || nextAmp[i]! < read.length)) out.push(read.slice(i, nextAmp[i]));
      if ((i === 0 || before === '\n') && (i > 0 || nextBreak[i]! < read.length)) out.push(read.slice(i, nextBreak[i]));
    }
    if (c === '=') named = /^[^\s{["]\S*$/.test(read.slice(since, i));
    else if (c === '&' || c === '\n') named = false;
    if (c === '=' || c === '&' || c === '\n') since = i + 1;
  }
  return out;
}

/** Every string literal (key and value, each of two equal keys too) of `text` when it parses as
 *  JSON (an object, an array or a string), after spaces and a byte order mark, which a server
 *  reading bytes may drop; none otherwise. Read from the text, not from the parse: a parse keeps
 *  only the last of two equal keys, and a server may read the other. */
function jsonStrings(text: string): string[] {
  // Sliced, not replaced: no copy of a long text that is no JSON.
  const body = text.slice(Math.max(0, text.search(/\S/)));
  if (!/^[{["]/.test(body)) return [];
  try { JSON.parse(body); } catch { return []; }
  const out: string[] = [];
  for (const [literal] of body.matchAll(/"(?:[^"\\]|\\.)*"/g)) out.push(JSON.parse(literal) as string);
  return out;
}

/**
 * One piece of a question (a path segment, a query key, a field name). `raw` is the piece as
 * sent, masked once; `read` is the reading the question shows, before its mask. Shown as `***`
 * when another server reading of `raw` (a second decoding, a single-byte charset) holds a secret: the
 * shown text would then hand that secret to whoever reads it, as `%73ecret` or as
 * `caf�-secret`. A secret only the shown reading holds is masked in it.
 */
function shownPiece(raw: string, read: string, mask: (text: string) => string, unread = true): string {
  const readings = serverReadings(raw);
  for (const other of readings) {
    if (other !== read && mask(other) !== other) return '***';
  }
  // JSON text whose string holds a secret only unescaped: the shown reading would show it escaped.
  if (jsonTextHides(raw, readings, mask, unread)) return '***';
  return mask(read);
}

/** The name of one `name=value` pair of a form body or a query the caller masked whole: as
 *  sent (`raw`, masked raw as well as decoded, since `+` decodes to a space and a secret
 *  holding a `+` is then no longer the value the mask knows), and as shown, decoded (`read`). */
function formName(pair: string): { raw: string; read: string } {
  const raw = pair.split('=')[0]!;
  return { raw, read: lenientDecode(raw.replace(/\+/g, ' ')) };
}

const MAX_FIELDS = 12;
const MAX_FIELD_CHARS = 40;
const MAX_PATH_CHARS = 160;

function clipName(name: string, max: number): string {
  const one = singleLine(name).trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

/**
 * The names a write's body sends, never their values: the top-level keys of a JSON object
 * or of a form-urlencoded body, clipped in number and length and made single-line (the names
 * come from the request, which an injected instruction may have written). A body of another
 * shape is described by its size.
 */
export function bodyFieldNames(body: string | undefined, mask: (text: string) => string = (t) => t): string {
  if (body === undefined || body === '') return 'no body';
  // Too costly to read for the question (`READING_BUDGET_CHARS`): named by its size, no names.
  return withinReadingBudget(() => bodyFieldNamesRead(body, mask), () => `body of ${new TextEncoder().encode(body).byteLength} bytes`);
}

function bodyFieldNamesRead(body: string, mask: (text: string) => string): string {
  // Each name as sent (`raw`) and as shown (`read`): a form name is shown decoded.
  let names: Array<{ raw: string; read: string }> | undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      names = Object.keys(parsed).map((n) => ({ raw: mask(n), read: n }));
    }
  } catch {
    // Masked whole before the shape is read and the text split at `&` and `=`, so a secret
    // holding either (base64 padding) is still one value to the mask.
    const masked = mask(body);
    if (/^[^=&\s]+=[^&]*(?:&[^=&\s]+=[^&]*)*$/.test(masked)) names = masked.split('&').map((pair) => formName(pair));
  }
  if (!names) return `body of ${new TextEncoder().encode(body).byteLength} bytes`;
  if (names.length === 0) return 'empty object';
  // Masked whole, before the clip: a name may hold a resolved `secret:NAME`, and a clipped
  // secret is no longer one the mask recognises.
  const shown = names.slice(0, MAX_FIELDS).map((n) => `"${clipName(shownPiece(n.raw, n.read, mask), MAX_FIELD_CHARS)}"`);
  const more = names.length > MAX_FIELDS ? ` and ${names.length - MAX_FIELDS} more` : '';
  return `fields ${shown.join(', ')}${more}`;
}

/**
 * The path a question names: the URL's path with the query's KEYS only, never its values,
 * after `mask` replaced every secret value (a `secret:NAME` reference is resolved before the
 * handler runs, so the URL may carry the value). Single-line and clipped.
 */
export function pathForQuestion(url: string, mask: (text: string) => string): string {
  const shown = pathShown(url, mask);
  return shown === undefined ? '(unparsable)' : shown === null ? UNREADABLE_PATH : clipName(shown, MAX_PATH_CHARS);
}

/** What a question shows for a path too costly to read (`READING_BUDGET_CHARS`). */
const UNREADABLE_PATH = '(not shown: too many encoded characters to check for a stored secret)';

/**
 * Whether the path a request sends can be read for the question within
 * {@link READING_BUDGET_CHARS}. One that cannot is not shown, and is refused where a hidden secret
 * would refuse it (`http.ts`).
 */
export function pathReadable(url: string, mask: (text: string) => string): boolean {
  return pathShown(url, mask) !== null;
}

/**
 * Whether the path a request sends holds a secret `mask` knows, in any reading the question
 * masks or stars: the question's path read once masked and once with nothing masked, before it
 * is clipped, so a secret past the clip still counts.
 */
export function pathHoldsSecret(url: string, mask: (text: string) => string): boolean {
  const masked = pathShown(url, mask);
  // A path too costly to read may hold one: it counts as holding one.
  if (masked === null) return true;
  // Compared with the path read with nothing masked and JSON text past what is read left as it
  // is: JSON text the question stars because it is not read (`jsonTextHides`) counts too.
  return masked !== pathShown(url, (text) => text, false);
}

/** {@link pathForQuestion} before it is clipped; `undefined` for a URL that does not parse,
 *  `null` for one too costly to read (`withinReadingBudget`). `unread`: what JSON text past what
 *  is read counts as (`jsonTextHides`). */
function pathShown(url: string, mask: (text: string) => string, unread = true): string | undefined | null {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return undefined; }
  return withinReadingBudget(() => pathShownRead(parsed, mask, unread), () => null);
}

function pathShownRead(parsed: URL, mask: (text: string) => string, unread: boolean): string {
  // Masked in both forms, encoded and decoded: a secret with a character the URL encodes is
  // found only in the decoded one, and the decoded form is what is shown. Segment by segment,
  // so another server reading of one (a second decoding, a single-byte charset) that turns it into a secret
  // stars that segment.
  // Masked whole first, so a secret holding a `/` is found before the split.
  const pieces = mask(parsed.pathname).split('/').map((raw) => {
    const read = lenientDecode(raw);
    const shown = shownPiece(raw, read, mask, unread);
    return { left: shown === read ? raw : '', shown };
  });
  // A secret only a reading across segments holds (`%61/b` read twice) stars the whole path.
  const path = hidesEncodedSecret(pieces.map((p) => p.left).join('/'), mask, unread)
    ? '/***'
    : pieces.map((p) => p.shown).join('/');
  // Keys from the query as sent, not `searchParams`: that decodes once as UTF-8 only. Masked
  // whole before the split, like a form body, so a secret holding `&` or `=` is still found.
  const rawKeys = mask(parsed.search).slice(1).split('&').filter((pair) => pair !== '');
  const keys = [...new Set(rawKeys.map((pair) => {
    const { raw, read } = formName(pair);
    return shownPiece(raw, read, mask, unread);
  }))];
  const query = keys.length > 0 ? `?${keys.map((k) => `${k}=…`).join('&')}` : '';
  return `${path}${query}`;
}

/**
 * The most of a write's body a question shows whole, in bytes of what is SENT (not of what
 * is shown: masking and indenting change the length of the display, never the decision).
 * Measured against request bodies shaped like real set-up steps (a local measurement:
 * a bexio contact 0.5 KB, an invoice with 15 positions 8.7 KB, an offer with 30 positions
 * 20.7 KB, a Shopify product with 100 variants 33.3 KB); only an inline binary upload went
 * past it. A body above it is never shown cut short.
 */
export const SHOWN_BODY_MAX_BYTES = 64 * 1024;

/** The size of a body as it is sent. */
export function sentBytes(body: string): number {
  return new TextEncoder().encode(body).byteLength;
}

/** Base64 (or a data: URI) long enough to be a file rather than a field. */
const INLINE_BINARY = /^(?:data:[^,]{0,100},)?[A-Za-z0-9+/_-]{1024,}={0,2}$/;

/** Whether a body carries a file inline: base64 as the whole body or as one JSON string. */
export function carriesInlineBinary(body: string): boolean {
  // Line breaks only: base64 is wrapped with them, prose is separated by spaces.
  const compact = (s: string) => s.replace(/[\r\n]+/g, '');
  if (INLINE_BINARY.test(compact(body))) return true;
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return false; }
  const stack: unknown[] = [parsed];
  while (stack.length > 0) {
    const v = stack.pop();
    if (typeof v === 'string' && v.length >= 1024 && INLINE_BINARY.test(compact(v))) return true;
    if (v !== null && typeof v === 'object') stack.push(...Object.values(v));
  }
  return false;
}

/**
 * Characters a reader cannot see, or that break a line where the display shows none, made
 * VISIBLE as `⟨U+XXXX⟩` rather than removed: the display must show what is sent, and a body
 * whose `ad\u200bmin` is shown as `admin` shows something else. Line feeds and tabs stay; a
 * carriage return is marked.
 * Every `⟨` is printed the same way, wherever it stands, so each one left starts a mark and a
 * typed `⟨U+200B⟩` never reads as the character it spells. The marks come from the one printer
 * of this form (`printCodePoint`); which characters get one is this function's own class, which
 * is not the hidden class the mail confirmation prints (`hiddenCharIndexes`): each marks some
 * characters the other leaves as they are.
 */
function visible(text: string): string {
  return text.replace(/[\p{Cf}\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u27e8]/gu, (c) => printCodePoint(c, true));
}

/** A JSON text with the whitespace between tokens removed (strings left as they are). */
function minifyJson(text: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      out += c;
      if (c === '\\') { out += text[i + 1] ?? ''; i++; } else if (c === '"') inString = false;
    } else if (c === '"') { inString = true; out += c; } else if (!/\s/.test(c)) out += c;
  }
  return out;
}

/** The longest header line the question shows (`name: value`), measured as shown: masked, with
 *  invisible characters and tabs spelled out. */
export const SHOWN_HEADER_MAX_CHARS = 200;

/** Why a request's headers cannot be shown: the header named, and what is wrong with it. */
export type UnshowableHeader =
  | { reason: 'duplicate'; name: string }
  | { reason: 'too-long'; name: string; length: number }
  /** A name longer than a line is shown: not named, as it was not checked for a secret. */
  | { reason: 'name-too-long'; length: number }
  | { reason: 'escaped-secret'; name: string }
  | { reason: 'secret-name'; name: string }
  /** The headers together cost more readings than the budget allows (`READING_BUDGET_CHARS`). */
  | { reason: 'unreadable' };

/** What the question does with one header: show it, leave it out but key it, or leave it out. */
export type HeaderShowing = 'show' | 'key' | 'omit';

/**
 * The headers a write sends, as its approval question shows them, and as its approval key holds
 * them. `headers` is the set that goes out (the engine's credential included); `showing` says
 * what the question does with each: the engine's credential and a header the transport sets
 * itself are left out (`omit`), a `content-type` or `accept` the question need not show is keyed
 * but not shown (`key`). A value that is not a string is never sent and is left out.
 *
 * Shown whole or not at all, like the body: one `name: value` line per header, the value masked,
 * invisible characters and tabs as their code point. Not shown, so the write is refused: two
 * names that differ only in case or spacing (a server reads one, the question would show the
 * other), a line longer than `SHOWN_HEADER_MAX_CHARS` as shown, a value whose decoded form still
 * holds a secret, and a name that holds one. The key gets the raw values, by lower-case name,
 * sorted: two secrets that mask alike are still two writes.
 *
 * Every header is read under one budget, shared by all of them (`withinReadingBudget`): each
 * is bounded on its own, their number is not. Past it the headers count as unreadable and the
 * write is refused for everyone, the owner included: a header the question cannot show was
 * always refused, and enough headers before it must not turn that into a question.
 */
export function headersForQuestion(
  headers: Readonly<Record<string, unknown>>,
  mask: (text: string) => string,
  showing: (name: string, value: string) => HeaderShowing,
): { lines: string[]; names: string[]; keyed: Array<[string, string]> } | { unshowable: UnshowableHeader } {
  const seen = new Set<string>();
  for (const k of Object.keys(headers)) {
    const name = k.trim().toLowerCase();
    if (seen.has(name)) return { unshowable: { reason: 'duplicate', name } };
    seen.add(name);
  }
  const sent = Object.entries(headers)
    .filter((e): e is [string, string] => typeof e[1] === 'string')
    .map(([k, v]) => ({ k, v, how: showing(k.trim().toLowerCase(), v) }))
    .filter((h) => h.how !== 'omit')
    .sort((a, b) => (a.k.trim().toLowerCase() < b.k.trim().toLowerCase() ? -1 : 1));
  const shown = sent.filter((h) => h.how === 'show');
  const spelled = (text: string): string => visible(text).replace(/\t/g, '⟨U+0009⟩');
  const keyed = sent.map(({ k, v }): [string, string] => [k.trim().toLowerCase(), v]);
  type Read = { lines: string[] } | { unshowable: UnshowableHeader };
  const read = withinReadingBudget<Read>(() => {
    const lines: string[] = [];
    for (const { k, v } of shown) {
      // A name longer than a line is shown is refused unread: reading it every way
      // a server may decode it costs time in its length. Not named, as it was not checked for a secret.
      if (k.length > SHOWN_HEADER_MAX_CHARS) return { unshowable: { reason: 'name-too-long', length: k.length } };
      if (mask(k) !== k || hidesEncodedSecret(k, mask)) return { unshowable: { reason: 'secret-name', name: k } };
      const masked = mask(v);
      const line = `${spelled(k)}: ${spelled(masked)}`;
      if (line.length > SHOWN_HEADER_MAX_CHARS) return { unshowable: { reason: 'too-long', name: k, length: line.length } };
      if (hidesEncodedSecret(masked, mask)) return { unshowable: { reason: 'escaped-secret', name: k } };
      lines.push(line);
    }
    return { lines };
  }, () => ({ unshowable: { reason: 'unreadable' } }));
  if ('unshowable' in read) return read;
  return { lines: read.lines, names: shown.map(({ k }) => spelled(k)), keyed };
}

/**
 * The body as the question shows it, every value with each secret the vault knows masked;
 * or why it cannot be shown.
 *
 * A JSON body is indented only when it is CANONICAL — re-serialising the parsed value gives
 * the same text, up to whitespace. Then every string (key and value) is masked as the decoded
 * string, so a secret is matched as the value it is. Any other JSON body (a duplicate key,
 * which a parser keeps one of and a server may read the other; an escape such as `A`)
 * is shown as it is sent, masked as text — and is not showable when a decoded string literal
 * holds a secret, because the escaped form is not one the mask recognises. In either kind, a
 * string whose percent-decoded form holds a secret makes the body not showable: no server may
 * decode it, but the reader of the question can.
 * A body sent as `application/x-www-form-urlencoded` is shown one `name = value` per line,
 * masked whole, then each part decoded and masked again. Any other body is masked as text, and
 * is not showable when its percent-decoded form still holds a secret. Invisible characters are
 * shown as their code point.
 * Whether the body is small enough to show is the caller's decision (`SHOWN_BODY_MAX_BYTES`).
 *
 * `escapedSecret` is about what is SENT, not about how it is shown: a secret the mask did not
 * see as sent, found only in another server reading. A form body shows such a part masked in the
 * reading it shows, or starred, and stays showable, so a caller that refuses such a body asks
 * this as well as `unshowable` (which implies it).
 */
export function bodyForQuestion(body: string, mask: (text: string) => string, contentType = ''): { text: string; escapedSecret: boolean } | { unshowable: 'escaped-secret' | 'unreadable' } {
  // Too costly to read (`READING_BUDGET_CHARS`): not shown, and refused where a hidden secret
  // would refuse it.
  return withinReadingBudget<{ text: string; escapedSecret: boolean } | { unshowable: 'escaped-secret' | 'unreadable' }>(
    () => bodyForQuestionRead(body, mask, contentType),
    () => ({ unshowable: 'unreadable' }),
  );
}

function bodyForQuestionRead(body: string, mask: (text: string) => string, contentType: string): { text: string; escapedSecret: boolean } | { unshowable: 'escaped-secret' } {
  let parsed: unknown;
  let isJson = true;
  try { parsed = JSON.parse(body); } catch { isJson = false; }
  if (isJson) {
    if (JSON.stringify(parsed) === minifyJson(body)) {
      // A secret percent-encoded INSIDE a string is not shown either: a JSON server does not
      // decode it, but whoever reads the question can. The rule is "never in the display".
      let encodedSecret = false;
      const masked = (s: string): string => {
        const m = mask(s);
        if (hidesEncodedSecret(m, mask)) encodedSecret = true;
        return m;
      };
      const walk = (v: unknown): unknown => {
        if (typeof v === 'string') return masked(v);
        if (Array.isArray(v)) return v.map(walk);
        if (v !== null && typeof v === 'object') {
          return Object.fromEntries(Object.entries(v).map(([k, x]) => [masked(k), walk(x)]));
        }
        return v;
      };
      const text = visible(mask(JSON.stringify(walk(parsed), null, 2)));
      return encodedSecret ? { unshowable: 'escaped-secret' } : { text, escapedSecret: false };
    }
    // Shown as sent, masked as text. Decided on what is LEFT after that mask: every string
    // literal of the masked TEXT, decoded one by one. One still holding a secret was written in
    // a form the text mask did not see (an escape); a secret written plainly is gone. Read from
    // the text, not from a parse, because a parse keeps only the last of two equal keys and the
    // shadowed one is sent all the same.
    const shownRaw = mask(body);
    try { JSON.parse(shownRaw); } catch { return { unshowable: 'escaped-secret' }; }
    for (const [literal] of shownRaw.matchAll(/"(?:[^"\\]|\\.)*"/g)) {
      const decoded = JSON.parse(literal) as string;
      if (mask(decoded) !== decoded || hidesEncodedSecret(decoded, mask)) return { unshowable: 'escaped-secret' };
    }
    return { text: visible(shownRaw), escapedSecret: false };
  }
  const shown = mask(body);
  // A form body is shown pair by pair only when it is SENT as one (its Content-Type): the same
  // text sent as text/plain is not `x = a b` but `x=a+b`. Masked WHOLE before it is cut at `&`
  // and `=`, so a secret holding either (base64 padding) is still one value to the mask; then
  // each part again once decoded, and starred when another server reading of it holds a
  // secret. A line break inside a decoded part is shown as `\n`, so a value cannot add a
  // `name = value` line of its own.
  if (FORM_CONTENT_TYPE.test(contentType) && /^[^=&\s]+=[^&]*(?:&[^=&\s]+=[^&]*)*$/.test(shown)) {
    return {
      text: visible(shown.split('&').map((pair) => {
        const at = pair.indexOf('=');
        return `${formPart(pair.slice(0, at), mask)} = ${formPart(pair.slice(at + 1), mask)}`;
      }).join('\n')),
      escapedSecret: hidesEncodedSecret(shown, mask),
    };
  }
  // Any other body is shown as text, and the server may still read it percent-decoded (a form
  // sent without its Content-Type, or one whose masked secret removed its `=`/`&` structure).
  // A secret left in the decoded form was written in a form the text mask did not see.
  if (hidesEncodedSecret(shown, mask)) return { unshowable: 'escaped-secret' };
  return { text: visible(shown), escapedSecret: false };
}

/** One side of a `name=value` pair of a form body or a query that the caller masked whole: shown
 *  decoded, `+` read as a space, masked again, and starred when another server reading of it
 *  holds a secret (`shownPiece`). A line break is shown as `\n`, so a value cannot add a
 *  `name = value` line of its own. */
function formPart(raw: string, mask: (text: string) => string): string {
  return shownPiece(raw, lenientDecode(raw.replace(/\+/g, ' ')), mask).replace(/\r?\n/g, '\\n');
}

/**
 * The query as a write's question shows it, by the rule of a form body: masked whole, then one
 * `name = value` per line, each side decoded and masked again (`formPart`); a pair without `=` is
 * shown as its name. `search` is the query as sent, `URL.search` of the serialized URL, so what is
 * shown is what goes on the wire. Whether it is small enough to show is the caller's decision
 * (`SHOWN_BODY_MAX_BYTES`, on the bytes sent).
 *
 * `secret`: the query sends a value the vault knows, so the question says so. `escaped`: one is
 * found only in another server reading of the query (percent-encoded, or `+` for a space), which
 * the mask did not see as sent; a mandate's session and a connected account refuse such a query
 * (`http.ts`).
 */
export function queryForQuestion(search: string, mask: (text: string) => string): { text: string; secret: boolean; escaped: boolean; unreadable?: true } {
  // Too costly to read (`READING_BUDGET_CHARS`): not shown, and counted as hiding a secret.
  // `unreadable` only when it is so: a query that was read carries no such field.
  return withinReadingBudget<{ text: string; secret: boolean; escaped: boolean; unreadable?: true }>(
    () => queryForQuestionRead(search, mask),
    () => ({ text: '', secret: true, escaped: true, unreadable: true }),
  );
}

function queryForQuestionRead(search: string, mask: (text: string) => string): { text: string; secret: boolean; escaped: boolean } {
  const sent = search.startsWith('?') ? search.slice(1) : search;
  const shown = mask(sent);
  const escaped = hidesEncodedSecret(shown, mask);
  const lines = shown.split('&').filter((pair) => pair !== '').map((pair) => {
    const at = pair.indexOf('=');
    return at < 0 ? formPart(pair, mask) : `${formPart(pair.slice(0, at), mask)} = ${formPart(pair.slice(at + 1), mask)}`;
  });
  return { text: visible(lines.join('\n')), secret: escaped || shown !== sent, escaped };
}

/** The form media type alone, parameters allowed; a list of two types is not one form. */
const FORM_CONTENT_TYPE = /^\s*application\/x-www-form-urlencoded\s*(?:;[^,]*)?$/i;

/**
 * Whether a server may run a GET of this address as a write, for an address read with no one
 * asked (a watch, a calendar feed): a method override in it as every write gate reads it
 * (`effectiveWriteMethod`; a value that is no method counts), or, at an address that parses as a
 * GraphQL endpoint, a mutation in its query (`graphqlUrlWrites`).
 */
export function readAddressWrites(url: string): boolean {
  if (!isReadMethod(effectiveWriteMethod('GET', {}, url))) return true;
  return URL.canParse(url) && isGraphqlEndpoint(url) && graphqlUrlWrites(url);
}

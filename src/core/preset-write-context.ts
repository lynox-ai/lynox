/**
 * What a write to an account connected through a built-in provider changes there, read from
 * that account before the person is asked: the document, the recipient by name, the amount.
 * The body alone names a recipient by number and carries no total, and a state change (cancel,
 * payment) has no body worth the name, so the question would otherwise show nothing a person
 * can judge.
 *
 * Fail-closed: when a write needs a reading and the reading fails (an answer that is not 2xx,
 * a missing field, an amount that cannot be summed), the write is refused, never asked
 * without it. A write this table has nothing to say about is asked as before, body only.
 *
 * Every path read comes from a fixed template here, with an id that is digits only and taken
 * from the write being asked (its path or its parsed body) or from a document read for it;
 * the caller reads on the write's own origin and follows no redirect. What the write itself
 * carries is checked before anything is read.
 */

import { normalizeWritePath } from './outbound-write.js';
import { singleLine } from './prompt-value.js';
import { UnknownSendTargetError, normalizeMailTarget, type SendTarget } from './send-target.js';

/** Reads one path on the write's origin; resolves the JSON object, or throws `WriteContextRefused`. */
export type PresetRead = (path: string) => Promise<Record<string, unknown>>;

/** A write this table cannot describe; the message says why and what to do instead. */
export class WriteContextRefused extends Error {}

export interface PresetWriteContext {
  /** The lines to show above the body, or `null` when this write needs none. */
  describe(method: string, url: URL, body: string | undefined, read: PresetRead): Promise<string | null>;
}

const READ_ID = /^[0-9]{1,12}$/;

/** A path from a fixed template, with an id that is digits only. */
export function readPath(template: '/2.0/contact/' | '/2.0/kb_invoice/' | '/2.0/kb_offer/' | '/3.0/currencies/', id: unknown): string {
  const text = typeof id === 'number' && Number.isSafeInteger(id) ? String(id) : id;
  if (typeof text !== 'string' || !READ_ID.test(text)) {
    throw new WriteContextRefused(`an id to read (${JSON.stringify(id) ?? String(id)}) is not a plain number`);
  }
  return `${template}${text}`;
}

/** The sentence a refused document with discount or sub-positions carries, word for word. */
export const UNSUMMABLE_WAY_OUT =
  'Create the document without discount or sub-positions first, then add each of those positions in its own call.';

/** The sentence a refused article position without a price carries. */
export const ARTICLE_PRICE_WAY_OUT = 'Name a unit_price on each article position, so the question can show the sum.';

const DECIMAL = /^-?[0-9]{1,12}(\.[0-9]{1,6})?$/;
const SCALE = 1_000_000n;

/** A decimal as given by bexio (a string, or a plain number), scaled by 10^6. */
function decimal(value: unknown, what: string): bigint {
  const text = typeof value === 'number' && Number.isFinite(value) ? String(value) : value;
  if (typeof text !== 'string' || !DECIMAL.test(text)) {
    throw new WriteContextRefused(`${what} (${JSON.stringify(value) ?? String(value)}) is not a plain decimal`);
  }
  const negative = text.startsWith('-');
  const [whole = '0', fraction = ''] = text.replace('-', '').split('.');
  const scaled = BigInt(whole) * SCALE + BigInt(fraction.padEnd(6, '0'));
  return negative ? -scaled : scaled;
}

/** Cents at scale 10^12, rounded half away from zero, as `1234.50`. */
function money(atScale12: bigint): string {
  const unit = 10_000_000_000n;
  const negative = atScale12 < 0n;
  const abs = negative ? -atScale12 : atScale12;
  const cents = (abs + unit / 2n) / unit;
  const text = `${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`;
  return negative && cents !== 0n ? `-${text}` : text;
}

/** Quantity × unit price, less the position's discount, for the positions that carry a price. */
export function sumOfPositions(positions: unknown): string {
  if (positions === undefined) return money(0n);
  if (!Array.isArray(positions)) throw new WriteContextRefused('positions is not a list');
  let total = 0n;
  for (const position of positions) {
    if (typeof position !== 'object' || position === null) throw new WriteContextRefused('a position is not an object');
    const p = position as Record<string, unknown>;
    const type = p['type'];
    if (type === 'KbPositionText' || type === 'KbPositionSubtotal' || type === 'KbPositionPagebreak') continue;
    if (type === 'KbPositionDiscount' || type === 'KbPositionSubposition') {
      throw new WriteContextRefused(`the document carries a ${type}, whose effect on the sum lynox does not compute. ${UNSUMMABLE_WAY_OUT}`);
    }
    if (type !== 'KbPositionCustom' && type !== 'KbPositionArticle') {
      throw new WriteContextRefused(`a position's type (${JSON.stringify(type) ?? String(type)}) is not one lynox can sum. ${UNSUMMABLE_WAY_OUT}`);
    }
    if (type === 'KbPositionArticle' && p['unit_price'] === undefined) {
      throw new WriteContextRefused(`an article position has no unit_price, so its price is the article's in bexio. ${ARTICLE_PRICE_WAY_OUT}`);
    }
    const line = decimal(p['amount'], 'a position amount') * decimal(p['unit_price'], 'a unit_price');
    const discount = p['discount_in_percent'] === undefined || p['discount_in_percent'] === null ? 0n : decimal(p['discount_in_percent'], 'a discount_in_percent');
    if (discount < 0n || discount > 100n * SCALE) throw new WriteContextRefused('a discount_in_percent is outside 0 to 100');
    total += (line * (100n * SCALE - discount)) / (100n * SCALE);
  }
  return money(total);
}

/** An amount bexio returns (`"19.150000"`), as `19.15`. */
function amount(value: unknown, what: string): string {
  if (value === undefined || value === null) throw new WriteContextRefused(`the reading has no ${what}`);
  return money(decimal(value, `the ${what}`) * SCALE);
}

/** Longest a value read from the account is shown, in characters, before it is cut. */
const SHOWN_VALUE_MAX = 120;

/**
 * A value read from the account, as it is shown: on one line, format characters (bidi
 * overrides, zero-width) removed, runs of space folded, cut at `SHOWN_VALUE_MAX`, and quoted,
 * so text that imitates a label ("· total CHF 10.00") stays visibly inside its quotes.
 */
function text(value: unknown, what: string): string {
  if (typeof value !== 'string') throw new WriteContextRefused(`the reading has no ${what}`);
  const line = singleLine(value.replace(/\s*\r?\n\s*/g, ', ')).trim();
  if (line === '') throw new WriteContextRefused(`the reading has no ${what}`);
  // Cut by code point, so a character outside the BMP is never split into a lone surrogate.
  const points = Array.from(line);
  return JSON.stringify(points.length > SHOWN_VALUE_MAX ? `${points.slice(0, SHOWN_VALUE_MAX).join('')}…` : line);
}

async function contactName(read: PresetRead, path: string): Promise<string> {
  const contact = await read(path);
  return text([contact['name_1'], contact['name_2']].filter((n): n is string => typeof n === 'string').join(' '), 'contact name');
}

/** ISO 4217, as bexio names a currency; anything else is not shown as one. */
async function currencyCode(read: PresetRead, path: string): Promise<string> {
  const code = (await read(path))['name'];
  if (typeof code !== 'string' || !/^[A-Z]{3}$/.test(code)) throw new WriteContextRefused('the reading has no currency code');
  return code;
}

const DOCUMENTS = { kb_invoice: 'invoice', kb_offer: 'quote' } as const;
/** What a refused send names, by the resource of its path: only a resource of its own, never one the object inherits. */
function documentOfSend(resource: string | undefined): string {
  return resource !== undefined && Object.hasOwn(DOCUMENTS, resource) ? DOCUMENTS[resource as keyof typeof DOCUMENTS] : 'document';
}
const SUM_LABEL = "quantity × unit price less each position's discount, as entered; bexio applies its tax settings and rounding";

function parsedBody(body: string | undefined): Record<string, unknown> | undefined {
  if (body === undefined || body.trim() === '') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
}

/** A JSON string token, whole: on text that parses as JSON, matched from the start, these align. */
const JSON_STRING = /"(?:[^"\\]+|\\.)*"/g;

/** The body field bexio mails a document to, on each of its send paths. */
const RECIPIENT_FIELD = 'recipient_email';

/**
 * Whether a write to a bexio API host mails a document: the last segment of its path, routed as a
 * server may route it, is `send` (a quote, an invoice or a reminder; in any API version and by any
 * write method). A path whose routing is not known here (percent-encoded, ambiguous) counts.
 */
export function bexioWriteSends(url: URL): boolean {
  if (url.pathname.includes('%')) return true;
  const { path, ambiguous } = normalizeWritePath(url.pathname);
  return ambiguous || path.split('/').filter((s) => s !== '').at(-1) === 'send';
}

/**
 * The address a bexio send mails its document to: the one address in the body's
 * `recipient_email`, as a mail target. The question and the origin check both take it from here,
 * so the two cannot name different addresses. Throws when it cannot be read: a URL with a query
 * (a server may take the field from there), a body that is no JSON object, the field missing or
 * named more than once (in any letter case, at any depth: a server may keep the first of two, or
 * match a key without regard to case), a value that is no string, that names a stored secret
 * (resolved only after the check, so what goes out is not what was checked), or that is not
 * exactly one plain address. bexio would then mail an address nobody was shown.
 */
export function bexioSendRecipient(url: URL, body: string | undefined): SendTarget {
  const unread = (): never => { throw new UnknownSendTargetError('mail address'); };
  const fields = parsedBody(body);
  if (url.search !== '' || fields === undefined || body === undefined) return unread();
  let named = 0;
  for (const token of body.matchAll(JSON_STRING)) {
    const colon = /\s*:/y;
    colon.lastIndex = token.index + token[0].length;
    if (colon.exec(body) === null) continue;
    if ((JSON.parse(token[0]) as string).toUpperCase().toLowerCase() === RECIPIENT_FIELD) named += 1;
  }
  const value = fields[RECIPIENT_FIELD];
  // A list separator would name a second address; a control or format character (a bidi override,
  // a zero-width space) would show the question another address than the one bexio mails.
  if (named !== 1 || typeof value !== 'string' || /[,;\p{Cc}\p{Cf}]/u.test(value) || /secret:/i.test(value)) return unread();
  return normalizeMailTarget(value) ?? unread();
}

const bexio: PresetWriteContext = {
  async describe(method, url, body, read) {
    // Matched on the path as a server may route it: decoded once, case and empty segments
    // folded, matrix parameters cut. Refused when it carries percent-encoding at all (bexio's
    // paths never need it, and the raw and the decoded form could name two resources) or when
    // its routing is ambiguous: a dot segment with a matrix parameter (`..;`) passes the URL
    // parser untouched and climbs a segment only for a server that cuts the parameter first.
    const { path, ambiguous } = normalizeWritePath(url.pathname);
    if (ambiguous || url.pathname.includes('%')) {
      throw new WriteContextRefused('the path is percent-encoded or its routing is ambiguous. Write it plainly');
    }
    const segments = path.split('/').filter((s) => s !== '');
    // A send mails the document to the address in its body, not to the document's contact: the
    // question names that address, read as the origin check reads it (`bexioSendRecipient`), on
    // every path the check counts as a send.
    let mailsTo: string | undefined;
    if (segments.at(-1) === 'send') {
      try {
        mailsTo = `bexio mails it to: ${JSON.stringify(bexioSendRecipient(url, body).value)}`;
      } catch {
        throw new WriteContextRefused(`the send names no single address in "${RECIPIENT_FIELD}". Name the one address to send the ${documentOfSend(segments[1])} to`);
      }
    }
    if (segments[0] !== '2.0' || segments[1] === undefined) return mailsTo ?? null;
    const resource = segments[1];
    const fields = parsedBody(body);
    if (resource === 'kb_invoice' || resource === 'kb_offer') {
      const kind = DOCUMENTS[resource];
      const target = segments[2];
      if (target === 'search') return mailsTo ?? null;
      // Everything the write itself carries is checked before anything is read.
      if (target === undefined) {
        if (fields === undefined) throw new WriteContextRefused(`a new ${kind}'s body is not a JSON object`);
        for (const field of ['contact_id', 'currency_id']) {
          if (fields[field] === undefined) throw new WriteContextRefused(`a new ${kind} names no ${field}. Name it in the body, so the question can show it`);
        }
        const contactPath = readPath('/2.0/contact/', fields['contact_id']);
        const currencyPath = readPath('/3.0/currencies/', fields['currency_id']);
        const sum = sumOfPositions(fields['positions']);
        const name = await contactName(read, contactPath);
        const code = await currencyCode(read, currencyPath);
        return `New bexio ${kind} · recipient: ${name} (contact ${String(fields['contact_id'])}) · sum of positions: ${code} ${sum} (${SUM_LABEL})`;
      }
      const documentPath = readPath(`/2.0/${resource}/` as '/2.0/kb_invoice/' | '/2.0/kb_offer/', target);
      // A write to the document itself (not a sub-resource, not a DELETE) may change anything its
      // total depends on, the recipient, the positions or the tax mode among them: the question
      // shows the document "as it is now", and what the write sets where lynox can name it.
      const edit = segments.length === 3 && method.toUpperCase() !== 'DELETE';
      if (edit && fields === undefined && body !== undefined && body.trim() !== '') {
        throw new WriteContextRefused(`an edit of the ${kind} whose body is not a JSON object`);
      }
      const newContactPath = edit && fields !== undefined && 'contact_id' in fields ? readPath('/2.0/contact/', fields['contact_id']) : undefined;
      const newCurrencyPath = edit && fields !== undefined && 'currency_id' in fields ? readPath('/3.0/currencies/', fields['currency_id']) : undefined;
      const newSum = edit && fields !== undefined && 'positions' in fields ? sumOfPositions(fields['positions']) : undefined;
      const document = await read(documentPath);
      const currencyPath = readPath('/3.0/currencies/', document['currency_id']);
      if (newCurrencyPath !== undefined && newCurrencyPath !== currencyPath) {
        throw new WriteContextRefused(`the write changes the ${kind}'s currency, which the question does not show`);
      }
      const code = await currencyCode(read, currencyPath);
      const open = resource === 'kb_invoice' ? `, open ${code} ${amount(document['total_remaining_payments'], 'open amount')}` : '';
      const now = `bexio ${kind} ${text(document['document_nr'], 'document number')}${edit ? ' as it is now' : ''} · ` +
        `recipient: ${text(document['contact_address'], 'recipient')} · total ${code} ${amount(document['total'], 'total')}${open}`;
      if (mailsTo !== undefined) return `${now} · ${mailsTo}`;
      if (!edit) return now;
      const changes = [
        ...(newContactPath === undefined ? [] : [`recipient: ${await contactName(read, newContactPath)} (contact ${String(fields?.['contact_id'])})`]),
        ...(newSum === undefined ? [] : [`sum of positions: ${code} ${newSum} (${SUM_LABEL})`]),
      ];
      return changes.length === 0 ? now : `${now} · this write sets ${changes.join(' · ')}`;
    }
    if (resource.startsWith('kb_')) {
      throw new WriteContextRefused(`lynox does not write to bexio's ${resource} documents: it cannot show them in the question`);
    }
    if (fields !== undefined && 'contact_id' in fields) {
      const contactPath = readPath('/2.0/contact/', fields['contact_id']);
      const contact = `bexio contact ${String(fields['contact_id'])}: ${await contactName(read, contactPath)}`;
      return mailsTo === undefined ? contact : `${contact} · ${mailsTo}`;
    }
    return mailsTo ?? null;
  },
};

/**
 * Per preset id. A preset without an entry asks with the body only.
 *
 * The readings an entry makes are not counted as API calls: the call counts the one request it
 * was asked to send. That holds while no provider here bears a rate of its own. An owner can set
 * one on such a profile (`validateProfile` does not check for a preset), and a second provider
 * with an entry, or a rate on one with an entry, is when the readings should be counted too.
 */
export const PRESET_WRITE_CONTEXT: Readonly<Record<string, PresetWriteContext>> = Object.freeze({ bexio });

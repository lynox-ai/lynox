/**
 * The owner's search over stamped data: reports and tables that hold data read through a store
 * connection (`stamp-read-rule.ts`). The owner, answering one person's request, looks for a name,
 * an e-mail address or an order number there, and then erases one report or one table
 * (`/api/privacy/stamped/erase`).
 *
 * Only stamped entries are searched and listed: a clean report or table is the owner's own data
 * and is reached by the other privacy paths. Matching is {@link personMatcher}'s: whole words,
 * case-insensitive, after NFKC. What cannot be read is counted, never left out in silence, and
 * the answer is then not complete.
 *
 * Called only by the owner's route (`/api/privacy/stamped/search`), never by a tool.
 */
import type { ArtifactStore } from './artifact-store.js';
import { RECORD_EXPORT_PAGE_MAX, type DataStore } from './data-store.js';
import { MIN_FORM_LENGTH, personMatcher } from './person-erasure.js';
import { presentAt, stampsMayBeOnDisk } from './stamped-presence.js';

/** The word the owner sends to erase one stamped report or table (`/api/privacy/stamped/erase`). */
export const STAMPED_ERASURE_CONFIRM = 'ERASE_STAMPED';

/** A store the erasure of a stamped report needs is not open while its data may be on disk. */
export class StampedErasureBlocked extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StampedErasureBlocked';
  }
}

/** The most record ids one table names in an answer; past it the table says `truncated`. */
export const STAMPED_SEARCH_RECORD_CAP = 1000;

/**
 * The most rows and prior versions one search reads, all tables and reports together. The search
 * runs in one go on the server's thread; past this it stops, says `budget_exhausted`, and is not
 * complete.
 */
export const STAMPED_SEARCH_ROW_BUDGET = 200_000;

export interface StampedSearchDeps {
  readonly artifacts: ArtifactStore | null;
  readonly datastore: DataStore | null;
  /**
   * Where the stores keep stamped data on disk: a store that is not open while its data may be
   * there makes the answer incomplete, as the erasure of a connection fails then (`stamped-sinks.ts`).
   */
  readonly onDisk: { readonly stampedDir: string; readonly datastoreDb: string };
}

export interface StampedSearchOptions {
  /** {@link STAMPED_SEARCH_ROW_BUDGET} unless given (tests give a small one). */
  readonly rowBudget?: number;
}

export type StampedSearchRefusal = { readonly refused: 'term_too_short' };

export interface StampedSearchResult {
  /** Each stamped report whose title, description, text or any prior version holds the term. */
  readonly reports: Array<{ id: string; title: string }>;
  /**
   * Each stamped table whose name or any record holds the term: `nameMatches` for the name, the
   * matching records by `_id` (at most {@link STAMPED_SEARCH_RECORD_CAP}, then `truncated`). A
   * table with a json cell that could not be read in full is listed too, with `unread` (it is
   * also counted under `unreadable`), so the owner can tell which table it is.
   */
  readonly tables: Array<{ name: string; nameMatches: boolean; recordIds: number[]; truncated: boolean; unread: boolean }>;
  /**
   * How many could not be searched, at least: a report or one of its versions that could not be
   * read or whose entry has a field of the wrong kind, a file of the stamped directory without an
   * entry, a staged file, an entry with an inexact name or a folder under a report's or a
   * version's name of an id the index does not hold (their text is not read), an index, a listing
   * or a store that could not be read (counted as one); a table that could not be read to its end
   * (a json cell that could not be read in full or is too long to parse included), or a data store that is not open
   * while its file may hold stamped tables.
   */
  readonly unreadable: { reports: number; tables: number };
  /** The ids of reports counted under `unreadable` where an id is known (random ids, not data). */
  readonly unreadableReportIds: string[];
  /** The search stopped at {@link STAMPED_SEARCH_ROW_BUDGET}: what it did not reach is unknown. */
  readonly budget_exhausted: boolean;
  /** False while anything was counted under `unreadable`, or the budget ran out. */
  readonly complete: boolean;
}

/** The term as it is matched: NFKC, trimmed. */
function normalizedTerm(term: string): string {
  return term.normalize('NFKC').trim();
}

/**
 * How deep a string value is read further: json text kept in a string (a shop's metafield, say),
 * or a value whose escapes were written twice. The cell is level one. A string that would be read
 * further past this level is not (it is not parsed), and the table is counted as not read to its
 * end; on the safe side this takes in text with a backslash there too.
 */
const JSON_STRING_DEPTH = 4;

/** A json text that is parsed, or a string decoded once more, takes one unit of the budget per this many characters. */
const JSON_CHARS_PER_UNIT = 1024;

/**
 * The longest json cell the search parses (chosen, not measured: the data store has no limit per
 * cell). A longer cell that would need parsing is not parsed, and its table is counted as not read
 * to its end, so the answer is then not complete.
 */
const JSON_CELL_MAX_CHARS = 256 * 1024;

/**
 * A json string literal as written, only to count them (nothing is decoded with it): its opening
 * quote, what follows, escapes included, and its closing quote or the end of the text. It cannot
 * fail once it has started, so the count stays linear in the text.
 */
const STRING_LITERAL = /"(?:[^"\\]|\\[\s\S]?)*(?:"|$)/g;

/** A json escape written out in text: what is left of a value escaped twice. A path's `\\Users` is none. */
const JSON_ESCAPE = /\\["\\/bfnrtu]/;

/** What a string needs to hold a number in any form, an escape that encodes a digit included: a digit. */
const DIGIT = /\p{Nd}/u;

/** Json text in a string: it starts with an object, an array or a string literal. */
const LOOKS_LIKE_JSON = /^\s*["[{]/;

/** A number as json or a person writes it, in text that does not parse. */
const NUMBER_TOKEN = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

/** What a json read needs: the matcher, a numeric term by its value, and the search's budget. */
interface JsonRead {
  readonly matches: (text: string) => boolean;
  readonly numeric: number | null;
  /** Takes units from the search's budget; false (and the search stops) once it is spent. */
  readonly spend: (units: number) => boolean;
}

type JsonReadResult = 'hit' | 'miss' | 'partial';

/**
 * Whether a json text holds the term, read as what it parses to: every key and string value, and
 * every number as its decimal form and, for a term that is a decimal number, by its value (so
 * `1.002e3` is found by `1002`). For a text term a string value is read further where it can hold
 * more than it shows ({@link nestedMatch}). `partial` when something in it could not be read: the
 * text holds a backslash and does not parse, a key stood twice (parsing keeps the last one; the text
 * then holds more string literals than the parsed value has keys and strings), a string value that
 * could not be read further, or, for a numeric term, a key or string with a digit in it that does
 * not hold the term as it shows (a number in it is not compared by value). Text without a backslash that does not parse is read as it shows, its
 * numbers by their value too.
 */
function jsonTextMatch(text: string, r: JsonRead, depth: number): JsonReadResult {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch {
    if (text.includes('\\')) return 'partial';
    return r.numeric !== null && numberTokensMatch(text, r.numeric) ? 'hit' : 'miss';
  }
  return parsedMatch(parsed, text, r, depth);
}

/**
 * {@link jsonTextMatch} on `text` once it is parsed to `parsed`. The keys, strings and numbers of
 * one level are matched in one call, joined by a character no term holds, so the cost is the
 * length of the text, not the count of its values.
 */
function parsedMatch(parsed: unknown, text: string, r: JsonRead, depth: number): JsonReadResult {
  const texts: string[] = [];
  const further: string[] = [];
  let strings = 0;
  let numberHit = false;
  let numberUnread = false;
  const readString = (v: string): void => {
    strings++;
    texts.push(v);
    // A numeric term is compared by value on this level only: a string with a digit in it could hold
    // the number in another form, so it is not read for it, and not read further either.
    if (r.numeric !== null) { if (DIGIT.test(v)) numberUnread = true; }
    else if (v.includes('\\') || LOOKS_LIKE_JSON.test(v)) further.push(v);
  };
  const pending: unknown[] = [parsed];
  while (pending.length > 0) {
    const v = pending.pop();
    if (typeof v === 'string') readString(v);
    else if (typeof v === 'number') { texts.push(String(v)); if (v === r.numeric) numberHit = true; }
    else if (Array.isArray(v)) { for (const x of v) pending.push(x); }
    else if (v !== null && typeof v === 'object') {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) { readString(k); pending.push(x); }
    }
  }
  if (numberHit || r.matches(texts.join('\u0000'))) return 'hit';
  let partial = numberUnread || countLiterals(text) > strings;
  for (const v of further) {
    const read = nestedMatch(v, r, depth);
    if (read === 'hit') return 'hit';
    if (read === 'partial') partial = true;
  }
  return partial ? 'partial' : 'miss';
}

/**
 * A string value read one level further: as json text where it parses as one, else with its
 * escapes decoded once more where it holds one (a value escaped twice: `\n`, `\u00fc`). `partial`
 * past {@link JSON_STRING_DEPTH}, when the budget runs out, or when text with a json escape in it
 * does not decode (json in the middle of a text). Only a text term is read this far. Text whose
 * backslashes are no json escape (a path) is plain text and was matched already; on the safe side a
 * path whose backslash starts a json escape (`C:\\temp\\Users`) counts as one when it does not
 * decode.
 */
function nestedMatch(v: string, r: JsonRead, depth: number): JsonReadResult {
  if (depth >= JSON_STRING_DEPTH) return 'partial';
  if (!r.spend(Math.ceil(v.length / JSON_CHARS_PER_UNIT))) return 'partial';
  if (LOOKS_LIKE_JSON.test(v)) {
    let inner: { value: unknown } | null = null;
    try { inner = { value: JSON.parse(v) }; } catch { /* text, not json */ }
    if (inner !== null) return parsedMatch(inner.value, v, r, depth + 1);
  }
  if (!v.includes('\\')) return 'miss';
  let decoded: unknown;
  try { decoded = JSON.parse(`"${v}"`); } catch { return JSON_ESCAPE.test(v) ? 'partial' : 'miss'; }
  if (typeof decoded !== 'string') return 'miss';
  if (r.matches(decoded)) return 'hit';
  return decoded.includes('\\') || LOOKS_LIKE_JSON.test(decoded) ? nestedMatch(decoded, r, depth + 1) : 'miss';
}

/** How many string literals a json text holds: in valid json, exactly its keys and string values. */
function countLiterals(text: string): number {
  let n = 0;
  for (const _ of text.matchAll(STRING_LITERAL)) n++;
  return n;
}

/** Whether a number in text that does not parse is the term's value. */
function numberTokensMatch(text: string, numeric: number): boolean {
  for (const m of text.matchAll(NUMBER_TOKEN)) if (Number(m[0]) === numeric) return true;
  return false;
}

export function searchStamped(deps: StampedSearchDeps, term: string, opts: StampedSearchOptions = {}): StampedSearchResult | StampedSearchRefusal {
  const form = normalizedTerm(term);
  if (form.length < MIN_FORM_LENGTH) return { refused: 'term_too_short' };
  const matches = personMatcher([form]);
  /** A term that is a decimal number, by its value: a json number is matched by it too. */
  // Not with a leading zero ("00123" is an identifier, not 123), and only where the value is exact.
  const numeric = /^-?(0|[1-9]\d*)(\.\d+)?$/.test(form) && Number.isSafeInteger(Math.trunc(Number(form))) ? Number(form) : null;
  const reports: Array<{ id: string; title: string }> = [];
  const tables: Array<{ name: string; nameMatches: boolean; recordIds: number[]; truncated: boolean; unread: boolean }> = [];
  const unreadableReportIds: string[] = [];
  let unreadableReports = 0;
  let unreadableTables = 0;
  let budget = opts.rowBudget ?? STAMPED_SEARCH_ROW_BUDGET;
  let exhausted = false;
  /** Take one row or version (or `units`) from the budget; false once it is spent. */
  const spend = (units = 1): boolean => {
    if (budget < units) { exhausted = true; return false; }
    budget -= units;
    return true;
  };

  if (deps.artifacts === null) {
    // Not open while the stamped directory is there: its reports are not searched.
    if (presentAt(deps.onDisk.stampedDir)) unreadableReports++;
  } else {
    const store = deps.artifacts;
    let view: ReturnType<ArtifactStore['stampedForSearch']> | null;
    try { view = store.stampedForSearch(); } catch { view = null; }
    if (view === null || view.indexUnreadable || view.strays === null) unreadableReports++;
    else { unreadableReports += view.strays.length; unreadableReportIds.push(...view.strays); }
    // A staged file, an entry with an inexact name, or a folder under a report's or a version's
    // name of an id the index does not hold: not searched, counted without an id.
    if (view !== null && !view.indexUnreadable && view.strays !== null) unreadableReports += view.residues ?? 1;
    for (const meta of view?.entries ?? []) {
      if (!spend()) break;
      const unreadable = (): void => { unreadableReports++; unreadableReportIds.push(meta.id); };
      let report: { title: unknown; description: unknown; content: unknown } | null;
      try {
        report = store.getStamped(meta.id);
      } catch {
        report = null;
      }
      if (report === null) { unreadable(); continue; }
      // The index is read without a check of each field: an entry whose title or content is not
      // a string, or whose description is there and not a string, is counted as not read, with
      // its id, and what text it has is still searched. An index entry written by an older build
      // may lack a description.
      const title = typeof report.title === 'string' ? report.title : '';
      const description = report.description ?? undefined;
      if (typeof report.title !== 'string' || typeof report.content !== 'string' || (description !== undefined && typeof description !== 'string')) unreadable();
      const text = (v: unknown): boolean => typeof v === 'string' && matches(v);
      let hit = text(report.title) || text(report.description) || text(report.content);
      // A prior version is the report's too: restorable, and erased with it.
      let versions: { texts: string[]; unreadable: number };
      try {
        versions = view!.versionsOf(meta.id);
      } catch {
        unreadable();
        if (hit) reports.push({ id: meta.id, title });
        continue;
      }
      for (const text of versions.texts) {
        if (!spend()) break;
        if (!hit && matches(text)) hit = true;
      }
      if (versions.unreadable > 0) { unreadableReports += versions.unreadable; unreadableReportIds.push(meta.id); }
      if (hit) reports.push({ id: meta.id, title });
      if (exhausted) break;
    }
  }

  if (deps.datastore === null) {
    if (stampsMayBeOnDisk(deps.onDisk.datastoreDb)) unreadableTables++;
  } else if (!exhausted) {
    const ds = deps.datastore;
    const owner = { kind: 'owner' } as const;
    for (const info of ds.listCollections(owner)) {
      if (exhausted) break;
      // A CRM table with a stamp record is the owner's by the read rule (`corrupt`): not stamped data.
      const stamp = ds.readStampOf(info.name);
      if (stamp === null || stamp === 'corrupt') continue;
      // A stamped table's name is stamped data too (a chat may name it after what it read). The
      // column names are not matched: they are the table's schema, the kind of each field, and an
      // identifier is looked for in what the fields hold; a column named like the term would list
      // every table of that shape. The system columns (`_id`, where a row came from) are skipped.
      const nameMatches = matches(info.name);
      const columns = info.columns.filter((c) => !c.name.startsWith('_')).map((c) => ({ name: c.name, json: c.type === 'json' }));
      const recordIds: number[] = [];
      let truncated = false;
      // A json cell that could not be read in full (see jsonTextMatch, and JSON_CELL_MAX_CHARS):
      // the table is listed with what was found and counted as not read to its end.
      let partial = false;
      try {
        let afterId: number | undefined;
        // run-group-starter: a synchronous paging loop that ends inside the call and bills nothing to a run group
        for (;;) {
          const page = ds.listRecordsForExport({ collection: info.name, afterId, limit: RECORD_EXPORT_PAGE_MAX, reader: owner });
          for (const row of page) {
            if (!spend()) break;
            const id = row['_id'];
            if (typeof id !== 'number') throw new Error('a record without an id');
            // Each cell as its stored text, a number as its decimal form (an identifier with
            // leading zeros stored as a number is not found with them). A json cell is also read
            // as what it parses to, where that can differ from its text: it holds an escape, or
            // the term is a number (written in another form there). Parsing is charged to the
            // budget by length; a cell past JSON_CELL_MAX_CHARS is not parsed and not read.
            let hit = false;
            for (const c of columns) {
              const v = row[c.name];
              if (v === null || v === undefined) continue;
              const stored = String(v);
              if (matches(stored)) { hit = true; break; }
              if (!c.json || (!stored.includes('\\') && numeric === null)) continue;
              if (stored.length > JSON_CELL_MAX_CHARS) { partial = true; continue; }
              if (!spend(Math.ceil(stored.length / JSON_CHARS_PER_UNIT))) break;
              const read = jsonTextMatch(stored, { matches, numeric, spend }, 1);
              if (read === 'hit') { hit = true; break; }
              if (read === 'partial') partial = true;
            }
            if (exhausted) break;
            if (hit) {
              if (recordIds.length >= STAMPED_SEARCH_RECORD_CAP) { truncated = true; break; }
              recordIds.push(id);
            }
            afterId = id;
          }
          if (exhausted || truncated || page.length < RECORD_EXPORT_PAGE_MAX) break;
        }
      } catch {
        unreadableTables++;
        continue;
      }
      if (partial) unreadableTables++;
      if (nameMatches || recordIds.length > 0 || partial) tables.push({ name: info.name, nameMatches, recordIds, truncated, unread: partial });
    }
  }

  return {
    reports,
    tables,
    unreadable: { reports: unreadableReports, tables: unreadableTables },
    unreadableReportIds: [...new Set(unreadableReportIds)],
    budget_exhausted: exhausted,
    complete: unreadableReports === 0 && unreadableTables === 0 && !exhausted,
  };
}

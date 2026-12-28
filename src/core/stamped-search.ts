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
   * matching records by `_id` (at most {@link STAMPED_SEARCH_RECORD_CAP}, then `truncated`).
   */
  readonly tables: Array<{ name: string; nameMatches: boolean; recordIds: number[]; truncated: boolean }>;
  /**
   * How many could not be searched, at least: a report or one of its versions that could not be
   * read, a file of the stamped directory without an entry (its text is not read), an index, a
   * listing or a store that could not be read (counted as one); a table that could not be read to
   * its end, or a data store that is not open while its file may hold stamped tables.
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
 * Whether a cell holds the term. A json cell is parsed and every string and number in it is
 * matched, so a value written with escapes (`\u00fc`) matches as the text it stands for; one that
 * does not parse is matched as it is stored. A number is matched as its decimal form: an
 * identifier with leading zeros stored as a number ("00123" as 123) is not found by "00123".
 */
function cellMatches(value: unknown, json: boolean, matches: (text: string) => boolean): boolean {
  if (value === null || value === undefined) return false;
  if (json && typeof value === 'string') {
    let parsed: unknown;
    try { parsed = JSON.parse(value); } catch { return matches(value); }
    return anyLeafMatches(parsed, matches, 0);
  }
  return matches(String(value));
}

function anyLeafMatches(v: unknown, matches: (text: string) => boolean, depth: number): boolean {
  // Deeper than any shape a json column is written in; past it nothing is matched (as stored).
  if (depth > 64) return false;
  if (typeof v === 'string') return matches(v);
  if (typeof v === 'number' || typeof v === 'boolean') return matches(String(v));
  if (Array.isArray(v)) return v.some((x) => anyLeafMatches(x, matches, depth + 1));
  if (v !== null && typeof v === 'object') return Object.values(v as Record<string, unknown>).some((x) => anyLeafMatches(x, matches, depth + 1));
  return false;
}

export function searchStamped(deps: StampedSearchDeps, term: string, opts: StampedSearchOptions = {}): StampedSearchResult | StampedSearchRefusal {
  const form = normalizedTerm(term);
  if (form.length < MIN_FORM_LENGTH) return { refused: 'term_too_short' };
  const matches = personMatcher([form]);
  const reports: Array<{ id: string; title: string }> = [];
  const tables: Array<{ name: string; nameMatches: boolean; recordIds: number[]; truncated: boolean }> = [];
  const unreadableReportIds: string[] = [];
  let unreadableReports = 0;
  let unreadableTables = 0;
  let budget = opts.rowBudget ?? STAMPED_SEARCH_ROW_BUDGET;
  let exhausted = false;
  /** Take one row or version from the budget; false once it is spent. */
  const spend = (): boolean => {
    if (budget <= 0) { exhausted = true; return false; }
    budget--;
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
    for (const meta of view?.entries ?? []) {
      if (!spend()) break;
      const unreadable = (): void => { unreadableReports++; unreadableReportIds.push(meta.id); };
      let report: { title: string; description: string; content: string } | null;
      try {
        report = store.getStamped(meta.id);
      } catch {
        report = null;
      }
      if (report === null) { unreadable(); continue; }
      // An index entry written by an older build may lack a field: only text is matched.
      const text = (v: unknown): boolean => typeof v === 'string' && matches(v);
      let hit = text(report.title) || text(report.description) || text(report.content);
      // A prior version is the report's too: restorable, and erased with it.
      let versions: { texts: string[]; unreadable: number };
      try {
        versions = view!.versionsOf(meta.id);
      } catch {
        unreadable();
        if (hit) reports.push({ id: meta.id, title: report.title });
        continue;
      }
      for (const text of versions.texts) {
        if (!spend()) break;
        if (!hit && matches(text)) hit = true;
      }
      if (versions.unreadable > 0) { unreadableReports += versions.unreadable; unreadableReportIds.push(meta.id); }
      if (hit) reports.push({ id: meta.id, title: report.title });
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
      try {
        let afterId: number | undefined;
        for (;;) {
          const page = ds.listRecordsForExport({ collection: info.name, afterId, limit: RECORD_EXPORT_PAGE_MAX, reader: owner });
          for (const row of page) {
            if (!spend()) break;
            const id = row['_id'];
            if (typeof id !== 'number') throw new Error('a record without an id');
            if (columns.some((c) => cellMatches(row[c.name], c.json, matches))) {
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
      if (nameMatches || recordIds.length > 0) tables.push({ name: info.name, nameMatches, recordIds, truncated });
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

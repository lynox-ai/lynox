/**
 * The owner's search over stamped data: reports and tables that hold data read through a store
 * connection (`stamp-read-rule.ts`). The owner, answering one person's request, looks for a name,
 * an e-mail address or an order number there, and then erases one report or one table
 * (`ArtifactStore.eraseStampedReport`, `DataStore.eraseStampedCollection`).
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

export interface StampedSearchDeps {
  readonly artifacts: ArtifactStore | null;
  readonly datastore: DataStore | null;
}

export type StampedSearchRefusal = { readonly refused: 'term_too_short' };

export interface StampedSearchResult {
  readonly reports: Array<{ id: string; title: string }>;
  readonly tables: Array<{ name: string; recordIds: number[]; truncated: boolean }>;
  /**
   * How many could not be searched, at least: a report whose text could not be read, a file of
   * the stamped directory without an entry (its text is not read), an index or a listing that
   * could not be read (counted as one); a table that could not be read to its end.
   */
  readonly unreadable: { reports: number; tables: number };
  /** False while anything was counted under `unreadable`. */
  readonly complete: boolean;
}

/** The term as it is matched: NFKC, trimmed. */
function normalizedTerm(term: string): string {
  return term.normalize('NFKC').trim();
}

export function searchStamped(deps: StampedSearchDeps, term: string): StampedSearchResult | StampedSearchRefusal {
  const form = normalizedTerm(term);
  if (form.length < MIN_FORM_LENGTH) return { refused: 'term_too_short' };
  const matches = personMatcher([form]);
  const reports: Array<{ id: string; title: string }> = [];
  const tables: Array<{ name: string; recordIds: number[]; truncated: boolean }> = [];
  let unreadableReports = 0;
  let unreadableTables = 0;

  if (deps.artifacts !== null) {
    const view = deps.artifacts.stampedForSearch();
    if (view.indexUnreadable || view.strays === null) unreadableReports++;
    else unreadableReports += view.strays;
    for (const meta of view.entries) {
      let report: { title: string; content: string } | null;
      try {
        report = deps.artifacts.getStamped(meta.id);
      } catch {
        report = null;
      }
      if (report === null) { unreadableReports++; continue; }
      if (matches(report.title) || matches(report.content)) reports.push({ id: meta.id, title: report.title });
    }
  }

  if (deps.datastore !== null) {
    const ds = deps.datastore;
    const owner = { kind: 'owner' } as const;
    for (const info of ds.listCollections(owner)) {
      // A CRM table with a stamp record is the owner's by the read rule (`corrupt`): not stamped data.
      const stamp = ds.readStampOf(info.name);
      if (stamp === null || stamp === 'corrupt') continue;
      // The declared columns only: the system columns (`_id`, where a row came from) are not the data.
      const columns = info.columns.map((c) => c.name).filter((c) => !c.startsWith('_'));
      const recordIds: number[] = [];
      let truncated = false;
      try {
        let afterId: number | undefined;
        for (;;) {
          const page = ds.listRecordsForExport({ collection: info.name, afterId, limit: RECORD_EXPORT_PAGE_MAX, reader: owner });
          for (const row of page) {
            const id = row['_id'];
            if (typeof id !== 'number') throw new Error('a record without an id');
            if (columns.some((c) => { const v = row[c]; return v !== null && v !== undefined && matches(String(v)); })) {
              if (recordIds.length >= STAMPED_SEARCH_RECORD_CAP) { truncated = true; break; }
              recordIds.push(id);
            }
            afterId = id;
          }
          if (truncated || page.length < RECORD_EXPORT_PAGE_MAX) break;
        }
      } catch {
        unreadableTables++;
        continue;
      }
      if (recordIds.length > 0) tables.push({ name: info.name, recordIds, truncated });
    }
  }

  return {
    reports,
    tables,
    unreadable: { reports: unreadableReports, tables: unreadableTables },
    complete: unreadableReports === 0 && unreadableTables === 0,
  };
}

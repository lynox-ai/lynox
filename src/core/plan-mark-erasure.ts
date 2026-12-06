/**
 * A person erasure's step on plans: the marks of a schedule or a saved workflow that name a person
 * with access by their address, and the record of a pause that names them, get a pseudonym per
 * access instead ({@link erasedMandateEmail}). The marks keep their prefix and their grant ids, so
 * a plan of that person still pauses, still waits for the owner's stamp and is still told apart
 * per access; only the address goes.
 *
 * The address is compared trimmed and in lower case: the tag stores it as the login gave it.
 */
import type Database from 'better-sqlite3';
import { MANDATE_TAG_PREFIX, erasedMandateEmail, isMandateTag } from './request-principal.js';

/** A mark and the grant id stored beside it. `edited_by` has none: it takes the id of a mark of the same address on its row. */
const TRIGGER_MARKS = [
  ['created_by', 'created_mandate_id'],
  ['edited_by', null],
  ['mandate_editor', 'mandate_editor_id'],
  ['covered_created_by', 'covered_created_id'],
  ['covered_edited_by', 'covered_edited_id'],
] as const;
const WORKFLOW_MARKS = TRIGGER_MARKS.filter(([mark]) => mark !== 'edited_by');

type Row = Record<string, string | null>;

function sameAddress(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function namesAddress(tag: string | null | undefined, address: string): boolean {
  return isMandateTag(tag) && sameAddress(tag!.slice(MANDATE_TAG_PREFIX.length), address);
}

/** The grant id for `edited_by`: of the editor's mark when it names the same address, else of the creator's. */
function editorGrant(row: Row, address: string): string | null {
  if (namesAddress(row['mandate_editor'], address)) return row['mandate_editor_id'] ?? null;
  if (namesAddress(row['created_by'], address)) return row['created_mandate_id'] ?? null;
  return null;
}

/** The pause record with every entry of this address under its pseudonym; `undefined` when it names nobody of it. */
function pausedForWithout(raw: string | null, address: string): string | undefined {
  if (raw === null || raw === '') return undefined;
  let entries: unknown;
  try {
    entries = JSON.parse(raw);
  } catch {
    // A record that cannot be read is written again by the next pause (`writePause`); one that
    // holds the address loses it now.
    return raw.toLowerCase().includes(address.trim().toLowerCase()) ? '[]' : undefined;
  }
  if (!Array.isArray(entries)) return raw.toLowerCase().includes(address.trim().toLowerCase()) ? '[]' : undefined;
  let changed = false;
  const out = entries.map((e: unknown) => {
    if (e === null || typeof e !== 'object') return e;
    const entry = e as Record<string, unknown>;
    if (typeof entry['email'] !== 'string' || !sameAddress(entry['email'], address)) return e;
    changed = true;
    return { ...entry, email: erasedMandateEmail(typeof entry['mandateId'] === 'string' ? entry['mandateId'] : null) };
  });
  return changed ? JSON.stringify(out) : undefined;
}

function rewritten(row: Row, marks: ReadonlyArray<readonly [string, string | null]>, address: string): Row | undefined {
  const set: Row = {};
  for (const [mark, idCol] of marks) {
    if (!namesAddress(row[mark], address)) continue;
    const grant = idCol === null ? editorGrant(row, address) : row[idCol] ?? null;
    set[mark] = MANDATE_TAG_PREFIX + erasedMandateEmail(grant);
  }
  if ('paused_for' in row) {
    const paused = pausedForWithout(row['paused_for'] ?? null, address);
    if (paused !== undefined) set['paused_for'] = paused;
  }
  return Object.keys(set).length > 0 ? set : undefined;
}

interface Found { table: 'triggers' | 'workflows'; id: string; set: Row }

function find(db: Database.Database, address: string): Found[] {
  const found: Found[] = [];
  const triggerCols = [...TRIGGER_MARKS.flatMap(([m, i]) => (i === null ? [m] : [m, i])), 'paused_for'];
  for (const row of db.prepare(`SELECT id, ${triggerCols.join(', ')} FROM triggers`).all() as Array<Row & { id: string }>) {
    const set = rewritten(row, TRIGGER_MARKS, address);
    if (set) found.push({ table: 'triggers', id: row.id, set });
  }
  const workflowCols = WORKFLOW_MARKS.flatMap(([m, i]) => (i === null ? [m] : [m, i]));
  for (const row of db.prepare(`SELECT id, ${workflowCols.join(', ')} FROM workflows`).all() as Array<Row & { id: string }>) {
    const set = rewritten(row, WORKFLOW_MARKS, address);
    if (set) found.push({ table: 'workflows', id: row.id, set });
  }
  return found;
}

/** The schedules and workflows whose marks or pause record name this address, as `<table>:<id>`, sorted. */
export function planMarksNaming(db: Database.Database, address: string | null): string[] {
  if (address === null || address.trim() === '') return [];
  return find(db, address).map((f) => `${f.table}:${f.id}`).sort();
}

/**
 * Writes the pseudonyms in one transaction, marks and pause records together, so a plan never
 * names the person one way in its marks and another in its pause. Returns how many schedules and
 * workflows changed. Running it again finds nothing.
 */
export function erasePlanMarks(db: Database.Database, address: string | null): number {
  if (address === null || address.trim() === '') return 0;
  return db.transaction((): number => {
    const found = find(db, address);
    for (const f of found) {
      const cols = Object.keys(f.set);
      db.prepare(`UPDATE ${f.table} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((c) => f.set[c]), f.id);
    }
    return found.length;
  })();
}

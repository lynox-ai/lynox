/**
 * A person erasure's step on plans: the marks of a schedule or a saved workflow that name a person
 * with access by their address, and the record of a pause that names them, get a pseudonym per
 * access instead ({@link erasedMandateEmail}). The marks keep their prefix and their grant ids, so
 * a plan of that person still pauses, still waits for the owner's stamp and is still told apart
 * per access; only the address goes.
 *
 * The address is compared trimmed and in lower case: the tag stores it as the login gave it.
 */
import { randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';
import { MANDATE_TAG_PREFIX, erasedMandateEmail, isMandateTag } from './request-principal.js';

/**
 * A mark and the grant id stored beside it. `edited_by` and `text_by` (who wrote the title and
 * description) have none: they take the id of a mark of the same address on their row.
 */
const TRIGGER_MARKS = [
  ['created_by', 'created_mandate_id'],
  ['edited_by', null],
  ['mandate_editor', 'mandate_editor_id'],
  ['covered_created_by', 'covered_created_id'],
  ['covered_edited_by', 'covered_edited_id'],
  ['text_by', null],
] as const;
const WORKFLOW_MARKS = TRIGGER_MARKS.filter(([mark]) => mark !== 'edited_by' && mark !== 'text_by');

type Row = Record<string, string | null>;

function sameAddress(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * Whether a text that is not readable as a record holds the address as a whole: not as the end
 * of a longer one (`ba@x.ch`, `x.a@x.ch`) nor as its start, nor a value without a local part
 * inside one (`x.ch` in `a@x.ch`). Bounded by the characters an address may hold, `@` among them,
 * not by a word boundary, which a `.` would satisfy.
 */
export function holdsWholeAddress(text: string, address: string): boolean {
  const a = address.trim().toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return a !== '' && new RegExp(`(?<![A-Za-z0-9._+@-])${a}(?![A-Za-z0-9._+@-])`).test(text.toLowerCase());
}

function namesAddress(tag: string | null | undefined, address: string): boolean {
  return isMandateTag(tag) && sameAddress(tag!.slice(MANDATE_TAG_PREFIX.length), address);
}

/** Where a mark without a grant id of its own takes one: the first mark of the same address on its row. */
const GRANT_SOURCES: Record<string, ReadonlyArray<readonly [string, string]>> = {
  // `edited_by`: the editor's, else the creator's.
  edited_by: [['mandate_editor', 'mandate_editor_id'], ['created_by', 'created_mandate_id']],
  // `text_by`: also the covered marks, since a takeover moves the person's marks there and the
  // text they wrote stays theirs.
  text_by: [['mandate_editor', 'mandate_editor_id'], ['created_by', 'created_mandate_id'], ['covered_edited_by', 'covered_edited_id'], ['covered_created_by', 'covered_created_id']],
};

/** The grant id for a mark that stores none: of the first mark of the same address in {@link GRANT_SOURCES}, or null when none names it. */
function borrowedGrant(row: Row, mark: string, address: string): string | null {
  for (const [source, idCol] of GRANT_SOURCES[mark] ?? []) {
    if (namesAddress(row[source], address)) return row[idCol] ?? null;
  }
  return null;
}

/** The pause record with every entry of this address under its pseudonym; `undefined` when it names nobody of it. */
function pausedForWithout(raw: string | null, address: string, grants: Set<string>, unnamed: string): string | undefined {
  if (raw === null || raw === '') return undefined;
  let entries: unknown;
  try {
    entries = JSON.parse(raw);
  } catch {
    // A record that cannot be read is written again by the next pause (`writePause`); one that
    // holds the address loses it now.
    return holdsWholeAddress(raw, address) ? '[]' : undefined;
  }
  if (!Array.isArray(entries)) return holdsWholeAddress(raw, address) ? '[]' : undefined;
  let changed = false;
  const out = entries.map((e: unknown) => {
    if (e === null || typeof e !== 'object') return e;
    const entry = e as Record<string, unknown>;
    if (typeof entry['email'] !== 'string' || !sameAddress(entry['email'], address)) return e;
    changed = true;
    const grant = typeof entry['mandateId'] === 'string' && entry['mandateId'] !== '' ? entry['mandateId'] : null;
    if (grant !== null) grants.add(grant);
    return { ...entry, email: grant !== null ? erasedMandateEmail(grant) : unnamed };
  });
  return changed ? JSON.stringify(out) : undefined;
}

function rewritten(row: Row, marks: ReadonlyArray<readonly [string, string | null]>, address: string, grants: Set<string>, unnamed: string): Row | undefined {
  const set: Row = {};
  for (const [mark, idCol] of marks) {
    if (!namesAddress(row[mark], address)) continue;
    const grant = idCol === null ? borrowedGrant(row, mark, address) : row[idCol] ?? null;
    if (grant !== null && grant !== '') grants.add(grant);
    // A mark without a grant gets the one value of this person in this run, not a bare mark two
    // erased people would share.
    set[mark] = MANDATE_TAG_PREFIX + (grant !== null && grant !== '' ? erasedMandateEmail(grant) : unnamed);
  }
  if ('paused_for' in row) {
    const paused = pausedForWithout(row['paused_for'] ?? null, address, grants, unnamed);
    if (paused !== undefined) set['paused_for'] = paused;
  }
  return Object.keys(set).length > 0 ? set : undefined;
}

interface Found { table: 'triggers' | 'workflows'; id: string; set: Row }

/**
 * The value for this person's marks that name no grant: random, made once per run, so it stands
 * for no address (no hash of it either: an address list would turn a hash back) and keeps the
 * person's marks of this run together.
 */
function unnamedPseudonym(): string {
  return erasedMandateEmail(`n-${randomBytes(6).toString('hex')}`);
}

function find(db: Database.Database, address: string, grants: Set<string> = new Set(), unnamed: string = unnamedPseudonym()): Found[] {
  const found: Found[] = [];
  const triggerCols = [...TRIGGER_MARKS.flatMap(([m, i]) => (i === null ? [m] : [m, i])), 'paused_for'];
  for (const row of db.prepare(`SELECT id, ${triggerCols.join(', ')} FROM triggers`).all() as Array<Row & { id: string }>) {
    const set = rewritten(row, TRIGGER_MARKS, address, grants, unnamed);
    if (set) found.push({ table: 'triggers', id: row.id, set });
  }
  const workflowCols = WORKFLOW_MARKS.flatMap(([m, i]) => (i === null ? [m] : [m, i]));
  for (const row of db.prepare(`SELECT id, ${workflowCols.join(', ')} FROM workflows`).all() as Array<Row & { id: string }>) {
    const set = rewritten(row, WORKFLOW_MARKS, address, grants, unnamed);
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
 * The grants beside the marks and pause records of this address, sorted: the erasure refuses
 * while one of them is live (`MandateEnds.isLive`, the check a run makes), since a person whose
 * access still runs would go on writing their address next to the pseudonym, and ends the others
 * ({@link erasePlanMarks}), so a later login cannot bring one back.
 */
export function grantsNaming(db: Database.Database, address: string | null): string[] {
  if (address === null || address.trim() === '') return [];
  const grants = new Set<string>();
  find(db, address, grants);
  return [...grants].sort();
}

/**
 * Writes the pseudonyms in one transaction, marks and pause records together, so a plan never
 * names the person one way in its marks and another in its pause. `endGrant` is called in that
 * transaction for each grant beside them, sorted, to end it there too (`MandateEnds.revokeInTransaction`):
 * the access goes with the address, and a write that fails takes both back. Returns how many
 * schedules and workflows changed. Running it again finds nothing.
 */
export function erasePlanMarks(db: Database.Database, address: string | null, endGrant?: (grantId: string) => void): number {
  if (address === null || address.trim() === '') return 0;
  return db.transaction((): number => {
    const grants = new Set<string>();
    const found = find(db, address, grants);
    if (endGrant !== undefined) for (const g of [...grants].sort()) endGrant(g);
    for (const f of found) {
      const cols = Object.keys(f.set);
      db.prepare(`UPDATE ${f.table} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((c) => f.set[c]), f.id);
    }
    return found.length;
  })();
}

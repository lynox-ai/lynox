/**
 * Erasing one person from what the agent remembers — the targeted answer to a data-subject
 * request, where `DELETE /api/data` can only erase the whole instance.
 *
 * Two calls. {@link previewPersonErasure} lists what would go, with the text, so the owner
 * decides on what they read. {@link erasePerson} erases exactly that, and refuses when the set
 * has changed since.
 *
 * What it finds, in two groups:
 *  - bound to the person: durable entries and memories engine.db attaches to the subject or to
 *    a shell merged into it. These always go with the person.
 *  - name matches: an unresolved `subject_hint`; the name, an alias or the email in a text; a
 *    legacy person entity under the name or an alias, with the memories that mention it. Shown,
 *    never selected on their own: "Anna" can be another Anna. Each goes only when the owner
 *    names it.
 * The person is found by their subject: someone only the legacy store knows is not reached.
 *
 * The order is what makes a retry finish what a failure left: durable entries, then the legacy
 * memories and selected legacy entities, then the engine.db stubs (the store the ids are derived
 * from goes last), then the subject itself, whose id is what a retry starts from. A failed step
 * stops the run; the steps after it do not run. Every step is idempotent. Deleting the stubs also
 * reaps a subject they were the last holder of (`MemoryGraphStore.purgeMemories`), an empty
 * record that nothing else refers to. The steps run with `secure_delete` on, and afterwards the
 * write-ahead logs are folded in and truncated (`scrubbed` says whether that finished), so the
 * deleted text does not stay behind in free pages or the log.
 *
 * What it does not reach is part of every answer ({@link PERSON_ERASURE_NOT_COVERED}).
 */
import type { EngineDb } from './engine-db.js';
import type { SubjectStore } from './subject-store.js';
import type { KnowledgeStore } from './knowledge-store.js';
import type { KnowledgeLayer } from './knowledge-layer.js';
import type { KnowledgeStatus, MemoryBlockId } from '../types/memory.js';
import { readdirSync } from 'node:fs';
import { setAsideDatabaseOf } from './set-aside-stores.js';
import { erasePlanMarks, grantsNaming, planMarksNaming } from './plan-mark-erasure.js';
import type { MandateEnds } from './mandate-ends.js';
import { grantHasEnded } from './request-principal.js';

/** The confirmation word the erase call must carry. */
export const PERSON_ERASURE_CONFIRM = 'ERASE_PERSON';

/**
 * What a person erasure does not reach. Every answer lists these keys, and the web UI names
 * them; `person-erasure.test.ts` holds this list against the data-dir inventory.
 */
export const PERSON_ERASURE_NOT_COVERED = [
  'backups',
  'exports',
  'chat_and_run_history',
  'agent_questions',
  'mail',
  'crm_records',
  'flat_file_memory',
  'tasks_and_automations',
  'access_holder_marks',
  'change_ledger',
  'other_relationships',
  'files',
  'debug_capture',
  'measurement_logs',
  'audit_log',
] as const;
export type PersonErasureNotCovered = typeof PERSON_ERASURE_NOT_COVERED[number];

/**
 * Every data-dir entry the full erasure handles, and what the person erasure does with it:
 * `covered` (the person's rows go), a {@link PersonErasureNotCovered} key (left as it is), or
 * `{ none }` with why it holds nothing about a third person. A new entry in
 * `DATA_DIR_INVENTORY` fails the test until it is decided here.
 */
export const PERSON_ERASURE_REACH: Readonly<Record<string, ReadonlyArray<'covered' | PersonErasureNotCovered> | { none: string }>> = {
  'engine.db': ['covered', 'tasks_and_automations', 'access_holder_marks', 'agent_questions', 'change_ledger', 'other_relationships', 'audit_log'],
  'agent-memory.db': ['covered'],
  'history.db': ['chat_and_run_history'],
  'datastore.db': ['crm_records'],
  'mail-state.db': ['mail'],
  'memory': ['flat_file_memory'],
  'artifacts': ['files'],
  'artifacts-contained': ['files'],
  'apis': ['files'],
  'workspace': ['files'],
  'sweeps': ['files'],
  'backups': ['backups'],
  // A database of a backup, copied for its integrity check: removed when the check ends, so empty
  // unless a process died mid-check. What one left behind is a backup's copy, reached as the backups are.
  'backup-check': ['backups'],
  // An export on its way out: a staged archive (decrypted stores, files) or a workspace copy. The
  // person erasure refuses while an export holds the slot, removes staged exports whose holder is
  // gone (`sweepStaleExports`), and holds the slot itself while it runs (`export-slot.ts`), so the
  // person is never left in a staged copy behind an "erased" answer.
  'export-staging': { none: 'empty whenever the person erasure runs: it refuses while an export holds the slot and removes staged exports whose holder is gone' },
  'wire-sink': ['debug_capture'],
  'wire-sink-raw': ['debug_capture'],
  'batch-index.json': ['debug_capture'],
  'capture-telemetry.jsonl': ['measurement_logs'],
  'context-cost.jsonl': ['measurement_logs'],
  'memory-write.jsonl': ['measurement_logs'],
  'memory-write-decision.jsonl': ['measurement_logs'],
  'retrieval-shadow.jsonl': ['measurement_logs'],
  'untrusted-cause.jsonl': ['measurement_logs'],
  'config.json': { none: 'the instance settings' },
  'provider-reset.json': { none: 'which provider the engine moved this instance off, and when' },
  'provider-consent.json': { none: 'when the owner decided to switch this instance from Mistral to Anthropic' },
  '.backup-fresh-owed': { none: 'a technical note that a fresh backup is owed; it names no person' },
  'vault.db': { none: 'the instance credentials' },
  'secrets.json': { none: 'the instance credentials' },
  'push-subscriptions.db': { none: 'the devices that receive this instance\'s notifications' },
  'sessions': { none: 'sign-in sessions of this instance\'s users' },
};

/** A set-aside copy and the `-wal` and `-shm` the rename took along, those that exist. */
export interface PersonErasureSetAsideCopy { file: string; companions: string[] }

/**
 * The set-aside copies of the databases the person erasure deletes in (file names only, never
 * content): a corrupt database the boot or a restore renamed aside may still hold the person's
 * rows, in the copy and in the `-wal` beside it, and the erasure does not reach them, so the
 * answer names them. Throws when `dir` cannot be listed; the caller then says the copies could
 * not be checked. A `-wal` or `-shm` left without its copy is named as a copy.
 */
export function personErasureSetAsideCopies(dir: string): PersonErasureSetAsideCopy[] {
  const names = new Set(readdirSync(dir));
  const erasedIn = (name: string): boolean => {
    const db = setAsideDatabaseOf(name);
    const reach = db === undefined ? undefined : PERSON_ERASURE_REACH[db];
    return Array.isArray(reach) && reach.includes('covered');
  };
  const copies: PersonErasureSetAsideCopy[] = [];
  for (const name of [...names].sort()) {
    if (erasedIn(name)) {
      copies.push({ file: name, companions: ['-wal', '-shm'].map(x => name + x).filter(c => names.has(c)) });
      continue;
    }
    // A `-wal` or `-shm` whose copy is gone is named as a copy itself: it may hold the rows too.
    const companionOf = /^(.+)-(?:wal|shm)$/.exec(name)?.[1];
    if (companionOf !== undefined && erasedIn(companionOf) && !names.has(companionOf)) copies.push({ file: name, companions: [] });
  }
  return copies;
}

export type PersonErasureStep = 'durable_knowledge' | 'memories_legacy' | 'memories_engine' | 'plan_marks' | 'subject';

export interface PersonErasureDeps {
  engineDb: EngineDb;
  subjects: SubjectStore;
  knowledge: KnowledgeStore;
  layer: KnowledgeLayer;
  /** Masks secrets in a text shown to the owner. */
  mask: (text: string) => string;
  /** Whether a grant is live: `MandateEnds.isLive`, the check a run makes. */
  isLive: (mandateId: string) => boolean;
  /**
   * The store of grant ends on engine.db, to end the person's grants in the transaction that
   * rewrites their marks. Null without one: then no grant is ended, and an erasure that would
   * have to end one is refused like a live one.
   */
  grants: Pick<MandateEnds, 'revokeInTransaction' | 'announceRevoked' | 'endRow'> | null;
}

export interface PersonErasureEntry { id: string; status: KnowledgeStatus; text: string; matchedBy: 'subject' | 'hint' | 'mention' }
export interface PersonErasureMemory { id: string; text: string; matchedBy: 'subject' | 'mention' }
/** A legacy person entity under the person's name: selecting it erases it and the memories that mention it. */
export interface PersonErasureLegacyEntity { id: string; name: string; description: string; memoryIds: string[] }

export interface PersonErasurePreview {
  subject: { id: string; name: string; aliases: string[] };
  entries: PersonErasureEntry[];
  memories: PersonErasureMemory[];
  legacyEntities: PersonErasureLegacyEntity[];
  /** The always-loaded blocks that mention the person. Named, not edited. */
  blocksMentioning: MemoryBlockId[];
  /**
   * How many schedules and saved workflows name the person, as someone with access, by their
   * address: their marks and pause records get a pseudonym per access, so the plans keep pausing
   * and waiting for the owner's stamp without the address.
   */
  plans: number;
  /**
   * How many grants of the person beside those marks the erasure ends: each one not revoked
   * already. A later login through it is refused. A grant of theirs that no mark names is not
   * found, which the preview says.
   */
  accessEnds: number;
  /** Derived from the ids found, never from text. The erase call must send it back. */
  plan: string;
  notCovered: readonly PersonErasureNotCovered[];
}

export type PersonErasureRefusal =
  | { refused: 'not_found' }
  | { refused: 'not_a_person' }
  | { refused: 'is_self' }
  | { refused: 'plan_changed' }
  | { refused: 'unknown_ids'; ids: string[] }
  | { refused: 'audit_unavailable' }
  /** A person with access whose access still runs: end or revoke it first. */
  | { refused: 'access_live' };

export interface PersonErasureResult {
  erased: boolean;
  done: PersonErasureStep[];
  failed: PersonErasureStep | null;
  /** The failed step's error, unmasked; the route masks it before it leaves. */
  error: string | null;
  /** The canonical subject the erasure ran on (a merged-away id resolves to it). */
  subjectId: string;
  /**
   * What went: durable entries; memories (each erased in both stores, counted once when both
   * memory steps finished); legacy entities; the person's subjects that are gone afterwards.
   */
  counts: { entries: number; memories: number; legacyEntities: number; subjects: number; plans: number };
  /** Whether the write-ahead logs were folded in and truncated. */
  scrubbed: boolean;
  /** Name matches the owner did not select: they stay. */
  left: { entries: number; memories: number; legacyEntities: number; blocks: MemoryBlockId[] };
  notCovered: readonly PersonErasureNotCovered[];
}

/** Forms shorter than this are not searched in text: two letters match nearly everything. */
export const MIN_FORM_LENGTH = 3;

function parseAliases(raw: string): string[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A matcher for the person's forms as whole words, case-insensitive, after NFKC. */
export function personMatcher(forms: readonly string[]): (text: string) => boolean {
  const usable = [...new Set(forms.map(f => f.normalize('NFKC').trim()).filter(f => f.length >= MIN_FORM_LENGTH))];
  if (usable.length === 0) return () => false;
  const re = new RegExp(`(?<![\\p{L}\\p{N}])(?:${usable.map(escapeRegExp).join('|')})(?![\\p{L}\\p{N}])`, 'iu');
  return (text: string) => re.test(text.normalize('NFKC'));
}

type Resolved = { canonical: string; shells: string[]; name: string; aliases: string[]; forms: string[]; email: string | null };
type Collected = { preview: PersonErasurePreview; unlinkedStubs: ReadonlySet<string>; email: string | null };

function resolve(deps: PersonErasureDeps, subjectId: string): Resolved | PersonErasureRefusal {
  const canonical = deps.subjects.resolveActiveSubject(subjectId);
  const row = deps.subjects.getSubject(canonical);
  if (!row) return { refused: 'not_found' };
  if (row.is_self === 1) return { refused: 'is_self' };
  if (row.kind !== 'person') return { refused: 'not_a_person' };
  const shells = deps.subjects.mergedShellIds(canonical);
  // A merge folds the shell's name and aliases into the canonical row, but rolling back an
  // older merge into the same canonical can take a form out again that a remaining shell still
  // carries (`SubjectStore.rollbackMerge`), so the shells are read too.
  const aliases = new Set(parseAliases(row.aliases));
  for (const id of shells) {
    const shell = deps.subjects.getSubject(id);
    if (shell) { aliases.add(shell.name); for (const a of parseAliases(shell.aliases)) aliases.add(a); }
  }
  aliases.delete(row.name);
  const email = deps.subjects.personEmailForErasure(canonical);
  const forms = [row.name, ...aliases, ...(email ? [email] : [])];
  return { canonical, shells, name: row.name, aliases: [...aliases], forms, email };
}

function planOf(deps: PersonErasureDeps, r: Resolved, p: Omit<PersonErasurePreview, 'plan' | 'subject' | 'notCovered' | 'blocksMentioning' | 'plans' | 'accessEnds'>, plans: readonly string[], grants: readonly string[]): string {
  return deps.engineDb.keyedHash([
    'person-erasure:v4',
    ...plans.map(id => `p:${id}`),
    ...grants.map(id => `g:${id}`),
    r.canonical,
    ...[...r.shells].sort().map(id => `s:${id}`),
    ...p.entries.map(e => `e:${e.id}:${e.matchedBy}`).sort(),
    ...p.memories.map(m => `m:${m.id}:${m.matchedBy}`).sort(),
    ...p.legacyEntities.map(n => `n:${n.id}:${[...n.memoryIds].sort().join(',')}`).sort(),
  ]);
}

function collect(deps: PersonErasureDeps, subjectId: string): Collected | PersonErasureRefusal {
  const r = resolve(deps, subjectId);
  if ('refused' in r) return r;
  // A person whose access still runs keeps writing their address into plans: the owner ends or
  // revokes it first. Checked again by the erase, which collects anew. Without a store of ends
  // no grant can be ended with the marks, so one beside them refuses as well.
  const grants = grantsNaming(deps.engineDb.getDb(), r.email);
  if (grants.some((g) => !grantHasEnded(g, (id) => deps.isLive(id))) || (grants.length > 0 && deps.grants === null)) return { refused: 'access_live' };
  const ids = new Set([r.canonical, ...r.shells]);
  const matches = personMatcher(r.forms);
  const entries = deps.knowledge.erasureCandidates(ids, matches);
  // Entity names are matched whole, so the same length floor as the text search applies.
  const names = [r.name, ...r.aliases].filter(n => n.normalize('NFKC').trim().length >= MIN_FORM_LENGTH);
  const found = deps.layer.erasureMemoryCandidates(ids, names, matches);
  const memories = found.memories.map(m => ({ ...m, text: deps.mask(m.text) }));
  const legacyEntities = found.entities.map(n => ({ ...n, name: deps.mask(n.name), description: deps.mask(n.description) }));
  const plans = planMarksNaming(deps.engineDb.getDb(), r.email);
  return {
    preview: {
      subject: { id: r.canonical, name: r.name, aliases: r.aliases },
      entries,
      memories,
      legacyEntities,
      blocksMentioning: deps.knowledge.blocksMentioning(matches),
      plans: plans.length,
      accessEnds: grants.filter((g) => (deps.grants?.endRow(g)?.revoked_at ?? null) === null).length,
      plan: planOf(deps, r, { entries, memories, legacyEntities }, plans, grants),
      notCovered: PERSON_ERASURE_NOT_COVERED,
    },
    unlinkedStubs: new Set(found.unlinkedStubs),
    email: r.email,
  };
}

/**
 * What erasing this person would remove. Throws `UndecryptableTextError` when a stored text
 * cannot be read: a search that cannot read the rows must not answer "nothing found".
 */
export function previewPersonErasure(deps: PersonErasureDeps, subjectId: string): PersonErasurePreview | PersonErasureRefusal {
  const c = collect(deps, subjectId);
  return 'refused' in c ? c : c.preview;
}

/**
 * Erase the person: everything bound to them, plus the name matches the owner selected by id.
 * Refuses, changing nothing, when the set differs from the one the plan was made from, or when
 * a selected id is not a candidate. Synchronous from the check to the last step, so nothing
 * can be written in between.
 */
export function erasePerson(
  deps: PersonErasureDeps,
  input: {
    subjectId: string; plan: string;
    entryIds: readonly string[]; memoryIds: readonly string[]; entityIds?: readonly string[] | undefined;
    /** Runs after every check and before the first step; a throw refuses with nothing erased. */
    beforeErase?: (planned: { subjectId: string; entries: number; memories: number; legacyEntities: number }) => void;
  },
): PersonErasureResult | PersonErasureRefusal {
  const collected = collect(deps, input.subjectId);
  if ('refused' in collected) return collected;
  const { preview } = collected;
  if (preview.plan !== input.plan) return { refused: 'plan_changed' };

  const pickedEntityIds = input.entityIds ?? [];
  const entryCandidates = new Set(preview.entries.map(e => e.id));
  const memoryCandidates = new Set(preview.memories.map(m => m.id));
  const entityCandidates = new Map(preview.legacyEntities.map(n => [n.id, n]));
  const unknown = [
    ...input.entryIds.filter(id => !entryCandidates.has(id)),
    ...input.memoryIds.filter(id => !memoryCandidates.has(id)),
    ...pickedEntityIds.filter(id => !entityCandidates.has(id)),
  ];
  if (unknown.length > 0) return { refused: 'unknown_ids', ids: unknown };

  const pickedEntries = new Set(input.entryIds);
  const entryIds = preview.entries.filter(e => e.matchedBy === 'subject' || pickedEntries.has(e.id)).map(e => e.id);
  const entityIds = [...new Set(pickedEntityIds)];
  const viaEntities = new Set(entityIds.flatMap(id => entityCandidates.get(id)!.memoryIds));
  const memorySet = new Set([
    ...preview.memories.filter(m => m.matchedBy === 'subject').map(m => m.id),
    ...input.memoryIds,
    ...viaEntities,
  ]);
  const memoryIds = [...memorySet];
  const canonical = preview.subject.id;
  const personSubjects = [canonical, ...deps.subjects.mergedShellIds(canonical)];
  try {
    input.beforeErase?.({ subjectId: canonical, entries: entryIds.length, memories: memoryIds.length, legacyEntities: entityIds.length });
  } catch {
    return { refused: 'audit_unavailable' };
  }

  const result: PersonErasureResult = {
    erased: false,
    done: [],
    failed: null,
    error: null,
    subjectId: canonical,
    counts: { entries: 0, memories: 0, legacyEntities: 0, subjects: 0, plans: 0 },
    scrubbed: false,
    left: {
      entries: preview.entries.length - entryIds.length,
      memories: preview.memories.filter(m => !memorySet.has(m.id)).length,
      legacyEntities: preview.legacyEntities.length - entityIds.length,
      blocks: preview.blocksMentioning,
    },
    notCovered: PERSON_ERASURE_NOT_COVERED,
  };

  const steps: Array<[PersonErasureStep, () => void]> = [
    ['durable_knowledge', () => {
      // `entryIds` holds every bound entry (canonical and shells) and the selected matches.
      let n = 0;
      for (const id of entryIds) if (deps.knowledge.deleteEntry(id)) n++;
      result.counts.entries = n;
    }],
    // A memory reached only through a selected legacy entity loses that link with its legacy
    // row, and nothing in engine.db attaches it to the person, so its stub goes first.
    ['memories_legacy', () => {
      const first = [...viaEntities].filter(id => collected.unlinkedStubs.has(id));
      if (first.length > 0) deps.layer.purgeMemoryStubsForErasure(first);
      deps.layer.purgeLegacyMemoriesForErasure(memoryIds, entityIds);
      result.counts.legacyEntities = entityIds.length;
    }],
    ['memories_engine', () => {
      deps.layer.purgeMemoryStubsForErasure(memoryIds);
      result.counts.memories = memoryIds.length;
    }],
    // Before the subject: its id is what a retry starts from, and its email is how the marks are found.
    // The person's grants end in the transaction that rewrites the marks; who listens for a
    // revoke hears of it once that transaction has committed.
    ['plan_marks', () => {
      const ended: string[] = [];
      const ends = deps.grants;
      result.counts.plans = erasePlanMarks(deps.engineDb.getDb(), collected.email, ends === null ? undefined : (g) => { if (ends.revokeInTransaction(g)) ended.push(g); });
      for (const g of ended) ends?.announceRevoked(g);
    }],
    // Counted as the person's subjects that are gone afterwards: the engine.db step's orphan
    // reap can already have taken one that nothing else held.
    ['subject', () => {
      deps.subjects.eraseSubject(canonical);
      result.counts.subjects = personSubjects.filter(id => deps.subjects.getSubject(id) === null).length;
    }],
  ];

  // While the steps run, SQLite overwrites what they delete instead of leaving it in free pages.
  const legacyDb = deps.layer.getDb();
  let engineBefore: boolean | null = null;
  let legacyBefore: boolean | null = null;
  try {
    engineBefore = deps.engineDb.setSecureDelete(true);
    legacyBefore = legacyDb.setSecureDelete(true);
    for (const [step, run] of steps) {
      run();
      result.done.push(step);
    }
    result.erased = true;
  } catch (err: unknown) {
    result.failed = PERSON_ERASURE_STEPS[result.done.length] ?? 'durable_knowledge';
    result.error = err instanceof Error ? err.message : String(err);
  } finally {
    try { if (engineBefore !== null) deps.engineDb.setSecureDelete(engineBefore); } catch { /* best effort */ }
    try { if (legacyBefore !== null) legacyDb.setSecureDelete(legacyBefore); } catch { /* best effort */ }
  }
  // The write-ahead log still holds the pages as they were before the delete; folding it into
  // the file and truncating it takes those copies out. Also after a failed step: what that run
  // did delete is gone from the log too. A reader can keep it from finishing, which undoes
  // nothing and is said in the answer.
  let engineScrubbed = false;
  let legacyScrubbed = false;
  try { engineScrubbed = deps.engineDb.checkpointTruncate(); } catch { /* reported as not scrubbed */ }
  try { legacyScrubbed = legacyDb.checkpointTruncate(); } catch { /* reported as not scrubbed */ }
  result.scrubbed = engineScrubbed && legacyScrubbed;
  return result;
}

/** The steps in the order {@link erasePerson} runs them. */
export const PERSON_ERASURE_STEPS: readonly PersonErasureStep[] = ['durable_knowledge', 'memories_legacy', 'memories_engine', 'plan_marks', 'subject'];

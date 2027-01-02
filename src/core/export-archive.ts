import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { DATA_DIR_INVENTORY } from './data-dir-inventory.js';
import { classifyStamp } from './data-store.js';
import { STORE_CONNECTION_EXPORT_NOTE } from './stamp-read-rule.js';
import { readStamp } from './containment.js';
import {
  anyStoreErasureOpen, readOpenStoreErasures, readStoreErasureIds, STORE_ERASURE_MARKED_DURING_EXPORT, storeErasureMarkedSince, storeErasureExportNote, storeErasureUnreadableRefusal, storeErasureWithhold,
  NO_OPEN_STORE_ERASURES, UNKNOWN_OPEN_STORE_ERASURES, type OpenStoreErasures,
} from './store-erasure-withhold.js';
import { isStampedDirName } from './stamped-paths.js';
import { DATASTORE_EXPORT, DIR_JSON_STRIP, EXPORT_TABLES, type ExportedStore, type ExportTable } from './export-tables.js';
import { readSlot, type HeldSlot } from './export-slot.js';
import { shellIsolation, type ShellIsolation } from './shell-isolation.js';
import { snapshotBound, snapshotSqlite } from './sqlite-snapshot.js';
import { strictDecrypt } from './strict-decrypt.js';
import { TarWriter, tarNameProblem } from './tar-writer.js';
import { EXPORT_SCAN_MIN } from './secret-store.js';
import { isProvisionedInstance } from './wire-capture.js';
import { fdRealPath, STAGE_PREFIX } from './workspace-fd.js';
import {
  appendWorkspace, checkStagingDir, ERASURE_COPY_DIR_PREFIX, EXPORT_STAGING_DIR, ExportSpaceError, freeBytesAt, guardContent, hasCredentialName,
  secretInodes, SPACE_FLOOR_BYTES, SPACE_RECHECK_BYTES, type ContentGuard, type WorkspaceManifest,
} from './workspace-export.js';

/**
 * The complete data export (Art. 15 copy, Art. 20 portability) as one tar, staged in the data
 * directory and then handed out: by the export command (`scripts/export-archive.ts`) on the operator's
 * path today, by the HTTP doors later.
 *
 * WHAT IS IN IT, AND WHY IT IS DECIDED ELSEWHERE. Every data-directory entry carries an `export`
 * decision in `data-dir-inventory.ts`, and every table of an included SQLite store one in
 * `export-tables.ts`. This file only carries out those decisions; it decides nothing itself.
 *
 * HOW A STORE IS READ. From a `VACUUM INTO` snapshot in the request's staging directory (never the
 * live file, never through the store classes, whose constructors migrate or recreate), by raw SQL,
 * one JSONL part per included table. EVERY text value is decrypted strictly with the store's key
 * (`strictDecrypt`): a value without the `enc:` prefix passes unchanged, a value with it is
 * decrypted or replaced by a marker, never written out as ciphertext. The column map in
 * `EXPORT_TABLES` is therefore an assertion the tests hold, not what keeps ciphertext out. Then
 * keyed digests are stripped (`strip`, `stripJson`), and every text value is masked with the
 * caller's masker (the vault's values and the secret patterns).
 *
 * WHAT THE RECIPIENT SEES. `README.txt` first (what each part is, in plain words), the parts,
 * `config.redacted.json`, `secret-names.json`, the workspace files, and `manifest.json` last (counts,
 * what is not included and why, what could not be read, the snapshot time).
 */

/** Name prefix of an archive request's directory inside the staging directory. */
export const ARCHIVE_DIR_PREFIX = 'archive-';
export const ARCHIVE_FILE = 'lynox-export.tar';
export const README_NAME = 'README.txt';
export const MANIFEST_NAME = 'manifest.json';
export const CONFIG_PART = 'config.redacted.json';
export const SECRET_NAMES_PART = 'secret-names.json';
/** What a value that could not be decrypted reads as in a part. */
export const UNDECRYPTABLE_MARKER = '[not readable: stored encrypted and could not be decrypted]';
/** What a JSON value reads as when a path had to be removed from it and it is not JSON. */
export const WITHHELD_SECRET_MARKER = '[withheld: these bytes hold a saved secret value]';
export const WITHHELD_JSON_MARKER = '[withheld: holds a field that is never exported, and could not be read as JSON to remove it]';

export interface ArchiveKeys {
  /** engine.db's column key (`deriveEngineEncKey`), or null without a vault key. */
  readonly engine: Buffer | null;
  /** history.db's column key (`deriveHistoryEncKey`), or null without a vault key. */
  readonly history: Buffer | null;
}

export interface PrepareArchiveOptions {
  /** The export slot, taken by the caller (`acquireSlot(…, 'export', …)`); refused when it is not live. */
  readonly slot: HeldSlot;
  readonly keys: ArchiveKeys;
  /**
   * Masks secret values in text (the vault's values in every form the export knows, and the secret
   * patterns), and says whether raw bytes hold one (`SecretStore.exportGuard`).
   */
  readonly guard: ContentGuard;
  /** The redacted settings (`redactConfigForResponse`), or null when there are none. */
  readonly config: Readonly<Record<string, unknown>> | null;
  /** The vault's secret names (never values). */
  readonly secretNames: readonly string[];
  /** The process's shell mode; `shellIsolation()` when absent. Only its kind is read: in sidecar mode the archive leaves the workspace out. */
  readonly isolation?: Pick<ShellIsolation, 'kind'>;
  /** Whether the control plane provisioned this instance (`isProvisionedInstance`): picks the README's sidecar sentence. */
  readonly provisioned?: boolean;
  readonly now?: () => number;
  /** How often the slot's time moves forward while the archive is staged (its heartbeat). */
  readonly heartbeatMs?: number;
}

export interface TablePart {
  readonly table: string;
  readonly file: string;
  readonly rows: number;
  /** Values that carried `enc:` and were decrypted. */
  readonly decrypted: number;
  /** Values that carried `enc:` and could not be decrypted: written as `UNDECRYPTABLE_MARKER`. */
  readonly undecryptable: number;
  /** JSON values withheld because a path could not be removed from them. */
  readonly withheld: number;
}

export interface StorePart {
  readonly store: string;
  readonly present: boolean;
  readonly tables: TablePart[];
  /** Tables not carried, with the reason the decision gives. */
  readonly not_included: Array<{ readonly table: string; readonly why: string }>;
  /** Tables the decisions do not know (a newer software version made them): not carried, and the export says it may be incomplete. */
  readonly undecided: string[];
  /** Carried tables that hold data read through a store connection (`STORE_CONNECTION_EXPORT_NOTE`). */
  readonly from_store_connections?: string[];
}

export interface DirectoryPart {
  readonly directory: string;
  readonly present: boolean;
  readonly files: number;
  readonly bytes: number;
  /** Not copied: not a regular file, a name not safe to extract, a credential's name, a link to a credential, or a file the byte scan found a secret value in. */
  readonly skipped: string[];
  readonly unreadable: Array<{ readonly path: string; readonly code: string }>;
  /** Copied as they are because they are not text (not masked); the byte scan found no secret value in them. */
  readonly not_masked: string[];
  /** Withheld because the byte scan found a secret value in them (also under `skipped`). */
  readonly held_back_secret: string[];
}

export interface ArchiveManifest {
  readonly format: 'lynox-export/1';
  readonly created_at: string;
  /** When the first store was snapshotted: changes after this are not in the export. */
  readonly as_of: string;
  readonly stores: StorePart[];
  readonly directories: DirectoryPart[];
  readonly workspace: WorkspaceManifest;
  readonly config: boolean;
  /** Data-directory entries not carried, with the reason. Credentials are not listed by content. */
  readonly not_included: Array<{ readonly entry: string; readonly why: string }>;
  /**
   * The carried tables and directories that hold data read through a store connection, with what
   * that means for this copy; null when the archive carries none.
   */
  readonly store_connection_data: StoreConnectionData | null;
  readonly may_be_incomplete: boolean;
}

/**
 * The chats, list jobs, runs, workflow runs and workflows that read data through a store
 * connection, by id: the set erasing those connections takes (`containersOfAllConnections`,
 * `threadErasureIds`). Their rows are carried in the tables above; no content is listed here.
 */
export interface StoreConnectionContainers {
  readonly threads: string[];
  readonly bulk_runs: string[];
  readonly runs: string[];
  readonly workflow_runs: string[];
  readonly workflows: string[];
}

export interface StoreConnectionData {
  readonly note: string;
  readonly tables: string[];
  readonly directories: string[];
  /** Present when the archive carries rows of such containers. */
  readonly containers?: StoreConnectionContainers;
  /**
   * Present when it could not be read which containers those are: any chat, list job or run in the
   * archive may then hold such data.
   */
  readonly containers_unknown?: string;
  /**
   * Present while a store connection's erasure has not finished (or the marks could not be read):
   * what the archive left out of that connection's data, counted, never named, with the note.
   */
  readonly withheld_during_store_erasure?: WithheldDuringStoreErasure;
}

export interface WithheldDuringStoreErasure {
  /** Chats carried as their id alone (`content_withheld`), their messages and runs left out. */
  readonly threads: number;
  /** Stamped tables left out. */
  readonly tables: number;
  /** Stamped reports left out. */
  readonly reports: number;
  /** Knowledge entries and remembered texts left out. */
  readonly knowledge: number;
  /** Subjects left out. */
  readonly subjects: number;
  readonly note: string;
}

/** What `containers_unknown` says. */
export const CONTAINERS_UNKNOWN = 'lynox could not read which chats, list jobs, runs and workflows read data through a store connection. Any of them in this archive may hold such data.';

export interface PreparedArchive {
  /** The request's own staging directory; remove it with `removeArchive` once handed out. */
  readonly dir: string;
  readonly path: string;
  readonly size: number;
  readonly manifest: ArchiveManifest;
}

/** Thrown when the export slot passed in is not the live one (released, broken as stale, or another's). */
export class ExportSlotError extends Error {
  constructor() {
    super('the export slot is not held by this export');
    this.name = 'ExportSlotError';
  }
}

// run-group-starter: one immediate that resolves once on the next turn; it starts nothing else and reports no spend.
const turn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

/** Included SQLite stores, in inventory order. */
const INCLUDED_STORES: readonly string[] = DATA_DIR_INVENTORY.filter(e => e.kind === 'sqlite' && e.export.by === 'include').map(e => e.name);
/** Included directories other than the workspace (which has its own walk). */
const INCLUDED_DIRS: readonly string[] = DATA_DIR_INVENTORY.filter(e => e.kind === 'dir' && e.export.by === 'include' && e.name !== 'workspace').map(e => e.name);

const isMigrationTemp = (name: string): boolean => /_(?:v|new)$/.test(name) || name.startsWith('sqlite_');

function keyFor(store: string, keys: ArchiveKeys): Buffer | null {
  if (store === 'engine.db') return keys.engine;
  if (store === 'history.db') return keys.history;
  return null;
}

/** Remove a dotted JSON path (`$.a.b.c`) from `obj` in place. */
function removePath(obj: unknown, path: string): void {
  const parts = path.replace(/^\$\./, '').split('.');
  let cur: unknown = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (cur === null || typeof cur !== 'object') return;
    cur = (cur as Record<string, unknown>)[parts[i]!];
  }
  if (cur !== null && typeof cur === 'object') delete (cur as Record<string, unknown>)[parts[parts.length - 1]!];
}

/** `text` with `paths` removed, re-serialized; `null` when it is not JSON (the caller withholds it). */
function stripJsonText(text: string, paths: readonly string[]): string | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  for (const p of paths) removePath(v, p);
  return JSON.stringify(v);
}

/** Writes `text` lines to a part file, looking at the free space as it goes. */
class PartWriter {
  private fd: number;
  private sinceCheck = 0;
  constructor(readonly path: string, private readonly spacePath: string) {
    this.fd = openSync(path, 'wx', 0o600);
  }
  line(text: string): void {
    const buf = Buffer.from(`${text}\n`, 'utf8');
    let off = 0;
    while (off < buf.length) off += writeSync(this.fd, buf, off, buf.length - off);
    this.sinceCheck += buf.length;
    if (this.sinceCheck >= SPACE_RECHECK_BYTES) {
      this.sinceCheck = 0;
      const available = freeBytesAt(this.spacePath);
      if (available < SPACE_FLOOR_BYTES) throw new ExportSpaceError(SPACE_FLOOR_BYTES, available);
    }
  }
  close(): void {
    closeSync(this.fd);
  }
}

/** Add the file at `path` to the tar as `name`, then remove it. */
async function moveIntoTar(tar: TarWriter, name: string, path: string, mtime: number, spacePath: string): Promise<void> {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    // The part is copied while it still exists: the tar grows by its size before the part goes.
    const available = freeBytesAt(spacePath);
    if (available < SPACE_FLOOR_BYTES + size) throw new ExportSpaceError(SPACE_FLOOR_BYTES + size, available);
    await tar.addFile(name, fd, size, mtime);
  } finally {
    closeSync(fd);
  }
  unlinkSync(path);
}

/** One row as it goes into a part: decrypted strictly, stripped, masked. */
function exportRow(
  row: Record<string, unknown>,
  decision: ExportTable | null,
  key: Buffer | null,
  guard: ContentGuard,
  counts: { decrypted: number; undecryptable: number; withheld: number },
): Record<string, unknown> {
  const mask = guard.mask;
  const out: Record<string, unknown> = {};
  const strip = new Set(decision?.strip ?? []);
  for (const [col, value] of Object.entries(row)) {
    if (strip.has(col)) continue;
    if (typeof value === 'string') {
      const r = strictDecrypt(value, key);
      if (!r.ok) {
        counts.undecryptable++;
        out[col] = UNDECRYPTABLE_MARKER;
        continue;
      }
      if (r.kind === 'decrypted') counts.decrypted++;
      let text = r.text;
      const paths = decision?.stripJson?.[col];
      if (paths !== undefined) {
        const stripped = stripJsonText(text, paths);
        if (stripped === null) {
          counts.withheld++;
          out[col] = WITHHELD_JSON_MARKER;
          continue;
        }
        text = stripped;
      }
      out[col] = mask(text);
    } else if (Buffer.isBuffer(value)) {
      // Bytes cannot be masked in place: a value that holds a secret value is withheld, counted with the table.
      if (guard.holds(value)) {
        counts.withheld++;
        out[col] = WITHHELD_SECRET_MARKER;
      } else {
        out[col] = { base64: value.toString('base64') };
      }
    } else {
      out[col] = value;
    }
  }
  return out;
}

/**
 * What the archive leaves out while a store connection's erasure has not finished: exactly what
 * that erasure removes, and nothing it keeps (`store-erasure-withhold.ts`). Its containers are read
 * from the live stores before any snapshot (every connection's when the marks cannot be read); the
 * copies of engine.db, history.db and agent-memory.db then get what the erasure's sinks do to them,
 * through the sinks' own functions (`eraseExactlyOnCopies`), before they are read. Tables and
 * reports go by their stamp. `counts` and the sets fill as the archive is staged.
 */
interface ArchiveWithhold {
  readonly open: OpenStoreErasures;
  readonly containers: { readonly threads: readonly string[]; readonly bulkRuns: readonly string[] };
  /** Whether the erasure purges the legacy memories (it does through a running knowledge layer). */
  readonly legacy: boolean;
  stamp(value: unknown): boolean;
  /** Filled by the copies' erasure: the chats carried as their id alone, and what the erasure reaches. */
  readonly threads: Set<string>;
  readonly bulkRuns: Set<string>;
  readonly runs: Set<string>;
  readonly pipelines: Set<string>;
  /** The merge records in sweeps/ the erasure removes, by name. */
  readonly ledgers: Set<string>;
  readonly counts: { threads: number; tables: number; reports: number; knowledge: number; subjects: number };
}

/**
 * Thrown when it cannot be read what a store connection's erasure takes (`unreadable`), or when an
 * erasure was marked while the archive was written (`marked`): nothing is exported then.
 */
export class StoreErasureArchiveError extends Error {
  constructor(provisioned: boolean, readonly reason: 'unreadable' | 'marked' = 'unreadable') {
    super(reason === 'marked' ? STORE_ERASURE_MARKED_DURING_EXPORT : storeErasureUnreadableRefusal(provisioned));
    this.name = 'StoreErasureArchiveError';
  }
}

/** {@link readStoreErasureIds} of the live engine.db, read only: none without the file, `null` when it cannot be read. */
function readLiveErasureIds(dataDir: string): ReadonlySet<string> | null {
  const path = join(dataDir, 'engine.db');
  if (!existsSync(path)) return readStoreErasureIds(null);
  let db: Database.Database | null = null;
  try {
    db = new Database(path, { readonly: true, fileMustExist: true });
    return readStoreErasureIds(db);
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** The open marks of the live engine.db: none without the file, `unknown` when it cannot be read. */
function readLiveOpenErasures(dataDir: string): OpenStoreErasures {
  const path = join(dataDir, 'engine.db');
  if (!existsSync(path)) return readOpenStoreErasures(null);
  let db: Database.Database | null = null;
  try {
    db = new Database(path, { readonly: true, fileMustExist: true });
    return readOpenStoreErasures(db);
  } catch {
    return UNKNOWN_OPEN_STORE_ERASURES;
  } finally {
    db?.close();
  }
}

/**
 * Whether the running engine purges the legacy memories of an erased chat. Only its knowledge layer
 * does (`contained-knowledge-sink.ts`, `layer !== null`), and the layer never starts with the graph
 * switched off in the settings (`initKnowledgeLayer`): then the erasure keeps them, and so does the
 * archive. Otherwise this command cannot tell whether the layer runs (it also needs an embedding
 * provider, and its start can fail), so it reads the case as purged: the memories are withheld,
 * at least what the erasure takes. A settings file that does not read counts the same way.
 */
function legacyPurged(dataDir: string): boolean {
  try {
    const cfg: unknown = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'));
    return !(typeof cfg === 'object' && cfg !== null && (cfg as Record<string, unknown>)['knowledge_graph_enabled'] === false);
  } catch {
    return true;
  }
}

/** {@link ArchiveWithhold} of the live stores, or null while no mark is open. Throws {@link StoreErasureArchiveError}. */
async function readArchiveWithhold(dataDir: string, provisioned: boolean): Promise<ArchiveWithhold | null> {
  const open = readLiveOpenErasures(dataDir);
  if (!anyStoreErasureOpen(open)) return null;
  let engine: Database.Database | null = null;
  let history: Database.Database | null = null;
  try {
    const { containersFor, containersOfAllConnections } = await import('./containment-erasure.js');
    const { ContainmentMirror } = await import('./history-markers.js');
    engine = new Database(join(dataDir, 'engine.db'), { readonly: true, fileMustExist: true });
    const historyPath = join(dataDir, 'history.db');
    history = existsSync(historyPath) ? new Database(historyPath, { readonly: true, fileMustExist: true }) : null;
    const mirror = history === null ? null : new ContainmentMirror(history);
    const threads = new Set<string>();
    const bulkRuns = new Set<string>();
    const found = open.unknown
      ? [containersOfAllConnections(engine, mirror)]
      : [...open.connections].map((id) => containersFor(engine!, mirror, 'api', id));
    for (const f of found) {
      for (const t of f.threads) threads.add(t);
      for (const b of f.bulkRuns) bulkRuns.add(b);
    }
    const stampRule = storeErasureWithhold(open, null);
    return {
      open,
      containers: { threads: [...threads], bulkRuns: [...bulkRuns] },
      legacy: legacyPurged(dataDir),
      // A stamp as stored: JSON text in a table, a value in the report index.
      stamp: (value) => {
        let parsed: unknown = value;
        if (typeof value === 'string') { try { parsed = JSON.parse(value); } catch { parsed = undefined; } }
        return stampRule.stamp(readStamp(parsed)) !== null;
      },
      threads: new Set(),
      bulkRuns: new Set(),
      runs: new Set(),
      pipelines: new Set(),
      ledgers: new Set(),
      counts: { threads: 0, tables: 0, reports: 0, knowledge: 0, subjects: 0 },
    };
  } catch {
    throw new StoreErasureArchiveError(provisioned);
  } finally {
    engine?.close();
    history?.close();
  }
}

/** The stores the erasure's sinks change, snapshotted first and changed as the erasure changes them. */
const ERASED_STORES = ['engine.db', 'history.db', 'agent-memory.db'] as const;

/** The tables of the live datastore.db the erasure drops (`DataStore.dropStampedFor`), by the stamp rule. */
function droppedTables(dataDir: string, w: ArchiveWithhold): Set<string> {
  const path = join(dataDir, 'datastore.db');
  const out = new Set<string>();
  if (!existsSync(path)) return out;
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'collection_stamps'").get() !== undefined;
    if (!has) return out;
    for (const r of db.prepare('SELECT collection, stamp_json FROM collection_stamps').all() as Array<{ collection: unknown; stamp_json: unknown }>) {
      if (w.stamp(r.stamp_json)) out.add(String(r.collection));
    }
    return out;
  } finally {
    db.close();
  }
}

/**
 * Snapshots the stores the erasure changes into `dir` and applies to them what the open erasures
 * remove (`eraseExactlyOnCopies`). Returns each snapshot's path by store, for {@link exportStore}.
 * A failure of the copies' erasure throws {@link StoreErasureArchiveError}: nothing goes out.
 */
async function eraseOnSnapshots(dataDir: string, dir: string, w: ArchiveWithhold, keys: ArchiveKeys, reports: readonly string[], provisioned: boolean): Promise<Map<string, string>> {
  const snaps = new Map<string, string>();
  for (const store of ERASED_STORES) {
    const src = join(dataDir, store);
    if (!existsSync(src)) continue;
    const bound = snapshotBound(src);
    const available = freeBytesAt(dir);
    if (available < bound + SPACE_FLOOR_BYTES) throw new ExportSpaceError(bound + SPACE_FLOOR_BYTES, available);
    const snap = join(dir, `${store}.snapshot`);
    snapshotSqlite(src, snap);
    snaps.set(store, snap);
  }
  try {
    const { eraseExactlyOnCopies, liveRecordProbe } = await import('./contained-copy.js');
    const { engineTextCodecOfKey } = await import('./engine-db.js');
    const dropped = droppedTables(dataDir, w);
    const records = liveRecordProbe(join(dataDir, 'datastore.db'), (name) => dropped.has(name));
    try {
      const result = eraseExactlyOnCopies(
        { engine: snaps.get('engine.db') ?? null, history: snaps.get('history.db') ?? null, agentMemory: snaps.get('agent-memory.db') ?? null },
        w.containers,
        { connections: w.open.unknown ? 'unknown' : [...w.open.connections], legacy: w.legacy, tableDropped: (name) => dropped.has(name), reports, records: records.probe },
        { codec: engineTextCodecOfKey(keys.engine), liveEngine: join(dataDir, 'engine.db'), sweepsDir: join(dataDir, 'sweeps') },
      );
      for (const t of result.threads) w.threads.add(t);
      for (const b of result.ids.bulkRuns) w.bulkRuns.add(b);
      for (const r of result.ids.runs) w.runs.add(r);
      for (const p of result.ids.pipelines) w.pipelines.add(p);
      for (const l of result.ledgers) w.ledgers.add(l);
      w.counts.threads = result.threads.length;
      w.counts.knowledge = result.knowledge;
      w.counts.subjects = result.subjects;
    } finally {
      records.close();
    }
  } catch (err) {
    for (const snap of snaps.values()) rmSync(snap, { force: true });
    if (err instanceof ExportSpaceError) throw err;
    throw new StoreErasureArchiveError(provisioned);
  }
  return snaps;
}

async function exportStore(
  tar: TarWriter,
  dataDir: string,
  dir: string,
  store: string,
  opts: PrepareArchiveOptions,
  mtime: number,
  /** What a store connection's erasure that has not finished takes, left out; null while none is open. */
  withhold: ArchiveWithhold | null,
  /** Read the snapshot once its parts are written, before it is removed. */
  readSnapshot?: (snap: string) => Promise<void>,
  /** A snapshot taken already (and changed as an open erasure changes the store); read and removed here. */
  presnap?: string,
): Promise<StorePart> {
  const src = join(dataDir, store);
  if (presnap === undefined && !existsSync(src)) return { store, present: false, tables: [], not_included: [], undecided: [] };
  let snap: string;
  if (presnap !== undefined) {
    snap = presnap;
  } else {
    const bound = snapshotBound(src);
    const available = freeBytesAt(dir);
    if (available < bound + SPACE_FLOOR_BYTES) throw new ExportSpaceError(bound + SPACE_FLOOR_BYTES, available);
    snap = join(dir, `${store}.snapshot`);
    snapshotSqlite(src, snap);
  }
  const tables: TablePart[] = [];
  const notIncluded: Array<{ table: string; why: string }> = [];
  const undecided: string[] = [];
  const fromStore: string[] = [];
  const db = new Database(snap, { readonly: true });
  try {
    const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map(r => r.name).filter(n => !isMigrationTemp(n));
    // `fromStore`: named under store_connection_data; `rows` only once it carried a row (a table
    // that holds such data in every row, but may hold none).
    let carry: (name: string) => { decision: ExportTable | null; fromStore?: true | 'rows' } | { why: string } | { withheld: true } | null;
    /** A row of a carried table that is left out: the registry row of a damaged CRM table. */
    let leaveOut: (table: string, row: Record<string, unknown>) => boolean = () => false;
    if (store === 'datastore.db') {
      const registered = names.includes(DATASTORE_EXPORT.registry)
        ? new Set((db.prepare(`SELECT name FROM "${DATASTORE_EXPORT.registry}"`).all() as Array<{ name: string }>).map(r => String(r.name)))
        : new Set<string>();
      // Every table with a stamp row, readable or not, is the owner's to read in lynox
      // (`stamp-read-rule.ts`), so the owner's copy carries it and the manifest names it as data
      // read through a store connection. Classified as the store does (`classifyStamp`): a CRM table
      // with a stamp row is `corrupt` and named with its own reason; the erasure of a store
      // connection drops it when its stamp is unreadable or names that connection, as for any table
      // (`dropStampedFor`).
      const stamped = new Map<string, 'stamped' | 'corrupt'>();
      // A table whose stamp names a store connection whose erasure has not finished (or whose stamp
      // cannot be read while any is open) is left out, and only counted.
      const held = new Set<string>();
      if (names.includes('collection_stamps')) {
        for (const r of db.prepare('SELECT collection, stamp_json FROM collection_stamps').all() as Array<{ collection: unknown; stamp_json: unknown }>) {
          const name = String(r.collection);
          const kind = classifyStamp(name, 'stamped') === 'corrupt' ? 'corrupt' : 'stamped';
          stamped.set(name, kind);
          if (kind === 'stamped' && withhold !== null && withhold.stamp(r.stamp_json)) held.add(name);
        }
      }
      leaveOut = (table, row) => table === DATASTORE_EXPORT.registry && (stamped.get(String(row['name'])) === 'corrupt' || held.has(String(row['name'])));
      carry = (name) => {
        if (name === DATASTORE_EXPORT.registry) return { decision: null };
        const why = (DATASTORE_EXPORT.name as Readonly<Record<string, string>>)[name];
        if (why !== undefined) return { why };
        if (name.startsWith(DATASTORE_EXPORT.tablePrefix)) {
          // Before the registry: a stamped table without its registry row (a damaged datastore)
          // is carried too, never listed as undecided.
          const kind = stamped.get(name.slice(DATASTORE_EXPORT.tablePrefix.length));
          if (held.has(name.slice(DATASTORE_EXPORT.tablePrefix.length))) return { withheld: true };
          if (kind !== undefined) return kind === 'corrupt' ? { why: DATASTORE_EXPORT.corrupt } : { decision: null, fromStore: true };
          if (registered.has(name.slice(DATASTORE_EXPORT.tablePrefix.length))) return { decision: null };
        }
        return null;
      };
    } else {
      const list = EXPORT_TABLES[store as ExportedStore];
      carry = (name) => {
        const inc = list.include[name];
        if (inc !== undefined) return inc.fromStoreConnections === true ? { decision: inc, fromStore: 'rows' } : { decision: inc };
        const why = list.name[name];
        if (why !== undefined) return { why };
        return null;
      };
    }
    const key = keyFor(store, opts.keys);
    for (const name of names) {
      const c = carry(name);
      if (c === null) { undecided.push(name); continue; }
      if ('why' in c) { notIncluded.push({ table: name, why: c.why }); continue; }
      if ('withheld' in c) { if (withhold !== null) withhold.counts.tables++; continue; }
      if (c.fromStore === true) fromStore.push(name);
      const file = `stores/${store}/${name}.jsonl`;
      const partPath = join(dir, `part-${tables.length}.jsonl`);
      const w = new PartWriter(partPath, dir);
      const counts = { decrypted: 0, undecryptable: 0, withheld: 0 };
      let rows = 0;
      try {
        for (const row of db.prepare(`SELECT * FROM "${name.replace(/"/g, '""')}"`).iterate() as Iterable<Record<string, unknown>>) {
          if (leaveOut(name, row)) continue;
          w.line(JSON.stringify(exportRow(row, c.decision, key, opts.guard, counts)));
          rows++;
          if (rows % 1000 === 0) await turn();
        }
        // The chats an open erasure takes are gone from the changed snapshot; each is listed by its
        // id alone, so the copy still shows which chats there were.
        if (withhold !== null && store === 'history.db' && name === 'threads') {
          for (const id of [...withhold.threads].sort()) {
            w.line(JSON.stringify({ id, content_withheld: true }));
            rows++;
          }
        }
      } finally {
        w.close();
      }
      await moveIntoTar(tar, file, partPath, mtime, dir);
      if (c.fromStore === 'rows' && rows > 0) fromStore.push(name);
      tables.push({ table: name, file, rows, ...counts });
    }
    if (readSnapshot !== undefined) await readSnapshot(snap);
  } finally {
    db.close();
    rmSync(snap, { force: true });
  }
  return { store, present: true, tables, not_included: notIncluded, undecided, ...(fromStore.length > 0 ? { from_store_connections: fromStore } : {}) };
}

/**
 * Open `full` for reading only if it is still the regular file the walk saw (`ino`), reached
 * without a link, and still inside `rootReal`. The walk lstats first and opens after a turn of the
 * event loop, so an entry swapped for a link in between (or a directory above it swapped for one)
 * must not be followed: `O_NOFOLLOW` covers the last segment, and the opened file's real path,
 * read back from the fd, covers the directories above it. Where the fd's path cannot be read back
 * (`fdRealPath` gives null, e.g. on macOS) the file is refused, not read unchecked. `null` = refused.
 */
export function openVerified(full: string, rootReal: string, ino: number, readBack: (fd: number) => string | null = fdRealPath): number | null {
  let fd: number;
  try {
    fd = openSync(full, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch {
    return null;
  }
  let ok = false;
  try {
    const st = fstatSync(fd);
    if (st.isFile() && st.ino === ino) {
      const real = readBack(fd);
      ok = real !== null && real.startsWith(`${rootReal}/`);
    }
  } catch {
    ok = false;
  }
  if (!ok) {
    closeSync(fd);
    return null;
  }
  return fd;
}

/** Whether `realPath` is still the entry with inode `ino` (the root a walk lstat'ed before resolving it). */
export function resolvesTo(realPath: string, ino: number): boolean {
  try {
    return statSync(realPath).ino === ino;
  } catch {
    return false;
  }
}

/**
 * Copy an included directory (`memory/`, `artifacts/`, …): regular files only, never through a
 * link, each read through its verified fd. Text is masked; other files are byte-scanned and
 * withheld when they hold a secret value, else copied as they are and listed under `not_masked`.
 */
/** Which files of a stamped report directory are carried while a store connection's erasure has not finished. */
interface DirectoryWithhold {
  keep(childRel: string): boolean;
  /** The index without the reports left out; null withholds it. */
  rewrite?: (text: string) => string | null;
}

const REPORT_FILE = /^([a-f0-9-]{8})\.html$/;
const REPORT_VERSION_FILE = /^([a-f0-9-]{8})\.v\d+\.html$/;

/**
 * The stamped report directory `name` as the open erasures leave it (`ArtifactStore.eraseStampedFor`,
 * artifact-store.ts): a report whose stamp names an open connection or cannot be read goes with
 * its versions, and so does every report or version file the index does not hold (`strayIds`);
 * then what `removeLeftovers` removes, a staged file a write left (`STAGE_PREFIX`) and a folder or
 * entry under a report's or version's name of an id the index does not hold. Every other file
 * stays. An index that cannot be read stops that erasure (it throws), and withholds every file
 * here, as their stamps cannot be told. `erased` names the reports that go, for their notes.
 */
function reportErasure(dataDir: string, name: string, w: ArchiveWithhold): { erased: Set<string>; held: DirectoryWithhold } {
  let entries: Array<Record<string, unknown>> | null;
  try {
    const path = join(dataDir, name, 'index.json');
    let st;
    try { st = lstatSync(path); } catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') st = null; else throw err; }
    if (st === null) entries = [];
    else if (!st.isFile()) entries = null;
    else {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
      entries = Array.isArray(parsed) ? parsed as Array<Record<string, unknown>> : null;
    }
  } catch {
    entries = null;
  }
  const indexed = new Set<string>();
  const erased = new Set<string>();
  for (const e of entries ?? []) {
    if (typeof e['id'] !== 'string') continue;
    indexed.add(e['id']);
    if (w.stamp(e['stamp'])) erased.add(e['id']);
  }
  // The strays: report and version files of an id the index does not hold.
  const fileIds = (sub: string, re: RegExp): void => {
    let names: string[];
    try { names = readdirSync(join(dataDir, name, sub)); } catch { return; }
    for (const n of names) {
      const m = re.exec(n);
      if (m?.[1] === undefined) continue;
      try { if (lstatSync(join(dataDir, name, sub, n)).isDirectory()) continue; } catch { continue; }
      if (entries === null || !indexed.has(m[1])) erased.add(m[1]);
    }
  };
  fileIds('', REPORT_FILE);
  fileIds('versions', REPORT_VERSION_FILE);
  w.counts.reports += erased.size;
  const unindexed = (id: string | undefined): boolean => id !== undefined && !indexed.has(id);
  return {
    erased,
    held: {
      keep: (rel) => {
        if (entries === null) return false;
        if (rel === 'index.json') return true;
        const parts = rel.split('/');
        const [first, second] = parts;
        if (first === undefined) return true;
        if (first.startsWith(STAGE_PREFIX)) return false;
        const top = REPORT_FILE.exec(first);
        if (top !== null) {
          // A folder under a report's name of an id the index does not hold goes with what is in it.
          if (parts.length > 1) return !unindexed(top[1]);
          return !erased.has(top[1]!);
        }
        if (first === 'versions' && second !== undefined) {
          if (second.startsWith(STAGE_PREFIX)) return false;
          const v = REPORT_VERSION_FILE.exec(second);
          if (v !== null) return !erased.has(v[1]!) && !unindexed(v[1]);
        }
        return true;
      },
      rewrite: (text) => {
        try {
          const parsed: unknown = JSON.parse(text);
          if (!Array.isArray(parsed)) return null;
          return JSON.stringify((parsed as Array<Record<string, unknown>>).filter((e) => !(typeof e['id'] === 'string' && erased.has(e['id']))), null, 2);
        } catch {
          return null;
        }
      },
    },
  };
}

async function exportDirectory(tar: TarWriter, dataDir: string, dir: string, name: string, secrets: Set<string>, guard: ContentGuard, held: DirectoryWithhold | null = null): Promise<DirectoryPart> {
  const root = join(dataDir, name);
  const absent = (skipped: string[]): DirectoryPart => ({ directory: name, present: false, files: 0, bytes: 0, skipped, unreadable: [], not_masked: [], held_back_secret: [] });
  let rootSt;
  try {
    rootSt = lstatSync(root);
  } catch {
    return absent([]);
  }
  if (!rootSt.isDirectory()) return absent([name]);
  const rootReal = realpathSync(root);
  // The directory resolved must be the one just looked at, not a link swapped in between.
  if (!resolvesTo(rootReal, rootSt.ino)) return absent([name]);
  const strip = DIR_JSON_STRIP[name];
  const skipped: string[] = [];
  const unreadable: Array<{ path: string; code: string }> = [];
  const notMasked: string[] = [];
  const heldBack: string[] = [];
  let files = 0;
  let bytes = 0;
  const visit = async (rel: string): Promise<void> => {
    let entries: string[];
    try {
      entries = readdirSync(join(root, rel)).sort();
    } catch (err) {
      unreadable.push({ path: rel || '.', code: (err as NodeJS.ErrnoException).code ?? 'ERROR' });
      return;
    }
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry}` : entry;
      const full = join(root, childRel);
      let st;
      try {
        st = lstatSync(full);
      } catch (err) {
        unreadable.push({ path: childRel, code: (err as NodeJS.ErrnoException).code ?? 'ERROR' });
        continue;
      }
      if (st.isDirectory()) { await visit(childRel); continue; }
      // Left out while a store connection's erasure has not finished: not skipped, counted apart.
      if (held !== null && !held.keep(childRel)) continue;
      const tarName = `${name}/${childRel}`;
      if (!st.isFile() || tarNameProblem(tarName) !== null || hasCredentialName(childRel) || secrets.has(`${st.dev}:${st.ino}`)) {
        skipped.push(childRel);
        continue;
      }
      await turn();
      const fd = openVerified(full, rootReal, st.ino);
      if (fd === null) { skipped.push(childRel); continue; }
      try {
        const fst = fstatSync(fd);
        const available = freeBytesAt(dir);
        if (available < SPACE_FLOOR_BYTES + fst.size) throw new ExportSpaceError(SPACE_FLOOR_BYTES + fst.size, available);
        const c = guardContent(fd, fst.size, guard);
        if (c.kind === 'secret') { skipped.push(childRel); heldBack.push(childRel); continue; }
        let out = c.bytes;
        if (strip !== undefined && entry.endsWith('.json')) {
          // A JSON file here can carry fields that are never exported: removed, or the file is withheld.
          const stripped = c.kind === 'text' && out !== null ? stripJsonText(out.toString('utf8'), strip) : null;
          if (stripped === null) { skipped.push(childRel); continue; }
          out = Buffer.from(stripped, 'utf8');
        }
        if (held?.rewrite !== undefined && childRel === 'index.json') {
          // The index names every report: those left out go from it, or the file is withheld.
          const rewritten = c.kind === 'text' && out !== null ? held.rewrite(out.toString('utf8')) : null;
          if (rewritten === null) continue;
          out = Buffer.from(rewritten, 'utf8');
        }
        if (c.kind === 'raw') notMasked.push(childRel);
        if (out !== null) {
          tar.addBuffer(tarName, out, fst.mtimeMs / 1000);
          bytes += out.length;
        } else {
          await tar.addFile(tarName, fd, fst.size, fst.mtimeMs / 1000);
          bytes += fst.size;
        }
        files++;
      } catch (err) {
        if (err instanceof ExportSpaceError) throw err;
        unreadable.push({ path: childRel, code: (err as NodeJS.ErrnoException).code ?? 'ERROR' });
      } finally {
        closeSync(fd);
      }
    }
  };
  await visit('');
  return { directory: name, present: true, files, bytes, skipped, unreadable, not_masked: notMasked, held_back_secret: heldBack };
}

/**
 * The carried tables and directories that hold data read through a store connection, for the
 * manifest; null when there are none. `directories` are the carried stamped ones that hold reports.
 */
function storeConnectionData(
  stores: readonly StorePart[],
  directories: readonly DirectoryPart[],
  contained: ContainedForArchive,
  withheld?: WithheldDuringStoreErasure,
): ArchiveManifest['store_connection_data'] {
  const tables = stores.flatMap((s) => (s.from_store_connections ?? []).map((t) => `${s.store}/${t}`));
  const dirs = directories.map((d) => d.directory);
  const extra = 'unknown' in contained
    ? { containers_unknown: CONTAINERS_UNKNOWN }
    : contained.containers === null ? {} : { containers: contained.containers };
  if (tables.length === 0 && dirs.length === 0 && Object.keys(extra).length === 0 && withheld === undefined) return null;
  return { note: STORE_CONNECTION_EXPORT_NOTE, tables, directories: dirs, ...extra, ...(withheld === undefined ? {} : { withheld_during_store_erasure: withheld }) };
}

/**
 * The containers named, without those whose rows a store connection's erasure that has not
 * finished keeps out of the archive: what is left of them is not that connection's data.
 */
function withoutWithheld(contained: ContainedForArchive, w: ArchiveWithhold | null): ContainedForArchive {
  if (w === null || 'unknown' in contained || contained.containers === null) return contained;
  const c = contained.containers;
  const containers: StoreConnectionContainers = {
    ...c,
    threads: c.threads.filter((t) => !w.threads.has(t)),
    bulk_runs: c.bulk_runs.filter((b) => !w.bulkRuns.has(b)),
    runs: c.runs.filter((r) => !w.runs.has(r)),
    workflow_runs: c.workflow_runs.filter((p) => !w.pipelines.has(p)),
  };
  const any = Object.values(containers).some((list) => list.length > 0);
  return { containers: any ? containers : null };
}

type ContainedForArchive = { readonly containers: StoreConnectionContainers | null } | { readonly unknown: true };

/**
 * Every exported column that holds the id of a chat or of a list job, per store and table: what
 * "the archive still carries rows of it" is read from. The erasure takes rows keyed by a chat or a
 * list job in more tables than its threads, runs and audit rows, so a container stays named while
 * any of them is carried. `export-archive-container-keys.test.ts` reads the real schemas and fails
 * on an id column that is neither here nor declared as holding something else. It finds such a
 * column by its name (and the neutral names this schema uses for one, `*_by` and `key`), not by
 * its values: an id kept under another name, or inside a JSON value, has to be added here by hand.
 */
/** A column that holds an id as it is, or behind a fixed prefix (`thread:<id>`). */
export type ContainerKeyColumn = string | { readonly column: string; readonly prefix: string };

export const CONTAINER_KEYS: Readonly<Record<string, Readonly<Record<string, { readonly thread?: readonly ContainerKeyColumn[]; readonly bulk_run?: readonly ContainerKeyColumn[] }>>>> = {
  'engine.db': {
    threads: { thread: ['id'] },
    thread_messages: { thread: ['thread_id'] },
    knowledge_entries: { thread: ['source_thread_id'] },
    entry_sources: { thread: ['thread_id'] },
    memories: { thread: ['source_thread_id'] },
    subject_mints: { thread: ['thread_id'] },
    artifacts: { thread: ['thread_id'] },
    triggers: { thread: ['last_escalation_thread_id'] },
    content_chats: { thread: ['thread_id'] },
    planner_origin: { thread: ['thread_id', 'origin_thread_id'] },
    pending_prompts: { thread: ['session_id'] },
    keyword_cards: { thread: ['thread_id'] },
    // `created_by` is the chat that planned the job; `source_run_id` the job an undo takes back,
    // `superseded_by` the job that took a judged one's place.
    bulk_runs: { bulk_run: ['id', 'source_run_id', 'superseded_by'], thread: ['planning_thread_id', 'created_by'] },
    bulk_targets: { bulk_run: ['run_id'] },
    bulk_host_probes: { bulk_run: ['run_id'] },
    audit_log: { bulk_run: ['run_id'] },
  },
  'history.db': {
    threads: { thread: ['id'] },
    thread_messages: { thread: ['thread_id'] },
    runs: { thread: ['session_id'] },
    compaction_events: { thread: ['session_id'] },
    pending_prompts: { thread: ['session_id'] },
    conversation_grants: { thread: ['thread_id'] },
    thread_typed_text: { thread: ['thread_id'] },
    thread_read_files: { thread: ['thread_id'] },
    thread_read_host_yes: { thread: ['thread_id'] },
    thread_connection_host_yes: { thread: ['thread_id'] },
    pipeline_runs: { thread: ['origin_thread_id'] },
    allowed_link_targets: { thread: [{ column: 'key', prefix: 'thread:' }] },
  },
  'agent-memory.db': {
    memories: { thread: ['source_thread_id'] },
  },
};

/** The chat and list job ids a store's snapshot carries rows of, through {@link CONTAINER_KEYS}. */
export interface CarriedIds { readonly threads: Set<string>; readonly bulkRuns: Set<string> }

/**
 * Add what one store's snapshot carries to `into`. A table that is not in the snapshot carries
 * nothing; a read that fails throws, and the caller names nothing it cannot vouch for.
 */
export async function addCarriedIds(db: Database.Database, store: string, into: CarriedIds): Promise<void> {
  const keys = CONTAINER_KEYS[store];
  if (keys === undefined) return;
  const present = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name));
  for (const [table, cols] of Object.entries(keys)) {
    if (!present.has(table)) continue;
    for (const [list, names] of [[into.threads, cols.thread ?? []], [into.bulkRuns, cols.bulk_run ?? []]] as const) {
      for (const key of names) {
        const col = typeof key === 'string' ? key : key.column;
        const prefix = typeof key === 'string' ? '' : key.prefix;
        // Without a prefix every value counts, whatever its storage class: a BLOB never equals the
        // empty text a prefix check would compare it with, and would be skipped without a word.
        const rows = (prefix === ''
          ? db.prepare(`SELECT DISTINCT "${col}" AS id FROM "${table}" WHERE "${col}" IS NOT NULL`).raw().iterate()
          : db.prepare(`SELECT DISTINCT substr("${col}", ?) AS id FROM "${table}" WHERE "${col}" IS NOT NULL AND substr("${col}", 1, ?) = ?`)
            .raw().iterate(prefix.length + 1, prefix.length, prefix)) as Iterable<[unknown]>;
        let n = 0;
        // Each read is a scan of a table that may be large: let the event loop through, as the
        // export of a table does.
        for (const r of rows) { list.add(String(r[0])); if (++n % 1000 === 0) await turn(); }
      }
    }
  }
}

/** The containers of every store connection before they are kept to what the archive carries. */
type ContainersFound = { readonly found: StoreConnectionContainers } | { readonly unknown: true };

/**
 * What containersFound reads of engine.db, copied into memory so the snapshot can go before
 * history.db is exported: ids and the erasure records, no content. Throws if a table is missing.
 */
export function engineIdsForArchive(engineSnap: string): Database.Database {
  const src = new Database(engineSnap, { readonly: true });
  const mem = new Database(':memory:');
  try {
    const copy: Array<[string, string, string]> = [
      ['contained', 'container_kind, container_id, kind, connection_id', 'SELECT container_kind, container_id, kind, connection_id FROM contained'],
      ['containment_erasures', 'kind, connection_id, state, containers_json', 'SELECT kind, connection_id, state, containers_json FROM containment_erasures'],
    ];
    for (const [table, cols, select] of copy) {
      const names = cols.split(', ');
      mem.exec(`CREATE TABLE ${table} (${cols})`);
      const insert = mem.prepare(`INSERT INTO ${table} (${cols}) VALUES (${names.map(() => '?').join(', ')})`);
      const rows = src.prepare(select).raw().iterate() as Iterable<unknown[]>;
      mem.transaction(() => { for (const row of rows) insert.run(...row); })();
    }
    return mem;
  } catch (err) {
    mem.close();
    throw err;
  } finally {
    src.close();
  }
}

/**
 * The containers of every store connection, read from the snapshots the archive was made from,
 * through the functions the erasure reads (`containersOfAllConnections`, `threadErasureIds`), so
 * the two can never name different sets, without what a finished erasure froze and took. Fails
 * closed: a snapshot that cannot be read this way (a table missing, a read that throws) answers
 * `unknown`, never an empty set. A store that is not there is read as holding none.
 */
async function containersFound(engineSnap: string | Database.Database | null, historySnap: string | null): Promise<ContainersFound> {
  let engine: Database.Database | null = null;
  let history: Database.Database | null = null;
  try {
    const { containersOfAllConnections, finishedErasureContainers } = await import('./containment-erasure.js');
    const { ContainmentMirror } = await import('./history-markers.js');
    const { threadErasureIds } = await import('./thread-erasure.js');
    if (engineSnap !== null) {
      engine = typeof engineSnap === 'string' ? new Database(engineSnap, { readonly: true }) : engineSnap;
    } else {
      // No engine.db: its `contained` holds nothing, read through the same function.
      engine = new Database(':memory:');
      engine.exec('CREATE TABLE contained (kind TEXT, connection_id TEXT, container_kind TEXT, container_id TEXT)');
    }
    history = historySnap === null ? null : new Database(historySnap, { readonly: true });
    const mirror = history === null ? null : new ContainmentMirror(history);
    // A finished erasure took the containers it froze at its mark: what stays of them (their
    // runs, blanked, and `contained`, written once) holds no store data. Anything contained for
    // the connection since is not in that list and is named. A running or failed erasure may have
    // left data, so it takes nothing off.
    const erased = engineSnap === null ? undefined : finishedErasureContainers(engine);
    const found = containersOfAllConnections(engine, mirror, erased);
    // Without engine.db a contained chat's runs may still be in history.db: say so, never guess.
    if (engineSnap === null && found.threads.length > 0) return { unknown: true };
    const ids = history === null
      ? { threads: found.threads, bulkRuns: found.bulkRuns, runs: [], pipelines: [], workflows: [] }
      : threadErasureIds(history, found.threads, found.bulkRuns);
    return {
      found: {
        threads: [...ids.threads].sort(),
        bulk_runs: [...ids.bulkRuns].sort(),
        runs: [...ids.runs].sort(),
        workflow_runs: [...ids.pipelines].sort(),
        workflows: [...ids.workflows].sort(),
      },
    };
  } catch {
    return { unknown: true };
  } finally {
    // A handed-in copy is the caller's to close.
    if (typeof engineSnap !== 'object' || engineSnap === null) engine?.close();
    history?.close();
  }
}

/** {@link containersFound} on engine.db's in-memory copy, which stays the caller's to close. */
async function containersFrom(engineIds: Database.Database | 'unreadable' | null, historySnap: string | null): Promise<ContainersFound> {
  if (engineIds === 'unreadable') return { unknown: true };
  if (engineIds === null && historySnap === null) return { found: { threads: [], bulk_runs: [], runs: [], workflow_runs: [], workflows: [] } };
  return containersFound(engineIds, historySnap);
}

/**
 * Derived over everything the erasure would take, then the chats and list jobs kept to what this
 * archive carries of them: a chat the owner deleted is still named while any row keyed by it is
 * here (its runs, a memory it left, a question it asked), a pruned list job while any of its rows
 * is (an audit row, a host it probed).
 */
function keptToCarried(found: ContainersFound, carried: CarriedIds | 'unknown'): ContainedForArchive {
  if ('unknown' in found || carried === 'unknown') return { unknown: true };
  const containers: StoreConnectionContainers = {
    ...found.found,
    threads: found.found.threads.filter((t) => carried.threads.has(t)),
    bulk_runs: found.found.bulk_runs.filter((b) => carried.bulkRuns.has(b)),
  };
  const any = Object.values(containers).some((list) => list.length > 0);
  return { containers: any ? containers : null };
}


/** Each included directory in plain words, for the README. */
const DIR_ABOUT: Readonly<Record<string, string>> = {
  memory: 'the notes the assistant keeps, one text file per area, and for each project a list of the files it has already read',
  artifacts: 'the documents and pages the assistant made for you, as files (index.json describes them)',
  'artifacts-contained': 'the reports lynox made in a chat from data read through a store connection, as files (index.json describes them)',
  apis: 'the descriptions of the services you connected, one file each, without passwords or keys',
  sweeps: 'records of clean-ups in which duplicate people, companies or topics were merged or archived; each keeps the state from before, so the clean-up can be undone',
};

/** The README, in plain words, from the same decisions the archive follows. */
export function renderReadme(isolation: Pick<ShellIsolation, 'kind'>, provisioned = false): string {
  const lines: string[] = [];
  lines.push('YOUR DATA FROM LYNOX');
  lines.push('');
  lines.push('This archive is a copy of the data this lynox installation holds for you. A few parts are left out;');
  lines.push('manifest.json lists them under "not_included", with the reason.');
  lines.push('Tables and reports that hold data read through a store connection are in this archive, and manifest.json');
  lines.push(`names them under "store_connection_data". ${STORE_CONNECTION_EXPORT_NOTE}`);
  lines.push('The same place lists, by id, the chats, list jobs, runs and workflows that read such data; their rows');
  lines.push('are in the tables of this archive, and the same note applies to them.');
  lines.push('The quick JSON export in your account is a smaller summary; this archive holds much more.');
  lines.push('');
  lines.push('How to read it:');
  lines.push('- Each file under stores/ is one table, one record per line, in JSON (JSONL). Any text editor opens it;');
  lines.push('  a spreadsheet tool or a script can read it as well.');
  lines.push('- manifest.json lists every part with its number of records, what is not included and why,');
  lines.push('  and the time the copy was taken ("as_of"). Changes after that time are not in this copy.');
  lines.push('- If manifest.json says "may_be_incomplete": true, some part could not be read in full; its entry in manifest.json says which.');
  lines.push('- Passwords and keys you saved are not exported: the files that hold them are left out, and secret-names.json');
  lines.push('  lists only their names. Where a saved value appears anywhere else as text, it is hidden. In the records and in');
  lines.push('  text files it is replaced; files that are not text, such as PDFs or images, are checked for them: a file in');
  lines.push('  which the check finds a saved value is left out (marked "held_back_secret" in manifest.json), any other is');
  lines.push('  copied as it is (marked "not_masked"). The check cannot see inside compressed files, such as Word or Excel');
  lines.push(`  documents, ZIP archives and many PDFs, and it misses values shorter than ${String(EXPORT_SCAN_MIN)} characters, so a copied`);
  lines.push('  file may still contain a saved value.');
  lines.push('- A few internal check values are removed from some tables; they hold none of your content.');
  lines.push('- config.redacted.json holds your settings, with keys and passwords removed.');
  lines.push(`- A value that reads "${UNDECRYPTABLE_MARKER}" was stored encrypted and could not be read back.`);
  lines.push('');
  for (const store of INCLUDED_STORES) {
    if (store === 'datastore.db') {
      lines.push(`stores/${store}/`);
      lines.push(`  ${DATASTORE_EXPORT.registry}.jsonl: the tables you created yourself, and their columns`);
      lines.push(`  ${DATASTORE_EXPORT.tablePrefix}<name>.jsonl: the records of your table <name>`);
      lines.push('');
      continue;
    }
    const list = EXPORT_TABLES[store as ExportedStore];
    lines.push(`stores/${store}/`);
    for (const [table, d] of Object.entries(list.include)) lines.push(`  ${table}.jsonl: ${d.about}`);
    lines.push('');
  }
  lines.push('Folders:');
  for (const name of INCLUDED_DIRS) lines.push(`  ${name}/: ${DIR_ABOUT[name] ?? ''}`);
  if (isolation.kind === 'sidecar') {
    lines.push('  workspace/: not in this archive. On this installation your files are stored apart from the assistant.');
    lines.push(provisioned
      ? '  To get them, write to privacy@lynox.ai and ask for them.'
      : '  To get them, ask the operator of this installation.');
  } else {
    lines.push('  workspace/: the files you and the assistant saved');
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}

/**
 * Stage the complete archive in a new directory under `export-staging/` and return it. The caller
 * holds the export slot for as long as the staged archive exists (refreshing it while it streams),
 * and removes it with `removeArchive` once handed out. The directory carries the slot's job in its
 * name, so `--finish` can tell its own archive from another's. On any error the staging directory
 * is removed and the error thrown (`ExportSpaceError` when the disk would cross the floor).
 */
export async function prepareArchive(dataDir: string, opts: PrepareArchiveOptions): Promise<PreparedArchive> {
  const live = readSlot(dataDir);
  if (live === null || live.kind !== 'export' || live.job !== opts.slot.info.job) throw new ExportSlotError();
  const isolation = opts.isolation ?? shellIsolation();
  const provisioned = opts.provisioned ?? isProvisionedInstance();
  const now = opts.now ?? Date.now;
  // Read before anything is staged: a store connection's erasure that has not finished keeps its
  // data out of the archive, and one whose data cannot be told apart stops the export here. The
  // rows' ids first: a mark written after them is new at the end, even if it was released by then.
  const idsBefore = readLiveErasureIds(dataDir);
  const withhold = await readArchiveWithhold(dataDir, provisioned);
  const staging = join(dataDir, EXPORT_STAGING_DIR);
  checkStagingDir(staging, true);
  const dir = mkdtempSync(join(staging, `${archiveDirPrefixFor(opts.slot.info.job)}`));
  const path = join(dir, ARCHIVE_FILE);
  // The heartbeat while staging: a large instance can take longer than the slot's TTL, and an
  // erasure must not find the slot stale (and remove this archive) while it is still being made.
  // run-group-starter: cleared in this function's finally and only touches the slot file, no spend.
  const beat = setInterval(() => {
    try { opts.slot.refresh(); } catch { /* the next beat tries again; the TTL is the bound */ }
  }, opts.heartbeatMs ?? 60_000);
  beat.unref();
  try {
    const fd = openSync(path, 'wx', 0o600);
    let manifest: ArchiveManifest;
    try {
      const tar = new TarWriter(fd);
      const mtime = now() / 1000;
      tar.addBuffer(README_NAME, Buffer.from(renderReadme(isolation, provisioned), 'utf8'), mtime);
      const asOf = new Date(now()).toISOString();
      // While a store connection's erasure has not finished: the stamped reports it removes, then
      // the snapshots of the stores its sinks change, changed as they change them.
      const reportHeld = new Map<string, DirectoryWithhold>();
      let snaps = new Map<string, string>();
      if (withhold !== null) {
        const erased = new Set<string>();
        for (const name of INCLUDED_DIRS) {
          if (!isStampedDirName(name)) continue;
          const r = reportErasure(dataDir, name, withhold);
          reportHeld.set(name, r.held);
          for (const id of r.erased) erased.add(id);
        }
        snaps = await eraseOnSnapshots(dataDir, dir, withhold, opts.keys, [...erased].sort(), provisioned);
      }
      const stores: StorePart[] = [];
      // The containers of the store connections are read from the same snapshots the carried rows
      // come from, never the live files: engine.db's ids are copied into memory before its snapshot
      // goes, and read with history.db's snapshot before that one goes, so no later store's space
      // check sees either. What each store carries of a chat or list job is read from its own
      // snapshot as it passes, and the containers are kept to that once every store is written.
      let engineIds: Database.Database | 'unreadable' | null = null;
      let found: ContainersFound | null = null;
      let carried: CarriedIds | 'unknown' = { threads: new Set(), bulkRuns: new Set() };
      const carry = async (snap: string, store: string): Promise<void> => {
        if (carried === 'unknown') return;
        const into = carried;
        try {
          const db = new Database(snap, { readonly: true });
          try { await addCarriedIds(db, store, into); } finally { db.close(); }
        } catch { carried = 'unknown'; }
      };
      try {
        for (const store of INCLUDED_STORES) {
          const read = store === 'engine.db'
            ? async (snap: string): Promise<void> => {
              try { engineIds = engineIdsForArchive(snap); } catch { engineIds = 'unreadable'; }
              await carry(snap, store);
            }
            : store === 'history.db'
              ? async (snap: string): Promise<void> => { found = await containersFrom(engineIds, snap); await carry(snap, store); }
              : CONTAINER_KEYS[store] !== undefined
                ? async (snap: string): Promise<void> => { await carry(snap, store); }
                : undefined;
          stores.push(await exportStore(tar, dataDir, dir, store, opts, mtime, withhold, read, snaps.get(store)));
        }
        // history.db absent (its snapshot was never read): engine.db's ids alone.
        if (found === null) found = await containersFrom(engineIds, null);
      } finally {
        if (engineIds !== null && engineIds !== 'unreadable') (engineIds as Database.Database).close();
      }
      // Both stores are in INCLUDED_STORES, so this ran; if not, say so rather than name nothing.
      const contained = withoutWithheld(keptToCarried(found ?? { unknown: true }, carried), withhold);
      const secrets = secretInodes(dataDir);
      const directories: DirectoryPart[] = [];
      // A stamped directory holds reports when a report's file is there (`<id>.html`, or a prior
      // version under `versions/`, which an erasure empties but leaves), looked at before and after
      // the copy: a report saved or erased while it ran is named rather than missed.
      const holdsReports = (name: string): boolean => {
        const html = (rel: string): boolean => {
          try { return readdirSync(join(dataDir, rel)).some((f) => f.endsWith('.html')); } catch { return false; }
        };
        return html(name) || html(join(name, 'versions'));
      };
      const withReports = new Set<string>();
      for (const name of INCLUDED_DIRS) {
        const stamped = isStampedDirName(name);
        if (stamped && holdsReports(name)) withReports.add(name);
        // The merge records the erasure removes (`contained-knowledge-sink.ts`, `removeMergeLedgers`) stay out of sweeps/.
        const ledgersHeld: DirectoryWithhold | null = name === 'sweeps' && withhold !== null ? { keep: (rel) => !withhold.ledgers.has(rel) } : null;
        const part = await exportDirectory(tar, dataDir, dir, name, secrets, opts.guard, reportHeld.get(name) ?? ledgersHeld);
        if (stamped && part.files > 0 && holdsReports(name)) withReports.add(name);
        directories.push(part);
      }
      const workspace = await appendWorkspace(tar, dataDir, path, isolation, opts.guard);
      if (opts.config !== null) tar.addBuffer(CONFIG_PART, Buffer.from(opts.guard.mask(JSON.stringify(opts.config, null, 2)), 'utf8'), mtime);
      tar.addBuffer(SECRET_NAMES_PART, Buffer.from(JSON.stringify([...opts.secretNames].sort(), null, 2), 'utf8'), mtime);
      const notIncluded = DATA_DIR_INVENTORY.flatMap(e => (e.export.by === 'name' ? [{ entry: e.name, why: e.export.why }] : []));
      // An erasure marked while the archive was written may have data in it: nothing goes out then.
      // That includes one that finished: its data was read before it was removed.
      const idsAfter = readLiveErasureIds(dataDir);
      const after = readLiveOpenErasures(dataDir);
      if (storeErasureMarkedSince({ open: withhold?.open ?? NO_OPEN_STORE_ERASURES, ids: idsBefore }, { open: after, ids: idsAfter })) {
        throw new StoreErasureArchiveError(provisioned, 'marked');
      }
      const withheld: WithheldDuringStoreErasure | undefined = withhold === null ? undefined : {
        threads: withhold.counts.threads,
        tables: withhold.counts.tables,
        reports: withhold.counts.reports,
        knowledge: withhold.counts.knowledge,
        subjects: withhold.counts.subjects,
        note: storeErasureExportNote(withhold.open),
      };
      const incomplete = withheld !== undefined || stores.some(s => s.undecided.length > 0 || s.tables.some(t => t.undecryptable > 0 || t.withheld > 0))
        || directories.some(d => d.skipped.length > 0 || d.unreadable.length > 0)
        || workspace.may_be_incomplete;
      manifest = {
        format: 'lynox-export/1',
        created_at: new Date(now()).toISOString(),
        as_of: asOf,
        stores,
        directories,
        workspace,
        config: opts.config !== null,
        not_included: notIncluded,
        store_connection_data: storeConnectionData(stores, directories.filter((d) => withReports.has(d.directory) && d.files > 0), contained, withheld),
        may_be_incomplete: incomplete,
      };
      tar.addBuffer(MANIFEST_NAME, Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'), now() / 1000);
      tar.finish();
    } finally {
      closeSync(fd);
    }
    // Once more at the end: the caller's own heartbeat (`--touch`) starts from a fresh time.
    opts.slot.refresh();
    return { dir, path, size: statSync(path).size, manifest };
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  } finally {
    clearInterval(beat);
  }
}

/** The name prefix of the staged archive directory of export `job`. */
export function archiveDirPrefixFor(job: string): string {
  return `${ARCHIVE_DIR_PREFIX}${job}-`;
}

/** Remove a staged archive's directory (after the hand-over, at the TTL, or on an abort). */
export function removeArchive(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

/** Name prefix of the workspace route's request directories (`workspace-export.ts`). */
const WORKSPACE_REQUEST_PREFIX = 'workspace-';

/**
 * Every staged export that exists now: archive directories, the workspace route's request
 * directories and the copies GET /api/export stages while an erasure is open. The erasures remove the ones whose holder is gone (`sweepStaleExports`) and refuse
 * while an export holds the slot.
 * Empty when the staging directory is missing or not this process's own.
 */
export function stagedExportDirs(dataDir: string): string[] {
  const staging = join(dataDir, EXPORT_STAGING_DIR);
  let names: string[];
  try {
    if (!checkStagingDir(staging, false)) return [];
    names = readdirSync(staging);
  } catch {
    return [];
  }
  return names.filter(n => n.startsWith(ARCHIVE_DIR_PREFIX) || n.startsWith(WORKSPACE_REQUEST_PREFIX) || n.startsWith(ERASURE_COPY_DIR_PREFIX)).map(n => join(staging, n));
}

/**
 * Remove every staged export whose holder is gone: when no export holds the slot (free, or stale:
 * its heartbeat stopped), no staged export can still be on its way out, so each one left is an
 * orphan of a crash or of a hand path that never ran `--finish`. Run by the export command before
 * it starts and by both erasures before they decide, so an orphan neither lingers decrypted nor
 * holds the erasures off. Returns how many it removed.
 */
export function sweepStaleExports(dataDir: string, now: number = Date.now()): number {
  const live = readSlot(dataDir, now);
  if (live !== null && live.kind === 'export') return 0;
  let removed = 0;
  for (const d of stagedExportDirs(dataDir)) {
    removeArchive(d);
    removed++;
  }
  return removed;
}

/**
 * The HTTP API's boot sweep for staged archives: remove every staged export unless the export
 * command holds the slot right now (its archive is live in another process). Returns how many were removed.
 */
export function sweepStagedArchives(dataDir: string): number {
  const live = readSlot(dataDir);
  if (live !== null && live.kind === 'export' && live.holder === 'command') return 0;
  let removed = 0;
  for (const d of stagedExportDirs(dataDir)) {
    if (!d.slice(d.lastIndexOf('/') + 1).startsWith(ARCHIVE_DIR_PREFIX)) continue;
    removeArchive(d);
    removed++;
  }
  return removed;
}

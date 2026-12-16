/**
 * The erasure of a store connection reaches stamped tables and reports through these sinks
 * (`contained-sinks.ts`). Apart from the stores so that loading a sink loads neither store.
 */
import { lstatSync } from 'node:fs';
import Database from 'better-sqlite3';
import type { ArtifactStore } from './artifact-store.js';
import type { DataStore } from './data-store.js';
import type { ContainedOwnSink, ContainedSinkCtx } from './contained-sinks.js';

/** Whether anything is at the path, a link included. An error other than "not there" counts as there. */
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/**
 * Where the artifact sink looks when a store it needs is not open: the stamped report directory
 * (`<data>/artifacts-contained`) and run history's database (`<data>/history.db`).
 */
export interface StampedArtifactsOnDisk {
  readonly stampedDir: () => string;
  readonly historyDb: () => string;
}

/**
 * The erasure of a store connection reaches stamped reports here: each whose stamp names the
 * connection goes, with its versions and the notes of which run saved them
 * (`RunHistory.forgetArtifactRuns`). Stamped by connection, so the delete of one chat by its user
 * erases nothing here.
 *
 * A store that is not open fails the erasure only while what it keeps may be on disk: the artifact
 * store while the stamped directory is there, run history while its database is there and a
 * stamped report is to go (its notes would stay). With neither on disk there is nothing to reach,
 * and the erasure goes on.
 */
export function artifactsStampedSink(
  store: () => ArtifactStore | null,
  runs: () => { forgetArtifactRuns(id: string): unknown } | null,
  onDisk: StampedArtifactsOnDisk,
): ContainedOwnSink {
  return {
    name: 'artifacts-stamped',
    reads: ['threads'],
    connectionOnly: true,
    target: { kind: 'own', store: 'artifacts' },
    erase(ctx: ContainedSinkCtx): number {
      if (ctx.connectionId === null) return 0;
      const s = store();
      if (s === null) {
        if (present(onDisk.stampedDir())) throw new Error('the artifact store is not open');
        return 0;
      }
      // Before each report goes: its notes go first, or, with run history not open while its
      // database is there, nothing goes and the erasure runs again.
      return s.eraseStampedFor({ kind: ctx.kind, connectionId: ctx.connectionId }, (id) => {
        const r = runs();
        if (r !== null) r.forgetArtifactRuns(id);
        else if (present(onDisk.historyDb())) throw new Error('run history is not open');
      });
    },
  };
}

/**
 * Whether the data store's database may hold stamped collections: it is there and has a stamp
 * record, or a drop of stamped collections whose freed pages are not yet wiped (`stamp_scrub_owed`,
 * {@link DataStore.dropStampedFor}), or it cannot be read to tell.
 */
function stampsMayBeOnDisk(dbPath: string): boolean {
  if (!present(dbPath)) return false;
  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const has = (table: string): boolean =>
      db!.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined
      && db!.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get() !== undefined;
    return has('collection_stamps') || has('stamp_scrub_owed');
  } catch {
    return true;
  } finally {
    db?.close();
  }
}

/**
 * The erasure of a store connection reaches stamped collections here: every collection whose
 * stamp names the connection is dropped ({@link DataStore.dropStampedFor}). Stamped by connection,
 * so the delete of one chat by its user erases nothing here. A store that is not open fails the
 * erasure only while its database may hold a stamped collection (`dbPath`, `<data>/datastore.db`).
 */
export function datastoreStampedSink(store: () => DataStore | null, dbPath: () => string): ContainedOwnSink {
  return {
    name: 'datastore-stamped',
    reads: ['threads'],
    connectionOnly: true,
    target: { kind: 'own', store: 'datastore' },
    erase(ctx: ContainedSinkCtx): number {
      if (ctx.connectionId === null) return 0;
      const ds = store();
      if (ds === null) {
        if (stampsMayBeOnDisk(dbPath())) throw new Error('the data store is not open');
        return 0;
      }
      return ds.dropStampedFor({ kind: ctx.kind, connectionId: ctx.connectionId });
    },
  };
}

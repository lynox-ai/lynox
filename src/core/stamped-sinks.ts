/**
 * The erasure of a store connection reaches stamped tables and reports through these sinks
 * (`contained-sinks.ts`). Apart from the stores so that loading a sink loads neither store.
 */
import type { ArtifactStore } from './artifact-store.js';
import type { DataStore } from './data-store.js';
import type { ContainedOwnSink, ContainedSinkCtx } from './contained-sinks.js';

/**
 * The erasure of a store connection reaches stamped reports here: each whose stamp names the
 * connection goes, with its versions and the notes of which run saved them
 * (`RunHistory.forgetArtifactRuns`). Stamped by connection, so the delete of one chat by its user
 * erases nothing here. Fails when the store is not open: the files may still be on disk.
 */
export function artifactsStampedSink(
  store: () => ArtifactStore | null,
  runs: () => { forgetArtifactRuns(id: string): unknown } | null,
): ContainedOwnSink {
  return {
    name: 'artifacts-stamped',
    reads: ['threads'],
    connectionOnly: true,
    target: { kind: 'own', store: 'artifacts' },
    erase(ctx: ContainedSinkCtx): number {
      if (ctx.connectionId === null) return 0;
      const s = store();
      if (s === null) throw new Error('the artifact store is not open');
      return s.eraseStampedFor({ kind: ctx.kind, connectionId: ctx.connectionId }, (id) => { runs()?.forgetArtifactRuns(id); });
    },
  };
}

/**
 * The erasure of a store connection reaches stamped collections here: every collection whose
 * stamp names the connection is dropped ({@link DataStore.dropStampedFor}). Stamped by connection,
 * so the delete of one chat by its user erases nothing here. Fails when the store is not open:
 * the collections may still be on disk.
 */
export function datastoreStampedSink(store: () => DataStore | null): ContainedOwnSink {
  return {
    name: 'datastore-stamped',
    reads: ['threads'],
    connectionOnly: true,
    target: { kind: 'own', store: 'datastore' },
    erase(ctx: ContainedSinkCtx): number {
      if (ctx.connectionId === null) return 0;
      const ds = store();
      if (ds === null) throw new Error('the data store is not open');
      return ds.dropStampedFor({ kind: ctx.kind, connectionId: ctx.connectionId });
    },
  };
}

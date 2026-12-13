/**
 * The ledger's side of a store connection's erasure stopping its bulk runs
 * (`containment-erasure.ts`, step 2). Its own module, so the modules that read the erasure's
 * records (the migration import, the backup) do not load the bulk ledger.
 */
import { BULK_HALT_REASONS, type BulkLedger } from './bulk-ledger.js';
import type { ErasureBulkFence } from './containment-erasure.js';

/** The halt reasons of a stopped run whose rollback did not complete. */
const ROLLBACK_INCOMPLETE: readonly string[] = [
  BULK_HALT_REASONS.atomicStoppedRollbackIncomplete,
  BULK_HALT_REASONS.atomicRollbackIncomplete,
  BULK_HALT_REASONS.atomicTimeRollbackIncomplete,
  BULK_HALT_REASONS.atomicOffRollbackIncomplete,
];

export function erasureBulkLedger(
  ledger: Pick<BulkLedger, 'requestStop' | 'haltPreview' | 'haltReasonOf'>,
): NonNullable<ErasureBulkFence['ledger']> {
  return {
    stop: (runId) => {
      ledger.requestStop(runId);
      // The mark refuses the run's credential from here on; the halt says so in the same words.
      ledger.haltPreview(runId, BULK_HALT_REASONS.credential);
    },
    notRolledBack: (runIds) => runIds.filter((id) => {
      const reason = ledger.haltReasonOf(id);
      return reason !== null && ROLLBACK_INCOMPLETE.includes(reason);
    }).length,
  };
}

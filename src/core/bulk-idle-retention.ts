/**
 * How many days a bulk run family keeps its contents after its last activity: the one source of
 * the retention sweep's bound (`BULK_IDLE_RETENTION_MS`, bulk-ledger.ts) and of the texts that
 * name it. In a module of its own, without imports: the notice tables (bulk-notices.ts) are built
 * while the ledger, which imports them, is still loading.
 */
export const BULK_IDLE_RETENTION_DAYS = 90;

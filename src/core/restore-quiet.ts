/**
 * The quiet state after a restore.
 *
 * A control plane that restores an instance from a state before a store connection's erasure
 * starts it with `LYNOX_RESTORE_QUIET=true`. Until the control plane clears it and restarts the
 * engine, nothing on the instance may read or pass on the restored store data: no agent, no
 * schedule, no bulk run, no migration export, and the customer stays out. The control plane's
 * admin bearer reaches only {@link RESTORE_QUIET_ROUTES}; the erasure runs again through three of
 * them.
 *
 * Read once, when this module loads, and never changed afterwards: no route and no config reload
 * sets it. Only the exact value `true` counts. This getter is the only reader of the variable
 * (a source scan keeps it so): the request gate, the boot starters and the run refusals all ask it.
 */
const QUIET = process.env['LYNOX_RESTORE_QUIET'] === 'true';

/** Whether this engine runs in the quiet state after a restore. Fixed for the process's life. */
export function restoreQuiet(): boolean {
  return QUIET;
}

/**
 * The routes a quiet engine answers beside the health check, as exact `METHOD /path` keys, and
 * only to the control plane's admin bearer. Each must also be registered with `addCpAdminRoute`;
 * every other route that bearer reaches (the data export among them) is refused while quiet.
 * A route enters this list only by a decision that it reads and passes on no store data.
 */
export const RESTORE_QUIET_ROUTES: ReadonlySet<string> = new Set([
  'GET /api/admin/restore-quiet',
  'GET /api/admin/store-erasure/files',
  'POST /api/admin/connections/erase',
  'POST /api/admin/connections/erasure-status',
  'POST /api/admin/connections/erasure-retry',
  'POST /api/admin/owner-sessions/end',
  'POST /api/admin/mandates/revoke',
  'GET /api/admin/workspace/status',
]);

/** The health check a quiet engine still answers, to anyone: the container probe needs it. */
export const RESTORE_QUIET_HEALTH: ReadonlySet<string> = new Set(['GET /health', 'GET /api/health']);

/**
 * The JSON answer to every request a quiet engine refuses, the same body whoever asks. Only a GET
 * that asks for HTML gets the page of `server/restore-quiet-page.ts` instead, with the same 503.
 */
export const RESTORE_QUIET_TEXT = 'This instance is being restored and is not available yet.';
export const RESTORE_QUIET_CODE = 'restore_quiet';

/** Thrown where a run would start while the engine is quiet, before any provider call. */
export class RestoreQuietError extends Error {
  readonly code = RESTORE_QUIET_CODE;
  constructor() {
    super(RESTORE_QUIET_TEXT);
    this.name = 'RestoreQuietError';
  }
}

/** Throws {@link RestoreQuietError} while the engine is quiet. */
export function refuseWhileRestoreQuiet(): void {
  if (QUIET) throw new RestoreQuietError();
}

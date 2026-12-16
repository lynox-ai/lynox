import { it, expect, vi } from 'vitest';
import { WorkerLoop } from './worker-loop.js';
import type { Engine } from './engine.js';
import type { TaskManager } from './task-manager.js';
import type { NotificationRouter } from './notification-router.js';
import type { TriggerRecord } from '../types/index.js';
import { BULK_HALT_REASONS } from './bulk-ledger.js';
import { BULK_NOTICES, bulkHaltForModel } from './bulk-notices.js';

/**
 * A bulk write's end is told by the halt reason its outcome carries, through the worker's own
 * dispatch: the run row here holds no reason, as after a resume cleared it, so the reason the
 * pass said its sentence with is the only one there is.
 */

const outcome = vi.hoisted(() => ({ value: { status: 'refused', summary: '' } as { status: 'refused'; summary: string; haltReason?: string } }));
vi.mock('./bulk-apply.js', async (orig) => ({
  ...(await orig<typeof import('./bulk-apply.js')>()),
  runBulkEffect: async () => outcome.value,
}));

const R = BULK_HALT_REASONS;
const COUNTS = ' 2 of 5 targets written.';

async function runOnce(): Promise<{ records: string[]; notes: string[] }> {
  const records: string[] = [];
  const notes: string[] = [];
  const task = {
    id: 'trg-apply', title: 'Apply', description: '', status: 'open', assignee: 'lynox', scope_type: 'context', scope_id: '',
    created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', next_run_at: '2026-01-01T09:00:00.000Z',
    source: 'cron', effect: 'bulk_apply', confirmed_at: '2026-01-01T00:00:00.000Z', bulk_run_id: 'run-1',
  } as unknown as TriggerRecord;
  let due = true;
  const manager = {
    getDueTriggers: () => (due ? (due = false, [task]) : []),
    getExpiredWaitingTriggers: () => [], endWait: () => false, claimLease: () => 'claimed', renewLease: () => true,
    releaseLease: () => { /* none */ }, getTrigger: () => task,
    recordTaskRun: (_id: string, result: string) => { records.push(result); }, setEnabled: () => true,
  } as unknown as TaskManager;
  const engine = {
    getTaskManager: () => manager,
    getRunHistory: () => ({ getTrigger: () => task, updateTrigger: () => { /* none */ } }),
    getUserConfig: () => ({}), workerRunModelOverride: () => ({}), escalateToUser: () => null, getPromptStore: () => null,
    getSecretStore: () => null, getDataStore: () => null, getApiStore: () => null, getToolContext: () => ({ containment: null }),
    getBackupManager: () => null, getHooks: () => [], getContext: () => null,
    getBulkLedger: () => ({ getRunForApply: () => ({ targetSystem: 'data_store' }) }),
    getEngineDb: () => null,
    getMandateEnds: () => null,
    config: {},
  } as unknown as Engine;
  const router = {
    hasChannels: () => true,
    notify: async (n: { title: string; body: string }) => { notes.push(n.body); },
  } as unknown as NotificationRouter;
  const loop = new WorkerLoop(engine, router, 60_000);
  try {
    await loop.tick();
    await vi.waitFor(() => { if (records.length === 0 || notes.length === 0) throw new Error('not yet'); }, { timeout: 5_000, interval: 10 });
  } finally {
    loop.stop();
  }
  return { records, notes };
}

it('records an owner-only halt by the reason the pass carried, though the row holds none; control: without it the text is recorded as it is', async () => {
  const reason = R.targetCollectionChanged;
  const summary = `${BULK_NOTICES.en.halted('apply', reason)}${COUNTS}`;
  outcome.value = { status: 'refused', summary, haltReason: reason };
  const carried = await runOnce();
  expect(carried.records).toEqual([`${bulkHaltForModel(reason, 'history', 'en')!}${COUNTS}`]);
  outcome.value = { status: 'refused', summary };
  const bare = await runOnce();
  expect(bare.records).toEqual([summary]);
});

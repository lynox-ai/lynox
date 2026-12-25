import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunHistory } from './run-history.js';
import { EngineDb } from './engine-db.js';
import { TaskManager, BackupTriggerLockedError } from './task-manager.js';
import { TriggerStore } from './trigger-store.js';
import { BACKUP_PLAN_CRON, BackupPlanManagedError, isBackupPlan, planOfCron } from './backup-schedule.js';
import { OWNER_PRINCIPAL, principalTag } from './request-principal.js';

// The backup plan is the one trigger the Backups page's save writes, stamped with that save; no
// other path writes, confirms, pauses or deletes it, and a backup trigger without the stamp does
// not run. On a real TaskManager over real stores.

const cleanups: Array<() => void> = [];
afterEach(() => { for (const c of cleanups.splice(0)) c(); });

const PROVISIONED = ['LYNOX_MANAGED_INSTANCE_ID', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE'] as const;

function selfHosted(): void {
  const saved = PROVISIONED.map((k) => [k, process.env[k]] as const);
  for (const k of PROVISIONED) delete process.env[k];
  cleanups.push(() => { for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
}

function harness(): { manager: TaskManager; store: TriggerStore; history: RunHistory } {
  selfHosted();
  const dir = mkdtempSync(join(tmpdir(), 'lynox-backup-plan-'));
  const history = new RunHistory(join(dir, 'history.db'));
  const engineDb = new EngineDb(join(dir, 'engine.db'));
  history.setVerbGraph(engineDb);
  cleanups.push(() => { history.close(); engineDb.close(); rmSync(dir, { recursive: true, force: true }); });
  const manager = new TaskManager(history);
  histories.set(manager, history);
  return { manager, store: new TriggerStore(engineDb), history };
}

const histories = new WeakMap<TaskManager, RunHistory>();
const backups = (manager: TaskManager) => histories.get(manager)!.getTriggers({ taskType: 'backup' }).filter((t) => t.effect === 'backup');

/** A backup row no save wrote, as a hand-written row or an old binary could leave it. */
function rawBackupRow(store: TriggerStore, id: string, confirmedAt: string | null, cron = BACKUP_PLAN_CRON.daily): void {
  store.upsert({
    id, title: 'Backup', description: '', source: 'cron', effect: 'backup',
    conditionJson: JSON.stringify({ schedule_cron: cron, watch_config: null }),
    paramsJson: '{}', status: 'open', enabled: true, retryCount: 0, confirmedAt,
    nextRunAt: '2000-01-01T00:00:00.000Z',
  });
}

describe('backup plan values', () => {
  it('takes exactly off, daily and weekly', () => {
    for (const v of ['off', 'daily', 'weekly']) expect(isBackupPlan(v)).toBe(true);
    for (const v of ['', 'hourly', 'Daily', '* * * * *', null, undefined, 1]) expect(isBackupPlan(v)).toBe(false);
  });

  it('reads a plan only from the cron a plan writes', () => {
    expect(planOfCron(BACKUP_PLAN_CRON.daily)).toBe('daily');
    expect(planOfCron(BACKUP_PLAN_CRON.weekly)).toBe('weekly');
    expect(planOfCron('* * * * *')).toBeUndefined();
    expect(planOfCron(undefined)).toBeUndefined();
  });
});

describe('TaskManager.setBackupPlan', () => {
  it('writes one stamped backup trigger for daily, replaces it for weekly, and removes it for off', () => {
    const { manager } = harness();
    const now = new Date('2026-12-25T10:00:00.000Z');

    const daily = manager.setBackupPlan('daily', now);
    expect(daily).toEqual({ plan: 'daily', confirmed: true, nextRunAt: '2026-12-26T03:00:00.000Z' });
    const [one, ...rest] = backups(manager);
    expect(rest).toEqual([]);
    expect(one?.schedule_cron).toBe('0 3 * * *');
    expect(one?.confirmed_at).toBe(now.toISOString());
    expect(one?.confirmed_by).toBe(principalTag(OWNER_PRINCIPAL));
    expect(one?.source).toBe('cron');

    const weekly = manager.setBackupPlan('weekly', now);
    expect(weekly.plan).toBe('weekly');
    expect(weekly.nextRunAt).toBe('2026-12-27T03:00:00.000Z');
    expect(backups(manager).map((t) => t.schedule_cron)).toEqual(['0 3 * * 0']);

    expect(manager.setBackupPlan('off', now)).toEqual({ plan: 'off', confirmed: true, nextRunAt: null });
    expect(backups(manager)).toEqual([]);
  });

  it('is refused on an instance the hosting provider runs, and writes nothing there', () => {
    for (const marker of PROVISIONED) {
      const { manager } = harness();
      process.env[marker] = 'x';
      expect(() => manager.setBackupPlan('daily')).toThrow(BackupPlanManagedError);
      delete process.env[marker];
      expect(backups(manager)).toEqual([]);
    }
  });
});

describe('the backup trigger is written only by the Backups page', () => {
  it('refuses every task path that would edit, confirm, pause, complete or delete it', () => {
    const { manager } = harness();
    manager.setBackupPlan('daily');
    const id = backups(manager)[0]!.id;
    expect(() => manager.update(id, { scheduleCron: '* * * * *' })).toThrow(BackupTriggerLockedError);
    expect(() => manager.confirmTrigger(id)).toThrow(BackupTriggerLockedError);
    expect(() => manager.setEnabled(id, false)).toThrow(BackupTriggerLockedError);
    expect(() => manager.complete(id)).toThrow(BackupTriggerLockedError);
    expect(() => manager.markEditedBy(id, OWNER_PRINCIPAL, true)).toThrow(BackupTriggerLockedError);
    expect(() => manager.deleteSchedule(id)).toThrow(BackupTriggerLockedError);
    const [row] = backups(manager);
    expect(row?.schedule_cron).toBe('0 3 * * *');
    expect(row?.enabled).not.toBe(false);
    expect(row?.confirmed_at).toBeTruthy();
  });
});

describe('a backup trigger runs only with the stamp of a save', () => {
  it('holds an unconfirmed backup trigger back from getDue and shows the plan as off', () => {
    const { manager, store } = harness();
    rawBackupRow(store, 'raw', null);
    expect(store.getDue().map((t) => t.id)).not.toContain('raw');
    expect(manager.getBackupPlan()).toEqual({ plan: 'off', confirmed: false, nextRunAt: null });
  });

  it('control: the same row with a stamp is due', () => {
    const { store } = harness();
    rawBackupRow(store, 'stamped', '2026-01-01T00:00:00.000Z');
    expect(store.getDue().map((t) => t.id)).toContain('stamped');
  });

  it('a saved plan becomes due when its time comes', () => {
    const { manager, store } = harness();
    manager.setBackupPlan('daily', new Date('2026-12-25T10:00:00.000Z'));
    expect(store.getDue(new Date('2026-12-26T02:59:00.000Z').toISOString())).toEqual([]);
    expect(store.getDue(new Date('2026-12-26T03:00:00.000Z').toISOString()).map((t) => t.effect)).toEqual(['backup']);
  });
});

describe('TaskManager.reconcileBackupPlan', () => {
  it('keeps the newest stamped trigger and removes every other backup trigger', () => {
    const { manager, store } = harness();
    rawBackupRow(store, 'unstamped', null);
    rawBackupRow(store, 'old', '2026-01-01T00:00:00.000Z');
    manager.setBackupPlan('weekly');
    rawBackupRow(store, 'foreign-cron', '2026-01-02T00:00:00.000Z', '* * * * *');
    const keep = backups(manager).find((t) => t.schedule_cron === BACKUP_PLAN_CRON.weekly)!.id;
    manager.reconcileBackupPlan();
    expect(backups(manager).map((t) => t.id)).toEqual([keep]);
  });

  it('keeps a lone unstamped trigger, which does not run', () => {
    const { manager, store } = harness();
    rawBackupRow(store, 'unstamped', null);
    manager.reconcileBackupPlan();
    expect(backups(manager).map((t) => t.id)).toEqual(['unstamped']);
    expect(store.getDue().map((t) => t.id)).not.toContain('unstamped');
  });

  it('writes nothing on an instance the hosting provider runs', () => {
    const { manager, store } = harness();
    rawBackupRow(store, 'a', null);
    rawBackupRow(store, 'b', null);
    process.env['LYNOX_MANAGED_INSTANCE_ID'] = 'x';
    manager.reconcileBackupPlan();
    expect(backups(manager).map((t) => t.id).sort()).toEqual(['a', 'b']);
  });
});

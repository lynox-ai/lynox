import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RunHistory } from './run-history.js';
import { EngineDb } from './engine-db.js';
import { TaskManager } from './task-manager.js';
import { taskListTool, taskUpdateTool, reminderDeliveryLine } from '../tools/builtin/task.js';
import type { IAgent } from '../types/index.js';
import { createToolContext } from './tool-context.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from './request-principal.js';
import { triggerForRoute, rowForRoute } from '../server/http-api.js';
import { escalationRecordFor } from './escalation-reader.js';
import { testAuditLog } from '../../tests/helpers/audit-log.js';
import type { DeliveryCase, DeliverySummary } from './notification-router.js';

/**
 * Whether a reminder reached a device of the owner's is the owner's to read: it tells about the
 * owner's devices and their push setup. The run is recorded done either way, so a person the
 * owner let in reads the same, byte for byte, whether the reminder arrived or not, on every way
 * they read a trigger; the owner reads the difference.
 */

const MANDATE: RequestPrincipal = { kind: 'mandate', email: 'ida@example.invalid', mandateId: 'G-1' };

describe('whether a reminder reached the owner, by reader', () => {
  let dir: string;
  let history: RunHistory;
  let engine: EngineDb;
  let tm: TaskManager;
  let clock = 0;

  const agent = (principal: RequestPrincipal): IAgent => {
    const ctx = createToolContext({});
    ctx.taskManager = tm;
    ctx.runHistory = history;
    ctx.auditLog = testAuditLog().log;
    return { name: 't', model: 'm', memory: null, tools: [], onStream: null, activeScopes: undefined, toolContext: ctx, principal } as IAgent;
  };
  /** A one-shot reminder that fired: its run is recorded done, as the worker records it. */
  const seed = (id: string): void => {
    history.insertTrigger({ id, title: `Call back ${id}`, source: 'cron', effect: 'notify', nextRunAt: '2026-01-05T09:00:00.000Z', confirmedAt: '2026-01-01T00:00:00.000Z' });
    tm.recordTaskRun(id, 'reminder fired', 'success');
  };
  /** What the push of its last firing did, recorded as the worker records it. */
  const reached = (id: string, outcome: DeliverySummary, escalationCase?: DeliveryCase): void => {
    const at = new Date(Date.UTC(2026, 0, 5, 9, 0, clock++)).toISOString();
    // A stamp no clock writes, so a write of either stamp while the push is recorded shows, in any second.
    const sentinel = '2000-01-01 00:00:00';
    engine.getDb().prepare('UPDATE triggers SET updated_at = ?, mandate_edited_at = ? WHERE id = ?').run(sentinel, sentinel, id);
    expect(tm.startEscalation(id, at)).toBe(true);
    expect(tm.recordEscalationOutcome(id, outcome, at, { case: escalationCase })).toBe(true);
    // Recording the push leaves the edit stamps alone, so leaving them out of view() hides nothing about it.
    const t = history.getTrigger(id)!;
    expect([t.updated_at, t.mandate_edited_at]).toEqual([sentinel, sentinel]);
  };
  /** Everything a reader reads about the trigger on the trigger routes, the task tools and the status filter. */
  const view = async (id: string, reader: RequestPrincipal): Promise<unknown> => {
    const row = history.getTrigger(id)!;
    // Each read edits the row, which stamps `updated_at` and, for a mandate's edit, `mandate_edited_at`
    // to the second; they say when, not whether, and two reads can fall on either side of a second.
    const unstamped = (shaped: object): string => JSON.stringify({ ...shaped, updated_at: undefined, mandate_edited_at: undefined });
    return {
      route: unstamped(triggerForRoute(row, reader)),
      taskRoute: unstamped(rowForRoute(row, reader)),
      list: await taskListTool.handler({}, agent(reader)),
      // The same edit each time, so only the reminder's arrival differs between two reads.
      update: await taskUpdateTool.handler({ task_id: id, title: `Call back ${id}` }, agent(reader)),
      filtered: (['completed', 'failed', 'open'] as const).map((status) => tm.listTriggers({ status }).map((t) => t.id)),
    };
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-reminder-delivery-readers-'));
    history = new RunHistory(join(dir, 'h.db'));
    engine = new EngineDb(join(dir, 'engine.db'));
    history.setVerbGraph(engine);
    tm = new TaskManager(history);
  });
  afterEach(() => {
    try { engine.close(); } catch { /* already closed */ }
    history.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('a mandate reads the same whether the reminder arrived or not; the owner reads the difference', async () => {
    seed('r');
    // The first edit marks the trigger as the mandate's; from then on the same edit changes nothing.
    await taskUpdateTool.handler({ task_id: 'r', title: 'Call back r' }, agent(MANDATE));
    reached('r', 'delivered');
    const mandateSent = await view('r', MANDATE);
    const ownerSent = await view('r', OWNER_PRINCIPAL);
    for (const [outcome, escalationCase] of [['not_delivered', 'no_subscription'], ['not_delivered', 'send_failed'], ['not_delivered', undefined], ['no_channel', undefined]] as const) {
      reached('r', outcome, escalationCase);
      expect(await view('r', MANDATE), `${outcome} ${String(escalationCase)}`).toEqual(mandateSent);
      // Control: the owner reads that it did not arrive, on the route and in the task tools.
      const owner = await view('r', OWNER_PRINCIPAL) as { route: string; list: string; update: string; filtered: unknown };
      expect(owner.route).not.toBe((ownerSent as { route: string }).route);
      expect(owner.route).toContain(`"last_escalation_outcome":"${outcome}"`);
      // Checks that unstamped() dropped both stamps, which the edit in view() sets to the second.
      expect(owner.route).not.toContain('updated_at');
      expect(owner.route).not.toContain('mandate_edited_at');
      expect(owner.list).toContain('REMINDER NOT DELIVERED');
      expect(owner.update).toContain('REMINDER NOT DELIVERED');
      // The run is done for everyone: the status filter finds it where it found it before.
      expect(owner.filtered).toEqual((ownerSent as { filtered: unknown }).filtered);
    }
    expect((ownerSent as { list: string }).list).not.toContain('REMINDER NOT DELIVERED');
    expect((mandateSent as { filtered: string[][] }).filtered).toEqual([['r'], [], []]);
    // The mandate's own edit stamps the row, and unstamped() drops that stamp from the mandate's view too.
    expect(history.getTrigger('r')!.mandate_edited_at).toEqual(expect.any(String));
    expect((mandateSent as { route: string }).route).not.toContain('mandate_edited_at');
  });

  it('the record of a trigger\'s last wakeup goes to the owner alone', () => {
    const record = { last_escalation_at: '2026-01-05T09:00:00.000Z', last_escalation_outcome: 'not_delivered', last_escalation_case: 'no_subscription' } as const;
    expect(escalationRecordFor(record, OWNER_PRINCIPAL)).toEqual({ ...record, last_escalation_chat: undefined });
    expect([escalationRecordFor(record, MANDATE), escalationRecordFor(record, undefined)]).toEqual([undefined, undefined]);
  });

  it('the owner\'s line says why a reminder reached nobody, and nothing for one that was sent', () => {
    const at = '2026-01-05T09:00:00.000Z';
    const line = (outcome: string, escalationCase?: string): string | undefined =>
      reminderDeliveryLine({ last_escalation_at: at, last_escalation_outcome: outcome, last_escalation_case: escalationCase });
    expect(line('delivered')).toBeUndefined();
    expect(line('not_delivered', 'no_subscription')).toContain('none of the owner\'s devices is set up for push notifications, or their setup expired');
    expect(line('not_delivered', 'send_failed')).toContain('the push service did not accept it');
    expect(line('not_delivered')).toContain('none of the owner\'s devices received it');
    expect(line('no_channel')).toContain('push notifications were not available on this instance');
    expect(line('unconfirmed')).toMatch(/^REMINDER RAISED, SENDING NOT CONFIRMED/);
    expect(reminderDeliveryLine(undefined)).toBeUndefined();
  });
});

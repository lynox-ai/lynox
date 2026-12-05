import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type Anthropic from '@anthropic-ai/sdk';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { EngineDb } from './engine-db.js';
import { DataStore } from './data-store.js';
import { BulkLedger, BULK_HALT_REASONS } from './bulk-ledger.js';
import { normalizeJudgeRule, judgeTemplate } from './bulk-judge-rule.js';
import { WorkerLoop } from './worker-loop.js';
import type { Engine } from './engine.js';
import type { TaskManager } from './task-manager.js';
import type { NotificationRouter } from './notification-router.js';
import type { TriggerRecord, MemoryScopeRef } from '../types/index.js';
import { TEST_STAMP } from '../../tests/helpers/row-stamp.js';

/**
 * PRD bulk-loop §6(a), error channel: a provider that refuses with a target's
 * text in its error — a schema refusal carrying the value, a 400 echoing the body — reaches
 * neither the run result, nor the notification, nor the error tracker. Through the real worker
 * dispatch and `executeBulkJudge`; only the model's client and the tracker are stand-ins.
 */

const captured = vi.hoisted(() => [] as Error[]);
vi.mock('./error-reporting.js', async (orig) => ({
  ...(await orig<typeof import('./error-reporting.js')>()),
  captureError: (err: unknown) => { captured.push(err as Error); },
}));
const model = vi.hoisted(() => ({ create: (async () => { throw new Error('unset'); }) as (...a: unknown[]) => Promise<unknown> }));
vi.mock('./bulk-judge.js', async (orig) => {
  const real = await orig<typeof import('./bulk-judge.js')>();
  return {
    ...real,
    resolveJudgeModel: (_uc: unknown, tier: 'fast') => ({
      tier, modelId: 'claude-haiku-4-5',
      client: { messages: { create: (...a: unknown[]) => model.create(...a) } } as unknown as Anthropic,
    }),
  };
});

const MARK = 'ZXQ-TARGET-CONTENT-7f3a';
const scope: MemoryScopeRef = { type: 'context', id: 'judge-worker' };

let dir: string;
let engineDb: EngineDb;
let ledger: BulkLedger;
let store: DataStore;

beforeEach(() => {
  captured.length = 0;
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-judge-worker-')));
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  ledger = new BulkLedger(engineDb, null);
  store = new DataStore(join(dir, 'datastore.db'));
  store.createCollection({ name: 'products', scope, uniqueKey: ['sku'], columns: [{ name: 'sku', type: 'string' }, { name: 'title', type: 'string' }] });
  store.insertRecords({ collection: 'products', records: [{ sku: 'A', title: `${MARK}-title` }], stamp: TEST_STAMP });
});
afterEach(() => {
  vi.restoreAllMocks();
  engineDb.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function startedRun(targets = 1): string {
  const rule = normalizeJudgeRule({ rule: 'Write a short title.', schema: { title: { type: 'string', maxLength: 40 } } });
  const id = ledger.recordDryRun({
    createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'data_store', scope: 'products', targetCollection: 'products',
    targets: ['A', 'B', 'C'].slice(0, targets).map((sku) => ({ key: sku, before: { absent: false, value: { sku, title: `${MARK}-title` } }, after: judgeTemplate(rule) })),
    judge: rule,
  }).id;
  const out = ledger.resumePreview(id, Date.now(), { judgeRuleHash: ledger.getJudgeRuleForOwner(id)!.hash, costCapUsd: 1 });
  if (!out.ok) throw new Error('not started');
  return id;
}

async function tick(runId: string, hooks: unknown[] = [], language?: string): Promise<{ records: string[]; notes: string[] }> {
  const records: string[] = [];
  const notes: string[] = [];
  const task = {
    id: 'trg-judge', title: 'Judge', description: '', status: 'open', assignee: 'lynox', scope_type: 'context', scope_id: '',
    created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', next_run_at: '2026-01-01T09:00:00.000Z',
    source: 'cron', effect: 'bulk_judge', confirmed_at: '2026-01-01T00:00:00.000Z', bulk_run_id: runId,
  } as unknown as TriggerRecord;
  let due = true;
  const manager = {
    getDueTriggers: () => (due ? (due = false, [task]) : []),
    getExpiredWaitingTriggers: () => [],
    endWait: () => false,
    claimLease: () => 'claimed',
    renewLease: () => true,
    releaseLease: () => { /* none */ },
    getTrigger: () => task,
    recordTaskRun: (_id: string, result: string) => { records.push(result); },
    setEnabled: () => true,
  } as unknown as TaskManager;
  vi.spyOn(WorkerLoop.prototype as unknown as { bulkClientFactory: () => Promise<unknown> }, 'bulkClientFactory')
    .mockImplementation(async () => () => null);
  const engine = {
    getTaskManager: () => manager,
    getRunHistory: () => ({
      getTrigger: () => task, updateTrigger: () => { /* none */ }, recordBulkJudgeCost: () => undefined, settleBulkJudgeCost: () => { /* none */ },
      // The loop holds the trigger's lease, as `claimLease` above answers.
      underTriggerLease: <T>(_id: string, _holder: string, fn: () => T) => ({ held: true as const, value: fn() }),
    }),
    getUserConfig: () => ({}),
    workerRunModelOverride: () => ({}),
    escalateToUser: () => null,
    getPromptStore: () => null,
    getSecretStore: () => null,
    getDataStore: () => store,
    getApiStore: () => null,
    getToolContext: () => ({ containment: null }),
    getBackupManager: () => null,
    getBulkLedger: () => ledger,
    getHooks: () => hooks,
    getContext: () => null,
    client: {},
    getEngineDb: () => null,
    getMandateEnds: () => null,
    config: { language },
  } as unknown as Engine;
  const router = {
    hasChannels: () => true,
    notify: async (n: { title: string; body: string }) => { notes.push(`${n.title}\n${n.body}`); },
  } as unknown as NotificationRouter;
  const loop = new WorkerLoop(engine, router, 60_000);
  try {
    await loop.tick();
    // The tick starts the run and returns; the run records itself when it ends.
    await vi.waitFor(() => { if (records.length === 0) throw new Error('not yet'); }, { timeout: 5_000, interval: 10 });
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    loop.stop();
  }
  return { records, notes };
}

describe('bulk_judge through the worker: the language of its outcome (966)', () => {
  it('records and pushes a judged run in German on an instance set to German', async () => {
    model.create = async () => ({
      id: 'm', type: 'message', role: 'assistant', model: 'claude-haiku-4-5', stop_reason: 'tool_use', stop_sequence: null,
      content: [{ type: 'tool_use', id: 't', name: 'extract', input: { title: 'Kurzer Titel' } }],
      usage: { input_tokens: 100, output_tokens: 20 },
    });
    const { records, notes } = await tick(startedRun(), [], 'de');
    // The stub's verdict does not meet the run's schema, so the target counts as invalid; the
    // sentence around the counts is what this test is about.
    expect(records).toEqual(['Beurteilung fertig. Der Massenlauf wartet auf deine Prüfung. Beurteilt 0, ungültig 1, ohne Urteil 0 von 1 Zielen.']);
    // The push titles the stage and its end, not the trigger's title (a run on the data store has no host).
    expect(notes).toEqual([`\u2713 Beurteilung fertig\n${records[0]!}`]);
  });
});

describe('bulk_judge through the worker: a run that is no longer its own', () => {
  it('a run replaced while it was judged: stopped, in the sentence of its replacement, not a failure (U-324)', async () => {
    const id = startedRun(2);
    model.create = async () => {
      // A later judged run takes its place while the model answers its first target.
      engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'aborted', halt_reason = ? WHERE id = ?`).run(BULK_HALT_REASONS.superseded, id);
      return {
        id: 'm', type: 'message', role: 'assistant', model: 'claude-haiku-4-5', stop_reason: 'tool_use', stop_sequence: null,
        content: [{ type: 'tool_use', id: 't', name: 'extract', input: { title: 'Kurzer Titel' } }],
        usage: { input_tokens: 100, output_tokens: 20 },
      };
    };
    const { records, notes } = await tick(id, [], 'de');
    const de = 'An seiner Stelle wurde ein anderer Lauf mit Beurteilung gestartet. Dieser hat nichts geschrieben.';
    expect(records).toEqual([de]);
    expect(notes).toEqual([`\u23F9 Beurteilung gestoppt\n${de}`]);
  });
});

describe('bulk_judge through the worker: a halt that did not take', () => {
  it('a run the owner discarded while its model failed: told as discarded, not as its own halt', async () => {
    const id = startedRun();
    model.create = async () => {
      ledger.discardRun(id);
      throw Object.assign(new Error('400 invalid_request'), { status: 400 });
    };
    const { records, notes } = await tick(id, [], 'de');
    const de = 'Du hast diesen Lauf verworfen. lynox hat nichts geschrieben.';
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.discarded);
    expect(records).toEqual([de]);
    expect(notes).toEqual([`\u23F9 Beurteilung verworfen\n${de}`]);
  });
});

describe('bulk_judge through the worker: an engine without a store', () => {
  it('holds back a target that carries an env secret, so the judge model never reads it', async () => {
    const sent: string[] = [];
    model.create = async (...a: unknown[]) => {
      sent.push(JSON.stringify(a));
      return {
        id: 'm', type: 'message', role: 'assistant', model: 'claude-haiku-4-5', stop_reason: 'tool_use', stop_sequence: null,
        content: [{ type: 'tool_use', id: 't', name: 'extract', input: { title: 'Short' } }],
        usage: { input_tokens: 100, output_tokens: 20 },
      };
    };
    const saved = process.env['LYNOX_VAULT_KEY'];
    // The target's text holds MARK; as the engine's own env secret it must not reach the judge.
    process.env['LYNOX_VAULT_KEY'] = MARK;
    try {
      const id = startedRun();
      await tick(id);
      expect(sent.join('\n')).not.toContain(MARK);
      expect(ledger.getStatus(id)!.invalidReasons).not.toEqual({});
    } finally {
      if (saved === undefined) delete process.env['LYNOX_VAULT_KEY']; else process.env['LYNOX_VAULT_KEY'] = saved;
    }
  });
});

describe('bulk_judge through the worker: what leaves as an error', () => {
  it('a schema refusal carrying the target\'s text: the target is invalid, and the text is nowhere', async () => {
    model.create = async () => ({
      id: 'm', type: 'message', role: 'assistant', model: 'claude-haiku-4-5', stop_reason: 'tool_use', stop_sequence: null,
      content: [{ type: 'tool_use', id: 't', name: 'extract', input: { title: `${MARK} ${'x'.repeat(60)}` } }],
      usage: { input_tokens: 100, output_tokens: 20 },
    });
    const id = startedRun();
    const { records, notes } = await tick(id);
    expect(ledger.getStatus(id)!.invalidReasons).toEqual({ verdict_invalid: 1 });
    expect(records.length).toBeGreaterThan(0);
    // Positive control: the mark is in the ledger, decrypted — the run really read it.
    expect(JSON.stringify(ledger.getPreview(id))).toContain(MARK);
    for (const text of [...records, ...notes, ...captured.map((e) => `${e.name} ${e.message} ${String(e.stack)}`)]) {
      expect(text).not.toContain(MARK);
    }
  });

  it('a 400 echoing the request: the run halts, the target keeps no verdict, the tracker gets only class and status', async () => {
    model.create = async () => { throw Object.assign(new Error(`400 invalid_request: echoed ${MARK}`), { status: 400 }); };
    const id = startedRun();
    const { records, notes } = await tick(id);
    const s = ledger.getStatus(id)!;
    expect([s.haltReason, s.changes.invalid, s.judge!.unjudged]).toEqual([BULK_HALT_REASONS.unavailable, 0, 1]);
    await vi.waitFor(() => { if (captured.length === 0) throw new Error('not yet'); }, { timeout: 2_000, interval: 10 });
    expect(captured.map((e) => e.message)).toEqual(['bulk_judge call failed: Error (HTTP 400)']);
    for (const text of [...records, ...notes, ...captured.map((e) => `${e.message} ${String(e.stack)}`)]) {
      expect(text).not.toContain(MARK);
    }
  });

  it('a ledger that throws inside the judge: the run halts, and only the class is reported', async () => {
    model.create = async () => ({});
    const id = startedRun();
    vi.spyOn(ledger, 'claimJudge').mockImplementation(() => { throw new Error(`SQLITE_CORRUPT near ${MARK}`); });
    const { records, notes } = await tick(id);
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.unavailable);
    await vi.waitFor(() => { if (captured.length === 0) throw new Error('not yet'); }, { timeout: 2_000, interval: 10 });
    expect(captured.map((e) => e.message)).toEqual(['bulk_judge call failed: Error']);
    for (const text of [...records, ...notes]) expect(text).not.toContain(MARK);
  });

  it('a throw before the judge begins: the run halts the same way, and only the class is reported', async () => {
    model.create = async () => ({});
    const id = startedRun();
    vi.spyOn(ledger, 'getRunForPreview').mockImplementation(() => { throw new Error(`SQLITE_CORRUPT near ${MARK}`); });
    const { records, notes } = await tick(id);
    // The handler's own sentence: the throw reached its catch, not the loop's.
    expect(records).toEqual(['AI model or target system not reachable, or an error in lynox.']);
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.unavailable);
    await vi.waitFor(() => { if (captured.length === 0) throw new Error('not yet'); }, { timeout: 2_000, interval: 10 });
    expect(captured.map((e) => e.message)).toEqual(['bulk_judge call failed: Error']);
    for (const text of [...records, ...notes]) expect(text).not.toContain(MARK);
  });

  it('a throw before the judge begins, told to a German owner: the halt in German, the stored reason as it is (ux Rest-P E13)', async () => {
    model.create = async () => ({});
    const id = startedRun();
    vi.spyOn(ledger, 'getRunForPreview').mockImplementation(() => { throw new Error(`SQLITE_CORRUPT near ${MARK}`); });
    const { records, notes } = await tick(id, [], 'de');
    const de = 'KI-Modell oder Zielsystem nicht erreichbar, oder Fehler in lynox.';
    // The history keeps the fact; the owner's push keeps the way on, every mandate's says the owner
    // continues the run (U-383).
    expect(records).toEqual([de]);
    expect(notes.map((n) => n.slice(n.indexOf('\n') + 1))).toEqual([
      `${de} Der Lauf lässt sich fortsetzen; hält er gleich wieder an, später erneut versuchen.`,
      `${de} Der Inhaber kann den Lauf fortsetzen; hält der Lauf gleich wieder an, kann der Inhaber es später erneut versuchen.`,
    ]);
    // Its run is held halted: the title says so, the mark that it was a failure (U-324), on both.
    expect(notes.map((n) => n.slice(0, n.indexOf('\n')).split(' · ')[0])).toEqual(['\u2717 Beurteilung angehalten', '\u2717 Beurteilung angehalten']);
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.unavailable);
  });

  it('a halt that throws in the catch still lets the class reach the tracker', async () => {
    model.create = async () => ({});
    const id = startedRun();
    vi.spyOn(ledger, 'getRunForPreview').mockImplementation(() => { throw new Error(`SQLITE_CORRUPT near ${MARK}`); });
    vi.spyOn(ledger, 'haltPreview').mockImplementation(() => { throw new Error('SQLITE_BUSY'); });
    await tick(id);
    await vi.waitFor(() => { if (captured.length === 0) throw new Error('not yet'); }, { timeout: 2_000, interval: 10 });
    expect(captured.map((e) => e.message)).toContain('bulk_judge call failed: Error');
  });

  // The halt in the catch is one UPDATE and can throw itself: the owner still hears the handler's
  // fixed sentence, recorded and pushed, never the raw error the dispatch would report.
  it('a halt that throws in the catch still records and pushes the handler\'s fixed sentence', async () => {
    model.create = async () => ({});
    const id = startedRun();
    vi.spyOn(ledger, 'getRunForPreview').mockImplementation(() => { throw new Error(`SQLITE_CORRUPT near ${MARK}`); });
    vi.spyOn(ledger, 'haltPreview').mockImplementation(() => { throw new Error('SQLITE_BUSY'); });
    const { records, notes } = await tick(id);
    expect(records).toEqual(['Bulk judge stopped.']);
    await vi.waitFor(() => { if (notes.length === 0) throw new Error('not yet'); }, { timeout: 2_000, interval: 10 });
    expect(notes.map((n) => n.slice(n.indexOf('\n') + 1))).toEqual(['Bulk judge stopped.']);
    for (const text of [...records, ...notes]) expect(text).not.toContain('SQLITE_BUSY');
  });
});

describe('bulk_judge through the worker: run group', () => {
  it('an execution reports its spend in a group of its own, not in the bulk run\'s id', async () => {
    // A bulk run can be re-armed and started again over days; each execution is one run
    // group, so the cap per group never spans executions.
    model.create = async () => ({
      id: 'm', type: 'message', role: 'assistant', model: 'claude-haiku-4-5', stop_reason: 'tool_use', stop_sequence: null,
      content: [{ type: 'tool_use', id: 't', name: 'extract', input: { title: 'Short title' } }],
      usage: { input_tokens: 100, output_tokens: 20 },
    });
    const onAfterRun = vi.fn();
    const id = startedRun();
    await tick(id, [{ onAfterRun, onBeforeRun: vi.fn() }]);
    expect(onAfterRun, 'positive control: the judge reported spend').toHaveBeenCalled();
    const groups = onAfterRun.mock.calls.map((c) => (c[2] as { runGroupId?: string }).runGroupId);
    // The format the control plane accepts for a group; any other form is dropped there and
    // every report becomes its own group.
    expect(groups.every((g) => typeof g === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(g))).toBe(true);
    expect(new Set(groups).size).toBe(1);
    expect(groups[0]).not.toBe(id);
  });
});

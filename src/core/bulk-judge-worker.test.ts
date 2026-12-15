import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, realpathSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type Anthropic from '@anthropic-ai/sdk';
import { APIUserAbortError } from '@anthropic-ai/sdk';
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
import type { BetaMessageParam } from '@anthropic-ai/sdk/resources/beta/messages/messages.js';
import { TEST_STAMP } from '../../tests/helpers/row-stamp.js';
import { bulkPlanAnswer, bulkStatusTool } from '../tools/builtin/bulk.js';
import { recallToolResultTool } from '../tools/builtin/recall-tool-result.js';
import { ToolResultBlobStore } from './tool-result-blob-store.js';
import { setTenantWorkspace, clearTenantWorkspace } from './workspace.js';
import type { IAgent } from '../types/index.js';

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
  store.createCollection({ name: 'products', scope, uniqueKey: ['sku'], columns: [{ name: 'sku', type: 'string' }, { name: 'title', type: 'string' }] }, { kind: 'owner' });
  store.insertRecords({ collection: 'products', records: [{ sku: 'A', title: `${MARK}-title` }], stamp: TEST_STAMP }, { kind: 'owner' });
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

// The loop the current tick runs, so a model stub can stop its task as the owner would.
let liveLoop: WorkerLoop | undefined;

/** The pushes {@link tick} saw addressed to `audience`, in their order. */
const notesTo = (r: { notes: string[]; audiences: Array<string | undefined> }, audience: string): string[] => r.notes.filter((_, i) => r.audiences[i] === audience);

async function tick(runId: string, hooks: unknown[] = [], language?: string, waitMs = 5_000, opts: { switchedOff?: boolean; byOperator?: boolean } = {}): Promise<{ records: string[]; notes: string[]; audiences: Array<string | undefined>; reArms: number }> {
  const records: string[] = [];
  const notes: string[] = [];
  // Whom each push was addressed to, in the order of `notes`.
  const audiences: Array<string | undefined> = [];
  let reArms = 0;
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
      getTrigger: () => task, updateTrigger: () => { reArms++; }, recordBulkJudgeCost: () => undefined, settleBulkJudgeCost: () => { /* none */ },
      // The loop holds the trigger's lease, as `claimLease` above answers.
      underTriggerLease: <T>(_id: string, _holder: string, fn: () => T) => ({ held: true as const, value: fn() }),
      // No chat wrote a bulk run's trigger (`planChatUnreadable`).
      getContentChats: (): string[] => [],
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
    // Switched off: the engine holds no live ledger, only the one the switch set aside.
    getBulkLedger: () => (opts.switchedOff === true ? null : ledger),
    getBulkLedgerSwitchedOff: () => (opts.switchedOff === true ? ledger : null),
    // Who turned bulk runs off, where the test says: a stand-in without it reads as the owner.
    ...(opts.byOperator === undefined ? {} : { bulkOffByOperator: () => opts.byOperator }),
    getHooks: () => hooks,
    getContext: () => null,
    client: {},
    getEngineDb: () => null,
    getMandateEnds: () => null,
    config: { language },
  } as unknown as Engine;
  const router = {
    hasChannels: () => true,
    notify: async (n: { title: string; body: string; audience?: string }) => { notes.push(`${n.title}\n${n.body}`); audiences.push(n.audience); },
  } as unknown as NotificationRouter;
  const loop = new WorkerLoop(engine, router, 60_000);
  liveLoop = loop;
  try {
    await loop.tick();
    // The tick starts the run and returns; the run records itself when it ends.
    await vi.waitFor(() => { if (records.length === 0) throw new Error('not yet'); }, { timeout: waitMs, interval: 10 });
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    loop.stop();
  }
  return { records, notes, audiences, reArms };
}

describe('bulk_judge through the worker: the language of its outcome (966)', () => {
  it('records and pushes a judged run in German on an instance set to German', async () => {
    model.create = async () => ({
      id: 'm', type: 'message', role: 'assistant', model: 'claude-haiku-4-5', stop_reason: 'tool_use', stop_sequence: null,
      content: [{ type: 'tool_use', id: 't', name: 'extract', input: { title: 'Kurzer Titel' } }],
      usage: { input_tokens: 100, output_tokens: 20 },
    });
    const r = await tick(startedRun(), [], 'de');
    const { records } = r;
    const notes = notesTo(r, 'owner');
    // Every grant reads only that the run finished, under the same title.
    expect(notesTo(r, 'all_mandates')).toEqual(['\u2713 Beurteilung fertig\nDer Lauf ist fertig. Das Ergebnis bekommt nur der Inhaber dieser Instanz.']);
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
    const r = await tick(id, [], 'de');
    const { records } = r;
    const notes = notesTo(r, 'owner');
    const de = 'An seiner Stelle wurde ein anderer Lauf mit Beurteilung gestartet. Dieser hat nichts geschrieben.';
    expect(records).toEqual([de]);
    expect(notes).toEqual([`\u23F9 Beurteilung gestoppt\n${de}`]);
  });
});

describe('bulk_judge through the worker: the owner\'s stop while a target is judged', () => {
  it('halts the run as stopped by the owner, in the fixed sentence, and leaves every target unjudged with no claim held', async () => {
    const id = startedRun(2);
    // Loaded first, so a report this run made could not arrive after the check below.
    await import('./error-reporting.js');
    let calls = 0;
    model.create = async () => {
      calls++;
      // The owner stops the run while the model answers its first target; the call then ends
      // without an answer, as an aborted request does.
      expect(liveLoop!.stopTask('trg-judge')).toEqual({ kind: 'requested', via: 'signal' });
      throw new APIUserAbortError();
    };
    const { records } = await tick(id);
    expect(calls).toBe(1);
    expect(records).toEqual(['Bulk judge stopped on your instruction.']);
    const s = ledger.getStatus(id)!;
    expect([s.haltReason, s.judge!.unjudged, s.changes.invalid]).toEqual([BULK_HALT_REASONS.stoppedByOwner, 2, 0]);
    // The claim on the target in flight was given back, not left to expire.
    const held = engineDb.getDb().prepare('SELECT COUNT(*) AS n FROM bulk_targets WHERE run_id = ? AND judge_claim_token IS NOT NULL').get(id) as { n: number };
    expect(held.n).toBe(0);
    // Nothing of the abort reached the tracker as a failure, given time to arrive.
    await new Promise((r) => setTimeout(r, 200));
    expect(captured).toEqual([]);
  });
});

describe('bulk_judge through the worker: bulk runs switched off while a judge waits between ticks', () => {
  it('its next tick halts the judge as stopped by the owner, judges no target and re-arms nothing', async () => {
    const id = startedRun(2);
    let calls = 0;
    model.create = async () => { calls++; throw new Error('the model must not be called'); };
    const { records, reArms } = await tick(id, [], undefined, 5_000, { switchedOff: true });
    expect(calls, 'no target judged').toBe(0);
    expect(records).toEqual(['Bulk judge stopped on your instruction.']);
    expect(reArms, 'nothing re-armed').toBe(0);
    const s = ledger.getStatus(id)!;
    expect([s.haltReason, s.judge!.unjudged]).toEqual([BULK_HALT_REASONS.stoppedByOwner, 2]);
  });

  it('a judge whose every target another loop judged already: halted as stopped by the owner, not closed as judged', async () => {
    const id = startedRun(2);
    for (const seq of ledger.listUnjudged(id)) {
      expect(ledger.claimJudge(id, seq, 'other-loop', Date.now(), 60_000)).toBe(true);
      expect(ledger.recordJudgement(id, seq, 'other-loop', { after: { title: 'Short' } })).toBe(true);
    }
    expect(ledger.listUnjudged(id)).toEqual([]);
    let calls = 0;
    model.create = async () => { calls++; throw new Error('the model must not be called'); };
    const { records, notes, reArms } = await tick(id, [], undefined, 5_000, { switchedOff: true });
    expect(calls, 'no target judged').toBe(0);
    expect(records).toEqual(['Bulk judge stopped on your instruction.']);
    expect(notes, 'no success told to the owner').toEqual([]);
    expect(reArms, 'nothing re-armed').toBe(0);
    expect(ledger.getStatus(id)).toMatchObject({ phase: 'planned', haltReason: BULK_HALT_REASONS.stoppedByOwner });
  });
});

describe('bulk_judge through the worker: bulk runs turned off by the lynox team while a judge waits', () => {
  it('halts the judge with the team\'s reason, records it, and tells only the owner, in English', async () => {
    const id = startedRun(2);
    let calls = 0;
    model.create = async () => { calls++; throw new Error('the model must not be called'); };
    const { records, notes, audiences, reArms } = await tick(id, [], undefined, 5_000, { switchedOff: true, byOperator: true });
    expect(calls, 'no target judged').toBe(0);
    expect(records).toEqual(['Bulk judge stopped: bulk runs turned off by the lynox team.']);
    expect(notes).toEqual(['⏹ Judging stopped\nBulk runs turned off by the lynox team. If they should work here again, write to support@lynox.ai.']);
    expect(audiences, 'the owner alone, no mandate').toEqual(['owner']);
    expect(reArms, 'nothing re-armed').toBe(0);
    expect(ledger.getStatus(id)).toMatchObject({ phase: 'planned', haltReason: BULK_HALT_REASONS.bulkRunsOff });
  });

  it('tells the owner in German on a German instance', async () => {
    const id = startedRun(2);
    model.create = async () => { throw new Error('the model must not be called'); };
    const { notes, audiences } = await tick(id, [], 'de', 5_000, { switchedOff: true, byOperator: true });
    expect(notes).toEqual(['⏹ Beurteilung gestoppt\nMassenläufe vom lynox-Team ausgeschaltet. Sollen sie hier wieder laufen, schreib an support@lynox.ai.']);
    expect(audiences).toEqual(['owner']);
  });

  it('the owner\'s own off stays the owner\'s stop, without a push', async () => {
    const id = startedRun(2);
    model.create = async () => { throw new Error('the model must not be called'); };
    const { records, notes } = await tick(id, [], undefined, 5_000, { switchedOff: true, byOperator: false });
    expect(records).toEqual(['Bulk judge stopped on your instruction.']);
    expect(notes).toEqual([]);
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.stoppedByOwner);
  });
});

describe('bulk_judge through the worker: a halt that did not take', () => {
  it('a run the owner discarded while its model failed: told as discarded, not as its own halt', async () => {
    const id = startedRun();
    model.create = async () => {
      ledger.discardRun(id);
      throw Object.assign(new Error('400 invalid_request'), { status: 400 });
    };
    const r = await tick(id, [], 'de');
    const { records } = r;
    const notes = notesTo(r, 'owner');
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
    // The notification was sent: without one, the loop below would pass on an empty channel.
    await vi.waitFor(() => { if (notes.length === 0) throw new Error('not yet'); }, { timeout: 2_000, interval: 10 });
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
    // The run result and the notification were both written: the loop below reads real text.
    await vi.waitFor(() => { if (notes.length === 0) throw new Error('not yet'); }, { timeout: 2_000, interval: 10 });
    expect(records.length).toBeGreaterThan(0);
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
    const r = await tick(id);
    const { records } = r;
    const notes = notesTo(r, 'owner');
    expect(records).toEqual(['Bulk judge stopped.']);
    await vi.waitFor(() => { if (notes.length === 0) throw new Error('not yet'); }, { timeout: 2_000, interval: 10 });
    expect(notes.map((n) => n.slice(n.indexOf('\n') + 1))).toEqual(['Bulk judge stopped.']);
    for (const text of [...records, ...notes]) expect(text).not.toContain('SQLITE_BUSY');
  });
});

describe('bulk_judge through the worker: a judged run over 210 targets, each with a text of its own', () => {
  // No target's text reaches the session — not the answer of bulk_plan, not
  // bulk_status, not what recall_tool_result gives back after a compaction — nor the
  // notification, the run result or the tracker. Each target holds a mark of its own; one answer
  // breaks the rule with its target's mark in it, and the last call is refused with a 400 that
  // echoes its target's mark.
  const COUNT = 210;
  const markOf = (i: number): string => `${MARK}-${String(i).padStart(3, '0')}x`;
  const REFUSED = 7;
  const ECHOED = COUNT - 1;

  it('keeps every mark out of every channel, and holds them all in the decrypted preview', async () => {
    const ws = join(dir, 'workspace');
    mkdirSync(ws);
    setTenantWorkspace(ws);
    try {
      const skus = Array.from({ length: COUNT }, (_, i) => `S${String(i).padStart(3, '0')}`);
      store.insertRecords({ collection: 'products', records: skus.map((sku, i) => ({ sku, title: `${markOf(i)} old title` })), stamp: TEST_STAMP }, { kind: 'owner' });
      writeFileSync(join(ws, 'skus.csv'), ['target', ...skus].join('\n'));
      const agent = { toolContext: { bulkLedger: ledger, dataStore: store }, currentThreadId: 'thread-1', principal: OWNER_PRINCIPAL } as unknown as IAgent;
      const planned = await bulkPlanAnswer({
        target_system: 'data_store', target_collection: 'products', source_file: 'skus.csv',
        judge: { rule: 'Write a short title.', schema: { title: { type: 'string', maxLength: 40 } } },
      }, agent);
      const id = /Bulk run ([0-9a-f-]{36})/.exec(planned)![1]!;
      expect(ledger.resumePreview(id, Date.now(), { judgeRuleHash: ledger.getJudgeRuleForOwner(id)!.hash, costCapUsd: 5 }).ok).toBe(true);

      const asked: number[] = [];
      model.create = async (...a: unknown[]) => {
        const i = Number(new RegExp(`${MARK}-(\\d{3})x`).exec(JSON.stringify(a))?.[1]);
        asked.push(i);
        if (i === ECHOED) throw Object.assign(new Error(`400 invalid_request: echoed ${markOf(i)}`), { status: 400 });
        const after = { title: i === REFUSED ? `${markOf(i)} ${'x'.repeat(60)}` : 'Short title' };
        return {
          id: 'm', type: 'message', role: 'assistant', model: 'claude-haiku-4-5', stop_reason: 'tool_use', stop_sequence: null,
          content: [{ type: 'tool_use', id: 't', name: 'extract', input: { keep: false, after } }],
          usage: { input_tokens: 100, output_tokens: 20 },
        };
      };
      // The handler reaches the tracker through a dynamic import. Loaded here first, so two reports
      // in flight both find the stand-in, whichever test of this file runs alone.
      await import('./error-reporting.js');
      // What the engine writes to its own log while the run goes: an aborted call's line among it.
      const logged: string[] = [];
      const write = process.stderr.write.bind(process.stderr);
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown, ...rest: unknown[]) => {
        logged.push(String(chunk));
        return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
      });
      const { records, notes } = await tick(id, [], undefined, 60_000);
      // The tracker hears the refused verdict and the 400.
      await vi.waitFor(() => { if (notes.length === 0 || captured.length < 2) throw new Error(`not yet: ${String(notes.length)} notes, tracker ${JSON.stringify(captured.map((e) => e.message))}`); }, { timeout: 10_000, interval: 20 });
      expect(captured.map((e) => e.message)).toEqual(['bulk_judge verdict failed: SchemaValueError at after.title (maxLength 40)', 'bulk_judge call failed: Error (HTTP 400)']);

      // The run read every target once, in plan order, and halted on the 400 at the last.
      expect(asked).toEqual(Array.from({ length: COUNT }, (_, i) => i));
      const s = ledger.getStatus(id)!;
      expect([s.haltReason, s.changes.invalid, s.judge!.unjudged]).toEqual([BULK_HALT_REASONS.unavailable, 1, 1]);
      expect(s.invalidReasons).toEqual({ verdict_invalid: 1 });
      // Positive control: every mark is in the ledger, decrypted — the run really held them.
      const preview = JSON.stringify(ledger.getPreview(id, { limit: COUNT }));
      for (let i = 0; i < COUNT; i++) expect(preview).toContain(markOf(i));

      const status = await bulkStatusTool.handler({ run_id: id }, agent);
      const listed = await bulkStatusTool.handler({}, agent);
      expect(status).toContain(id);
      expect(listed).toContain(id);
      // What the session holds after a compaction: each bulk answer parked and recalled.
      const blobs = new ToolResultBlobStore();
      const session: BetaMessageParam[] = [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-plan', name: 'bulk_plan', input: {} }, { type: 'tool_use', id: 'tu-status', name: 'bulk_status', input: { run_id: id } }, { type: 'tool_use', id: 'tu-list', name: 'bulk_status', input: {} }] },
        { role: 'user', content: [
          { type: 'tool_result', tool_use_id: 'tu-plan', content: planned },
          { type: 'tool_result', tool_use_id: 'tu-status', content: status },
          { type: 'tool_result', tool_use_id: 'tu-list', content: listed },
        ] },
      ];
      const handles = blobs.evictFrom(session, 0);
      expect(handles).toHaveLength(3);
      const recalled: string[] = [];
      for (const h of handles) recalled.push(await recallToolResultTool.handler({ id: h.id }, { toolResultBlobStore: blobs } as unknown as IAgent));
      // Positive control: the recall gives back what was parked.
      expect(recalled.join('\n')).toContain(id);

      const channels: Record<string, string[]> = {
        bulk_plan: [planned],
        bulk_status: [status, listed],
        recall_tool_result: recalled,
        notification: notes,
        run_result: records,
        tracker: captured.map((e) => `${e.name} ${e.message} ${String(e.stack)}`),
        stderr: logged,
      };
      for (const [channel, texts] of Object.entries(channels)) expect(texts.length, `${channel} carried nothing`).toBeGreaterThan(0);
      // Every channel that carries a target's text, named at once.
      expect(Object.keys(channels).filter((c) => channels[c]!.join('\n').includes(MARK))).toEqual([]);
    } finally {
      clearTenantWorkspace();
    }
  }, 120_000);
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

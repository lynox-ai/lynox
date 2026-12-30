import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EngineDb } from './engine-db.js';
import { RunHistory } from './run-history.js';
import { AuditLog, newCorrelationId, requestPathTarget } from './audit-log.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from './request-principal.js';
import { BULK_HALT_REASONS } from './bulk-ledger.js';
import { buildTrail, bulkReadKeys, nameReads, readSegmentAsSent, readTrailPage, TRAIL_NAME_MAX, TRAIL_PAGE_MAX_ROWS, targetPairs, trailSourceDeps, trailSources, type TrailRow, type TrailSources, type TrailPlanRun, type TrailBulkRun, type TrailStep, type TrailEvent, type TrailNames } from './audit-trail-view.js';

const EVA = { email: 'eva@kanzlei.example', display: 'Eva Muster', mandateId: 'TEST-GRANT-EVA' };

let nextId = 1;
function row(over: Partial<TrailRow> & Pick<TrailRow, 'action' | 'phase' | 'correlation_id'>): TrailRow {
  const id = nextId++;
  return {
    id, ts: `2026-10-26T10:${String(id).padStart(2, '0')}:00.000Z`, actor_kind: 'mandate',
    actor_email: EVA.email, actor_display: EVA.display, mandate_id: EVA.mandateId,
    target: null, run_id: null, plan_run: null, ...over,
  };
}

const quiet: TrailSources = {
  runStatus: () => undefined,
  questionOfRun: () => false,
  questionInSession: () => false,
  planRunRunning: () => false,
  bulkRunAfterWindow: () => 'interrupted',
  bulkRunTakenBack: () => false,
  approvalOf: () => undefined,
  knowledgeStatus: () => undefined,
};

describe('a bulk run: one entry over its windows', () => {
  const window = (runId: string, end: string | null): TrailRow[] => {
    const c = newCorrelationId();
    const start = row({ action: 'bulk:apply', phase: 'attempt', correlation_id: c, run_id: runId, target: 'host=shop.example.com approved_by=owner' });
    return end === null ? [start] : [start, row({ action: 'bulk:apply', phase: end.startsWith('outcome=done') ? 'done' : 'failed', correlation_id: c, run_id: runId, target: `host=shop.example.com approved_by=owner ${end}` })];
  };

  it('sums the targets of every window into one entry', () => {
    const rows = [...window('b1', 'outcome=pending written=3 failed=0'), ...window('b1', 'outcome=done written=2 failed=1')];
    const [entry] = buildTrail(rows, quiet) as TrailBulkRun[];
    expect(buildTrail(rows, quiet)).toHaveLength(1);
    expect(entry).toMatchObject({ kind: 'bulk', runId: 'b1', windows: 2, status: 'done', host: 'shop.example.com', targets: { written: 5, failed: 1, atLeast: false } });
  });

  it('names the store of a run inside the instance, and no host (660b)', () => {
    const inside = (runId: string, where: string): TrailRow[] => {
      const c = newCorrelationId();
      return [
        row({ action: 'bulk:apply', phase: 'attempt', correlation_id: c, run_id: runId, target: `${where} approved_by=owner` }),
        row({ action: 'bulk:apply', phase: 'done', correlation_id: c, run_id: runId, target: `${where} approved_by=owner outcome=done written=2 failed=0` }),
      ];
    };
    const of = (rows: TrailRow[]) => buildTrail(rows, quiet)[0] as TrailBulkRun;
    expect(of(inside('b1', 'store=files'))).toMatchObject({ host: null, store: 'files', targets: { written: 2, failed: 0, atLeast: false } });
    expect(of(inside('b2', 'store=data_store'))).toMatchObject({ host: null, store: 'data_store' });
    expect(of(inside('b3', 'store=other')).store, 'a store the view does not know is not named').toBeNull();
    expect(of(window('b4', 'outcome=done written=1 failed=0'))).toMatchObject({ host: 'shop.example.com', store: null });
  });

  it('counts a window whose numbers are unknown as "or more", never as zero', () => {
    const rows = [...window('b1', 'outcome=pending written=3 failed=0'), ...window('b1', 'outcome=done written=unread failed=unread')];
    expect((buildTrail(rows, quiet)[0] as TrailBulkRun).targets).toEqual({ written: 3, failed: 0, atLeast: true });
    // An end row that does not name its counts at all is unknown too, not zero.
    const silent = [...window('b2', 'outcome=pending written=3 failed=0'), ...window('b2', 'outcome=done')];
    expect((buildTrail(silent, quiet)[0] as TrailBulkRun).targets).toEqual({ written: 3, failed: 0, atLeast: true });
  });

  it('shows a window without its end row as interrupted, never as done', () => {
    const rows = [...window('b1', 'outcome=pending written=3 failed=0'), ...window('b1', null)];
    const entry = buildTrail(rows, quiet)[0] as TrailBulkRun;
    expect(entry.status).toBe('interrupted');
    expect(entry.targets.atLeast).toBe(true);
  });

  it('reads a run after a pending window, or one still writing, as the ledger has it: running, ended, halted or interrupted', () => {
    const at: TrailSources = { ...quiet, bulkRunAfterWindow: (id) => (id === 'b1' ? 'running' : id === 'b2' ? 'ended' : 'halted') };
    expect((buildTrail(window('b1', 'outcome=pending written=1 failed=0'), at)[0] as TrailBulkRun).status).toBe('running');
    expect((buildTrail(window('b1', null), at)[0] as TrailBulkRun).status).toBe('running');
    expect((buildTrail(window('b2', 'outcome=pending written=1 failed=0'), at)[0] as TrailBulkRun).status).toBe('ended');
    expect((buildTrail(window('b3', null), at)[0] as TrailBulkRun).status).toBe('halted');
    expect((buildTrail(window('b1', 'outcome=pending written=1 failed=0'), quiet)[0] as TrailBulkRun).status).toBe('interrupted');
    // A window with its own end is read from that end, whatever the ledger says now.
    expect((buildTrail(window('b1', 'outcome=done written=1 failed=0'), at)[0] as TrailBulkRun).status).toBe('done');
  });

  it('shows a run halted by a check before its writer, after a pending window, as halted, not interrupted', () => {
    // A run's call ended pending; its next call found the approval expired and halted it before
    // the writer, so that call wrote no window. The trail reads the halt from the ledger.
    const ledger = new Map<string, { phase: string; haltReason: string | null }>([
      ['b1', { phase: 'writing', haltReason: BULK_HALT_REASONS.expired }],
      ['b2', { phase: 'writing', haltReason: BULK_HALT_REASONS.stoppedByOwner }],
    ]);
    const src = trailSources({ historyDb: null, engineDb: null, runningPlanRun: () => undefined, bulkState: (id) => ledger.get(id), approval: () => undefined });
    const pending = (id: string) => buildTrail(window(id, 'outcome=pending written=2 failed=0'), src)[0] as TrailBulkRun;
    expect([pending('b1').status, pending('b2').status]).toEqual(['halted', 'ended']);
  });

  it('shows a run the owner took back after a pending window as ended, not interrupted', () => {
    // A run's call ended pending, the owner stopped it and then took it back. The undo is a run of
    // its own, so no window of this run says how it ended; the ledger does.
    const ledger = new Map<string, { phase: string; haltReason: string | null }>([
      ['b1', { phase: 'undone', haltReason: BULK_HALT_REASONS.stoppedByOwner }],
      ['b2', { phase: 'undone', haltReason: null }],
      ['b3', { phase: 'undone', haltReason: BULK_HALT_REASONS.expired }],
    ]);
    const src = trailSources({ historyDb: null, engineDb: null, runningPlanRun: () => undefined, bulkState: (id) => ledger.get(id), approval: () => undefined });
    const pending = (id: string) => buildTrail(window(id, 'outcome=pending written=2 failed=0'), src)[0] as TrailBulkRun;
    const noEnd = buildTrail(window('b2', null), src)[0] as TrailBulkRun;
    // Taken back wins over any halt the run carried before: no window follows either way.
    expect([pending('b1').status, pending('b2').status, pending('b3').status, noEnd.status]).toEqual(['ended', 'ended', 'ended', 'ended']);
    // A window that ended says so itself, also on a run taken back later.
    expect((buildTrail(window('b1', 'outcome=done written=2 failed=0'), src)[0] as TrailBulkRun).status).toBe('done');
  });

  it('shows a run the owner took back after a halted window as ended, and one still waiting as before', () => {
    // A run's last window halted, and the owner then took the run back instead of resuming it. The
    // undo writes no window of this run, so the halted window stays its last.
    const ledger = new Map<string, { phase: string; haltReason: string | null }>([
      ['b1', { phase: 'undone', haltReason: BULK_HALT_REASONS.consecutiveFailures }],
      ['b2', { phase: 'undone', haltReason: BULK_HALT_REASONS.expired }],
      ['b3', { phase: 'writing', haltReason: BULK_HALT_REASONS.consecutiveFailures }],
    ]);
    const src = trailSources({ historyDb: null, engineDb: null, runningPlanRun: () => undefined, bulkState: (id) => ledger.get(id), approval: () => undefined });
    const ended = (id: string, outcome: string) => (buildTrail(window(id, `outcome=${outcome} written=2 failed=0`), src)[0] as TrailBulkRun).status;
    expect([ended('b1', 'halted'), ended('b2', 'halted')]).toEqual(['ended', 'ended']);
    // Not taken back, or not in the ledger at all: the window's own end, as before.
    expect([ended('b3', 'halted'), ended('b9', 'halted')]).toEqual(['halted', 'halted']);
    // Only a halt waits for the owner; any other end says itself how the run ended.
    expect([ended('b1', 'done'), ended('b1', 'refused'), ended('b1', 'stopped'), ended('b1', 'aborted'), ended('b1', 'error')])
      .toEqual(['done', 'refused', 'ended', 'failed', 'failed']);
    expect(src.bulkRunTakenBack('b1')).toBe(true);
    expect(src.bulkRunTakenBack('b3')).toBe(false);
    expect(src.bulkRunTakenBack('b9')).toBe(false);
  });

  it('says a planned halt waits for the owner only while the run still stands halted', () => {
    // A run halted as planned at its cap; the owner then took it back instead of resuming it.
    const ledger = new Map<string, { phase: string; haltReason: string | null }>([
      ['b1', { phase: 'undone', haltReason: BULK_HALT_REASONS.expired }],
      ['b2', { phase: 'writing', haltReason: BULK_HALT_REASONS.expired }],
    ]);
    const src = trailSources({ historyDb: null, engineDb: null, runningPlanRun: () => undefined, bulkState: (id) => ledger.get(id), approval: () => undefined });
    const of = (id: string) => buildTrail(window(id, 'outcome=halted written=4 failed=0 planned=yes'), src)[0] as TrailBulkRun;
    expect(of('b1')).toMatchObject({ status: 'ended', planned: false });
    expect(of('b2')).toMatchObject({ status: 'halted', planned: true });
  });

  it('maps each outcome of the last window to its status, and tells a planned halt from another', () => {
    const cases: Array<[string, string]> = [['done', 'done'], ['halted', 'halted'], ['refused', 'refused'], ['stopped', 'ended'], ['aborted', 'failed'], ['error', 'failed']];
    for (const [outcome, status] of cases) {
      expect((buildTrail(window('b1', `outcome=${outcome} written=0 failed=0`), quiet)[0] as TrailBulkRun).status, outcome).toBe(status);
    }
    expect((buildTrail(window('b1', 'outcome=halted written=4 failed=0 planned=yes'), quiet)[0] as TrailBulkRun).planned).toBe(true);
    expect((buildTrail(window('b1', 'outcome=halted written=4 failed=0'), quiet)[0] as TrailBulkRun).planned).toBe(false);
  });
});

describe('a plan run: its head and the rows keyed to it', () => {
  const run = (end: string | null, inner: TrailRow[] = [], key = newCorrelationId()): TrailRow[] => {
    const start = row({ action: 'plan:run', phase: 'attempt', correlation_id: key, plan_run: key, target: 'trigger=po-1 approved_by=owner started=schedule' });
    const rows = [start, ...inner.map((r) => ({ ...r, plan_run: key }))];
    if (end !== null) rows.push(row({ action: 'plan:run', phase: 'done', correlation_id: key, plan_run: key, target: `trigger=po-1 approved_by=owner started=schedule outcome=${end}` }));
    return rows;
  };

  it('puts every keyed row under its run and counts its write steps, not what they wrote', () => {
    // An agent's own write ends `returned` or `failed` (agent.ts `_trailOnSettle`), and returned is
    // also a no to a question: a step says whether it wrote, the run only how many steps it made.
    const c1 = newCorrelationId();
    const c2 = newCorrelationId();
    const inner = [
      row({ action: 'http_request:read', phase: 'read', correlation_id: newCorrelationId() }),
      row({ action: 'http_request:POST', phase: 'attempt', correlation_id: c1 }), row({ action: 'http_request:POST', phase: 'returned', correlation_id: c1 }),
      row({ action: 'http_request:POST', phase: 'attempt', correlation_id: c2 }), row({ action: 'http_request:POST', phase: 'failed', correlation_id: c2 }),
    ];
    const entries = buildTrail(run('success', inner), quiet);
    expect(entries).toHaveLength(1);
    const plan = entries[0] as TrailPlanRun;
    expect(plan).toMatchObject({ kind: 'plan', trigger: 'po-1', startedBy: 'schedule', status: 'done', writeSteps: 2 });
    expect(plan.entries.map((e) => e.kind)).toEqual(['event', 'step', 'step']);
    expect(plan.entries.map((e) => (e.kind === 'step' ? e.status : e.phase))).toEqual(['read', 'ended', 'failed']);
  });

  it('counts a run without write steps as zero steps: a number the rows carry', () => {
    const plan = buildTrail(run('success', [row({ action: 'http_request:read', phase: 'read', correlation_id: newCorrelationId() })]), quiet)[0] as TrailPlanRun;
    expect(plan.writeSteps).toBe(0);
  });

  it('reads how it was started only from the two words the start row writes', () => {
    const c = newCorrelationId();
    const headed = (started: string): TrailPlanRun => buildTrail([row({ action: 'plan:run', phase: 'attempt', correlation_id: c, plan_run: c, target: `trigger=po-1 started=${started}` })], quiet)[0] as TrailPlanRun;
    expect([headed('hand').startedBy, headed('schedule').startedBy, headed('webhook').startedBy]).toEqual(['hand', 'schedule', null]);
  });

  it('shows rows keyed to a run whose own rows are not there as they are, not dropped', () => {
    const key = newCorrelationId();
    const c = newCorrelationId();
    const rows = [row({ action: 'http_request:POST', phase: 'attempt', correlation_id: c, plan_run: key }), row({ action: 'http_request:POST', phase: 'failed', correlation_id: c, plan_run: key })];
    expect(buildTrail(rows, quiet).map((e) => [e.kind, e.kind === 'step' ? e.status : null])).toEqual([['step', 'failed']]);
  });

  it('keeps the run with the person its rows name, also after that access ended', () => {
    // No lookup of the mandate: the person is the row's, so an ended access still reads.
    const plan = buildTrail(run('success'), quiet)[0] as TrailPlanRun;
    expect(plan.person).toEqual(EVA);
  });

  it('maps each end to its status, and an end that was not recorded to interrupted, not failed', () => {
    const cases: Array<[string, string]> = [['success', 'done'], ['failed', 'failed'], ['timeout', 'failed'], ['stopped', 'ended'], ['halted', 'halted'], ['interrupted', 'interrupted'], ['unrecorded', 'interrupted'], ['not_run', 'refused']];
    for (const [outcome, status] of cases) expect((buildTrail(run(outcome), quiet)[0] as TrailPlanRun).status, outcome).toBe(status);
  });

  it('reads a run without its end row as running only while this very run is its trigger\'s run in flight', () => {
    const key = newCorrelationId();
    const asked: Array<[string, string]> = [];
    const flying = (k: string): TrailSources => ({ ...quiet, planRunRunning: (t, kk) => { asked.push([t, kk]); return t === 'po-1' && kk === k; } });
    expect((buildTrail(run(null, [], key), flying(key))[0] as TrailPlanRun).status).toBe('running');
    expect(asked).toEqual([['po-1', key]]);
    // The trigger runs again, but as another run: this one lost its end row, it is not running.
    expect((buildTrail(run(null, [], key), flying('another-run'))[0] as TrailPlanRun).status).toBe('interrupted');
    expect((buildTrail(run(null), quiet)[0] as TrailPlanRun).status).toBe('interrupted');
  });

  it('gives a run without a key and without its end row no status: nothing can be asked about it', () => {
    const c = newCorrelationId();
    const head = row({ action: 'plan:run', phase: 'attempt', correlation_id: c, target: 'trigger=po-1 approved_by=owner started=hand' });
    expect((buildTrail([head], { ...quiet, planRunRunning: () => true })[0] as TrailPlanRun).status).toBeNull();
  });

  it('shows a run whose rows carry no key without steps under it and without any number, not even 0', () => {
    const c = newCorrelationId();
    const rows = [
      row({ action: 'plan:run', phase: 'attempt', correlation_id: c, target: 'trigger=po-1 approved_by=owner started=hand by=mandate' }),
      row({ action: 'plan:run', phase: 'done', correlation_id: c, target: 'trigger=po-1 approved_by=owner started=hand by=mandate outcome=success' }),
    ];
    const plan = buildTrail(rows, quiet)[0] as TrailPlanRun;
    expect(plan).toMatchObject({ key: null, startedBy: 'hand', status: 'done', writeSteps: null, entries: [] });
  });

  it('names a plan\'s run a plan\'s run', () => {
    expect((buildTrail(run('success'), quiet)[0] as TrailPlanRun).run).toBe('plan');
  });
});

describe('a workflow run from a chat: a run like a plan\'s, without a trigger (660b)', () => {
  const wf = (end: string | null, inner: TrailRow[] = [], key = newCorrelationId()): TrailRow[] => {
    const rows = [row({ action: 'workflow:run', phase: 'attempt', correlation_id: key, plan_run: key, target: 'workflow=wf-1 one_shot=no' }), ...inner.map((r) => ({ ...r, plan_run: key }))];
    if (end !== null) rows.push(row({ action: 'workflow:run', phase: end === 'success' ? 'done' : 'failed', correlation_id: key, plan_run: key, target: `workflow=wf-1 one_shot=no outcome=${end}` }));
    return rows;
  };

  it('puts its steps under it, as one run, and reads its end', () => {
    const c = newCorrelationId();
    const inner = [row({ action: 'http_request:POST', phase: 'attempt', correlation_id: c }), row({ action: 'http_request:POST', phase: 'returned', correlation_id: c })];
    const entries = buildTrail(wf('success', inner), quiet);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'plan', run: 'workflow', trigger: null, startedBy: null, status: 'done', writeSteps: 1 });
    expect((entries[0] as TrailPlanRun).entries.map((e) => e.kind)).toEqual(['step']);
    expect((buildTrail(wf('failed'), quiet)[0] as TrailPlanRun).status).toBe('failed');
  });

  it('reads a run a spending limit stopped as ended, not failed', () => {
    expect((buildTrail(wf('limit_stopped'), quiet)[0] as TrailPlanRun).status).toBe('ended');
  });

  it('has no status without its end row, and asks no source: it has no trigger to ask about', () => {
    let asked = 0;
    const src: TrailSources = { ...quiet, planRunRunning: () => { asked++; return true; } };
    expect((buildTrail(wf(null), src)[0] as TrailPlanRun).status).toBeNull();
    expect(asked).toBe(0);
  });
});

describe('a step and its status', () => {
  const attempt = (runId: string | null): TrailRow => row({ action: 'mail_send:send', phase: 'attempt', correlation_id: newCorrelationId(), run_id: runId });

  it('maps an outcome row: done, refused, failed, and returned as ended — a tool that returned did not say it acted', () => {
    for (const [phase, status] of [['done', 'done'], ['refused', 'refused'], ['failed', 'failed'], ['returned', 'ended']] as const) {
      const a = attempt('r1');
      const step = buildTrail([a, row({ action: a.action, phase, correlation_id: a.correlation_id })], quiet)[0] as TrailStep;
      expect(step.status, phase).toBe(status);
    }
  });

  it('reads a step without its outcome from its run: running or interrupted, and with no source, no status', () => {
    const src = (run: string | undefined, own = false, session = false): TrailSources => ({ ...quiet, runStatus: () => run, questionOfRun: () => own, questionInSession: () => session });
    const judged = (s: TrailSources, runId: string | null = 'r1'): unknown => {
      const st = buildTrail([attempt(runId)], s)[0] as TrailStep;
      return [st.status, st.note ?? null];
    };
    expect(judged(src('running'))).toEqual(['running', null]);
    expect(judged(src('failed'))).toEqual(['interrupted', null]);
    expect(judged(src('completed'))).toEqual(['interrupted', null]);
    expect(judged(src(undefined))).toEqual([null, 'no-result']);
    expect(judged(src('running'), null), 'a row without a run').toEqual([null, 'no-result']);
    // A question of its own still open: it waits, also after a restart swept the run.
    expect(judged(src('failed', true, true))).toEqual(['running', 'awaits-answer']);
    expect(judged(src('running', true, true))).toEqual(['running', 'awaits-answer']);
    // A question open in its session that cannot be told to be its own: not "interrupted", which
    // reads as over, while an answer could still let the act happen.
    expect(judged(src('failed', false, true))).toEqual([null, 'question-open']);
    expect(judged(src('running', false, true)), 'a running run is running').toEqual(['running', null]);
  });

  describe('a memory entry saved for review (U-306 B4)', () => {
    const REMEMBER = 'instance:remember#create:create';
    const step = (action: string, phase: string, target: string, status: string | undefined): TrailStep => {
      const a = row({ action, phase: 'attempt', correlation_id: newCorrelationId(), target: 'knowledge' });
      const asked: string[] = [];
      const src: TrailSources = { ...quiet, knowledgeStatus: (id) => { asked.push(id); return status; } };
      const st = buildTrail([a, row({ action, phase, correlation_id: a.correlation_id, target })], src)[0] as TrailStep;
      if (status !== undefined && st.status === 'review') expect(asked).toEqual(['k-1']);
      return st;
    };

    it('says review for a remember step whose created entry waits for review, and ended for one that does not', () => {
      expect(step(REMEMBER, 'returned', 'knowledge wrote=all created=k-1', 'pending_review').status).toBe('review');
      expect(step(REMEMBER, 'returned', 'knowledge wrote=all created=k-1', 'active').status).toBe('ended');
      // The entry is gone, or the store is not there: the row says nothing more than it did.
      expect(step(REMEMBER, 'returned', 'knowledge wrote=all created=k-1', undefined).status).toBe('ended');
    });

    it('reads review only from a returned remember step that names the entry it created', () => {
      // Nothing proven written: no `created=`, nothing to ask.
      expect(step(REMEMBER, 'returned', 'knowledge', 'pending_review').status).toBe('ended');
      // A step that threw is failed, whatever the store holds.
      expect(step(REMEMBER, 'failed', 'knowledge wrote=all created=k-1', 'pending_review').status).toBe('failed');
      // Another tool's created entry is not a memory entry of remember.
      expect(step('instance:artifact#create:create', 'returned', 'artifacts wrote=all created=k-1', 'pending_review').status).toBe('ended');
    });
  });
});

describe('a write filed for the owner\'s approval', () => {
  // The step in the run, its end row naming the entry, and the send rows the approval writes later.
  const filed = (id: string, runId = 'r1'): TrailRow[] => {
    const c = newCorrelationId();
    return [
      row({ action: 'mail_send:send', phase: 'attempt', correlation_id: c, run_id: runId, target: 'mail_send send' }),
      row({ action: 'mail_send:send', phase: 'returned', correlation_id: c, run_id: runId, target: `mail_send send approval=${id}` }),
    ];
  };
  const sent = (id: string, phase: 'done' | 'failed' | null, runId = 'r1'): TrailRow[] => {
    const c = newCorrelationId();
    const target = `approval ${id}: mail_send, 1 recipient, approved by owner`;
    const start = row({ action: 'mail_send:send', phase: 'attempt', correlation_id: c, run_id: runId, target });
    return phase === null ? [start] : [start, row({ action: 'mail_send:send', phase, correlation_id: c, run_id: runId, target })];
  };
  const entryState = (states: Record<string, { status: string; decidedBy: string | null }>): TrailSources => ({ ...quiet, approvalOf: (id) => states[id] });

  it('pairs each step with its own send by the entry id, not by the run: four mails of one run, four answers', () => {
    const rows = [...filed('a1'), ...filed('a2'), ...filed('a3'), ...filed('a4'), ...sent('a3', 'failed'), ...sent('a1', 'done')];
    const src = entryState({
      a2: { status: 'pending', decidedBy: null }, a3: { status: 'failed', decidedBy: 'owner' },
      a4: { status: 'rejected', decidedBy: 'mandate:eva@kanzlei.example' },
    });
    const steps = buildTrail(rows, src).filter((e): e is TrailStep => e.kind === 'step');
    // The sends do not stand as entries of their own: each is under the step that filed it.
    expect(steps).toHaveLength(4);
    const byFiling = new Map(steps.map((st) => [st.at, st]));
    const ordered = rows.filter((r) => r.phase === 'attempt' && r.target === 'mail_send send').map((r) => byFiling.get(r.ts)!);
    expect(ordered.map((st) => [st.status, st.note ?? null, st.decidedBy ?? null])).toEqual([
      ['done', null, null],
      ['running', 'awaits-approval', null],
      ['failed', null, null],
      ['ended', 'approval-rejected', 'mandate:eva@kanzlei.example'],
    ]);
  });

  it('reads the entry before the send rows: a send that may have gone out is not "failed"', () => {
    // approval-executor.ts writes `failed` for every end but `done`, also for `unknown` (the
    // provider may have taken it) and for a send that is tried again.
    const rows = [...filed('a1'), ...sent('a1', 'failed')];
    const step = (st: string): unknown => {
      const got = buildTrail(rows, entryState({ a1: { status: st, decidedBy: 'owner' } }))[0] as TrailStep;
      return [got.status, got.note ?? null];
    };
    expect(step('unknown')).toEqual([null, 'send-unknown']);
    expect(step('done'), 'the entry\'s own done, over a failed send row').toEqual(['done', null]);
    expect(step('approved'), 'a send tried again').toEqual(['running', null]);
    expect(step('failed')).toEqual(['failed', null]);
  });

  it('without the entry, reads only a done of the latest send attempt, and a failed end as no result', () => {
    const status = (rows: TrailRow[]): unknown => {
      const got = buildTrail(rows, quiet)[0] as TrailStep;
      return [got.status, got.note ?? null];
    };
    expect(status([...filed('a1'), ...sent('a1', 'done')])).toEqual(['done', null]);
    expect(status([...filed('a1'), ...sent('a1', 'failed')])).toEqual([null, 'no-result']);
    // Tried again: the first attempt's failed end does not speak for the second.
    expect(status([...filed('a1'), ...sent('a1', 'failed'), ...sent('a1', null)])).toEqual([null, 'no-result']);
    expect(status([...filed('a1'), ...sent('a1', 'failed'), ...sent('a1', 'done')])).toEqual(['done', null]);
    expect(status([...filed('a1'), ...sent('a1', 'done'), ...sent('a1', null)]), 'the latest attempt, not any').toEqual([null, 'no-result']);
  });

  it('reads an entry with no send yet from the entry: expired is ended and not sent, a missing entry says nothing', () => {
    const status = (st: string | undefined): unknown => {
      const step = buildTrail(filed('a1'), entryState(st === undefined ? {} : { a1: { status: st, decidedBy: 'owner' } }))[0] as TrailStep;
      return [step.status, step.note ?? null];
    };
    expect(status('expired')).toEqual(['ended', 'approval-expired']);
    expect(status('approved')).toEqual(['running', null]);
    expect(status('executing')).toEqual(['running', null]);
    expect(status(undefined)).toEqual([null, 'no-result']);
    expect(status('unknown')).toEqual([null, 'send-unknown']);
    expect(status('something-new')).toEqual([null, 'no-result']);
  });

  it('takes as a send only a send row whose target begins with the entry: no other action, no other place', () => {
    const c = newCorrelationId();
    const d = newCorrelationId();
    const rows = [
      ...filed('a1'),
      // An http write and a mail row that only carry the text further in are not the entry's send.
      row({ action: 'http_request:POST', phase: 'attempt', correlation_id: c, run_id: 'r1', target: 'approval a1: x' }),
      row({ action: 'mail_send:send', phase: 'attempt', correlation_id: d, run_id: 'r1', target: 'mail_send send to approval a1: x' }),
    ];
    const entries = buildTrail(rows, quiet).filter((e): e is TrailStep => e.kind === 'step');
    expect(entries.map((st) => st.action)).toEqual(['mail_send:send', 'http_request:POST', 'mail_send:send']);
  });

  it('shows a send whose filing step is not on the page as a step of its own', () => {
    const steps = buildTrail(sent('a9', 'done'), quiet) as TrailStep[];
    expect(steps.map((st) => [st.kind, st.status])).toEqual([['step', 'done']]);
  });

  it('takes no read as an outcome, and only a returned end as a filing: also for rows no writer makes today', () => {
    // Every reader gives a read its own correlation id (audit-log.ts, http-api.ts), and only a tool
    // that returned files for approval (agent.ts). The view does not lean on either.
    const running: TrailSources = { ...quiet, runStatus: () => 'running' };
    const c = newCorrelationId();
    const withRead = buildTrail([
      row({ action: 'http_request:POST', phase: 'attempt', correlation_id: c, run_id: 'r1' }),
      row({ action: 'http_request:read', phase: 'read', correlation_id: c, run_id: 'r1' }),
    ], running).filter((e): e is TrailStep => e.kind === 'step');
    expect(withRead.map((st) => st.status), 'a read is not the step\'s end').toEqual(['running']);
    const f = newCorrelationId();
    const failedEnd = buildTrail([
      row({ action: 'mail_send:send', phase: 'attempt', correlation_id: f, run_id: 'r1', target: 'mail_send send' }),
      row({ action: 'mail_send:send', phase: 'failed', correlation_id: f, run_id: 'r1', target: 'mail_send send approval=a1' }),
    ], { ...quiet, approvalOf: () => ({ status: 'done', decidedBy: 'owner' }) })[0] as TrailStep;
    expect(failedEnd.status, 'a failed end is failed, whatever its target says').toBe('failed');
  });

  it('notes why a step without its outcome has its status', () => {
    const a = row({ action: 'mail_send:send', phase: 'attempt', correlation_id: newCorrelationId(), run_id: 'r1' });
    const note = (src: TrailSources): unknown => (buildTrail([a], src)[0] as TrailStep).note ?? null;
    expect(note({ ...quiet, runStatus: () => 'failed', questionOfRun: () => true })).toBe('awaits-answer');
    expect(note(quiet)).toBe('no-result');
    expect(note({ ...quiet, runStatus: () => 'running' })).toBeNull();
  });
});

describe('a named read whose id came escaped: the row names the id as sent, and the view no object for it', () => {
  const ACTIONS: ReadonlyArray<readonly [string, string, string | undefined]> = [
    ['GET /api/threads/:id', '/api/threads/{id}', 'thread'],
    ['GET /api/threads/:id/messages', '/api/threads/{id}/messages', 'thread'],
    ['GET /api/threads/:id/debug-export', '/api/threads/{id}/debug-export', 'thread'],
    ['GET /api/threads/:id/keyword-cards', '/api/threads/{id}/keyword-cards', 'thread'],
    ['GET /api/inbox/items/:id', '/api/inbox/items/{id}', 'mail'],
    ['GET /api/inbox/items/:id/full', '/api/inbox/items/{id}/full', 'mail'],
    ['GET /api/inbox/items/:id/thread', '/api/inbox/items/{id}/thread', 'mail'],
    ['GET /api/inbox/items/:id/audit', '/api/inbox/items/{id}/audit', 'mail'],
    ['GET /api/inbox/items/:id/context', '/api/inbox/items/{id}/context', 'mail'],
    ['GET /api/workflows/:id', '/api/workflows/{id}', 'workflow'],
    ['GET /api/workflows/:id/steps', '/api/workflows/{id}/steps', 'workflow'],
    ['GET /api/artifacts/:id', '/api/artifacts/{id}', 'artifact'],
    ['GET /api/subjects/:id/footprint', '/api/subjects/{id}/footprint', 'subject'],
  ];
  // Every lookup knows exactly one id, `abc`, by the kind's own name.
  const asked: string[] = [];
  const names: TrailNames = {
    thread: (id) => { asked.push(id); return id === 'abc' ? 'Chat abc' : undefined; },
    mail: (id) => { asked.push(id); return id === 'abc' ? 'Mail abc' : undefined; },
    workflow: (id) => { asked.push(id); return id === 'abc' ? { id: 'abc', name: 'Workflow abc' } : undefined; },
    artifact: (id) => { asked.push(id); return id === 'abc' ? 'Artefakt abc' : undefined; },
    subject: (id) => { asked.push(id); return id === 'abc' ? 'Eintrag abc' : undefined; },
    contact: (name) => name === 'Anna',
  };
  const rowOf = (action: string, path: string, phase = 'read'): TrailEvent => {
    const target = requestPathTarget(new URL(`http://h${path}`).pathname, [], readSegmentAsSent(action));
    return { kind: 'event', id: `event:${path}:${phase}`, action, target, phase, at: '2026-12-06T10:00:00.000Z', person: { email: null, display: null, mandateId: null } };
  };
  const nameOf = (e: TrailEvent): string | undefined => (nameReads([e], names)[0] as TrailEvent).name;

  for (const [action, form, kind] of ACTIONS) {
    it(`${action}: the plain id is named, the id with an escaped letter is not (${String(kind)})`, () => {
      expect(nameOf(rowOf(action, form.replace('{id}', 'abc')))).toBeDefined();
      // A refused row in this form is what the refusal writer would write; no named read refuses a
      // mandate by its stance or scope today (`access-trail-route.test.ts`).
      for (const phase of ['read', 'refused']) {
        asked.length = 0;
        const row = rowOf(action, form.replace('{id}', '%61bc'), phase);
        expect(row.target).toBe(form.replace('{id}', '%2561bc'));
        expect(nameOf(row)).toBeUndefined();
        // Looked up as the handler did: the id as sent.
        expect(asked).toEqual(['%61bc']);
      }
    });
  }

  it('leaves a contact\'s name undone, as its handler undoes it, and has no segment for a file or another route', () => {
    for (const leaf of ['interactions', 'deals']) {
      const action = `GET /api/crm/contacts/:name/${leaf}`;
      expect(readSegmentAsSent(action)).toBeUndefined();
      expect(nameOf(rowOf(action, `/api/crm/contacts/%41nna/${leaf}`))).toBe('Anna');
    }
    expect(readSegmentAsSent('GET /api/files/read')).toBeUndefined();
    expect(readSegmentAsSent('GET /api/threads')).toBeUndefined();
    expect(readSegmentAsSent('HEAD /api/crm/contacts/:name/deals')).toBeUndefined();
  });

  it('writes a HEAD as its GET: the GET handler ran on the segment as sent', () => {
    expect(readSegmentAsSent('HEAD /api/artifacts/:id')).toBe(3);
    expect(readSegmentAsSent('HEAD /api/inbox/items/:id/full')).toBe(4);
    expect(rowOf('HEAD /api/artifacts/:id', '/api/artifacts/%61bc').target).toBe('/api/artifacts/%2561bc');
  });

  it('names no object for a masked row whose id came with a key behind an encoded slash', () => {
    const aws = `AKIA${'IOSFODNN7EXAMPLE'}`;
    for (const [action, form] of ACTIONS) {
      asked.length = 0;
      const row = rowOf(action, form.replace('{id}', `abc%2F${aws}`));
      expect(row.target, action).not.toContain(aws);
      expect(nameOf(row), action).toBeUndefined();
      expect(asked, action).not.toContain('abc');
    }
  });
});

describe('targetPairs', () => {
  it('reads the pairs namedTarget writes, undoing its escapes', () => {
    expect([...targetPairs('trigger=po%201 outcome=success list').entries()]).toEqual([['trigger', 'po 1'], ['outcome', 'success']]);
    expect(targetPairs(null).size).toBe(0);
  });
});

describe('readTrailPage: the rows the view shows, a page at a time', () => {
  const MANDATE: RequestPrincipal = { kind: 'mandate', email: EVA.email, display: EVA.display, mandateId: EVA.mandateId };
  const withLog = (fn: (db: EngineDb, log: AuditLog) => void): void => {
    const dir = mkdtempSync(join(tmpdir(), 'trail-view-'));
    const db = new EngineDb(join(dir, 'engine.db'), '');
    try { fn(db, new AuditLog(db.getDb())); } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const actions = (p: { rows: TrailRow[] }): string[] => p.rows.map((r) => `${r.action} ${r.phase}`);

  it('shows only rows written since the view existed, and only rows of a person with delegated access', () => {
    withLog((db, log) => {
      // A row from before the view (no trail_form), as a staging instance can hold one.
      db.getDb().prepare(
        `INSERT INTO audit_log (ts, actor_kind, actor_email, mandate_id, action, target, phase, correlation_id)
         VALUES ('2026-10-01T00:00:00.000Z', 'mandate', ?, ?, 'GET /api/files', NULL, 'read', 'old')`,
      ).run(EVA.email, EVA.mandateId);
      log.record({ principal: MANDATE, action: 'GET /api/files', phase: 'read', correlationId: newCorrelationId() });
      log.record({ principal: OWNER_PRINCIPAL, action: 'connection.erasure.run-history', target: 'c1 pending', phase: 'attempt', correlationId: newCorrelationId() });
      const page = readTrailPage(db.getDb(), { limit: 50 });
      expect(page.rows.map((r) => [r.action, r.actor_email])).toEqual([['GET /api/files', EVA.email]]);
      expect(page.rows[0]!.correlation_id).not.toBe('old');
      expect(page.before).toBeNull();
      // The page runs backwards from a cursor, and returns rows oldest first.
      log.record({ principal: MANDATE, action: 'GET /api/memory', phase: 'read', correlationId: newCorrelationId() });
      const all = readTrailPage(db.getDb(), { limit: 50 });
      expect(actions(all)).toEqual(['GET /api/files read', 'GET /api/memory read']);
      expect(actions(readTrailPage(db.getDb(), { limit: 50, beforeId: all.rows[1]!.id }))).toEqual(['GET /api/files read']);
      const first = readTrailPage(db.getDb(), { limit: 1 });
      expect(actions(first)).toEqual(['GET /api/memory read']);
      expect(first.before).toBe(all.rows[1]!.id);
    });
  });

  it('takes the rest of a run, a bulk run and a step its page cuts, on both sides of the edge', () => {
    withLog((db, log) => {
      const key = newCorrelationId();
      const step = newCorrelationId();
      const bulk = newCorrelationId();
      const rec = (action: string, phase: 'attempt' | 'done' | 'failed' | 'read' | 'returned', correlationId: string, more: { planRun?: string; runId?: string; target?: string } = {}): void => {
        log.record({ principal: MANDATE, action, phase, correlationId, target: more.target, runId: more.runId, planRun: more.planRun });
      };
      rec('plan:run', 'attempt', key, { planRun: key, target: 'trigger=po-1' });
      rec('bulk:apply', 'attempt', bulk, { runId: 'b1' });
      rec('http_request:POST', 'attempt', step);
      rec('GET /api/files', 'read', newCorrelationId());
      rec('bulk:apply', 'done', bulk, { runId: 'b1', target: 'outcome=done written=1 failed=0' });
      rec('http_request:POST', 'returned', step);
      rec('plan:run', 'done', key, { planRun: key, target: 'trigger=po-1 outcome=success' });
      // A page of one row holds the run's end, and takes its start, far below the edge.
      const top = readTrailPage(db.getDb(), { limit: 1 });
      expect(actions(top)).toEqual(['plan:run attempt', 'plan:run done']);
      const ids = (p: { rows: TrailRow[] }): number[] => p.rows.map((r) => r.id);
      expect(top.before).toBe(Math.max(...ids(top)));
      // The next page holds the step's end and takes its attempt; the one after, the bulk end.
      const second = readTrailPage(db.getDb(), { limit: 1, beforeId: top.before! });
      expect(actions(second)).toEqual(['http_request:POST attempt', 'http_request:POST returned']);
      const third = readTrailPage(db.getDb(), { limit: 1, beforeId: second.before! });
      expect(actions(third)).toEqual(['bulk:apply attempt', 'bulk:apply done']);
      // A run read from a cut page is the same entry as read whole.
      const whole = buildTrail(readTrailPage(db.getDb(), { limit: 50 }).rows, quiet);
      expect(buildTrail(top.rows, quiet)).toEqual(whole.filter((e) => e.id === `plan:${key}`));
    });
  });

  it('keeps a workflow run\'s start and end before its inner steps past the bound, as a plan run\'s', () => {
    withLog((db, log) => {
      const key = newCorrelationId();
      log.record({ principal: MANDATE, action: 'workflow:run', phase: 'attempt', correlationId: key, planRun: key, target: 'workflow=wf-1 one_shot=no' });
      db.getDb().transaction(() => {
        for (let i = 0; i < TRAIL_PAGE_MAX_ROWS + 5; i++) {
          const c = newCorrelationId();
          log.record({ principal: MANDATE, action: 'http_request:POST', phase: 'attempt', correlationId: c, planRun: key });
          log.record({ principal: MANDATE, action: 'http_request:POST', phase: 'returned', correlationId: c, planRun: key });
        }
      })();
      log.record({ principal: MANDATE, action: 'workflow:run', phase: 'done', correlationId: key, planRun: key, target: 'workflow=wf-1 one_shot=no outcome=success' });
      const end = readTrailPage(db.getDb(), { limit: 1 }).rows.find((r) => r.phase === 'done' && r.action === 'workflow:run')!;
      const page = readTrailPage(db.getDb(), { limit: 1, beforeId: end.id });
      expect(page.complete).toBe(false);
      expect(page.rows.filter((r) => r.action === 'workflow:run').map((r) => r.phase)).toEqual(['attempt', 'done']);
      expect((buildTrail(page.rows, quiet, { complete: false }).find((e) => e.kind === 'plan') as TrailPlanRun).status).toBe('done');
    });
  });

  it('takes a run\'s inner steps and a bulk run\'s other windows by their keys, and never a row from before the view', () => {
    withLog((db, log) => {
      const key = newCorrelationId();
      const step = newCorrelationId();
      const w1 = newCorrelationId();
      const w2 = newCorrelationId();
      const rec = (action: string, phase: 'attempt' | 'done' | 'failed' | 'read' | 'returned', correlationId: string, more: { planRun?: string; runId?: string; target?: string } = {}): void => {
        log.record({ principal: MANDATE, action, phase, correlationId, target: more.target, runId: more.runId, planRun: more.planRun });
      };
      rec('plan:run', 'attempt', key, { planRun: key, target: 'trigger=po-1' });
      rec('http_request:POST', 'attempt', step, { planRun: key });
      rec('http_request:POST', 'returned', step, { planRun: key });
      rec('bulk:apply', 'attempt', w1, { runId: 'b1' });
      rec('bulk:apply', 'done', w1, { runId: 'b1', target: 'outcome=pending written=2 failed=0' });
      // A row from before the view, of the same run's key: it stays out.
      db.getDb().prepare(
        `INSERT INTO audit_log (ts, actor_kind, actor_email, mandate_id, action, target, phase, correlation_id, plan_run)
         VALUES ('2026-10-01T00:00:00.000Z', 'mandate', ?, ?, 'http_request:read', NULL, 'read', ?, ?)`,
      ).run(EVA.email, EVA.mandateId, newCorrelationId(), key);
      rec('bulk:apply', 'attempt', w2, { runId: 'b1' });
      rec('bulk:apply', 'done', w2, { runId: 'b1', target: 'outcome=done written=1 failed=0' });
      rec('plan:run', 'done', key, { planRun: key, target: 'trigger=po-1 outcome=success' });
      // The plan's end alone on the page brings its start and its step, by its key, not by correlation.
      const top = readTrailPage(db.getDb(), { limit: 1 });
      expect(actions(top)).toEqual(['plan:run attempt', 'http_request:POST attempt', 'http_request:POST returned', 'plan:run done']);
      expect(top.complete).toBe(true);
      // The bulk run's last window alone on its page brings the first window, by its run id.
      const second = readTrailPage(db.getDb(), { limit: 1, beforeId: top.before! });
      expect(actions(second)).toEqual(['bulk:apply attempt', 'bulk:apply done', 'bulk:apply attempt', 'bulk:apply done']);
      expect((buildTrail(second.rows, quiet)[0] as TrailBulkRun).targets).toEqual({ written: 3, failed: 0, atLeast: false });
    });
  });

  it('says a page is not complete when its groups pass the page bound, and stops there', () => {
    withLog((db, log) => {
      const key = newCorrelationId();
      log.record({ principal: MANDATE, action: 'plan:run', phase: 'attempt', correlationId: key, planRun: key, target: 'trigger=po-1' });
      const insert = db.getDb().transaction(() => {
        for (let i = 0; i < TRAIL_PAGE_MAX_ROWS + 5; i++) log.record({ principal: MANDATE, action: 'http_request:read', phase: 'read', correlationId: newCorrelationId(), planRun: key });
      });
      insert();
      log.record({ principal: MANDATE, action: 'GET /api/files', phase: 'read', correlationId: newCorrelationId() });
      const page = readTrailPage(db.getDb(), { limit: 2 });
      expect(page.complete).toBe(false);
      expect(page.rows.length).toBeLessThanOrEqual(TRAIL_PAGE_MAX_ROWS + 2 + 1);
      // The control: a page whose groups fit is complete.
      expect(readTrailPage(db.getDb(), { limit: 1 }).complete).toBe(true);
    });
  });

  it('past the bound keeps a run\'s start and end before its inner steps, and counts no steps', () => {
    withLog((db, log) => {
      const key = newCorrelationId();
      log.record({ principal: MANDATE, action: 'plan:run', phase: 'attempt', correlationId: key, planRun: key, target: 'trigger=po-1' });
      db.getDb().transaction(() => {
        for (let i = 0; i < TRAIL_PAGE_MAX_ROWS + 5; i++) {
          const c = newCorrelationId();
          log.record({ principal: MANDATE, action: 'http_request:POST', phase: 'attempt', correlationId: c, planRun: key });
          log.record({ principal: MANDATE, action: 'http_request:POST', phase: 'returned', correlationId: c, planRun: key });
        }
      })();
      log.record({ principal: MANDATE, action: 'plan:run', phase: 'done', correlationId: key, planRun: key, target: 'trigger=po-1 outcome=success' });
      // A page below the run's end: its last step brings the run, which is past the bound. By id
      // alone, the end row (the newest) would be the row cut.
      const end = readTrailPage(db.getDb(), { limit: 1 }).rows.find((r) => r.phase === 'done' && r.action === 'plan:run')!;
      const page = readTrailPage(db.getDb(), { limit: 1, beforeId: end.id });
      expect(page.complete).toBe(false);
      expect(page.rows.filter((r) => r.action === 'plan:run').map((r) => r.phase)).toEqual(['attempt', 'done']);
      const plan = buildTrail(page.rows, quiet, { complete: page.complete }).find((e) => e.kind === 'plan') as TrailPlanRun;
      expect(plan.status).toBe('done');
      expect(plan.writeSteps, 'its steps are cut: no number').toBeNull();
      expect((buildTrail(page.rows, quiet).find((e) => e.kind === 'plan') as TrailPlanRun).writeSteps, 'the control: read as complete, it counts').toBeGreaterThan(0);
    });
  });

  it('stops reaching out after its rounds, and then says the page is not complete', () => {
    withLog((db, log) => {
      // A chain of groups: each row shares its run key with the one before and its step with the
      // one after, so each round of the page finds one more row.
      const chain = (links: number): void => {
        const keys = Array.from({ length: links + 1 }, () => newCorrelationId());
        for (let i = 0; i < links; i++) {
          log.record({ principal: MANDATE, action: 'http_request:read', phase: 'read', correlationId: keys[i]!, planRun: keys[i + 1]! });
          log.record({ principal: MANDATE, action: 'http_request:read', phase: 'read', correlationId: keys[i + 1]!, planRun: keys[i + 1]! });
        }
      };
      chain(2);
      expect(readTrailPage(db.getDb(), { limit: 1 }).complete, 'a short chain fits its rounds').toBe(true);
      chain(5);
      const long = readTrailPage(db.getDb(), { limit: 1 });
      expect(long.complete).toBe(false);
      expect(long.rows.length).toBeLessThan(10);
    });
  });

  it('takes the send rows of a filing it holds, and the filing of a send it holds', () => {
    withLog((db, log) => {
      const c = newCorrelationId();
      const s = newCorrelationId();
      const target = 'approval a-77: mail_send, 1 recipient, approved by owner';
      log.record({ principal: MANDATE, action: 'mail_send:send', phase: 'attempt', correlationId: c, target: 'mail_send send', runId: 'r1' });
      log.record({ principal: MANDATE, action: 'mail_send:send', phase: 'returned', correlationId: c, target: 'mail_send send approval=a-77', runId: 'r1' });
      for (let i = 0; i < 3; i++) log.record({ principal: MANDATE, action: 'GET /api/files', phase: 'read', correlationId: newCorrelationId() });
      log.record({ principal: MANDATE, action: 'mail_send:send', phase: 'attempt', correlationId: s, target, runId: 'r1' });
      log.record({ principal: MANDATE, action: 'mail_send:send', phase: 'done', correlationId: s, target, runId: 'r1' });
      // Another entry's send, whose id begins like this one's: not taken.
      log.record({ principal: MANDATE, action: 'mail_send:send', phase: 'done', correlationId: newCorrelationId(), target: 'approval a-777: mail_send, 1 recipient, approved by owner', runId: 'r1' });
      const all = readTrailPage(db.getDb(), { limit: 50 }).rows;
      const sendEnd = all.find((r) => r.correlation_id === s && r.phase === 'done')!;
      const fromSend = readTrailPage(db.getDb(), { limit: 1, beforeId: sendEnd.id + 1 });
      expect(fromSend.rows.map((r) => r.target)).toEqual(['mail_send send', 'mail_send send approval=a-77', target, target]);
      const fromFiling = readTrailPage(db.getDb(), { limit: 1, beforeId: all[1]!.id + 1 });
      expect(fromFiling.rows.map((r) => r.target)).toEqual(['mail_send send', 'mail_send send approval=a-77', target, target]);
      const steps = buildTrail(fromFiling.rows, quiet) as TrailStep[];
      expect(steps.map((st) => [st.id, st.status])).toEqual([[`step:${c}`, 'done']]);
    });
  });
});

describe('trailSources over run history', () => {
  const sources = (db: import('better-sqlite3').Database | null, over: Partial<Parameters<typeof trailSources>[0]> = {}): TrailSources =>
    trailSources({ historyDb: db, engineDb: null, runningPlanRun: () => undefined, bulkState: () => undefined, approval: () => undefined, ...over });
  const withHistory = (fn: (db: import('better-sqlite3').Database) => void): void => {
    const dir = mkdtempSync(join(tmpdir(), 'trail-sources-'));
    const history = new RunHistory(join(dir, 'history.db'));
    try { fn(history.getDb()); } finally {
      history.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const addRun = (db: import('better-sqlite3').Database, id: string, at: string, status = 'failed'): void => {
    db.prepare("INSERT INTO runs (id, session_id, task_hash, task_text, model_tier, model_id, prompt_hash, status, created_at) VALUES (?, 's1', '', '', '', '', '', ?, ?)").run(id, status, at);
  };
  const ask = (db: import('better-sqlite3').Database, id: string, at: string, status: string, expiresAt = '2099-01-01 00:00:00'): void => {
    db.prepare("INSERT INTO pending_prompts (id, session_id, prompt_type, question, status, created_at, expires_at) VALUES (?, 's1', 'ask_user', 'q', ?, ?, ?)").run(id, status, at, expiresAt);
  };

  const addChild = (db: import('better-sqlite3').Database, id: string, parent: string, at: string, via: 'spawn' | 'batch' = 'spawn'): void => {
    db.prepare(`INSERT INTO runs (id, session_id, task_hash, task_text, model_tier, model_id, prompt_hash, status, created_at, ${via}_parent_id) VALUES (?, 's1', '', '', '', '', '', 'completed', ?, ?)`).run(id, at, parent);
  };

  it('reads a run\'s status, and an open question of the run asked since the row, also in the row\'s second', () => {
    withHistory((db) => {
      addRun(db, 'r1', '2026-10-26 09:59:00');
      const src = sources(db);
      expect(src.runStatus('r1')).toBe('failed');
      expect(src.runStatus('nope')).toBeUndefined();
      expect(src.questionOfRun('r1', '2026-10-26T10:00:00.700Z')).toBe(false);
      // Asked in the same second as the row, written to the second: it counts.
      ask(db, 'p1', '2026-10-26 10:00:00', 'pending');
      expect(src.questionOfRun('r1', '2026-10-26T10:00:00.700Z')).toBe(true);
      expect(src.questionInSession('r1', '2026-10-26T10:00:00.700Z')).toBe(true);
      // A question from before the row is not this step's.
      expect(src.questionOfRun('r1', '2026-10-26T10:00:01.000Z')).toBe(false);
      expect(src.questionInSession('r1', '2026-10-26T10:00:01.000Z')).toBe(false);
      expect(sources(null).runStatus('r1'), 'no history: no run says anything').toBeUndefined();
      expect(sources(null).questionOfRun('r1', '2026-10-26T10:00:00.700Z')).toBe(false);
      expect(sources(null).questionInSession('r1', '2026-10-26T10:00:00.700Z')).toBe(false);
    });
  });

  it('counts only an open question: one expired or answered says nothing', () => {
    withHistory((db) => {
      addRun(db, 'r1', '2026-10-26 09:59:00');
      ask(db, 'p1', '2026-10-26 10:01:00', 'expired');
      ask(db, 'p2', '2026-10-26 10:02:00', 'answered');
      // Still pending, but past its end: the store's sweep has not marked it yet, and nobody can answer it.
      ask(db, 'p3', '2026-10-26 10:03:00', 'pending', '2026-10-26 10:13:00');
      const src = sources(db);
      expect([src.questionOfRun('r1', '2026-10-26T10:00:00.000Z'), src.questionInSession('r1', '2026-10-26T10:00:00.000Z')]).toEqual([false, false]);
      // The control: the same question before its end counts.
      db.prepare("UPDATE pending_prompts SET expires_at = '2099-01-01 00:00:00' WHERE id = 'p3'").run();
      expect([src.questionOfRun('r1', '2026-10-26T10:00:00.000Z'), src.questionInSession('r1', '2026-10-26T10:00:00.000Z')]).toEqual([true, true]);
    });
  });

  it('does not give a run the question of a later run of the same thread', () => {
    withHistory((db) => {
      addRun(db, 'r1', '2026-10-26 09:59:00');
      addRun(db, 'r2', '2026-10-29 08:00:00', 'running');
      ask(db, 'p2', '2026-10-29 08:01:00', 'pending');
      const src = sources(db);
      expect(src.questionOfRun('r1', '2026-10-26T10:00:00.000Z'), 'r2\'s, not r1\'s').toBe(false);
      expect(src.questionInSession('r1', '2026-10-26T10:00:00.000Z'), 'but it is open in the session').toBe(true);
      expect(src.questionOfRun('r2', '2026-10-29T08:00:30.000Z')).toBe(true);
    });
  });

  it('gives no question to a run that has children or is one: they share its session', () => {
    withHistory((db) => {
      addRun(db, 'r1', '2026-10-26 09:59:00');
      ask(db, 'p1', '2026-10-26 10:02:00', 'pending');
      const src = sources(db);
      expect(src.questionOfRun('r1', '2026-10-26T10:00:00.000Z'), 'alone, its own').toBe(true);
      addChild(db, 'c1', 'r1', '2026-10-26 10:00:30');
      expect(src.questionOfRun('r1', '2026-10-26T10:00:00.000Z'), 'a parent').toBe(false);
      expect(src.questionOfRun('c1', '2026-10-26T10:00:40.000Z'), 'a child').toBe(false);
      expect(src.questionInSession('c1', '2026-10-26T10:00:40.000Z')).toBe(true);
      addRun(db, 'r3', '2026-10-27 09:00:00');
      // One open question per session (the store's own rule): r1's is answered first.
      db.prepare("UPDATE pending_prompts SET status = 'answered' WHERE id = 'p1'").run();
      ask(db, 'p3', '2026-10-27 09:00:20', 'pending');
      expect(src.questionOfRun('r3', '2026-10-27T09:00:00.000Z'), 'alone again, its own').toBe(true);
      addChild(db, 'b1', 'r3', '2026-10-27 09:00:10', 'batch');
      expect(src.questionOfRun('r3', '2026-10-27T09:00:00.000Z'), 'a batch parent').toBe(false);
      expect(src.questionOfRun('b1', '2026-10-27T09:00:15.000Z'), 'a batch child').toBe(false);
      expect(src.questionInSession('b1', '2026-10-27T09:00:15.000Z')).toBe(true);
    });
  });

  it('does not let another run\'s child hide a run\'s own question', () => {
    withHistory((db) => {
      // An earlier run of the thread, and a spawn of it started after r1 and before the question:
      // a child, so not a later run that could own the question.
      addRun(db, 'r0', '2026-10-26 09:00:00', 'running');
      addRun(db, 'r1', '2026-10-26 09:59:00');
      addChild(db, 'c0', 'r0', '2026-10-26 10:01:00');
      ask(db, 'p1', '2026-10-26 10:02:00', 'pending');
      expect(sources(db).questionOfRun('r1', '2026-10-26T10:00:00.000Z')).toBe(true);
    });
  });

  it('builds its lookups over the engine\'s stores: the worker by run, the ledger with its halt, the entry as it is', () => {
    const deps = trailSourceDeps({
      historyDb: null,
      engineDb: null,
      worker: { runningPlanRun: (t) => (t === 'po-1' ? 'k1' : undefined) },
      ledger: { getStatus: (id) => (id === 'b4' ? { phase: 'writing', haltReason: 'stopped by the owner' } : null) },
      approvals: { get: (id) => (id === 'a1' ? { status: 'rejected', decidedBy: 'owner' } : undefined) },
    });
    expect([deps.runningPlanRun('po-1'), deps.runningPlanRun('po-2')]).toEqual(['k1', undefined]);
    expect([deps.bulkState('b4'), deps.bulkState('b9')]).toEqual([{ phase: 'writing', haltReason: 'stopped by the owner' }, undefined]);
    expect([deps.approval('a1'), deps.approval('a9')]).toEqual([{ status: 'rejected', decidedBy: 'owner' }, undefined]);
    // Without the stores (an engine without automation) nothing says anything.
    const none = trailSourceDeps({ historyDb: null, engineDb: null, worker: null, ledger: null, approvals: null });
    expect([none.runningPlanRun('po-1'), none.bulkState('b4'), none.approval('a1')]).toEqual([undefined, undefined, undefined]);
  });

  it('reads a memory entry\'s status from the engine database, and nothing without it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'trail-knowledge-'));
    const db = new EngineDb(join(dir, 'engine.db'), '');
    try {
      db.getDb().prepare("INSERT INTO knowledge_entries (id, text, status) VALUES ('k-1', 'x', 'pending_review'), ('k-2', 'x', 'active')").run();
      const src = sources(null, { engineDb: db.getDb() });
      expect(['k-1', 'k-2', 'k-9'].map((id) => src.knowledgeStatus(id))).toEqual(['pending_review', 'active', undefined]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
    expect(sources(null).knowledgeStatus('k-1'), 'no engine database').toBeUndefined();
  });

  it('asks the worker by run, and the ledger by phase and halt', () => {
    const src = sources(null, {
      runningPlanRun: (t) => (t === 'po-1' ? 'k1' : undefined),
      bulkState: (id) => ({
        b1: { phase: 'writing', haltReason: null },
        b2: { phase: 'done', haltReason: null },
        b4: { phase: 'writing', haltReason: BULK_HALT_REASONS.stoppedByOwner },
        b5: { phase: 'approved', haltReason: null },
        b6: { phase: 'writing', haltReason: BULK_HALT_REASONS.expired },
        b7: { phase: 'approved', haltReason: BULK_HALT_REASONS.checksum },
        b8: { phase: 'approved', haltReason: BULK_HALT_REASONS.stoppedByOwner },
        b9: { phase: 'aborted', haltReason: BULK_HALT_REASONS.atomicStoppedRolledBack },
        b10: { phase: 'undone', haltReason: null },
      } as Record<string, { phase: string; haltReason: string | null }>)[id],
    });
    expect([src.planRunRunning('po-1', 'k1'), src.planRunRunning('po-1', 'k2'), src.planRunRunning('po-2', 'k1')]).toEqual([true, false, false]);
    // Open and unhalted: another window follows. Halted, approved or writing: no window follows until
    // the owner resumes it, and the halt says how it stands. Taken back by the owner: ended. Ended
    // any other way, or not in the ledger: interrupted.
    expect(['b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7', 'b8', 'b9', 'b10'].map((id) => src.bulkRunAfterWindow(id)))
      .toEqual(['running', 'interrupted', 'interrupted', 'ended', 'running', 'halted', 'halted', 'ended', 'interrupted', 'ended']);
  });
});

describe('nameReads: what a read was about, by name, resolved when the view is read', () => {
  const names: TrailNames = {
    thread: (id) => ({ 't-1': 'Angebot Testfirma' } as Record<string, string>)[id],
    mail: (id) => ({ 'i-1': 'Rechnung November' } as Record<string, string>)[id],
    workflow: (id) => (id === 'w-1' || id === 'w' ? { id: 'w-1', name: 'Wochenbericht' } : undefined),
  };
  const event = (action: string, target: string | null, phase = 'read'): TrailEvent =>
    ({ kind: 'event', id: `event:${action}:${String(target)}:${phase}`, action, target, phase, at: '2026-11-28T10:00:00.000Z', person: { email: null, display: null, mandateId: null } });
  const nameOf = (e: TrailEvent, n: TrailNames = names): string | undefined => (nameReads([e], n)[0] as TrailEvent).name;

  it('names a chat by its title, on each of its reads', () => {
    expect(nameOf(event('GET /api/threads/:id', '/api/threads/t-1'))).toBe('Angebot Testfirma');
    expect(nameOf(event('GET /api/threads/:id/messages', '/api/threads/t-1/messages'))).toBe('Angebot Testfirma');
    expect(nameOf(event('GET /api/threads/:id/debug-export', '/api/threads/t-1/debug-export'))).toBe('Angebot Testfirma');
  });

  it('names a mail by its subject', () => {
    expect(nameOf(event('GET /api/inbox/items/:id', '/api/inbox/items/i-1'))).toBe('Rechnung November');
    for (const leaf of ['full', 'thread', 'context', 'audit']) expect(nameOf(event(`GET /api/inbox/items/:id/${leaf}`, `/api/inbox/items/i-1/${leaf}`)), leaf).toBe('Rechnung November');
  });

  it('names a workflow by its name', () => {
    expect(nameOf(event('GET /api/workflows/:id', '/api/workflows/w-1'))).toBe('Wochenbericht');
    expect(nameOf(event('GET /api/workflows/:id/steps', '/api/workflows/w-1/steps'))).toBe('Wochenbericht');
    // Both routes read a person with access's run by the exact id only, so a run whose id merely
    // starts so was not read: no name.
    expect(nameOf(event('GET /api/workflows/:id', '/api/workflows/w'))).toBeUndefined();
    expect(nameOf(event('GET /api/workflows/:id/steps', '/api/workflows/w/steps'))).toBeUndefined();
  });

  it('names a contact by the name in its route only where the CRM knows that exact name, asking no other store', () => {
    const asked: string[] = [];
    const other: string[] = [];
    const known = (names: string[]): TrailNames => ({
      thread: (id) => { other.push(id); return undefined; }, mail: (id) => { other.push(id); return undefined; },
      workflow: (id) => { other.push(id); return undefined; },
      artifact: (id) => { other.push(id); return undefined; }, subject: (id) => { other.push(id); return undefined; },
      contact: (name) => { asked.push(name); return names.includes(name); },
    });
    const deals = (seg: string): TrailEvent => event('GET /api/crm/contacts/:name/deals', `/api/crm/contacts/${seg}/deals`);
    const crm = known(['Anna Muster', 'Anna  Keller']);
    expect(nameOf(deals('Anna%20Muster'), crm)).toBe('Anna Muster');
    expect(nameOf(event('GET /api/crm/contacts/:name/interactions', '/api/crm/contacts/Anna%20Muster/interactions'), crm)).toBe('Anna Muster');
    // A known name that does not show as written (two spaces) is still the contact read.
    expect(nameOf(deals('Anna%20%20Keller'), crm)).toBe('Anna Keller');
    // Names that only show like a known one: a zero-width space, a combining grapheme joiner, a
    // variation selector, another normal form, a Cyrillic letter, a space at the end, a no-break space
    // for the space. Not known: no name.
    asked.length = 0;
    for (const odd of ['Anna%E2%80%8B%20Muster', 'Anna%CD%8F%20Muster', 'Anna%EF%B8%8F%20Muster', '%D0%90nna%20Muster', 'Anna%20Muster%20', 'Anna%C2%A0Muster']) {
      expect(nameOf(deals(odd), crm), odd).toBeUndefined();
    }
    expect(nameOf(deals('M%C3%BCller'), known(['Mu\u0308ller']))).toBeUndefined();
    // The lookup is asked for the name exactly as the handler reads it.
    expect(asked).toContain('Anna\u200b Muster');
    expect(asked).toContain('Anna\u00a0Muster');
    // No lookup, or one that throws: no name.
    expect(nameOf(deals('Anna%20Muster'), { thread: () => undefined, mail: () => undefined, workflow: () => undefined })).toBeUndefined();
    expect(nameOf(deals('Anna%20Muster'), { ...crm, contact: () => { throw new Error('crm down'); } })).toBeUndefined();
    // A masked address is not a name, even where the CRM would answer for the placeholder.
    expect(nameOf(deals('<address>'), known(['<address>']))).toBeUndefined();
    // No other store was asked for any of these.
    expect(other).toEqual([]);
  });

  it('names a file by its path, without a lookup', () => {
    const none: TrailNames = { thread: () => { throw new Error('asked'); }, mail: () => { throw new Error('asked'); }, workflow: () => { throw new Error('asked'); } };
    expect(nameOf(event('GET /api/files/read', '/api/files/read?path=docs%2Fangebot.md'), none)).toBe('docs/angebot.md');
    expect(nameOf(event('GET /api/files/download', '/api/files/download?path=a.pdf'), none)).toBe('a.pdf');
    // Only the `path` value names the file, wherever it stands in the query.
    expect(nameOf(event('GET /api/files/read', '/api/files/read?other=x&path=a.md'), none)).toBe('a.md');
    expect(nameOf(event('GET /api/files/read', '/api/files/read'), none)).toBeUndefined();
  });

  it('gives no name for an object that is gone, a store that throws, or a route that names none', () => {
    expect(nameOf(event('GET /api/threads/:id', '/api/threads/t-gone'))).toBeUndefined();
    expect(nameOf(event('GET /api/threads/:id', '/api/threads/t-1'), { ...names, thread: () => { throw new Error('store closed'); } })).toBeUndefined();
    expect(nameOf(event('GET /api/threads', '/api/threads'))).toBeUndefined();
    expect(nameOf(event('GET /api/threads/:id', null))).toBeUndefined();
  });

  it('names a refused read too, and never a write or a step', () => {
    expect(nameOf(event('GET /api/threads/:id', '/api/threads/t-1', 'refused'))).toBe('Angebot Testfirma');
    expect(nameOf(event('GET /api/threads/:id', '/api/threads/t-1', 'attempt'))).toBeUndefined();
    const step: TrailStep = { kind: 'step', id: 's', action: 'GET /api/threads/:id', target: '/api/threads/t-1', at: '2026-11-28T10:00:00.000Z', person: { email: null, display: null, mandateId: null }, status: 'done' };
    expect(nameReads([step], names)[0]).toBe(step);
  });

  it('names the reads under a run, and leaves a bulk run as it is', () => {
    const plan: TrailPlanRun = {
      kind: 'plan', run: 'plan', id: 'plan:k', key: 'k', trigger: null, startedBy: null, at: '2026-11-28T10:00:00.000Z',
      person: { email: null, display: null, mandateId: null }, status: 'done', writeSteps: 0, entries: [event('GET /api/threads/:id', '/api/threads/t-1')],
    };
    const [out] = nameReads([plan], names) as TrailPlanRun[];
    expect((out!.entries[0] as TrailEvent).name).toBe('Angebot Testfirma');
  });

  it('names an artifact by its title and a knowledge entry by its name at its footprint', () => {
    const more: TrailNames = {
      ...names,
      artifact: (id) => ({ 'e842c045': 'angebot-brunner.md' } as Record<string, string>)[id],
      subject: (id) => ({ 'b6b27d7b-1': 'Anna Keller' } as Record<string, string>)[id],
    };
    expect(nameOf(event('GET /api/artifacts/:id', '/api/artifacts/e842c045'), more)).toBe('angebot-brunner.md');
    expect(nameOf(event('GET /api/subjects/:id/footprint', '/api/subjects/b6b27d7b-1/footprint'), more)).toBe('Anna Keller');
    // Refused reads are named too, as every other kind.
    expect(nameOf(event('GET /api/artifacts/:id', '/api/artifacts/e842c045', 'refused'), more)).toBe('angebot-brunner.md');
    // Gone: the route with its id is all.
    expect(nameOf(event('GET /api/artifacts/:id', '/api/artifacts/gone'), more)).toBeUndefined();
    expect(nameOf(event('GET /api/subjects/:id/footprint', '/api/subjects/gone/footprint'), more)).toBeUndefined();
    // No lookup given, or one that throws: no name.
    expect(nameOf(event('GET /api/artifacts/:id', '/api/artifacts/e842c045'))).toBeUndefined();
    expect(nameOf(event('GET /api/subjects/:id/footprint', '/api/subjects/b6b27d7b-1/footprint'), { ...more, subject: () => { throw new Error('graph closed'); } })).toBeUndefined();
    // The artifact list and the subject list name no one object.
    expect(nameOf(event('GET /api/artifacts', '/api/artifacts'), more)).toBeUndefined();
    // Shown like every name: one line, cut.
    const long = { ...more, artifact: () => `angebot\nbrunner ${'y'.repeat(200)}`, subject: () => `Anna\nKeller ${'y'.repeat(200)}` };
    for (const [e, start] of [
      [event('GET /api/artifacts/:id', '/api/artifacts/x'), 'angebot brunner '],
      [event('GET /api/subjects/:id/footprint', '/api/subjects/x/footprint'), 'Anna Keller '],
    ] as const) {
      const shown = nameOf(e, long)!;
      expect(shown.startsWith(start), start).toBe(true);
      expect(shown, start).toHaveLength(TRAIL_NAME_MAX);
      expect(shown.endsWith('…'), start).toBe(true);
    }
  });

  it('shows a name on one line, without control or format characters, and cuts a long one', () => {
    const odd: TrailNames = { ...names, thread: (id) => (id === 'a' ? 'Zeile\neins\u202Ezwei\u0007' : 'x'.repeat(200)) };
    expect(nameOf(event('GET /api/threads/:id', '/api/threads/a'), odd)).toBe('Zeile eins zwei');
    const long = nameOf(event('GET /api/threads/:id', '/api/threads/b'), odd)!;
    expect([...long]).toHaveLength(TRAIL_NAME_MAX);
    expect(long.endsWith('…')).toBe(true);
    expect(nameOf(event('GET /api/threads/:id', '/api/threads/c'), { ...names, thread: () => '  ' })).toBeUndefined();
  });
});

describe('nameReads: a product read of a bulk run, by the title its run stored', () => {
  const HOST = 'shop.example.myshopify.com';
  const titles: Record<string, Record<string, string>> = { 'run-1': { 'gid://shopify/Product/7': 'Teekanne Blau' } };
  const asked: string[] = [];
  const names: TrailNames = {
    thread: () => undefined, mail: () => undefined, workflow: () => undefined,
    bulkTarget: (runId, key) => { asked.push(`${runId} ${key}`); return titles[runId]?.[key]; },
  };
  const read = (target: string, runId: string | null = 'run-1'): TrailEvent =>
    ({ kind: 'event', id: `event:${target}`, action: 'bulk:read', target, phase: 'read', at: '2026-11-29T10:00:00.000Z', person: { email: null, display: null, mandateId: null }, ...(runId === null ? {} : { runId }) });
  const nameOf = (e: TrailEvent, n: TrailNames = names): string | undefined => (nameReads([e], n)[0] as TrailEvent).name;

  it('the row of a bulk read carries its run, and no other row with a run does', () => {
    const rows = [
      row({ action: 'bulk:read', phase: 'read', correlation_id: newCorrelationId(), run_id: 'run-1', target: `POST ${HOST}/admin/api/2026-10/graphql.json shopify_product_read gid://shopify/Product/7` }),
      // Other rows that carry a run id: a route's read, a refused read, a non-read event, and a step.
      row({ action: 'GET /api/threads/:id', phase: 'read', correlation_id: newCorrelationId(), run_id: 'run-1', target: '/api/threads/t-1' }),
      row({ action: 'GET /api/inbox/items/:id', phase: 'refused', correlation_id: newCorrelationId(), run_id: 'run-1', target: '/api/inbox/items/m-1' }),
      row({ action: 'bulk:approve', phase: 'approved', correlation_id: newCorrelationId(), run_id: 'run-1', target: `host=${HOST}` }),
      row({ action: 'instance:write', phase: 'attempt', correlation_id: newCorrelationId(), run_id: 'run-1', target: 'x' }),
    ];
    const entries = buildTrail(rows, quiet) as (TrailEvent | TrailStep)[];
    expect(entries).toHaveLength(5);
    expect((entries.find((e) => e.action === 'bulk:read') as TrailEvent).runId).toBe('run-1');
    const others = entries.filter((e) => e.action !== 'bulk:read');
    expect(others.map((e) => e.action).sort()).toEqual(['GET /api/inbox/items/:id', 'GET /api/threads/:id', 'bulk:approve', 'instance:write']);
    for (const e of others) expect(e, e.action).not.toHaveProperty('runId');
  });

  it('collects the product keys a page asks the ledger for, by run, and no other read', () => {
    const product = (gid: string): string => `POST ${HOST}/admin/api/2026-10/graphql.json shopify_product_read ${gid}`;
    const keys = bulkReadKeys([
      read(product('gid://shopify/Product/7')),
      read(product('gid://shopify/Product/7')),
      read(product('gid://shopify/Product/9')),
      read(product('gid://shopify/Product/1'), 'run-2'),
      read(product('gid://shopify/Product/5'), null),
      read(`POST ${HOST}/admin/api/2026-10/graphql.json shopify_products_list status:active`),
      read(`POST ${HOST}/admin/api/2026-10/graphql.json shopify_media_read gid://shopify/MediaImage/3`),
      read(`POST ${HOST}/admin/api/2026-10/graphql.json shopify_metafield_read gid://shopify/Product/4`),
    ]);
    expect(new Map([...keys].map(([run, set]) => [run, [...set].sort()]))).toEqual(new Map([
      // An image read's key too: it is named by its product's title and its place.
      ['run-1', ['gid://shopify/MediaImage/3', 'gid://shopify/Product/4', 'gid://shopify/Product/7', 'gid://shopify/Product/9']],
      ['run-2', ['gid://shopify/Product/1']],
    ]));
  });

  it('names a product read by its stored title, asked with the run and the product key', () => {
    asked.length = 0;
    expect(nameOf(read(`POST ${HOST}/admin/api/2026-10/graphql.json shopify_product_read gid://shopify/Product/7`))).toBe('Teekanne Blau');
    expect(asked).toEqual(['run-1 gid://shopify/Product/7']);
  });

  it('names a read of a product\'s metafields by the same stored title, asked with the run and the product key', () => {
    for (const form of ['shopify_metafield_read', 'shopify_metafield_value_read']) {
      asked.length = 0;
      expect(nameOf(read(`POST ${HOST}/admin/api/2026-10/graphql.json ${form} gid://shopify/Product/7`)), form).toBe('Teekanne Blau');
      expect(asked, form).toEqual(['run-1 gid://shopify/Product/7']);
    }
  });

  it('names no list read and no REST read, and asks the ledger nothing for them', () => {
    asked.length = 0;
    expect(nameOf(read(`POST ${HOST}/admin/api/2026-10/graphql.json shopify_products_list status:active`))).toBeUndefined();
    expect(nameOf(read(`POST ${HOST}/admin/api/2026-10/graphql.json shopify_media_list`))).toBeUndefined();
    expect(nameOf(read(`GET api.example.com/v3/items/<key>`))).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it('gives no name for a product the run holds no title for, a read without its run, a ledger that throws, or none', () => {
    expect(nameOf(read(`POST ${HOST}/x shopify_product_read gid://shopify/Product/8`))).toBeUndefined();
    expect(nameOf(read(`POST ${HOST}/x shopify_product_read gid://shopify/Product/7`, null))).toBeUndefined();
    expect(nameOf(read(`POST ${HOST}/x shopify_product_read gid://shopify/Product/7`), { ...names, bulkTarget: () => { throw new Error('ledger closed'); } })).toBeUndefined();
    const { bulkTarget: _gone, ...without } = names;
    expect(nameOf(read(`POST ${HOST}/x shopify_product_read gid://shopify/Product/7`), without)).toBeUndefined();
    // A row of another form (a stray word after the key) names nothing either.
    expect(nameOf(read(`POST ${HOST}/x shopify_product_read gid://shopify/Product/7 extra`))).toBeUndefined();
  });

  it('names an image read by its product\'s title and carries its place as numbers, asked with the run and the image key', () => {
    const IMG = 'gid://shopify/MediaImage/3';
    const asking: string[] = [];
    const images: TrailNames = {
      ...names,
      bulkTarget: (runId, key) => { asking.push(`title ${runId} ${key}`); return key === IMG ? 'Linen Shirt' : undefined; },
      bulkImage: (runId, key) => { asking.push(`image ${runId} ${key}`); return key === IMG ? { n: 2, of: 3, shared: true } : undefined; },
    };
    const got = nameReads([read(`POST ${HOST}/admin/api/2026-10/graphql.json shopify_media_read ${IMG}`)], images)[0] as TrailEvent;
    expect([got.name, got.image]).toEqual(['Linen Shirt', { n: 2, of: 3, shared: true }]);
    expect(asking.sort()).toEqual([`image run-1 ${IMG}`, `title run-1 ${IMG}`]);
    // Without a title, the place alone; a count below the position is not one.
    const bare = nameReads([read(`POST ${HOST}/x shopify_media_read ${IMG}`)], { ...images, bulkTarget: () => undefined, bulkImage: () => ({ n: 4, of: 3 }) })[0] as TrailEvent;
    expect([bare.name, bare.image]).toEqual([undefined, { n: 4 }]);
    // An image the run holds no place for, or a ledger that throws: nothing.
    const none = nameReads([read(`POST ${HOST}/x shopify_media_read ${IMG}`)], { ...images, bulkTarget: () => undefined, bulkImage: () => { throw new Error('closed'); } })[0] as TrailEvent;
    expect(none).not.toHaveProperty('image');
    expect(none).not.toHaveProperty('name');
    // A product read is never given an image's place.
    const productRead = nameReads([read(`POST ${HOST}/x shopify_product_read gid://shopify/Product/7`)], { ...names, bulkImage: () => ({ n: 1 }) })[0] as TrailEvent;
    expect(productRead.name).toBe('Teekanne Blau');
    expect(productRead).not.toHaveProperty('image');
  });

  it('shows a product title like any name: one line, cut at the most', () => {
    const odd: TrailNames = { ...names, bulkTarget: () => `Tee\nkanne ${'x'.repeat(200)}` };
    const shown = nameOf(read(`POST ${HOST}/x shopify_product_read gid://shopify/Product/7`), odd)!;
    expect(shown.startsWith('Tee kanne ')).toBe(true);
    expect([...shown]).toHaveLength(TRAIL_NAME_MAX);
  });
});

describe('a mandate\'s write to a Google file the owner had not named', () => {
  it('stores the mark on the attempt and shows only that step as not named', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-trail-unnamed-'));
    const db = new EngineDb(join(dir, 'engine.db'));
    try {
      const log = new AuditLog(db.getDb());
      const principal: RequestPrincipal = { kind: 'mandate', ...EVA };
      const write = (id: string, targetNamed: boolean | undefined): void => {
        const c = newCorrelationId();
        log.record({ principal, correlationId: c, action: 'google_docs:replace', target: `google_docs replace document=${id}`, phase: 'attempt', ...(targetNamed !== undefined ? { targetNamed } : {}) });
        log.record({ principal, correlationId: c, action: 'google_docs:replace', target: `google_docs replace document=${id}`, phase: 'returned' });
      };
      write('doc-not-named-01', false);
      write('doc-named-000001', true);
      write('doc-before-mark1', undefined);
      const stored = db.getDb().prepare("SELECT target, target_named FROM audit_log WHERE phase = 'attempt' ORDER BY id").all();
      expect(stored).toEqual([
        { target: 'google_docs replace document=doc-not-named-01', target_named: 0 },
        { target: 'google_docs replace document=doc-named-000001', target_named: 1 },
        { target: 'google_docs replace document=doc-before-mark1', target_named: null },
      ]);
      const { rows, complete } = readTrailPage(db.getDb(), { limit: 50 });
      const steps = buildTrail(rows, quiet, { complete }).filter((e): e is TrailStep => e.kind === 'step');
      const marked = steps.filter((s) => s.unnamed === true).map((s) => s.target);
      expect(marked).toEqual(['google_docs replace document=doc-not-named-01']);
      expect(steps).toHaveLength(3);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * A headless run of a saved workflow (what a schedule starts): step 1 reads a page, step 2 asks to
 * read a page on a host nobody named. Nobody is there to ask, so the read is refused, and the step
 * fails for it: it would otherwise complete on a source it never read.
 *
 * Real: `runSavedWorkflow`, the runner, the runtime adapter, the step agents and their origin check,
 * and the declarations of `http_request`. Mocked: the LLM and the handler of `http_request`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic { beta = { messages: { stream: () => ({}) } }; }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});

const { mockProcess } = vi.hoisted(() => ({ mockProcess: vi.fn() }));
vi.mock('./stream.js', () => ({
  StreamProcessor: vi.fn().mockImplementation(function (this: { process: typeof mockProcess }) {
    this.process = mockProcess;
  }),
}));

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createToolContext } from './tool-context.js';
import { RunHistory } from './run-history.js';
import { EngineDb } from './engine-db.js';
import { AuditLog } from './audit-log.js';
import { runSavedWorkflow, _resetPipelineStore } from '../tools/builtin/pipeline.js';
import { httpRequestTool } from '../tools/builtin/http.js';
import type { LynoxUserConfig, ToolEntry } from '../types/index.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from './request-principal.js';
import { STEP_READ_REFUSED_ERROR, failedOnlyOnRefusedReads, type Manifest } from '../types/orchestration.js';
import { runManifest } from '../orchestrator/runner.js';
import { newRunTaint } from '../orchestrator/runtime-adapter.js';
import { originRunNotice, type OriginRefusal } from './origin-notices.js';
import type { UntrustedCause } from './untrusted-signals.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const CONFIG = { api_key: 'test-key', durable_memory_enabled: false } as unknown as LynoxUserConfig;
const PAGE = 'https://news.example.org/today';
const NEW_HOST = 'https://source.example.net/report';
const OTHER_HOST = 'https://other.example.org/b';

let seq = 0;
const get = (url: string) => ({
  content: [{ type: 'tool_use' as const, id: `tu_${++seq}`, name: 'http_request', input: { url } }],
  stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5 },
});
const say = (text: string) => ({ content: [{ type: 'text' as const, text }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } });

let dir: string;
let history: RunHistory;
let db: EngineDb;

beforeEach(() => {
  mockProcess.mockReset();
  _resetPipelineStore();
  dir = mkdtempSync(join(tmpdir(), 'lynox-sched-read-'));
  history = new RunHistory(join(dir, 'history.db'));
  db = new EngineDb(join(dir, 'engine.db'));
  history.setVerbGraph(db);
});

afterEach(() => {
  history.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const MANDATE: RequestPrincipal = { kind: 'mandate', email: 'eva@example.com', mandateId: 'M-1' };

/** `http_request` with its real declarations; what its handler was asked for lands in `sent`. */
function httpTool(sent: string[], answer = 'news text'): ToolEntry {
  return {
    ...(httpRequestTool as unknown as ToolEntry),
    handler: async (input: { url: string }) => { sent.push(input.url); return answer; },
  } as unknown as ToolEntry;
}

/** With the actor trail, without which a call of someone other than the owner reads nothing. */
const context = () => Object.assign(createToolContext(CONFIG), { auditLog: new AuditLog(db.getDb()) });

const STEPS = [
  { id: 'read', task: 'Read the news page', tools: ['http_request'] },
  { id: 'fetch', task: 'Read the source and report', tools: ['http_request'], input_from: ['read'] },
  { id: 'send', task: 'Send the report', tools: ['http_request'], input_from: ['fetch'] },
];

/** `takenIn`: what the chat that saved the workflow had read; 'none' unless a case says otherwise,
 *  `null` for a save that records nothing. */
function run(o: { onFailure?: 'stop' | 'continue'; principal?: RequestPrincipal; answer?: string; sent?: string[]; steps?: unknown[]; seed?: 'external-tool'; takenIn?: UntrustedCause | null } = {}) {
  history.insertPlannedPipeline({
    id: 'wf', name: 'Research', goal: 'g', steps: o.steps ?? STEPS, reasoning: '', estimatedCost: 0, createdAt: new Date().toISOString(), executed: false,
    executionMode: 'orchestrated', template: true, mode: 'autonomous', parameters: [], on_failure: o.onFailure ?? 'stop',
  } as never, OWNER_PRINCIPAL, undefined, undefined, o.takenIn === null ? undefined : (o.takenIn ?? 'none'));
  return runSavedWorkflow('wf', history, CONFIG, undefined, {
    principal: o.principal ?? OWNER_PRINCIPAL, tools: [httpTool(o.sent ?? [], o.answer)], toolContext: context(), ...(o.seed !== undefined ? { seed: o.seed } : {}),
  });
}
/** Step one reads its page, step two asks for the host nobody named and answers all the same. */
const refusedInStepTwo = (): void => {
  mockProcess
    .mockResolvedValueOnce(get(PAGE)).mockResolvedValueOnce(say('read'))
    .mockResolvedValueOnce(get(NEW_HOST)).mockResolvedValueOnce(say('Report written.'));
};

describe('a step of a run nobody watches that is refused a page', () => {
  it.each([['the owner', OWNER_PRINCIPAL], ['a person with access', MANDATE]] as const)('fails and ends the run before the next step, for %s', async (_who, principal) => {
    const sent: string[] = [];
    refusedInStepTwo();
    const result = await run({ principal, sent });
    expect({ sent, result }).toMatchObject({ sent: [PAGE], result: { ok: true, status: 'failed' } });
    // Two turns each for two steps: the third step never started.
    expect(mockProcess).toHaveBeenCalledTimes(4);
    expect(result).toMatchObject({ ok: true, status: 'failed', error: STEP_READ_REFUSED_ERROR });
    expect(result.originRefusals).toMatchObject([{ noun: 'page', targets: { values: ['source.example.net'], unreadable: false } }]);
    // What the first step did stays in the run's record; no error names the host.
    const steps = history.getPipelineStepResults(result.runId!);
    expect(steps.map((s) => [s.step_id, s.status])).toEqual([['read', 'completed'], ['fetch', 'failed']]);
    expect(JSON.stringify([result.error, result.stepErrors, steps.map((s) => s.error)])).not.toContain('source.example');
  });

  it('fails and lets the next step run where the workflow goes on after a failure', async () => {
    refusedInStepTwo();
    mockProcess.mockResolvedValueOnce(say('sent'));
    const result = await run({ onFailure: 'continue' });
    expect(mockProcess).toHaveBeenCalledTimes(5);
    expect(result.stepErrors).toMatchObject([{ stepId: 'fetch', error: STEP_READ_REFUSED_ERROR }]);
  });

  it.each([['only that', 'done', true], ['another step beside it fails too', 'fail', undefined]] as const)('says whether it is all the run failed on: %s', async (_what, beside, only) => {
    // Both steps run in one phase, under `on_failure: stop`: the run's error is the first failure alone.
    const steps = [{ id: 'a', task: 'Read the source', tools: ['http_request'] }, { id: 'b', task: 'Write the summary', tools: ['http_request'] }];
    mockProcess.mockImplementation(async () => {
      const turn = mockProcess.mock.calls.length;
      if (turn === 1) return get(NEW_HOST);
      if (turn === 2) { await new Promise((r) => { setTimeout(r, 200); }); if (beside === 'fail') throw new Error('provider down'); }
      return say('done');
    });
    const result = await run({ steps, seed: 'external-tool' });
    expect(result).toMatchObject({ status: 'failed', error: STEP_READ_REFUSED_ERROR, stepErrors: [] });
    expect(result.readsRefusedOnly).toBe(only);
    expect(history.getPipelineStepResults(result.runId!).filter((r) => r.status === 'failed')).toHaveLength(beside === 'fail' ? 2 : 1);
  });

  it('does not count as all the run failed on when a step beside it reports the very sentence of a refused page', async () => {
    mockProcess.mockImplementation(async () => {
      const turn = mockProcess.mock.calls.length;
      if (turn === 1) return get(NEW_HOST);
      if (turn === 2) {
        await new Promise((r) => { setTimeout(r, 200); });
        return { content: [{ type: 'tool_use' as const, id: 'tu_fail', name: 'fail_step', input: { reason: STEP_READ_REFUSED_ERROR } }], stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5 } };
      }
      return say('done');
    });
    const result = await run({ steps: [{ id: 'a', task: 'Read the source', tools: ['http_request'] }, { id: 'b', task: 'Write the summary', tools: ['http_request'] }], seed: 'external-tool' });
    expect(history.getPipelineStepResults(result.runId!).filter((r) => r.status === 'failed')).toHaveLength(2);
    expect(result.readsRefusedOnly).toBeUndefined();
  });

  it('does not count as all the run failed on when the same step also reported a failure, in no word of its reason', async () => {
    const reason = 'The mail server rejected the login';
    mockProcess.mockResolvedValueOnce(get(NEW_HOST)).mockResolvedValueOnce({
      content: [{ type: 'tool_use' as const, id: 'tu_fail', name: 'fail_step', input: { reason } }], stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5 },
    }).mockResolvedValue(say('done'));
    const result = await run({ steps: [{ id: 'a', task: 'Read the source and mail it', tools: ['http_request'] }], seed: 'external-tool' });
    const said = `${STEP_READ_REFUSED_ERROR} The step also reported a failure, which can be about this page or about something else.`;
    expect(result).toMatchObject({ status: 'failed', error: said });
    expect(result.readsRefusedOnly).toBeUndefined();
    // The diagnosis reads the step's row.
    expect(history.getPipelineStepResults(result.runId!).map((r) => r.error)).toEqual([said]);
    expect(JSON.stringify(result)).not.toContain(reason);
  });

  it('CONTROL: a page that answers with an error is no refusal: the step completes as before', async () => {
    mockProcess.mockResolvedValueOnce(get(PAGE)).mockResolvedValueOnce(say('The page is gone.')).mockResolvedValue(say('ok'));
    const result = await run({ answer: 'HTTP 404 Not Found' });
    expect(result).toMatchObject({ ok: true, status: 'completed', stepErrors: [] });
    expect(result.originRefusals).toBeUndefined();
  });

  it('CONTROL: a refused send alone does not fail the step', async () => {
    mockProcess
      .mockResolvedValueOnce(get(PAGE)).mockResolvedValueOnce(say('read'))
      .mockResolvedValueOnce({ ...get(NEW_HOST), content: [{ type: 'tool_use', id: 'tu_post', name: 'http_request', input: { url: NEW_HOST, method: 'POST', body: '{}' } }] })
      .mockResolvedValue(say('done'));
    const result = await run();
    expect(result.status).toBe('completed');
    expect((result.originRefusals ?? []).every((r) => r.noun !== 'page')).toBe(true);
  });
});

describe('a run of a saved workflow whose origin nothing records', () => {
  /** Step one asks for a page on a host nobody named, then answers all the same. */
  const readsFirst = (): void => {
    mockProcess.mockResolvedValueOnce(get(PAGE)).mockResolvedValueOnce(say('read')).mockResolvedValue(say('done'));
  };
  /** Steps that name the page's host, as the workflow's stamp preview would list it. */
  const NAMING = [{ id: 'read', task: `Read ${PAGE}`, tools: ['http_request'] }];
  const LONG = 'QmFzZTY0IGVuY29kZWQgZGF0YSB0aGF0IGlzIGxvbmcgZW5vdWdoIHRvIGJlIGZsYWdnZWQ';
  const readsWith = (input: Record<string, unknown>): void => {
    mockProcess.mockResolvedValueOnce({ ...get(PAGE), content: [{ type: 'tool_use', id: `tu_${++seq}`, name: 'http_request', input }] })
      .mockResolvedValueOnce(say('read')).mockResolvedValue(say('done'));
  };

  it('starts as after outside content: its first read is refused, and the notice names the owner\'s way, in German and in English', async () => {
    const sent: string[] = [];
    readsFirst();
    const result = await run({ takenIn: null, sent, steps: NAMING });
    expect({ sent, status: result.status, error: result.error }).toEqual({ sent: [], status: 'failed', error: STEP_READ_REFUSED_ERROR });
    expect(result.originRefusals).toHaveLength(1);
    const [refusal] = result.originRefusals!;
    expect(refusal).toMatchObject({ noun: 'page', targets: { values: ['news.example.org'], unreadable: false }, reason: 'originUnrecorded' });
    expect(originRunNotice('Weekly', refusal!, 'de')).toBe(DE_UNRECORDED);
    expect(originRunNotice('Weekly', refusal!, 'en')).toBe(EN_UNRECORDED);
  });

  it('names no way through the stamp for a host its steps do not name: the stamp would not list it', async () => {
    readsFirst();
    const result = await run({ takenIn: null, steps: [STEPS[0]] });
    expect(result.status).toBe('failed');
    expect(result.originRefusals).toHaveLength(1);
    expect(result.originRefusals![0]!.reason).toBeUndefined();
  });

  it.each([
    ['an address that may carry data', { url: `${PAGE}/${LONG}` }, 'data'],
    ['headers that may carry data', { url: PAGE, headers: { 'X-Note': LONG } }, 'headerData'],
  ] as const)('keeps its own reason for a read with %s, on a host its steps name', async (_what, input, reason) => {
    readsWith(input);
    const result = await run({ takenIn: null, steps: NAMING });
    expect(result.originRefusals).toHaveLength(1);
    expect(result.originRefusals![0]!.reason).toBe(reason);
  });

  it('names no owner\'s way in a run for a person the owner let in', async () => {
    readsFirst();
    const result = await run({ takenIn: null, steps: NAMING, principal: MANDATE });
    expect(result.status).toBe('failed');
    expect(result.originRefusals).toHaveLength(1);
    expect(result.originRefusals![0]!.reason).toBeUndefined();
    expect(originRunNotice('Weekly', result.originRefusals![0]!, 'en')).not.toContain('Review sites');
  });

  it('CONTROL: one a save marked clean runs clean: its first read goes through', async () => {
    const sent: string[] = [];
    readsFirst();
    const result = await run({ takenIn: 'none', sent, steps: [STEPS[0]] });
    expect({ sent, status: result.status }).toEqual({ sent: [PAGE], status: 'completed' });
    expect(result.originRefusals).toBeUndefined();
  });

  it('CONTROL: one a save marked as after outside content stays so, and its notice gives no reason of its own', async () => {
    readsFirst();
    const result = await run({ takenIn: 'conversation', steps: NAMING });
    expect(result.status).toBe('failed');
    expect(result.originRefusals).toHaveLength(1);
    expect(result.originRefusals![0]!.reason).toBeUndefined();
    expect(originRunNotice('Weekly', result.originRefusals![0]!, 'en')).not.toContain('Review sites');
  });

  it('CONTROL: where the scheduling trigger had read outside content too, its notice gives no reason of its own', async () => {
    readsFirst();
    const result = await run({ takenIn: null, seed: 'external-tool', steps: NAMING });
    expect(result.originRefusals).toHaveLength(1);
    expect(result.originRefusals![0]!.reason).toBeUndefined();
  });
});

const DE_UNRECORDED = 'Der Trigger "Weekly" hat die Seite auf "news.example.org" nicht gelesen: Woher sein Workflow stammt, ist nicht vermerkt, weil er vor einem Update gespeichert wurde. Darum gilt diese Adresse als nicht von dir genannt. Öffne den Workflow unter Automation → Workflows und wähle „Seiten prüfen“. Seiten, die du dort bestätigst, gelten danach als von dir genannt. Ein Lauf ohne dich kann nicht nachfragen. Soll die Seite trotzdem gelesen werden, bitte lynox im Chat darum, dann fragt lynox dich.';
const EN_UNRECORDED = 'The trigger "Weekly" did not read the page on "news.example.org": where its workflow comes from is not recorded, because it was saved before an update, so this address counts as not named by you. Open the workflow under Automation → Workflows and choose “Review sites”. Sites you confirm there then count as named by you. A run without you cannot ask. If the page should be read anyway, ask lynox in the chat, and lynox will ask you.';

/** A run of a manifest the way a headless run seeds one: after outside content, with no one to ask. */
async function manifestRun(agents: unknown[], o: { watched?: boolean; prompt?: 'no'; principal?: RequestPrincipal; execution?: 'parallel' } = {}) {
  const refusals: OriginRefusal[] = [];
  const taint = newRunTaint();
  taint.seeded = 'external-tool';
  taint.onOriginRefused = (r) => { refusals.push(r); };
  if (o.watched !== true) taint.failOnRefusedRead = true;
  const asked: string[] = [];
  const state = await runManifest({
    manifest_version: '1.1', name: 'm', triggered_by: 'test', context: {}, agents, gate_points: [], on_failure: 'continue', execution: o.execution ?? 'sequential',
  } as unknown as Manifest, CONFIG, {
    source: { kind: 'adhoc' }, principal: o.principal ?? OWNER_PRINCIPAL, parentTools: [httpTool([])], parentToolContext: context(), runTaint: taint,
    ...(o.prompt !== undefined ? { parentPrompt: { parentPromptUser: async (q: string) => { asked.push(q); return 'Deny'; } } as never } : {}),
  });
  return { state, refusals, asked, errors: Object.fromEntries([...state.outputs.values()].map((s) => [s.stepId, s.error])) };
}
const inline = (id: string, task: string) => ({ id, agent: id, runtime: 'inline', task, tools: ['http_request'] });
describe('which step a refused page fails', () => {
  it('the one that was refused, not the one beside it in the same phase', async () => {
    let first = true;
    mockProcess.mockImplementation(async () => { if (first) { first = false; return get(NEW_HOST); } return say('done'); });
    const r = await manifestRun([inline('a', 'Read'), inline('b', 'Write')], { execution: 'parallel' });
    expect(r.refusals).toHaveLength(1);
    expect(Object.values(r.errors).filter((e) => e === STEP_READ_REFUSED_ERROR)).toHaveLength(1);
    expect(Object.values(r.errors).filter((e) => e === undefined)).toHaveLength(1);
  });

  // Under `continue` the run has no error of its own: only what each step failed on tells.
  it.each([
    ['only refused pages', [() => get(NEW_HOST), () => say('done'), () => get(OTHER_HOST), () => say('done')], true],
    ['another failure before a refused page', [() => { throw new Error('provider down'); }, () => get(NEW_HOST), () => say('done')], false],
    ['a page refused to a step that also reported a failure, after one that did not', [() => get(NEW_HOST), () => say('done'), () => get(OTHER_HOST),
      () => ({ content: [{ type: 'tool_use' as const, id: 'tu_fail', name: 'fail_step', input: { reason: 'The mail server rejected the login' } }], stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5 } })], false],
  ])('says whether refused pages are all it failed on when it goes on: %s', async (_what, turns, only) => {
    mockProcess.mockImplementation(async () => (turns[mockProcess.mock.calls.length - 1] ?? (() => say('done')))());
    const r = await manifestRun([inline('a', 'Read'), inline('b', 'Read more')]);
    expect(Object.values(r.errors).filter((e) => e !== undefined)).toHaveLength(2);
    expect(r.state.error).toBeUndefined();
    expect(failedOnlyOnRefusedReads(r.state)).toBe(only);
  });

  it('the step that holds a nested run whose step was refused', async () => {
    mockProcess.mockResolvedValueOnce(get(NEW_HOST)).mockResolvedValue(say('done'));
    const r = await manifestRun([{ id: 'outer', agent: 'outer', runtime: 'pipeline', pipeline: [{ id: 'inner', task: 'Read', tools: ['http_request'] }] }]);
    expect(r.refusals).toHaveLength(1);
    expect(r.errors).toEqual({ outer: STEP_READ_REFUSED_ERROR });
  });

  // The outer step then fails as any nested run does, with the nested run's first error in its own.
  it('a nested run that failed on something else too does not count as refused pages alone', async () => {
    mockProcess.mockImplementation(async () => {
      const turn = mockProcess.mock.calls.length;
      if (turn === 1) return get(NEW_HOST);
      if (turn === 2) { await new Promise((r) => { setTimeout(r, 200); }); throw new Error('provider down'); }
      return say('done');
    });
    const r = await manifestRun([{ id: 'outer', agent: 'outer', runtime: 'pipeline', pipeline: [{ id: 'x', task: 'Read', tools: ['http_request'] }, { id: 'y', task: 'Write', tools: ['http_request'] }] }]);
    expect(r.errors['outer']).toBe(`Nested pipeline "outer" failed: ${STEP_READ_REFUSED_ERROR}`);
    expect(failedOnlyOnRefusedReads(r.state)).toBe(false);
  });

  it('CONTROL: none in a run a person watches', async () => {
    mockProcess.mockResolvedValueOnce(get(NEW_HOST)).mockResolvedValue(say('done'));
    const r = await manifestRun([inline('a', 'Read')], { watched: true });
    expect(r.refusals).toHaveLength(1);
    expect(r.errors).toEqual({ a: undefined });
  });

  it('one of a run for a person with access, whom no one asks either', async () => {
    mockProcess.mockResolvedValueOnce(get(NEW_HOST)).mockResolvedValue(say('done'));
    const r = await manifestRun([inline('a', 'Read')], { principal: MANDATE });
    expect(r.refusals).toMatchObject([{ noun: 'page', asksNoOne: true }]);
    // Their chat asks no one either: the notice names the page, and offers no question there.
    for (const lang of ['de', 'en'] as const) {
      const line = originRunNotice('Research', r.refusals[0]!, lang);
      expect(line).toContain('source.example.net');
      expect(line).not.toMatch(/fragt lynox dich|lynox will ask you/);
      expect(originRunNotice('Research', { ...r.refusals[0]!, asksNoOne: undefined }, lang)).toMatch(/fragt lynox dich|lynox will ask you/);
    }
    expect(r.errors).toEqual({ a: STEP_READ_REFUSED_ERROR });
  });

  it('none when the owner was asked and said no', async () => {
    mockProcess.mockResolvedValueOnce(get(NEW_HOST)).mockResolvedValue(say('done'));
    const r = await manifestRun([inline('a', 'Read')], { prompt: 'no' });
    expect(r.asked).toHaveLength(1);
    expect(r.refusals).toEqual([]);
    expect(r.errors).toEqual({ a: undefined });
  });

  it('a person with access in their own chat reads the refusal there: it is not reported to the run', async () => {
    mockProcess.mockResolvedValueOnce(get(NEW_HOST)).mockResolvedValue(say('done'));
    const r = await manifestRun([inline('a', 'Read')], { prompt: 'no', principal: MANDATE });
    expect(r.refusals).toEqual([]);
    expect(r.errors).toEqual({ a: undefined });
  });
});

it('a run that ended on an error of its own did not fail on a refused page alone', () => {
  expect(failedOnlyOnRefusedReads({ error: 'Budget exceeded', onlyRefusedReads: true })).toBe(false);
  expect(failedOnlyOnRefusedReads({ error: STEP_READ_REFUSED_ERROR, onlyRefusedReads: true })).toBe(true);
  expect(failedOnlyOnRefusedReads({})).toBe(false);
});

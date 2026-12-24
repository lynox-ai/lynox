import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { WorkerLoop } from './worker-loop.js';
import { WORKER_NOTICES } from './worker-notices.js';
import { planChatUnreadable, chatsGone, chatsNotEveryGrantReads, chatsReaderCannotRead, workflowHiddenFromReader, type PlanOriginReads, type ReaderReads } from './plan-chat-words.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from './request-principal.js';
import { noteMemberConnection, runCollectingMemberNotes } from './member-connection-notes.js';
import type { Engine } from './engine.js';
import type { Containment } from './containment.js';
import type { NotificationMessage, NotificationRouter } from './notification-router.js';
import type { PlannedPipeline } from '../types/pipeline.js';
import type { TriggerRecord } from '../types/index.js';

// A plan on a workflow that is not saved carries the words of the chats its workflow ran from.
// One rule says whether a reader may read them: the trigger routes give such a reader the row
// without them, and the worker loop's pushes to every person with access name the plan otherwise.

const CLOSED = 'chat-closed';
const OPEN = 'chat-open';
const containment = { containedThreadIds: (ids: readonly string[]) => new Set(ids.filter((id) => id === CLOSED)) } as unknown as Containment;

function reads(origins: string[], opts?: { template?: boolean; runOf?: Record<string, string>; throws?: boolean; wrote?: Record<string, string[]>; wroteThrows?: boolean }): PlanOriginReads {
  return {
    getWorkflowExact: () => ({ id: 'wf-1', template: opts?.template ?? false }) as unknown as PlannedPipeline,
    getWorkflowOriginChats: () => {
      if (opts?.throws === true) throw new Error('history.db is gone');
      return origins;
    },
    getPipelineRunOrigins: (ids) => new Map(ids.flatMap((id) => (opts?.runOf?.[id] !== undefined ? [[id, opts.runOf[id]!] as [string, string]] : []))),
    getContentChats: (kind, rowId) => {
      if (opts?.wroteThrows === true) throw new Error('engine.db read failed');
      return opts?.wrote?.[`${kind}:${rowId}`] ?? [];
    },
  };
}
const WORKFLOW_PLAN = { id: 'p-1', effect: 'run_workflow', pipeline_id: 'wf-1' } as const;
const AGENT_PLAN = { id: 'p-2', effect: 'run_agent', pipeline_id: undefined } as const;
const GONE = 'chat-gone';
/** Every chat but `GONE` stands. */
const standing = (chats: readonly string[]): ReadonlySet<string> => new Set(chats.filter((id) => id === GONE));
const grants = (h: PlanOriginReads) => ({ unreadable: (chats: readonly string[]) => chatsNotEveryGrantReads(h, containment, chats), gone: standing });

describe('planChatUnreadable, the one rule', () => {
  it('hides the words of a plan whose workflow ran from a chat the reader may not read', () => {
    const h = reads([OPEN, CLOSED]);
    expect(planChatUnreadable(WORKFLOW_PLAN, h, grants(h))).toBe(true);
  });

  it('reads a plan whose workflow ran only from chats the reader may read, or from none', () => {
    expect(planChatUnreadable(WORKFLOW_PLAN, reads([OPEN]), grants(reads([OPEN])))).toBe(false);
    expect(planChatUnreadable(WORKFLOW_PLAN, reads([]), grants(reads([])))).toBe(false);
  });

  it('reads a plan on a saved workflow whole, whatever chat it ran from', () => {
    const h = reads([CLOSED], { template: true });
    expect(planChatUnreadable(WORKFLOW_PLAN, h, grants(h))).toBe(false);
    // The definition the caller already read decides, not a second read.
    expect(planChatUnreadable(WORKFLOW_PLAN, reads([CLOSED]), grants(reads([CLOSED])), { workflow: { template: true } as unknown as PlannedPipeline })).toBe(false);
  });

  it('hides the words of a plan on a saved workflow that was written in a chat the reader may not read', () => {
    const h = reads([], { template: true, wrote: { 'workflow:wf-1': [CLOSED] } });
    expect(planChatUnreadable(WORKFLOW_PLAN, h, grants(h))).toBe(true);
    // Saved or not, the chats that wrote it count; and the definition the caller read does not lift that.
    expect(planChatUnreadable(WORKFLOW_PLAN, h, grants(h), { workflow: { template: true } as unknown as PlannedPipeline })).toBe(true);
    const open = reads([CLOSED], { template: true, wrote: { 'workflow:wf-1': [OPEN] } });
    expect(planChatUnreadable(WORKFLOW_PLAN, open, grants(open))).toBe(false);
  });

  it('judges by the chats a list read for the workflow, and reads a workflow the list has no entry for on its own', () => {
    // The list read says the workflow ran from a closed chat; the plan's own read is never asked.
    const never = reads([], { throws: true });
    expect(planChatUnreadable(WORKFLOW_PLAN, never, grants(never), { workflow: undefined, originChats: new Map([['wf-1', [OPEN, CLOSED]]]) })).toBe(true);
    expect(planChatUnreadable(WORKFLOW_PLAN, never, grants(never), { workflow: undefined, originChats: new Map([['wf-1', [OPEN]]]) })).toBe(false);
    // No entry for the workflow: its own read decides, and one that fails hides the words.
    const own = reads([CLOSED]);
    expect(planChatUnreadable(WORKFLOW_PLAN, own, grants(own), { workflow: undefined, originChats: new Map([['wf-other', []]]) })).toBe(true);
    expect(planChatUnreadable(WORKFLOW_PLAN, never, grants(never), { workflow: undefined, originChats: new Map() })).toBe(true);
  });

  it('hides the words of a plan on a saved workflow that was itself written in a chat the reader may not read', () => {
    const h = reads([], { template: true, wrote: { 'trigger:p-1': [CLOSED] } });
    expect(planChatUnreadable(WORKFLOW_PLAN, h, grants(h))).toBe(true);
  });

  it('hides the words of a plan whose workflow was written in a chat the reader may not read, though it never ran from there', () => {
    const h = reads([], { wrote: { 'workflow:wf-1': [OPEN, CLOSED] } });
    expect(planChatUnreadable(WORKFLOW_PLAN, h, grants(h))).toBe(true);
    const open = reads([], { wrote: { 'workflow:wf-1': [OPEN] } });
    expect(planChatUnreadable(WORKFLOW_PLAN, open, grants(open))).toBe(false);
  });

  it('judges a plan that runs no workflow by the chats that wrote it', () => {
    const closed = reads([CLOSED], { wrote: { 'trigger:p-2': [CLOSED] } });
    expect(planChatUnreadable(AGENT_PLAN, closed, grants(closed))).toBe(true);
    const open = reads([CLOSED], { wrote: { 'trigger:p-2': [OPEN] } });
    expect(planChatUnreadable(AGENT_PLAN, open, grants(open))).toBe(false);
    // A workflow it names but does not run does not count.
    const names = reads([CLOSED], { wrote: { 'workflow:wf-1': [CLOSED] } });
    expect(planChatUnreadable({ id: 'p-2', effect: 'run_agent', pipeline_id: 'wf-1' }, names, grants(names))).toBe(false);
    expect(planChatUnreadable({ id: 'p-3', effect: 'run_workflow', pipeline_id: '' }, names, grants(names))).toBe(false);
  });

  it('hides the words of a plan written in a chat that is gone, and judges a run\'s gone chat as before', () => {
    const wrote = reads([], { wrote: { 'trigger:p-2': [GONE] } });
    expect(planChatUnreadable(AGENT_PLAN, wrote, grants(wrote))).toBe(true);
    const ran = reads([GONE]);
    expect(planChatUnreadable(WORKFLOW_PLAN, ran, grants(ran))).toBe(false);
  });

  it('hides the words when there is no history, or a read of it fails', () => {
    expect(planChatUnreadable(WORKFLOW_PLAN, undefined, { unreadable: () => new Set(), gone: () => new Set() })).toBe(true);
    expect(planChatUnreadable(AGENT_PLAN, undefined, { unreadable: () => new Set(), gone: () => new Set() })).toBe(true);
    const h = reads([OPEN], { throws: true });
    expect(planChatUnreadable(WORKFLOW_PLAN, h, grants(h))).toBe(true);
    const w = reads([], { wroteThrows: true });
    expect(planChatUnreadable(AGENT_PLAN, w, grants(w))).toBe(true);
  });
});

describe('chatsGone', () => {
  it('names the ids no chat stands under and an empty id; every id without a thread store or when the read fails', () => {
    const threads = { getThread: (id: string) => (id === OPEN ? { id } : undefined) };
    expect([...chatsGone(threads, [OPEN, GONE, ''])].sort()).toEqual(['', GONE].sort());
    expect([...chatsGone(null, [OPEN])]).toEqual([OPEN]);
    expect([...chatsGone({ getThread: () => { throw new Error('read failed'); } }, [OPEN])]).toEqual([OPEN]);
  });
});

describe('chatsNotEveryGrantReads', () => {
  it('names every contained chat, an empty id, and a workflow run started from a contained chat', () => {
    const h = reads([], { runOf: { 'run-9': CLOSED, 'run-8': OPEN } });
    expect([...chatsNotEveryGrantReads(h, containment, [OPEN, CLOSED, '', 'run-9', 'run-8'])].sort()).toEqual(['', CLOSED, 'run-9'].sort());
  });
});

describe('chatsReaderCannotRead, one person\'s reading', () => {
  const EVA = { kind: 'mandate' as const, email: 'eva@kanzlei.example', mandateId: 'G-EVA' };
  const threads = { getThread: (id: string) => ({ 'chat-closed': { created_by: 'owner' }, 'chat-eva': { created_by: 'mandate:eva@kanzlei.example' } } as Record<string, { created_by: string }>)[id] };
  const both = { containedThreadIds: (ids: readonly string[]) => new Set(ids.filter((id) => id === CLOSED || id === 'chat-eva')) } as unknown as Containment;

  it('names another\'s contained chat, an empty id, and a workflow run started from one; not their own nor an open one', () => {
    const h = reads([], { runOf: { 'run-9': CLOSED } });
    expect([...chatsReaderCannotRead(EVA, h, both, threads, [OPEN, CLOSED, 'chat-eva', '', 'run-9'])].sort()).toEqual(['', CLOSED, 'run-9'].sort());
  });

  it('names nothing for the owner', () => {
    expect(chatsReaderCannotRead(OWNER_PRINCIPAL, reads([]), both, threads, [CLOSED, ''])).toEqual(new Set());
  });

  it('reads an id as its own chat when there is no history to map it', () => {
    expect([...chatsReaderCannotRead(EVA, undefined, both, threads, [CLOSED, 'chat-eva'])]).toEqual([CLOSED]);
  });
});

describe('the trigger routes and the worker loop\'s pushes follow the same rule', () => {
  const body = (file: string, head: string): string => {
    const src = readFileSync(new URL(file, import.meta.url), 'utf8');
    const at = src.indexOf(head);
    expect(at, `${head} in ${file}`).toBeGreaterThan(-1);
    return src.slice(at, src.indexOf('\n  }\n', at));
  };

  it('both call planChatUnreadable, and nothing else reads the chats a workflow ran from', () => {
    expect(body('../server/http-api.ts', '  private _planChatUnreadable(')).toMatch(/\bplanChatUnreadable\(trigger, /);
    expect(body('./worker-loop.ts', '  #planHiddenFrom(')).toMatch(/\bplanChatUnreadable\(task, /);
    expect(body('./worker-loop.ts', '  #planNameFor(')).toMatch(/this\.#planHiddenFrom\(task, reader\)/);
    // One person's reading: the route's and a push's to that person alone.
    expect(body('../server/http-api.ts', '  private _unreadableChatsOnly(')).toMatch(/\bchatsReaderCannotRead\(principal, /);
    expect(body('../server/http-api.ts', '  private _unreadableChats(')).toMatch(/this\._unreadableChatsOnly\(principal, threadIds\)/);
    expect(body('./worker-loop.ts', '  #planHiddenFrom(')).toMatch(/\bchatsReaderCannotRead\(reader, /);
    // A chat that wrote a plan's words and is gone counts as unreadable, on both sides.
    expect(body('../server/http-api.ts', '  private _planChatUnreadable(')).toMatch(/gone: \(chats\) => chatsGone\(this\.engine\?\.getThreadStore\(\), chats\)/);
    expect(body('./worker-loop.ts', '  #planHiddenFrom(')).toMatch(/gone: \(chats\) => chatsGone\(this\.engine\.getThreadStore\(\), chats\)/);
    // The question's thread and push are named for the person the run is for.
    const questions = body('./worker-loop.ts', '  #workflowQuestions(');
    expect(questions).toMatch(/const name = this\.#planNameFor\(task, runAs\);/);
    expect(questions).toMatch(/\n\s+title: othersPlan \? [^\n]+ : name,\n/);
    // The line above the question leaves a replaced name out instead of quoting it as the workflow's;
    // a name that is the title stays quoted (`questionFrom`).
    expect(questions).toMatch(/const hidden = this\.#planHiddenFrom\(task, runAs\);/);
    expect(questions).toMatch(/titleLine: othersPlan \? notices\.helperQuestionFrom : hidden \? notices\.questionFromUnshared : notices\.questionFrom\(name\),/);
    for (const file of ['../server/http-api.ts', './worker-loop.ts']) {
      expect(readFileSync(new URL(file, import.meta.url), 'utf8')).not.toMatch(/getWorkflowOriginChats\(/);
    }
    // The trigger list reads them once for the whole list, in one place.
    const api = readFileSync(new URL('../server/http-api.ts', import.meta.url), 'utf8');
    expect(api.match(/getWorkflowsOriginChats\(/g)).toHaveLength(1);
    expect(readFileSync(new URL('./worker-loop.ts', import.meta.url), 'utf8')).not.toMatch(/getWorkflowsOriginChats\(/);
  });
});

// A run's end goes to the owner under the plan's title; where the plan's workflow ran from a chat
// not every person with access may read, every grant reads it under `unsharedChatPlan`.
describe('a workflow plan\'s run end, as the people with access read it', () => {
  function harness(language: 'en' | 'de', origins: string[], plan?: { wrote: Record<string, string[]>; effect: 'run_agent' | 'run_workflow' }) {
    const sent: NotificationMessage[] = [];
    const history = reads(origins, plan !== undefined ? { wrote: plan.wrote } : undefined);
    const engine = {
      config: { language },
      getTaskManager: vi.fn(() => ({ recordTaskRun: vi.fn(() => true) })),
      // No engine.db: no erasure record, so a push about the plan goes out (`#erasedNow`).
      getEngineDb: () => null,
      getBulkLedger: vi.fn(() => null),
      getRunHistory: vi.fn(() => history),
      getToolContext: vi.fn(() => ({ containment })),
      getThreadStore: vi.fn(() => ({ getThread: (id: string) => ({ id }) })),
    } as unknown as Engine;
    const router = {
      hasChannels: vi.fn(() => true),
      notify: vi.fn(async (m: NotificationMessage) => { sent.push(m); return []; }),
    } as unknown as NotificationRouter;
    const loop = new WorkerLoop(engine, router, 60_000);
    const task = (plan?.effect === 'run_agent'
      ? { id: 't-1', title: 'Weekly shop report', effect: 'run_agent' }
      : { id: 't-1', title: 'Weekly shop report', effect: 'run_workflow', pipeline_id: 'wf-1' }) as unknown as TriggerRecord;
    const end = (done: boolean | 'halted' | 'stopped'): void => {
      (loop as unknown as { recordAndNotify: (t: TriggerRecord, s: string, e: boolean | 'halted' | 'stopped') => void }).recordAndNotify(task, 'Ran.', done);
    };
    return { sent, end, task };
  }
  const NAME = { en: 'Plan from an unshared chat', de: 'Plan aus einem nicht geteilten Chat' } as const;

  it('words the name short, for a lock screen, in both languages', () => {
    expect(WORKER_NOTICES.en.unsharedChatPlan).toBe('Plan from an unshared chat');
    expect(WORKER_NOTICES.de.unsharedChatPlan).toBe('Plan aus einem nicht geteilten Chat');
  });

  it('words a run\'s end for a person who may not read its chat without its error or result, in both languages', () => {
    expect(WORKER_NOTICES.en.failedUnshared).toBe('The run failed. Its error is left out here, because it can come from a chat that is not shared with you.');
    expect(WORKER_NOTICES.de.failedUnshared).toBe('Der Lauf ist fehlgeschlagen. Die Fehlermeldung steht hier nicht, weil sie aus einem Chat stammen kann, der nicht mit dir geteilt ist.');
    expect(WORKER_NOTICES.en.stoppedUnshared).toBe('The run was stopped.');
    expect(WORKER_NOTICES.de.stoppedUnshared).toBe('Der Lauf wurde gestoppt.');
    expect(WORKER_NOTICES.en.resultLeftOutUnshared).toBe('Its result is left out here, because it can come from a chat that is not shared with you.');
    expect(WORKER_NOTICES.de.resultLeftOutUnshared).toBe('Sein Ergebnis steht hier nicht, weil es aus einem Chat stammen kann, der nicht mit dir geteilt ist.');
  });

  it('words the line above a question of such a plan without its name, in both languages', () => {
    expect(WORKER_NOTICES.en.questionFromUnshared).toBe('From one of your scheduled workflows. It comes from a chat that is not shared with you, so its name is left out here:');
    expect(WORKER_NOTICES.de.questionFromUnshared).toBe('Aus einem deiner geplanten Workflows. Er stammt aus einem Chat, der nicht mit dir geteilt ist, darum steht sein Name hier nicht:');
    // Control: a plan read by its title keeps it, quoted.
    expect(WORKER_NOTICES.en.questionFrom('Weekly shop report')).toBe('From your scheduled workflow "Weekly shop report":');
    expect(WORKER_NOTICES.de.questionFrom('Weekly shop report')).toBe('Aus deinem geplanten Workflow \u201EWeekly shop report\u201C:');
  });

  it.each([
    ['en', true, '\u2713', 'finished'], ['en', false, '\u2717', 'failed'], ['en', 'halted', '\u23F8', 'ended'], ['en', 'stopped', '\u23F9', 'stopped'],
    ['de', true, '\u2713', 'finished'], ['de', false, '\u2717', 'failed'], ['de', 'halted', '\u23F8', 'ended'], ['de', 'stopped', '\u23F9', 'stopped'],
  ] as const)('%s, end %s: the owner reads the title after %s, every grant the name and only how the run ended', (language, done, mark, end) => {
    const h = harness(language, [CLOSED]);
    h.end(done);
    expect(h.sent.map((m) => [m.audience, m.title])).toEqual([
      ['owner', `${mark} Weekly shop report`],
      ['all_mandates', `${mark} ${NAME[language]}`],
    ]);
    // Every grant reads how the run ended in the fixed sentence, not the owner's result.
    expect(h.sent[1]!.body).toBe(WORKER_NOTICES[language].runEndForMandates(end));
  });

  it.each(['en', 'de'] as const)('%s: a run that finished with a member line reads the note before the name', async (language) => {
    const h = harness(language, [CLOSED]);
    await runCollectingMemberNotes(async () => {
      noteMemberConnection('Connection not used: a line.');
      h.end(true);
    }, h.task.title).done;
    const note = language === 'en' ? 'With a note: ' : 'Mit Hinweis: ';
    expect(h.sent.map((m) => [m.audience, m.title])).toEqual([
      ['owner', `\u26A0 ${note}Weekly shop report`],
      ['all_mandates', `\u26A0 ${note}${NAME[language]}`],
    ]);
  });

  it.each(['en', 'de'] as const)('%s: a plan that runs no workflow, created in a contained chat, reaches the owner under its title and every grant under the name', (language) => {
    const h = harness(language, [], { wrote: { 'trigger:t-1': [CLOSED] }, effect: 'run_agent' });
    h.end(true);
    expect(h.sent.map((m) => [m.audience, m.title])).toEqual([
      ['owner', '\u2713 Weekly shop report'],
      ['all_mandates', `\u2713 ${NAME[language]}`],
    ]);
    expect(JSON.stringify(h.sent[1])).not.toContain('Weekly shop report');
  });

  it('CONTROL: a plan that runs no workflow, created in an open chat, keeps its title for every grant', () => {
    const h = harness('en', [], { wrote: { 'trigger:t-1': [OPEN] }, effect: 'run_agent' });
    h.end(true);
    expect(h.sent.map((m) => [m.audience, m.title])).toEqual([['owner', '\u2713 Weekly shop report'], ['all_mandates', '\u2713 Weekly shop report']]);
  });

  it('CONTROL: a plan whose workflow ran only from chats every grant reads keeps its title for every grant', () => {
    const h = harness('en', [OPEN]);
    h.end(true);
    expect(h.sent.map((m) => [m.audience, m.title])).toEqual([['owner', '\u2713 Weekly shop report'], ['all_mandates', '\u2713 Weekly shop report']]);
  });
});

describe('whether a person with access may not read a saved workflow', () => {
  const MANDATE: RequestPrincipal = { kind: 'mandate', email: 'ida@example.invalid', mandateId: 'grant-ida' };
  const readable = (): ReaderReads => ({ history: reads([], { template: true }), containment, threads: null });

  it('hides it when its reads cannot even be reached: fail-closed', () => {
    const broken = { ...readable(), get history(): ReaderReads['history'] { throw new Error('engine.db is gone'); } } as ReaderReads;
    expect(workflowHiddenFromReader(MANDATE, broken, 'wf-1')).toBe(true);
  });

  it('CONTROL: shows it with reads that answer, and the owner reads it whatever the reads do', () => {
    expect(workflowHiddenFromReader(MANDATE, readable(), 'wf-1')).toBe(false);
    const broken = { ...readable(), get history(): ReaderReads['history'] { throw new Error('engine.db is gone'); } } as ReaderReads;
    expect(workflowHiddenFromReader(OWNER_PRINCIPAL, broken, 'wf-1')).toBe(false);
  });
});

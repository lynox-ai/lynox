import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * A paused plan in the Triggers view (engine `plan-pause.ts`): the label, no next run, and Run
 * now's own refusal. The engine and the view have to agree on the code and the field; a test of
 * either alone cannot see a disagreement, as in `run-now-refusal-i18n.test.ts` beside it.
 * Source-level: a Svelte component cannot be imported in vitest here.
 */
const HERE = fileURLToPath(new URL('.', import.meta.url));
const VIEW = readFileSync(`${HERE}TriggersView.svelte`, 'utf8');
const I18N = readFileSync(`${HERE}../i18n.svelte.ts`, 'utf8');
const ROUTE = readFileSync(`${HERE}../../../../../src/server/http-api.ts`, 'utf8');
// Run now's 409 toast is chosen in its own helper; the view hands it the row.
const UTIL = readFileSync(`${HERE}../utils/run-now-refusal.ts`, 'utf8');

const both = (key: string): void => {
  // To the end of the entry's line: a text may hold `{workflow},` itself.
  const line = new RegExp(`'${key.replace('.', '\\.')}':\\s*\\{([\\s\\S]*?)\\},\\n`).exec(I18N);
  expect(line, `${key} has to exist`).not.toBeNull();
  expect(line![1]).toMatch(/\bde:\s*'[^']{10,}'/);
  expect(line![1]).toMatch(/\ben:\s*'[^']{10,}'/);
};

describe('a paused plan in the Triggers view', () => {
  it('a completed paused plan says its case in all four places: the model, task_update, the API and the view (U-275 N6)', () => {
    const CORE = readFileSync(`${HERE}../../../../../src/core/plan-pause.ts`, 'utf8');
    const TOOL = readFileSync(`${HERE}../../../../../src/tools/builtin/task.ts`, 'utf8');
    // The model's line, task_update's refusal and the API's refusal add the same case sentence.
    expect(CORE).toMatch(/export function pausedDoneModelText\(c: PausedDoneWorkflow\): string \{[\s\S]{0,700}?\$\{pausedDoneWorkflowText\(c\)\}/);
    expect(CORE).toMatch(/export function pausedDoneUpdateRefusal\(c: PausedDoneWorkflow\): string \{[\s\S]{0,700}?\$\{pausedDoneWorkflowText\(c\)\}/);
    expect(TOOL).toContain('pausedDoneUpdateRefusal(pausedDoneWorkflow(pausedTarget, doneReader(agent)))');
    expect(TOOL).toContain('(id) => (owner ? null\n');
    expect(TOOL).toContain(': foreignWorkflowScheduleRefusalKind(principal, id, history)),');
    // What the workflow is, by the rule task_create refuses by, the chat refusing a missing review to anyone (U-522).
    expect(TOOL).toContain('newPlanRefusalKind(planned, () => history.workflowStampState(planned), true)');
    expect(ROUTE).toContain('Create a new plan to run it again.${pausedDoneWorkflowText(c)}');
    expect(ROUTE).toContain('...pausedDoneWorkflowField(trigger, doneReader),');
    expect(ROUTE).toContain('const doneReader = pausedDoneReaderFor(history, engine.getMandateEnds(), principal, (id) => this._runWorkflowUnreadable(principal, id));');
    // The view, one line per case, both languages.
    expect(VIEW).toContain('data-trigger-paused-done-hint={pausedDoneCase(trigger)}><MarkedLine text={pausedDoneHint(trigger)} mono={false} />');
    for (const key of ['triggers.paused_done_hint', 'triggers.paused_done_hint_helper', 'triggers.paused_done_hint_workflow', 'triggers.paused_done_hint_workflow_helper',
      'triggers.paused_done_hint_its_workflow', 'triggers.paused_done_hint_its_workflow_helper', 'triggers.paused_done_hint_none',
      'triggers.paused_done_hint_foreign_workflow_helper', 'triggers.paused_done_hint_foreign_its_workflow_helper',
      'triggers.paused_done_hint_unreadable_workflow_helper', 'triggers.paused_done_hint_unreadable_its_workflow_helper', 'triggers.paused_done_hint_chat_unreadable_helper',
      'triggers.paused_done_hint_not_saved_workflow', 'triggers.paused_done_hint_not_saved_its_workflow',
      'triggers.paused_done_hint_asks_more_workflow', 'triggers.paused_done_hint_asks_more_its_workflow',
      'triggers.paused_done_hint_asks_more_workflow_helper', 'triggers.paused_done_hint_asks_more_its_workflow_helper',
      'triggers.paused_done_hint_awaits_stamp_workflow', 'triggers.paused_done_hint_awaits_stamp_its_workflow']) both(key);
  });

  it('Run now: the engine sends `paused`, the view switches on it, and both languages have the line', () => {
    expect(ROUTE).toContain("errorResponse(res, 409, pausedRefusal(engine.getRunHistory()?.getTrigger(params['id']!), pausedDoneReaderFor(engine.getRunHistory(), engine.getMandateEnds(), principal, (id) => this._runWorkflowUnreadable(principal, id))), 'paused');");
    expect(ROUTE).toContain("errorResponse(res, 409, pausedRefusal(trigger, pausedDoneReaderFor(this.engine?.getRunHistory(), this.engine?.getMandateEnds(), this._principalOf(req), (id) => this._runWorkflowUnreadable(this._principalOf(req), id))), 'paused');");
    expect(UTIL).toMatch(/case 'paused': \{\s*const who = pausedWhoText\(row\.pausedWho\);\s*return who !== '' \? tf\('triggers\.run_paused', \{ who \}\) : t\('triggers\.run_paused_anon'\);/);
    expect(VIEW).toMatch(/addToast\(runNowRefusalText\(body, \{ pausedWho: trigger\.paused_who, /);
    both('triggers.run_paused_anon');
  });

  it('the refusal names whose access ended, and says it without a name when the view has none', () => {
    expect(I18N).toContain("de: 'Pausiert: Der Zugang von {who} ist beendet. Der Plan läuft erst wieder, wenn du ihn übernimmst.'");
    expect(I18N).toContain(`en: "Paused: {who}'s access has ended. The plan runs again only once you take it over."`);
    expect(I18N).toContain("de: 'Pausiert: Der Zugang der Person, die ihn eingerichtet hat, ist beendet. Der Plan läuft erst wieder, wenn du ihn übernimmst.'");
    expect(I18N).toContain("en: 'Paused: the access of the person who set it up has ended. The plan runs again only once you take it over.'");
    expect(UTIL).toContain('const who = pausedWhoText(row.pausedWho);');
    expect(VIEW).toContain('pausedWho: trigger.paused_who,');
  });

  it('the list carries `paused`, and the view labels it and shows no next run', () => {
    expect(ROUTE).toMatch(/\.\.\.triggerForRoute\(trigger, principal, chatExists\)/);
    // `pausedOpen`: paused and not completed (641c-2; a completed plan keeps its pause, nothing is due).
    expect(VIEW).toMatch(/\{#if pausedOpen\(trigger\)\}[\s\S]{0,300}?triggers\.paused_takeover/);
    expect(VIEW).toContain("return trigger.paused === true && trigger.status !== 'completed';");
    expect(VIEW).toMatch(/\{#if showsNextRun\(trigger\)\}/);
    expect(VIEW).toMatch(/function showsNextRun\(trigger: Trigger\)[^\n]*\n\t\treturn !!trigger\.next_run_at[^\n]*trigger\.paused !== true;\n/);
    expect(I18N).toMatch(/'triggers\.paused_takeover': \{ de: 'Pausiert · Übernahme nötig', en: 'Paused · needs takeover' \}/);
  });
});

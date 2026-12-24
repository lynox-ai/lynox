/**
 * task_create tells the model when it created nothing: its answer is read by `taskCreateFailure`,
 * and the tool asks that such an answer reach the model as an error result (`failureIsError`).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { taskCreateTool, taskCreateFailure, TASK_CREATED_BEGINNINGS } from './task.js';

describe('task_create failureOf', () => {
  it('the tool reads its answers with taskCreateFailure and asks for an error result', () => {
    expect(taskCreateTool.failureOf).toBe(taskCreateFailure);
    expect(taskCreateTool.failureIsError).toBe(true);
  });

  it.each([
    'Error: workflow w1 has not been confirmed for unattended runs, so a task for it would be disabled at its first run.',
    'Error: Task manager not available.',
    'Invalid scope: "x". Format: "type:name".',
    'Unauthorized scope: "client:acme".',
    'Error: watch_url not watched: the address is not a public https address. No watch was created.',
  ])('an answer that created nothing is a failure: %s', (answer) => {
    expect(taskCreateFailure(answer)).toBe('not created: the task was refused');
  });

  it.each([
    'Workflow task created: [t1] Daily — next run: 2026-12-23T07:00:00.000Z (schedule: 0 7 * * *)',
    'Scheduled task created: [t2] Weekly — next run: 2026-12-28T07:00:00.000Z',
    'Watch task created: [t3] Prices — it checks https://example.com every 60min',
    'Task scheduled for 2026-12-23T07:00:00Z: [t4] Call back',
    'Created: [t5] Write the offer',
  ])('an answer that created a task is no failure: %s', (answer) => {
    expect(taskCreateFailure(answer)).toBeNull();
  });

  it('every return of the handler is a known refusal, a listed beginning, or a known way to one', () => {
    // A new path that returns any other way fails here and has to be classed: a creation adds its
    // beginning to TASK_CREATED_BEGINNINGS, or its answer reaches the model as refused.
    const src = readFileSync(fileURLToPath(new URL('./task.ts', import.meta.url)), 'utf8');
    const body = src.slice(src.indexOf('handler: async (input: TaskCreateInput'), src.indexOf('failureOf: taskCreateFailure'));
    const returns = [...body.matchAll(/\breturn\s+([^;]*);/g)].map((m) => m[1]!.trim());
    const REFUSAL = /^[`']Error: |^`Invalid scope: |^`Unauthorized scope: /;
    // Values that are refusals built elsewhere (`detectEmbeddedParams`, `watchRefusal`, both `Error: …`),
    // the write wrapper that returns its callback's answer, and the authorship check's booleans.
    const KNOWN = new Set(['embeddedErr', 'refused', 'true']);
    const created: string[] = [];
    const unknown: string[] = [];
    for (const r of returns) {
      if (REFUSAL.test(r) || KNOWN.has(r) || r.startsWith('withInstanceWrite(') || r.startsWith('agent.toolContext.runHistory?.getWorkflowAuthorship(')) continue;
      const beginning = TASK_CREATED_BEGINNINGS.find((b) => r.startsWith(`\`${b}`));
      if (beginning !== undefined) created.push(beginning); else unknown.push(r.slice(0, 80));
    }
    expect(unknown).toEqual([]);
    expect([...created].sort()).toEqual([...TASK_CREATED_BEGINNINGS].sort());
  });
});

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
    'Watching that address is not possible: it is not a public https address.',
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

  it('every created answer the handler writes begins with one of the listed beginnings', () => {
    // A new kind of task with an answer of its own must add its beginning, or it reads as refused.
    const src = readFileSync(fileURLToPath(new URL('./task.js', import.meta.url)).replace(/\.js$/, '.ts'), 'utf8');
    const start = src.indexOf('export const taskCreateTool');
    const end = src.indexOf('export const taskUpdateTool');
    const created = [...src.slice(start, end).matchAll(/return `([A-Z][a-z]+(?: [a-z]+)*(?: created| for)?[^$`]*?)(?:\$\{|`)/g)]
      .map((m) => m[1]!)
      .filter((s) => !s.startsWith('Error') && !s.startsWith('Invalid') && !s.startsWith('Unauthorized'));
    expect(created.length).toBe(TASK_CREATED_BEGINNINGS.length);
    for (const c of created) expect(TASK_CREATED_BEGINNINGS.some((b) => b.startsWith(c) || c.startsWith(b))).toBe(true);
  });
});

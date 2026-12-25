import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { _resetErrorEgress, reduceErrorTextForProcess, scheduleInLog } from './error-egress.js';

/**
 * How the worker names a schedule in the container log (`scheduleInLog`): by title and id, and
 * on an instance with an exact connection by its id only, since the title is run text.
 */

afterEach(() => { _resetErrorEgress(); });

describe('scheduleInLog', () => {
  it('reads "<title>" (<id>) without an exact connection, as the log did before', () => {
    expect(scheduleInLog('Reprice the summer sandals', 'trg-1')).toBe('"Reprice the summer sandals" (trg-1)');
  });

  it('reads the id only once the process holds an exact connection', () => {
    reduceErrorTextForProcess();
    const line = scheduleInLog('Reprice the summer sandals', 'trg-1');
    expect(line).toBe('trg-1');
    expect(line).not.toContain('sandals');
  });
});

describe('the worker\'s log lines (source guard)', () => {
  // Every file that writes with the worker's prefix, and every line of it that carries the prefix.
  // It reads line by line: a template whose prefix and value sit on different lines, or a line
  // with another prefix, is not read. Every such template is one line today.
  const files = ['worker-loop.ts', 'workflow-questions.ts'];
  const logLines = files.flatMap((f) => readFileSync(join(import.meta.dirname, f), 'utf8').split('\n')
    .filter((l) => l.includes('[lynox:worker]')).map((l) => ({ file: f, line: l })));
  // Run text a log line must not print of its own: a schedule's title, description, instruction,
  // goal or summary, a name or label held in a variable, a step's task, and the fields of a
  // schedule row that hold what a run produced or was set up with. It reads a field by its name in
  // a template: a value copied into a local of another name first, or joined with `+`, is not read.
  const RUN_TEXT = /\$\{[^}]*(\b(titles?|descriptions?|instructions?|goals?|summary|summaries|names?|labels?|last_run_result|last_run_member_notes|last_run_cause|created_untrusted|watch_config|pipeline_params)\b|\.task\b)/;
  // The helpers that name a schedule in a log line: `scheduleInLog`, and the worker's `#planInLog`,
  // which names a plan an erasure recorded by its id alone and any other through `scheduleInLog`.
  const LOG_NAME = /(scheduleInLog|this\.#planInLog)\([^)]*\)/g;
  const offendingOf = (lines: { file: string; line: string }[]): { file: string; line: string }[] =>
    lines.filter(({ line }) => RUN_TEXT.test(line.replaceAll(LOG_NAME, '')));

  it('names a schedule in a log line only through scheduleInLog or #planInLog, and prints none of the run text fields it lists', () => {
    expect(offendingOf(logLines)).toEqual([]);
  });

  it('reads each run text field it lists, in the singular and the plural', () => {
    // The guard's own control: each line below would print run text, and each is caught.
    const caught = [
      '${task.title}', '${titles}', '${t.description}', '${descriptions}', '${step.instruction}',
      '${step.instructions}', '${plan.goal}', '${plan.goals}', '${run.summary}', '${summaries}',
      '${name}', '${names}', '${label}', '${labels}', '${task.last_run_result}',
      '${task.last_run_member_notes}', '${task.last_run_cause}', '${task.created_untrusted}',
      '${task.watch_config}', '${task.pipeline_params}', '${step.task}',
    ].map((v) => ({ file: 'x.ts', line: `[lynox:worker] ${v}` }));
    expect(offendingOf(caught)).toEqual(caught);
    const clean = [
      { file: 'x.ts', line: '[lynox:worker] ${scheduleInLog(task.title, task.id)} ${task.id} ${processErrorText(err)}' },
      { file: 'x.ts', line: '[lynox:worker] ${this.#planInLog(task.title, task.id)} ${task.id} ${processErrorText(err)}' },
    ];
    expect(offendingOf(clean)).toEqual([]);
  });

  it('names a plan in the worker\'s own log lines only through #planInLog, which withholds the title of a plan an erasure recorded', () => {
    const worker = logLines.filter(({ file }) => file === 'worker-loop.ts');
    expect(worker.filter(({ line }) => line.includes('scheduleInLog(')).map(({ line }) => line.trim())).toEqual([]);
    expect(worker.filter(({ line }) => line.includes('this.#planInLog(')).length).toBeGreaterThanOrEqual(16);
  });

  it('reads the lines it guards: the worker\'s calls of the helpers, 16 on a line with the prefix, are among them', () => {
    // The positive control: the guard reads the files it means to, not an empty list. A new line
    // that uses the helper raises the count, which is no defect.
    expect(logLines.filter(({ line }) => line.includes('scheduleInLog(') || line.includes('this.#planInLog(')).length).toBeGreaterThanOrEqual(16);
    expect(logLines.some(({ file }) => file === 'workflow-questions.ts')).toBe(true);
  });
});

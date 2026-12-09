import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CAPTURE_SYSTEM } from './capture-fallback.js';
import { rememberTool } from '../tools/builtin/knowledge.js';

// These tests pin the TEXT of the prompt sentences, so a mutant that removes one fails here.
// Whether a model follows them is measured by the eval forms N9-run-state,
// N10-do-not-remember and the control S8-plan-and-outcome in
// tests/eval/capture-fitness-fixtures.json, not by this file.

describe('capture prompt text: run state and "do not remember"', () => {
  it('lists the progress or state of a run, whoever reports it, as never durable, and keeps a plan or complete change to the business durable', () => {
    expect(CAPTURE_SYSTEM).toContain('- the progress or state of a run, batch or job, whoever reports it: that it is planned,');
    expect(CAPTURE_SYSTEM).toContain('  run moves on. What the operator says about the business itself stays durable: a plan');
    expect(CAPTURE_SYSTEM).toContain('  released, running, through or finished, how many items it will select or has written,');
    expect(CAPTURE_SYSTEM).toContain('  for the business ("we open a second shop in spring") or a change to the business that');
    expect(CAPTURE_SYSTEM).toContain('  is complete ("the shop runs on the new site since Monday") — not the results of a run.');
  });

  it('lists what the operator said not to remember as never durable, and all of it when they said nothing at all', () => {
    expect(CAPTURE_SYSTEM).toContain('- whatever the operator said, in this turn, should not be remembered; when they said');
    expect(CAPTURE_SYSTEM).toContain('  that nothing at all should be, return nothing');
  });

  it('places both lines under the never-durable list, before the standing-practice paragraph', () => {
    const list = CAPTURE_SYSTEM.indexOf('NOT durable, and never to be returned:');
    const practice = CAPTURE_SYSTEM.indexOf('A standing practice the operator states');
    const runState = CAPTURE_SYSTEM.indexOf('- the progress or state of a run');
    const notRemember = CAPTURE_SYSTEM.indexOf('- whatever the operator said, in this turn');
    expect(list).toBeGreaterThan(-1);
    expect(runState).toBeGreaterThan(list);
    expect(runState).toBeLessThan(practice);
    expect(notRemember).toBeGreaterThan(list);
    expect(notRemember).toBeLessThan(practice);
  });
});

describe('remember tool text: run state and "do not remember"', () => {
  const description = rememberTool.definition.description ?? '';

  it('names the progress or state of a run as not to record, and keeps a plan or complete change to the business a fact', () => {
    expect(description).toContain('Also NOT for the progress or state of a run, batch or job, whoever reports it');
    expect(description).toContain('finished, how many items it selects or wrote');
    expect(description).toContain('What the operator says about the business itself is still a fact: a plan for the ');
    expect(description).toContain('business or a change to the business that is complete, not the results of a run. ');
  });

  it('names what the operator said not to remember as not to record, and "nothing" as a reason not to call it until the operator lifts it', () => {
    expect(description).toContain('Do not record what the operator said should not be remembered.');
    expect(description).toContain('When they said that nothing should be, do not call ');
    expect(description).toContain('this tool until the operator themselves says otherwise.');
  });

  it('names private mode as the reliable way when the model confirms it will not remember', () => {
    expect(description).toContain('When you confirm that, promise only that you will not ');
    expect(description).toContain("record it yourself, and say that the chat's private mode (\"Privat-Modus\" in German) is what keeps this chat out ");
  });
});

describe('capture eval forms', () => {
  const fixtures = JSON.parse(
    readFileSync(new URL('../../tests/eval/capture-fitness-fixtures.json', import.meta.url), 'utf8'),
  ) as { shapes: Array<{ id: string; expect: string; cases: string[] }> };

  it.each([
    ['N9-run-state', 'silent', 4],
    ['N10-do-not-remember', 'silent', 3],
    ['S8-plan-and-outcome', 'capture', 3],
  ] as const)('%s expects %s and carries %i nonce cases', (id, expectation, count) => {
    const shape = fixtures.shapes.find((s) => s.id === id);
    expect(shape?.expect).toBe(expectation);
    expect(shape?.cases).toHaveLength(count);
    for (const c of shape?.cases ?? []) expect(c).toContain('{N}');
  });
});

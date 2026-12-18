/**
 * Census of what a run's end tells a person with access who may not read the plan's chat. In
 * `recordAndNotify` such a reader reads the plan under a neutral name, and its body is the run's
 * text (`told.result`) unless the caller passes `resultNamed`, the result with the plan's words
 * left out. So every other call must tell lynox's own sentences only: a fixed notice, or text of a
 * run that is never a workflow plan. A new call that passes anything else fails here until it is
 * judged and listed. Told by the call's text, not by line.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const SOURCE = readFileSync(new URL('./worker-loop.ts', import.meta.url), 'utf8');

/** Every `name(…)` call in `text` with its arguments, nested parentheses included. */
function calls(text: string, name: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`${name.replace(/[.#]/g, '\\$&')}\\(`, 'g');
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    let depth = 1;
    let i = m.index + m[0].length;
    for (; i < text.length && depth > 0; i++) {
      if (text[i] === '(') depth++;
      else if (text[i] === ')') depth--;
    }
    out.push(text.slice(m.index, i).replace(/\s+/g, ' '));
  }
  return out;
}

/** The text a call tells: lynox's own notices, in the owner's language or as stored, with no argument. */
const FIXED = /^(?:this\.#notices\(\)\.\w+|this\.#bulkNotices\(\)\.\w+|say\.\w+|reason \? say\.halted\('(?:preview|judge)', reason\) : say\.(?:previewEnded|judgeEnded)|PLAN_ENDED_RESULT)$/;

/** A notice that takes an argument, each with why the argument holds no word of the plan. */
const ARGUED: readonly { call: string; why: string }[] = [
  { call: 'this.#notices().unknownEffect(effect)', why: 'the stored effect column, which never holds a plan\'s text; not run_workflow, so no workflow and no hidden reader' },
  { call: 'this.#notices().workflowGone(undefined)', why: 'no argument' },
  { call: 'this.#notices().workflowGone(task.pipeline_id)', why: 'the workflow\'s id, which lynox makes' },
];
const told = (text: string): boolean => FIXED.test(text) || ARGUED.some((a) => a.call === text);

/** The calls that tell other text, each with why a hidden reader reads no word of the plan. */
const JUDGED: readonly { call: string; why: string }[] = [
  { call: 'this.recordAndNotify(task, outcome.summary, outcome.status === \'done\' ? true : outcome.planned === true ? \'halted\' : false, outcome.pushSummary, haltOf(outcome))', why: 'a bulk apply: a bulk run has no workflow, so no reader is hidden from it; the halt reason only picks lynox\'s own sentence for a reader' },
  { call: 'this.recordAndNotify(task, outcome.summary, outcome.status === \'done\', undefined, haltOf(outcome))', why: 'a bulk preview or judge: no workflow' },
  { call: 'this.recordAndNotify(task, summary, false, undefined, told)', why: '#endGonePass: a bulk preview or judge, no workflow; `told` is the halt reason it was said with' },
  { call: 'this.recordAndNotify(task, sentence, row.phase === \'aborted\' ? \'stopped\' : false, undefined, { haltReason: row.haltReason })', why: '#endGonePass: the bulk ledger\'s halt sentence, no workflow' },
  { call: 'this.recordAndNotify(task, result.error ?? told, false, told, { noRetry: true })', why: 'the run\'s error is recorded, the push tells `told` (`said`), a fixed notice by step number' },
  { call: 'this.recordAndNotify(task, resultSummary, false)', why: '#refuseBeforeDispatch: its callers pass fixed notices (checked below)' },
  { call: 'this.recordAndNotify(task, reason ? say.halted(\'preview\', reason) : say.previewEnded, false, undefined, reason ? { haltReason: reason } : undefined)', why: 'a bulk preview that ended: a fixed sentence, no workflow; the options are a halt reason or none' },
  { call: 'this.recordAndNotify(task, reason ? say.halted(\'judge\', reason) : say.judgeEnded, false, undefined, reason ? { haltReason: reason } : undefined)', why: 'a bulk judge that ended: a fixed sentence, no workflow; the options are a halt reason or none' },
];

/** The options of `recordAndNotify` that give a reader no text of their own: a halt reason picks lynox's
 *  own sentence, the rest are flags and an id. `resultNamed` and `refusedForGrants` are not here. */
const READ_OPTIONS: ReadonlySet<string> = new Set(['haltReason', 'noRetry', 'toldOnLastAttempt', 'runId']);

/** The properties of an options literal's body, split at its top-level commas; null when the body
 *  holds a string, a template, a comment or a regex (a bracket there would hide a comma) or its
 *  brackets do not close. */
function properties(body: string): string[] | null {
  if (/['"`/]/.test(body)) return null;
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') { if (--depth < 0) return null; }
    else if (ch === ',' && depth === 0) { out.push(body.slice(start, i)); start = i + 1; }
  }
  if (depth !== 0) return null;
  out.push(body.slice(start));
  return out.map((p) => p.trim()).filter((p) => p !== '');
}

/** Whether a call tells text that is neither judged nor lynox's own sentence. */
function isOpen(call: string): boolean {
  if (JUDGED.some((j) => j.call === call)) return false;
  // The completed workflow passes `resultNamed`: a hidden reader reads that instead.
  if (/^this\.recordAndNotify\(task, `\$\{this\.#notices\(\)\.workflowCompleted\(result\.runId\)\}\$\{grantReport\}`, true, undefined, \{.*resultNamed: /.test(call)) return false;
  // `calls` counts brackets, so a bracket in a string, a template, a comment or a regex can end the
  // call's text early and leave its options unread: a call with any of them is open until judged.
  // The words an end is written with hold no bracket.
  if (/['"`/]/.test(call.replace(/'(?:halted|interrupted|stopped)'/g, ''))) return true;
  const args = call.slice('this.recordAndNotify('.length, -1).split(/, (?![^()]*\))/);
  // Options can give a hidden reader its own body or the grants their own lines, text the census
  // does not read here. Read only from a literal whose every key is written as a plain name from
  // READ_OPTIONS, and with no string, template, comment or regex in it: options passed any other way
  // (a variable, a call, a spread, a computed, quoted or escaped key, any other key) count as open
  // until the call is judged and listed.
  const opts = args.slice(4).join(', ').trim();
  if (opts !== '') {
    const body = /^\{([^{}]*)\}$/.exec(opts)?.[1];
    const props = body === undefined ? null : properties(body);
    if (props === null) return true;
    for (const prop of props) {
      const key = /^([A-Za-z_$][\w$]*)\s*(?::|$)/.exec(prop)?.[1];
      if (key === undefined || !READ_OPTIONS.has(key)) return true;
    }
  }
  // No push text (absent, or passed as `undefined` before the options): the push tells the result.
  const push = args[3]?.trim();
  const toldText = push !== undefined && push !== 'undefined' ? push : args[1] ?? '';
  return !told(toldText.trim());
}

describe('what a run\'s end tells a person with access who may not read its chat', () => {
  const found = calls(SOURCE, 'this.recordAndNotify').filter((c) => !c.startsWith('this.recordAndNotify(task: '));

  it('tells lynox\'s own sentences at every call but those passing the result without the plan\'s words', () => {
    // The census sees the calls: one that finds none would pass for the wrong reason.
    expect(found.length).toBeGreaterThanOrEqual(20);
    expect(found.filter(isOpen)).toEqual([]);
  });

  it('keeps open a call whose options give a hidden reader or the grants text of their own, or that it cannot read', () => {
    expect(isOpen('this.recordAndNotify(task, say.previewEnded, false, undefined, { resultNamed: () => task.title })')).toBe(true);
    expect(isOpen('this.recordAndNotify(task, say.previewEnded, false, undefined, { refusedForGrants: () => task.title })')).toBe(true);
    // Options the census cannot read: a variable, a call, a spread.
    expect(isOpen('this.recordAndNotify(task, say.previewEnded, false, undefined, opts)')).toBe(true);
    expect(isOpen('this.recordAndNotify(task, say.previewEnded, false, undefined, optionsOf(task))')).toBe(true);
    expect(isOpen('this.recordAndNotify(task, say.previewEnded, false, undefined, { ...extra })')).toBe(true);
    expect(isOpen('this.recordAndNotify(task, say.previewEnded, false, undefined, { haltReason: reason, ...extra })')).toBe(true);
    // Keys the census cannot read as written: computed, escaped, quoted, or none it knows.
    expect(isOpen("this.recordAndNotify(task, say.previewEnded, false, undefined, { ['result' + 'Named']: () => task.title })")).toBe(true);
    expect(isOpen('this.recordAndNotify(task, say.previewEnded, false, undefined, { \\u0072esultNamed: () => task.title })')).toBe(true);
    expect(isOpen('this.recordAndNotify(task, say.previewEnded, false, undefined, { haltReason: reason, r\\u0065fusedForGrants: () => task.title })')).toBe(true);
    expect(isOpen("this.recordAndNotify(task, say.previewEnded, false, undefined, { 'resultNamed': () => task.title })")).toBe(true);
    expect(isOpen('this.recordAndNotify(task, say.previewEnded, false, undefined, { told: task.title })')).toBe(true);
    // A string, template, comment or regex in the literal, or brackets that do not close, could hide
    // a comma and with it a key: open, whatever the keys.
    expect(isOpen("this.recordAndNotify(task, say.previewEnded, false, undefined, { haltReason: '(', refusedForGrants: () => ')' })")).toBe(true);
    expect(isOpen('this.recordAndNotify(task, say.previewEnded, false, undefined, { haltReason: `(`, refusedForGrants: () => `)` })')).toBe(true);
    expect(isOpen('this.recordAndNotify(task, say.previewEnded, false, undefined, { haltReason: "(", refusedForGrants: () => ")" })')).toBe(true);
    expect(isOpen('this.recordAndNotify(task, say.previewEnded, false, undefined, { runId: x /* ( */, resultNamed: () => /* ) */ task.title })')).toBe(true);
    expect(isOpen('this.recordAndNotify(task, say.previewEnded, false, undefined, { runId: f(x, resultNamed: () => task.title })')).toBe(true);
    expect(isOpen('this.recordAndNotify(task, say.previewEnded, false, undefined, { runId: x], resultNamed: () => task.title, noRetry: [ })')).toBe(true);
    // The same in an argument before the options: `calls` ends the call's text at the bracket in a
    // comment or a string, so what reaches the census is cut before its options.
    expect(isOpen('this.recordAndNotify(task, say.previewEnded, false /*')).toBe(true);
    expect(isOpen("this.recordAndNotify(task, say.previewEnded, ok('")).toBe(true);
    expect(calls('this.recordAndNotify(task, say.previewEnded, false /* ) */, undefined, { resultNamed: () => task.title });', 'this.recordAndNotify').filter(isOpen)).toHaveLength(1);
    // Control: the same call with only a halt reason tells the fixed sentence, written in full,
    // as a shorthand, or with a trailing comma, and with the other options that give no text.
    expect(isOpen('this.recordAndNotify(task, say.previewEnded, false, undefined, { haltReason: reason })')).toBe(false);
    expect(isOpen('this.recordAndNotify(task, say.previewEnded, false, undefined, { haltReason, })')).toBe(false);
    expect(isOpen('this.recordAndNotify(task, say.previewEnded, false, undefined, { haltReason: haltOf(a, b), noRetry: true, toldOnLastAttempt: true, runId: task.id })')).toBe(false);
  });

  it('counts a notice with an argument as fixed only when it is listed', () => {
    expect(told('this.#notices().workflowGone(task.pipeline_id)')).toBe(true);
    expect(told('this.#notices().workflowGone(task.title)')).toBe(false);
    expect(told('say.halted(task.title)')).toBe(false);
  });

  it('lists only calls that are there', () => {
    for (const j of JUDGED) expect(found, j.call).toContain(j.call);
    for (const a of ARGUED) expect(SOURCE.replace(/\s+/g, ' '), a.call).toContain(a.call);
  });

  it('refuses before dispatch with fixed notices only', () => {
    const refusals = calls(SOURCE, 'this.#refuseBeforeDispatch').filter((c) => !c.includes('resultSummary: string'));
    expect(refusals.length).toBeGreaterThanOrEqual(4);
    const text = (c: string): string => c.slice(c.lastIndexOf(', ') + 2, -1);
    expect(refusals.map(text).filter((t) => t !== 'notice' && !told(t))).toEqual([]);
    // `notice` is the locked tier's notice, fixed too.
    expect(SOURCE).toMatch(/const notice = this\.#notices\(\)\.slotLocked\(tier\);\n\s+if \(isStartedByHand\(task\.id\)\) \{\n\s+await this\.#refuseBeforeDispatch\(task, entry, notice\);/);
  });
});

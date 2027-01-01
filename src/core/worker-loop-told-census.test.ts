/**
 * Census of what a run's end tells a person with access who may not read the plan's chat. In
 * `recordAndNotify` such a reader reads the plan under a neutral name, and its body is the run's
 * text (`told.result`) unless the caller passes `resultNamed`, the result with the plan's words
 * left out. So every other call must tell lynox's own sentences only: a fixed notice, or text of a
 * run that is never a workflow plan. A new call that passes anything else fails here until it is
 * judged and listed. Told by the call's text and the method it is written in, not by line, both read
 * from the syntax tree.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { memberUses, objectKeys, parseSource, type Call } from '../../tests/helpers/source-calls.js';

const SOURCE = readFileSync(new URL('./worker-loop.ts', import.meta.url), 'utf8');
const TREE = parseSource(SOURCE, 'worker-loop.ts');

/** The text a call tells: lynox's own notices, in the owner's language or as stored, with no argument. */
const FIXED = /^(?:this\.#notices\(\)\.\w+|this\.#bulkNotices\(\)\.\w+|say\.\w+|reason \? say\.halted\('(?:preview|judge)', reason\) : say\.(?:previewEnded|judgeEnded)|PLAN_ENDED_RESULT)$/;

/** A notice that takes an argument, each with why the argument holds no word of the plan. */
const ARGUED: readonly { call: string; why: string }[] = [
  { call: 'this.#notices().unknownEffect(effect)', why: 'the stored effect column, which never holds a plan\'s text; not run_workflow, so no workflow and no hidden reader' },
  { call: 'this.#notices().workflowGone(undefined)', why: 'no argument' },
  { call: 'this.#notices().workflowGone(task.pipeline_id)', why: 'the workflow\'s id, which lynox makes' },
];
const told = (text: string): boolean => FIXED.test(text) || ARGUED.some((a) => a.call === text);

/** The calls that tell other text, each by the method it is written in, with why a hidden reader
 *  reads no word of the plan. The same text in another method is not judged. */
const JUDGED: readonly { in: string; call: string; why: string }[] = [
  { in: 'executeBulk', call: 'this.recordAndNotify(task, outcome.summary, outcome.status === \'done\' ? true : outcome.planned === true ? \'halted\' : false, outcome.pushSummary, haltOf(outcome))', why: 'a bulk apply: a bulk run has no workflow, so no reader is hidden from it; the halt reason only picks lynox\'s own sentence for a reader' },
  { in: 'executeBulkPreview', call: 'this.recordAndNotify(task, outcome.summary, outcome.status === \'done\', undefined, haltOf(outcome))', why: 'a bulk preview: no workflow' },
  { in: 'executeBulkJudge', call: 'this.recordAndNotify(task, outcome.summary, outcome.status === \'done\', undefined, haltOf(outcome))', why: 'a bulk judge: no workflow' },
  { in: '#endGonePass', call: 'this.recordAndNotify(task, summary, false, undefined, told)', why: 'a bulk preview or judge, no workflow; `told` is the halt reason it was said with' },
  { in: '#endGonePass', call: 'this.recordAndNotify(task, sentence, row.phase === \'aborted\' ? \'stopped\' : false, undefined, { haltReason: row.haltReason })', why: 'the bulk ledger\'s halt sentence, no workflow' },
  { in: 'executePipeline', call: 'this.recordAndNotify(task, result.error ?? told, false, told, { noRetry: true })', why: 'the run\'s error is recorded, the push tells `told` (`said`), a fixed notice by step number' },
  { in: 'executePipeline', call: 'this.recordAndNotify(task, `${this.#notices().workflowCompleted(result.runId)}${grantReport}`, true, undefined, { resultNamed: () => `${this.#notices().workflowCompleted(result.runId)}${reportNamed(null).report}`, refusedForGrants: () => this.#grantRefusedNotice(result.originRefusals ?? [], null), runId: result.runId, refused: workflowRefused, })', why: 'the completed workflow: a hidden reader reads `resultNamed`, the result without the plan\'s words, and every grant the refused sends in the lines a grant reads (`grantRunNotice`), never by plan or target; `workflowRefused` is only what the record stores beside the result for its readers (`runEndFor`), never told' },
  { in: 'executeBulkPreview', call: 'this.recordAndNotify(task, reason ? say.halted(\'preview\', reason) : say.previewEnded, false, undefined, reason ? { haltReason: reason } : undefined)', why: 'a bulk preview that ended: a fixed sentence, no workflow; the options are a halt reason or none' },
  { in: 'executeBulkJudge', call: 'this.recordAndNotify(task, reason ? say.halted(\'judge\', reason) : say.judgeEnded, false, undefined, reason ? { haltReason: reason } : undefined)', why: 'a bulk judge that ended: a fixed sentence, no workflow; the options are a halt reason or none' },
  { in: '#refuseBeforeDispatch', call: 'this.recordAndNotify(task, resultSummary, false)', why: 'its callers pass fixed notices (checked below)' },
];

/** The options of `recordAndNotify` that give a reader no text of their own: a halt reason picks lynox's
 *  own sentence, the rest are flags and an id. `booked` is a booking the caller already made
 *  (`RunBooked`: `retry` and `displaced`, both booleans), so it carries no text either.
 *  `resultNamed` and `refusedForGrants` are not here. */
const READ_OPTIONS: ReadonlySet<string> = new Set(['haltReason', 'noRetry', 'toldOnLastAttempt', 'runId', 'booked']);

/** Whether a call tells text that is neither judged nor lynox's own sentence. */
function isOpen(call: Call): boolean {
  if (JUDGED.some((j) => j.in === call.in && j.call === call.text)) return false;
  const [, result, , push, opts, ...more] = call.args;
  if (more.length > 0 || call.args.some((a) => a.kind === ts.SyntaxKind.SpreadElement)) return true;
  // Options can give a hidden reader its own body or the grants their own lines, text the census
  // does not read here. Read only from an object literal whose every key, as the language reads
  // it, is one of READ_OPTIONS: options passed any other way (a variable, a call, a spread, a
  // computed key, any other key) count as open until the call is judged and listed.
  if (opts !== undefined) {
    const keys = objectKeys(opts);
    if (keys === null || keys.some((k) => !READ_OPTIONS.has(k))) return true;
  }
  // No push text (absent, or passed as `undefined` before the options): the push tells the result.
  const pushed = push !== undefined && !(ts.isIdentifier(push) && push.text === 'undefined');
  const toldText = pushed ? call.argText[3] : call.argText[1];
  return result === undefined || toldText === undefined || !told(toldText);
}

/** The census's verdict on each call to `recordAndNotify` in `body`, written in a method `m`. */
function verdicts(body: string, method = 'm'): boolean[] {
  const uses = memberUses(parseSource(`class C { ${method}() {\n${body}\n} }`), 'recordAndNotify');
  expect(uses.stray).toEqual([]);
  return uses.calls.map(isOpen);
}
const isOpenCall = (body: string, method?: string): boolean => {
  const found = verdicts(body, method);
  expect(found).toHaveLength(1);
  return found[0]!;
};
const CALL = 'this.recordAndNotify(task, say.previewEnded, false, undefined, ';

describe('what a run\'s end tells a person with access who may not read its chat', () => {
  const uses = memberUses(TREE, 'recordAndNotify');
  const found = uses.calls;

  it('tells lynox\'s own sentences at every call but those passing the result without the plan\'s words', () => {
    // The census sees the calls: one that finds none would pass for the wrong reason.
    expect(found.length).toBeGreaterThanOrEqual(20);
    expect(found.filter(isOpen).map((c) => `${c.line} ${c.in}: ${c.text}`)).toEqual([]);
  });

  it('reaches the method only by a direct call, so no call goes uncounted', () => {
    expect(uses.stray).toEqual([]);
    // An alias, an optional call, an element access, a call through call/apply/bind, or a string
    // naming it reach it unseen: each is a stray use. So is every `this` that escapes, since what
    // holds it can reach the member by a key not written out: two strays where both happen.
    const strays = (body: string, cls = `class C { m() {\n${body}\n} }`): string[] => memberUses(parseSource(cls), 'recordAndNotify').stray;
    for (const [body, n] of [
      ['const r = this.recordAndNotify; r(task, task.title, false);', 1],
      ['this.recordAndNotify?.(task, task.title, false);', 1],
      ['this[\'recordAndNotify\'](task, task.title, false);', 1],
      ['this.recordAndNotify.call(this, task, task.title, false);', 2],
      ['this.recordAndNotify.apply(this, [task, task.title, false]);', 2],
      ['const r = this.recordAndNotify.bind(this);', 2],
      ['const { recordAndNotify } = this;', 2],
      ['this[name](task, task.title, false);', 1],
      ['(this)[name](task, task.title, false);', 1],
      ['(this as unknown as Record<string, Function>)[\'record\' + \'AndNotify\'](task, task.title, false);', 1],
      ['this![name](task, task.title, false);', 1],
      ['(<C>this satisfies C)[name](task, task.title, false);', 1],
      ['(0, this)[name](task, task.title, false);', 1],
      ['(ready ? this : other)[name](task, task.title, false);', 1],
      ['const self = this;', 1],
      ['let self; self = (this as C);', 1],
      ['const [self] = [this];', 1],
      ['const { a: self } = { a: this };', 1],
      ['let self; self ||= this;', 1],
      ['let self; self ??= this;', 1],
      ['let self; self &&= this;', 1],
      ['const f = (self = this) => self;', 1],
      ['for (const self of [this]) log(self);', 1],
      ['const get = () => this;', 1],
      ['return this;', 1],
      ['log(this);', 1],
      // Code in a string names nothing the tree reads: every eval and Function is stray, by its name
      // wherever it stands, so no wrapper or alias hides it.
      ['eval(\'this["record" + "AndNotify"](task, task.title, false)\');', 1],
      ['(0, eval)(code);', 1],
      ['const run = eval; run(code);', 1],
      ['globalThis.eval(code);', 1],
      ['globalThis[\'eval\'](code);', 1],
      ['new Function(\'loop\', code)(other);', 1],
      ['Function(code)();', 1],
      ['globalThis.Function(code)();', 1],
      ['Reflect.construct(Function, [code]);', 1],
      ['const F = Function; new F(code);', 1],
      ['Function.call(null, code);', 1],
      ['Function`code`;', 1],
      // A prototype handed on reaches the member on any receiver, by a key not written out.
      ['C.prototype[name].call(other, task, task.title, false);', 1],
      ['(C.prototype)[name].call(other, task, task.title, false);', 1],
      ['C.prototype![name].call(other, task, task.title, false);', 1],
      ['(C.prototype as Record<string, unknown>)[name];', 1],
      ['C[\'prototype\'][name].call(other, task, task.title, false);', 1],
      ['Reflect.get(C.prototype, name);', 1],
      ['const p = C.prototype; p[name];', 1],
      ['let p; p = C.prototype; p[name];', 1],
      ['prototype.a.b;', 1],
      // A key written out whose value is a prototype hands it on too.
      ['D.prototype.__proto__[name].call(other, task, task.title, false);', 1],
      ['this.__proto__[name](task, task.title, false);', 1],
      ['this[\'__proto__\'][name](task, task.title, false);', 1],
    ] as const) expect(strays(body), body).toHaveLength(n);
    // In a static method, `this` is the class: its prototype by a key not written out is stray too.
    expect(strays('', 'class C { static m(o: C) { this.prototype[name].call(o, task, task.title, false); } }')).toHaveLength(1);
    // A decorator can call the member with arguments no counted call carries: on its declaration,
    // on another member, or on the class.
    expect(strays('', 'class C { @wrap recordAndNotify(t: unknown) { return t; } }')).toHaveLength(1);
    expect(strays('', 'class C { recordAndNotify(t: unknown) { return t; } @wrap other() {} }')).toHaveLength(1);
    expect(strays('', '@wrap class C { recordAndNotify(t: unknown) { return t; } }')).toHaveLength(1);
    // Control: a prototype read by a key written out or compared, Function as a type, and an
    // undecorated declaration are no stray.
    expect(strays('', 'class C { recordAndNotify(t: unknown) { return t; } m(f: Function) { log(C.prototype.m, C.prototype[\'m\'], C.prototype[0], Object.getPrototypeOf(err) === Err.prototype, a !== Err.prototype, a == Err.prototype, a != Err.prototype); } }')).toEqual([]);
    // A field that holds `this` is stray too, as is `this` in a nested function: strict on purpose.
    expect(strays('', 'class C { self = this; m() { this.self[name](task, task.title, false); } }')).toHaveLength(1);
    expect(strays('function f() { return this; }')).toHaveLength(1);
    // What reads `this` by a key written out is no stray.
    expect(strays('', 'class C { #x = 1; m() { this.x; this.#x; this[\'k\']; this[0]; this.y.z(); } }')).toEqual([]);
    // A source that does not parse is not read at all.
    expect(() => parseSource('class C { m() { this.recordAndNotify(task, say.previewEnded, false /* ) */) } }')).not.toThrow();
    expect(() => parseSource('class C { m() { this.recordAndNotify(task, say.previewEnded, false /* ) } }')).toThrow(/does not parse/);
  });

  it('reads a call\'s text as the language does: a bracket in a string, a template, a comment or a regex ends nothing', () => {
    // Text that only looks like a call is none.
    expect(verdicts('log(\'this.recordAndNotify(task, task.title, false)\'); // this.recordAndNotify(task, task.title, false)')).toEqual([]);
    // A bracket in a comment or a string before the options does not cut the call: its options are read.
    expect(isOpenCall('this.recordAndNotify(task, say.previewEnded, false /* ) */, undefined, { resultNamed: () => task.title });')).toBe(true);
    expect(isOpenCall('this.recordAndNotify(task, say.previewEnded, f(\')\'), undefined, { refusedForGrants: () => task.title });')).toBe(true);
    // In the options, a string, a template, a comment or a regex holds no comma and hides no key.
    expect(isOpenCall(`${CALL}{ haltReason: ')', runId: \`(\${x}\`, noRetry: true /* , resultNamed: () => t */ });`)).toBe(false);
    expect(isOpenCall(`${CALL}{ haltReason: /\\)/.source, runId: '(' });`)).toBe(false);
    expect(isOpenCall(`${CALL}{ haltReason: ')', resultNamed: () => '(' });`)).toBe(true);
  });

  it('keeps open a call whose options give a hidden reader or the grants text of their own, or that it cannot read', () => {
    expect(isOpenCall(`${CALL}{ resultNamed: () => task.title });`)).toBe(true);
    expect(isOpenCall(`${CALL}{ refusedForGrants: () => task.title });`)).toBe(true);
    // Options the census cannot read: a variable, a call, a spread, a spread argument.
    expect(isOpenCall(`${CALL}opts);`)).toBe(true);
    expect(isOpenCall(`${CALL}optionsOf(task));`)).toBe(true);
    expect(isOpenCall(`${CALL}{ ...extra });`)).toBe(true);
    expect(isOpenCall(`${CALL}{ haltReason: reason, ...(cond ? { resultNamed: () => task.title } : {}) });`)).toBe(true);
    expect(isOpenCall('this.recordAndNotify(task, say.previewEnded, ...rest);')).toBe(true);
    // Keys as the language reads them: a computed key is no name, an escaped one is read decoded,
    // a quoted one by its value; any key but those that give no text is open.
    expect(isOpenCall(`${CALL}{ ['result' + 'Named']: () => task.title });`)).toBe(true);
    expect(isOpenCall(`${CALL}{ ['haltReason']: reason });`)).toBe(true);
    expect(isOpenCall(`${CALL}{ \\u0072esultNamed: () => task.title });`)).toBe(true);
    expect(isOpenCall(`${CALL}{ haltReason: reason, r\\u0065fusedForGrants: () => task.title });`)).toBe(true);
    expect(isOpenCall(`${CALL}{ 'resultNamed': () => task.title });`)).toBe(true);
    expect(isOpenCall(`${CALL}{ told: task.title });`)).toBe(true);
    expect(isOpenCall(`${CALL}{ haltReason() { return task.title; } });`)).toBe(true);
    // Control: the same call with only a halt reason tells the fixed sentence, written in full, as a
    // shorthand, with a trailing comma, escaped or quoted, and with the other options that give no text.
    expect(isOpenCall(`${CALL}{ haltReason: reason });`)).toBe(false);
    expect(isOpenCall(`${CALL}{ haltReason, });`)).toBe(false);
    expect(isOpenCall(`${CALL}{ h\\u0061ltReason: reason, 'noRetry': true });`)).toBe(false);
    expect(isOpenCall(`${CALL}{ haltReason: haltOf(a, b), noRetry: true, toldOnLastAttempt: true, runId: task.id });`)).toBe(false);
  });

  it('judges a call by its text in its method, not by its text alone', () => {
    const completed = JUDGED.find((j) => j.call.includes('resultNamed'))!;
    expect(isOpenCall(`${completed.call};`, 'executePipeline')).toBe(false);
    expect(isOpenCall(`${completed.call};`, 'executeBulk')).toBe(true);
    // The completed workflow's call is judged as written: a spread that may add a reader's body is not.
    expect(isOpenCall(`${completed.call.replace('refused: workflowRefused, })', 'refused: workflowRefused, ...extra })')};`, 'executePipeline')).toBe(true);
    expect(isOpenCall('this.recordAndNotify(task, summary, false, undefined, told);', '#endGonePass')).toBe(false);
    expect(isOpenCall('this.recordAndNotify(task, summary, false, undefined, told);', 'executePipeline')).toBe(true);
    // A comment is no part of the text a call is judged by.
    expect(isOpenCall('this.recordAndNotify(task, summary /* ( */, false, undefined, told);', '#endGonePass')).toBe(false);
  });

  it('counts a notice with an argument as fixed only when it is listed', () => {
    expect(told('this.#notices().workflowGone(task.pipeline_id)')).toBe(true);
    expect(told('this.#notices().workflowGone(task.title)')).toBe(false);
    expect(told('say.halted(task.title)')).toBe(false);
  });

  it('lists only calls that are there', () => {
    for (const j of JUDGED) expect(found.filter((c) => c.in === j.in).map((c) => c.text), `${j.in}: ${j.call}`).toContain(j.call);
    for (const a of ARGUED) expect(SOURCE.replace(/\s+/g, ' '), a.call).toContain(a.call);
  });

  it('refuses before dispatch with fixed notices only', () => {
    const refusals = memberUses(TREE, '#refuseBeforeDispatch');
    expect(refusals.stray).toEqual([]);
    expect(refusals.calls.length).toBeGreaterThanOrEqual(4);
    expect(refusals.calls.map((c) => c.argText[2]).filter((t) => t !== 'notice' && (t === undefined || !told(t)))).toEqual([]);
    // `notice` is the locked tier's notice, fixed too.
    expect(SOURCE).toMatch(/const notice = this\.#notices\(\)\.slotLocked\(tier\);\n\s+if \(isStartedByHand\(task\.id\)\) \{\n\s+await this\.#refuseBeforeDispatch\(task, entry, notice\);/);
  });
});

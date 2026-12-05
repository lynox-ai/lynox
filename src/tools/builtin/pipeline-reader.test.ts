/**
 * Census of the callers of `getPipeline`. Only the owner finds a workflow by the start of its id;
 * anyone else names it whole, because the cache and the store hold every chat's workflows. That
 * holds only where a caller says who asks: every call passes its reader, except lynox's own
 * lookups, listed here with why. A new call without a reader fails until it passes one or is
 * listed. Told by file and the call's text, not by line.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = join(import.meta.dirname, '..', '..');

/** The calls without a reader, each lynox's own lookup of an id it bound itself. */
const WITHOUT_READER: readonly { file: string; call: string; why: string }[] = [
  { file: 'core/worker-loop.ts', call: 'getPipeline(task.pipeline_id, runHistory)', why: 'a plan runs the workflow its trigger bound, by the id stored with it' },
  { file: 'core/engine.ts', call: 'getPipeline(pipelineId, runHistoryRef)', why: 'the mode lookup a new plan asks: it reads the mode and whether it can be scheduled, never the text, and the plan then binds the workflow its creator resolved' },
  { file: 'tools/builtin/pipeline.ts', call: 'getPipeline(workflowId, runHistory)', why: 'runSavedWorkflow: run by a plan by its bound id, or by the owner alone through the run route' },
];

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts') ? [path] : [];
  });
}

/** The places that hand `getPipeline` on as a value, each with why its callers read bound ids. */
const HANDED_ON: readonly { file: string; text: string; why: string }[] = [
  { file: 'core/plan-stamp.ts', text: ').getPipeline;', why: 'pipelineReader: the stamp readings read the workflow a schedule already bound' },
];

/** Where `getPipeline` is handed on or renamed rather than called (`gp = getPipeline`, `{ getPipeline: gp }`). */
function handedOn(text: string): string[] {
  return [...text.matchAll(/\)?\.?\bgetPipeline\s*(?:[;,)]|:\s*\w)/g)].map((m) => m[0].replace(/\s+/g, ''))
    .filter((t) => !/^getPipeline[,)]$/.test(t));
}

/** The `getPipelineRun` calls without a reader, each a lookup of an id lynox minted or holds. */
const RUN_WITHOUT_READER: readonly { file: string; call: string; why: string }[] = [
  { file: 'server/http-api.ts', call: 'getPipelineRun(held.runId)', why: 'the run id the run claim minted and holds' },
  { file: 'server/http-api.ts', call: 'getPipelineRun(id)', why: 'the access trail of the owner, by the ids its own rows name' },
  { file: 'orchestrator/runner.ts', call: 'getPipelineRun(options.runId)', why: 'whether the run id a caller minted is taken already' },
];

/** Every `name(…)` call in `text` with its arguments, nested parentheses included. */
function calls(text: string, name = 'getPipeline'): string[] {
  const out: string[] = [];
  const re = new RegExp(`\\b${name}\\(`, 'g');
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    // The declaration is not a call.
    if (/function\s+$/.test(text.slice(Math.max(0, m.index - 12), m.index))) continue;
    let depth = 1;
    let i = m.index + m[0].length;
    for (; i < text.length && depth > 0; i++) {
      if (text[i] === '(') depth++;
      else if (text[i] === ')') depth--;
    }
    out.push(text.slice(m.index, i));
  }
  return out;
}

/** How many arguments a call passes, counted at its own depth. */
function argCount(call: string): number {
  const inner = call.slice(call.indexOf('(') + 1, -1);
  let depth = 0;
  let count = inner.trim() === '' ? 0 : 1;
  for (const c of inner) {
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) count++;
  }
  return count;
}

describe('getPipeline is asked with its reader', () => {
  it('passes the reader at every call but lynox\'s own lookups', () => {
    const found = sources(SRC).flatMap((path) =>
      calls(readFileSync(path, 'utf-8')).map((call) => ({ file: relative(SRC, path), call: call.replace(/\s+/g, ' ') })));
    // The census sees the calls: a reader that finds none would pass for the wrong reason.
    expect(found.length).toBeGreaterThanOrEqual(12);
    const key = (c: { file: string; call: string }): string => `${c.file} ${c.call}`;
    // A third argument that is no reader counts as none: `undefined`, or the owner named outright.
    const noReader = (call: string): boolean => argCount(call) < 3 || /,\s*(?:undefined|OWNER_PRINCIPAL)\s*\)$/.test(call);
    const without = found.filter((c) => noReader(c.call)).map(key).sort();
    expect(without).toEqual(WITHOUT_READER.map(key).sort());
  });

  it('passes the reader at every getPipelineRun call but lynox\'s own lookups', () => {
    const found = sources(SRC).flatMap((path) => calls(readFileSync(path, 'utf-8'), 'getPipelineRun')
      .map((call) => `${relative(SRC, path)} ${call.replace(/\s+/g, ' ')}`));
    // The method's own declaration and the store call under it are not reads of a reader's run.
    const reads = found.filter((c) => !c.startsWith('core/run-history'));
    expect(reads.length).toBeGreaterThanOrEqual(7);
    const without = reads.filter((c) => argCount(c.slice(c.indexOf(' ') + 1)) < 2).sort();
    expect(without).toEqual(RUN_WITHOUT_READER.map((r) => `${r.file} ${r.call}`).sort());
  });

  it('is handed on as a value only where its callers read bound ids', () => {
    const found = sources(SRC).flatMap((path) =>
      handedOn(readFileSync(path, 'utf-8')).map((text) => `${relative(SRC, path)} ${text}`));
    expect(found.sort()).toEqual(HANDED_ON.map((h) => `${h.file} ${h.text}`).sort());
  });

  it('tells a call without a reader, with one that is none, and a value handed on', () => {
    expect(argCount('getPipeline(id, h)')).toBe(2);
    expect(argCount('getPipeline(id, h, agent.principal)')).toBe(3);
    expect(argCount('getPipeline(f(a, b), h, x)')).toBe(3);
    expect(handedOn('const { getPipeline: gp } = m;')).toEqual(['getPipeline:g']);
    expect(handedOn('return (await import(p)).getPipeline;')).toEqual([').getPipeline;']);
    expect(handedOn('import { getPipeline, storePipeline } from "./pipeline.js";')).toEqual([]);
  });
});

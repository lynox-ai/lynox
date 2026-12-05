/**
 * Census of the callers of `getPipeline`, `getPipelineRun` and `getRun`. Only the owner finds a
 * workflow or a run by the start of its id;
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

/** Where `name` is handed on or renamed rather than called (`gp = getPipeline`, `{ getPipeline: gp }`, `.bind`). */
function handedOn(text: string, name = 'getPipeline'): string[] {
  return [...text.matchAll(new RegExp(`\\)?\\.?\\b${name}\\s*(?:[;,)]|:\\s*\\w|\\.(?:bind|call|apply)\\b)`, 'g'))].map((m) => m[0].replace(/\s+/g, ''))
    .filter((t) => !new RegExp(`^${name}[,)]$`).test(t));
}

/** The `getPipelineRun` calls without a reader, each a lookup of an id lynox minted or holds. */
const RUN_WITHOUT_READER: readonly { file: string; call: string; why: string }[] = [
  { file: 'server/http-api.ts', call: 'getPipelineRun(held.runId)', why: 'the run id the run claim minted and holds' },
  { file: 'server/http-api.ts', call: 'getPipelineRun(id)', why: 'the access trail of the owner, by the ids its own rows name' },
  { file: 'orchestrator/runner.ts', call: 'getPipelineRun(options.runId)', why: 'whether the run id a caller minted is taken already' },
];

/** The `getRun` calls without a reader (a chat's run record), each a lookup of an id lynox holds. */
const RECORD_WITHOUT_READER: readonly { file: string; call: string; why: string }[] = [
  { file: 'tools/builtin/process.ts', call: 'getRun(runId)', why: 'the run executing save_workflow itself' },
  { file: 'core/retrieval-engine.ts', call: 'getRun(c.sourceRunId)', why: 'the run a memory entry was written by' },
  { file: 'server/http-api.ts', call: 'getRun(entry.sourceRunId)', why: 'the model of the run a memory entry was written by' },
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
    // The method's own declaration is no read. A store call takes the database first, so its
    // reader (whether only the whole id finds a run) is its third argument.
    const reads = found.filter((c) => !/^core\/run-history\.ts getPipelineRun\(id: string/.test(c));
    expect(reads.length).toBeGreaterThanOrEqual(9);
    const noReader = (c: string): boolean => {
      const call = c.slice(c.indexOf(' ') + 1);
      const store = /\(this\.db,|\(db,/.test(call);
      return argCount(call) < (store ? 3 : 2) || /,\s*(?:undefined|OWNER_PRINCIPAL)\s*\)$/.test(call);
    };
    const without = reads.filter(noReader).sort();
    expect(without).toEqual(RUN_WITHOUT_READER.map((r) => `${r.file} ${r.call}`).sort());
  });

  it('passes the reader at every getRun call but lynox\'s own lookups', () => {
    const found = sources(SRC).flatMap((path) => calls(readFileSync(path, 'utf-8'), 'getRun')
      .map((call) => `${relative(SRC, path)} ${call.replace(/\s+/g, ' ')}`))
      .filter((c) => !/^core\/run-history\.ts getRun\(id: string/.test(c));
    expect(found.length).toBeGreaterThanOrEqual(5);
    const noReader = (c: string): boolean => {
      const call = c.slice(c.indexOf(' ') + 1);
      return argCount(call) < 2 || /,\s*(?:undefined|OWNER_PRINCIPAL)\s*\)$/.test(call);
    };
    expect(found.filter(noReader).sort()).toEqual(RECORD_WITHOUT_READER.map((r) => `${r.file} ${r.call}`).sort());
  });

  it('is handed on as a value only where its callers read bound ids', () => {
    const found = sources(SRC).flatMap((path) => {
      const text = readFileSync(path, 'utf-8');
      return [...handedOn(text), ...handedOn(text, 'getPipelineRun'), ...handedOn(text, 'getRun')].map((t) => `${relative(SRC, path)} ${t}`);
    });
    expect(found.sort()).toEqual(HANDED_ON.map((h) => `${h.file} ${h.text}`).sort());
  });

  it('tells a call without a reader, with one that is none, and a value handed on', () => {
    expect(argCount('getPipeline(id, h)')).toBe(2);
    expect(argCount('getPipeline(id, h, agent.principal)')).toBe(3);
    expect(argCount('getPipeline(f(a, b), h, x)')).toBe(3);
    expect(handedOn('const { getPipeline: gp } = m;')).toEqual(['getPipeline:g']);
    expect(handedOn('return (await import(p)).getPipeline;')).toEqual([').getPipeline;']);
    expect(handedOn('import { getPipeline, storePipeline } from "./pipeline.js";')).toEqual([]);
    expect(handedOn('const read = history.getPipelineRun.bind(history);', 'getPipelineRun')).toEqual(['.getPipelineRun.bind']);
  });
});

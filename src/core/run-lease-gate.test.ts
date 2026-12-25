import { describe, it, expect, vi } from 'vitest';
import type { ToolEntry } from '../types/index.js';
import { Agent } from './agent.js';
import { RUN_LEASE_LOST_RESULT, runLeaseHeld, runWithLeaseGate } from './run-lease-gate.js';

// The gate a scheduled run sets is asked right before each tool call: a call the gate does not let
// go is not made, and the model reads that it was not run. Outside a run there is no gate.

function agentWith(handler: () => Promise<string>): Agent {
  const tool = {
    definition: { name: 'note_it', description: 'Notes a line.', input_schema: { type: 'object', properties: { line: { type: 'string' } } } },
    handler,
  } as unknown as ToolEntry;
  return new Agent({ name: 'a', model: 'claude-sonnet-4-6', provider: 'anthropic', noticeLanguage: 'en', tools: [tool] } as ConstructorParameters<typeof Agent>[0]);
}

type Result = { content: unknown; is_error?: boolean };
const call = (agent: Agent): Promise<Result> =>
  (agent as unknown as { _executeOneInner(tc: unknown): Promise<Result> })._executeOneInner({ type: 'tool_use', id: `t${Math.random()}`, name: 'note_it', input: { line: 'x' } });

describe('the run lease gate before a tool call', () => {
  it('outside a scheduled run the call is made', async () => {
    const handler = vi.fn(async () => 'noted');
    const r = await call(agentWith(handler));
    expect(handler).toHaveBeenCalledTimes(1);
    expect(r.is_error).not.toBe(true);
    expect(runLeaseHeld()).toBe(true);
  });

  it('a gate that lets the call go: the call is made', async () => {
    const handler = vi.fn(async () => 'noted');
    const gate = vi.fn(() => true);
    await runWithLeaseGate(gate, () => call(agentWith(handler)));
    expect(gate, 'asked before the checks and again before the handler').toHaveBeenCalledTimes(2);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('a gate that does not let it go: the call is not made, and the model reads that it was not run', async () => {
    const handler = vi.fn(async () => 'noted');
    const r = await runWithLeaseGate(() => false, () => call(agentWith(handler)));
    expect(handler).not.toHaveBeenCalled();
    expect(r.is_error).toBe(true);
    expect(String(r.content)).toContain(RUN_LEASE_LOST_RESULT);
  });

  it('a gate that throws reads as not letting it go', async () => {
    const handler = vi.fn(async () => 'noted');
    const r = await runWithLeaseGate(() => { throw new Error('SQLITE_BUSY'); }, () => call(agentWith(handler)));
    expect(handler).not.toHaveBeenCalled();
    expect(r.is_error).toBe(true);
  });

  it('is asked in work the run starts later, in the same async context', async () => {
    const handler = vi.fn(async () => 'noted');
    let allowed = true;
    const later = runWithLeaseGate(() => allowed, () => new Promise<Result>((resolve) => { setImmediate(() => { void call(agentWith(handler)).then(resolve); }); }));
    allowed = false;
    await later;
    expect(handler).not.toHaveBeenCalled();
  });

  it('is asked again right before the handler: a gate that lets the call in but not out of the checks stops it', async () => {
    const handler = vi.fn(async () => 'noted');
    const answers = [true, false];
    const gate = vi.fn(() => answers.shift() ?? false);
    const r = await runWithLeaseGate(gate, () => call(agentWith(handler)));
    expect(gate).toHaveBeenCalledTimes(2);
    expect(handler).not.toHaveBeenCalled();
    expect(r.is_error).toBe(true);
  });
});

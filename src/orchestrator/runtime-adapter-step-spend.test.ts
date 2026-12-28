import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ToolEntry, LynoxUserConfig, StreamEvent } from '../types/index.js';
import type { ManifestStep } from '../types/orchestration.js';

// What the step's agent does is scripted per test: which turns answer in full (turn-end events,
// the tokens the spawn counts), and what its stopped-call booking holds when a call is cut off.
interface FakeAgent {
  config: { onStream?: (e: StreamEvent) => void };
  stoppedUsd: number;
  cut: ((err: Error) => void) | undefined;
  send: () => Promise<string>;
  abort: () => void;
  noteUntrustedData: () => void;
  restoreConversationTaint: () => void;
  getStoppedCallUncountedCostUsd: () => number;
}
let script: (agent: FakeAgent) => Promise<string>;

vi.mock('../core/agent.js', () => ({
  Agent: vi.fn().mockImplementation(function (this: FakeAgent, config: FakeAgent['config']) {
    this.config = config;
    this.stoppedUsd = 0;
    this.cut = undefined;
    this.send = () => script(this);
    // A stop cuts the call in flight: the agent books its upper bound, and send() throws.
    this.abort = () => { this.stoppedUsd += 0.05; this.cut?.(new Error('Run aborted')); };
    this.noteUntrustedData = () => {};
    this.restoreConversationTaint = () => {};
    this.getStoppedCallUncountedCostUsd = () => this.stoppedUsd;
  }),
}));

import { spawnInline, spawnViaAgent, stepSpendOnThrow } from './runtime-adapter.js';

const CONFIG = { api_key: 'test-key' } as unknown as LynoxUserConfig;
const TOOLS: ToolEntry[] = [{ definition: { name: 'read_file', description: '', input_schema: { type: 'object' } } as ToolEntry['definition'], handler: async () => 'x' }];
const turn = (agent: FakeAgent, input: number, output: number): void =>
  agent.config.onStream?.({ type: 'turn_end', usage: { input_tokens: input, output_tokens: output } } as unknown as StreamEvent);
/** A call that answers only after `ms`, unless a stop cuts it first. */
const callAnswering = (agent: FakeAgent, ms: number): Promise<string> =>
  new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => resolve('late'), ms);
    agent.cut = (err) => { clearTimeout(timer); reject(err); };
  });

const inline = (timeout?: number): ManifestStep => ({ id: 's', agent: 's', runtime: 'inline', task: 't', ...(timeout !== undefined ? { timeout_ms: timeout } : {}) });
const viaAgent = (timeout?: number): ManifestStep => ({ id: 'a', agent: 'a', runtime: 'agent', ...(timeout !== undefined ? { timeout_ms: timeout } : {}) });
const AGENT_DEF = { name: 'a', version: '1', defaultTier: 'balanced' as const, systemPrompt: 'x', tools: [] };

const both: Array<[string, (step: 'timeout' | 'plain', timeout?: number) => Promise<unknown>]> = [
  ['inline', (_k, timeout) => spawnInline(inline(timeout), { task: 't' }, CONFIG, TOOLS)],
  ['agent', (_k, timeout) => spawnViaAgent(viaAgent(timeout), AGENT_DEF, {}, CONFIG, undefined, 'run-1')],
];

async function thrown(p: Promise<unknown>): Promise<unknown> {
  try { await p; } catch (err) { return err; }
  throw new Error('expected the spawn to throw');
}

beforeEach(() => { vi.clearAllMocks(); });

describe.each(both)('a %s step whose spawn throws carries what it spent', (_name, spawn) => {
  it('a timeout set just below the first answer carries the cut call\'s bound, with no turn answered', async () => {
    script = (agent) => callAnswering(agent, 1_000);
    const err = await thrown(spawn('timeout', 20));
    expect(String((err as Error).message)).toMatch(/timed out/);
    expect(stepSpendOnThrow(err)).toEqual({ tokensIn: 0, tokensOut: 0, stoppedCallUsd: 0.05 });
  });

  it('a timeout after answered turns carries those turns and the cut call\'s bound', async () => {
    script = async (agent) => { turn(agent, 1_000, 200); return callAnswering(agent, 1_000); };
    const err = await thrown(spawn('timeout', 20));
    expect(stepSpendOnThrow(err)).toEqual({ tokensIn: 1_000, tokensOut: 200, stoppedCallUsd: 0.05 });
  });

  it('the owner\'s stop carries the cut call\'s bound on the error it ends with', async () => {
    script = async (agent) => { turn(agent, 300, 30); const p = callAnswering(agent, 1_000); agent.abort(); return p; };
    const err = await thrown(spawn('plain'));
    expect(String((err as Error).message)).toBe('Run aborted');
    expect(stepSpendOnThrow(err)).toEqual({ tokensIn: 300, tokensOut: 30, stoppedCallUsd: 0.05 });
  });

  it('a provider error after a booked turn carries that turn once, and no bound for it', async () => {
    script = async (agent) => { turn(agent, 500, 50); throw new Error('provider 529'); };
    const err = await thrown(spawn('plain'));
    expect(stepSpendOnThrow(err)).toEqual({ tokensIn: 500, tokensOut: 50, stoppedCallUsd: 0 });
  });

  it('a stop after the last turn finished books that turn once, and no bound', async () => {
    script = async (agent) => { turn(agent, 500, 50); throw new Error('Run aborted'); };
    const err = await thrown(spawn('plain'));
    expect(stepSpendOnThrow(err)).toEqual({ tokensIn: 500, tokensOut: 50, stoppedCallUsd: 0 });
  });

  it('a throw before any model call carries nothing', async () => {
    script = async () => { throw new Error('refused'); };
    const err = await thrown(spawn('plain'));
    expect(stepSpendOnThrow(err)).toBeUndefined();
  });
});

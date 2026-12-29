// A workflow step whose model call is cut off by the step's timeout, driven through a REAL step
// Agent and the real spawn; only the provider's event stream is stubbed. What the thrown error
// carries is what the runner books against the daily and monthly limits: the turns whose turn end
// the step counted, plus the upper bound of a call cut off before its turn end — never both for
// the same call.

import { describe, it, expect, beforeEach } from 'vitest';
import { vi } from 'vitest';

interface Script { events: Array<Record<string, unknown>>; yielded: number }

const { scripts } = vi.hoisted(() => ({ scripts: [] as Script[] }));

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic {
    beta = {
      messages: {
        stream: (_params: unknown, opts?: { signal?: AbortSignal }) => ({
          finalMessage: async () => ({ content: [{ type: 'text', text: '' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }),
          [Symbol.asyncIterator]() {
            const script = scripts.shift();
            if (!script) throw new Error('no scripted reply left');
            return {
              // Yields the scripted events, then stalls until the call is ended.
              next: async () => {
                if (script.yielded < script.events.length) return { done: false, value: script.events[script.yielded++] };
                return new Promise((_res, rej) => {
                  const fail = (): void => { rej(new Error('Request was aborted.')); };
                  if (opts?.signal?.aborted) fail(); else opts?.signal?.addEventListener('abort', fail, { once: true });
                });
              },
              return: async () => ({ done: true, value: undefined }),
            };
          },
        }),
      },
    };
  }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});

import { spawnInline, stepSpendOnThrow } from './runtime-adapter.js';
import type { LynoxUserConfig, ToolEntry } from '../types/index.js';
import type { ManifestStep } from '../types/orchestration.js';

const usage = { input_tokens: 100, output_tokens: 0, cache_creation: null, cache_creation_input_tokens: null, cache_read_input_tokens: null, inference_geo: null, iterations: null, server_tool_use: null, service_tier: null, speed: null };
const CONFIG = { api_key: 'test-key' } as unknown as LynoxUserConfig;
const TOOLS: ToolEntry[] = [];
const step = (timeoutMs: number): ManifestStep => ({ id: 's', agent: 's', runtime: 'inline', task: 't', timeout_ms: timeoutMs });

async function thrown(p: Promise<unknown>): Promise<unknown> {
  try { await p; } catch (err) { return err; }
  throw new Error('expected the spawn to throw');
}

beforeEach(() => { scripts.length = 0; });

describe('a real step agent cut off by the step timeout', () => {
  it('a timeout below the first answer carries the cut call\'s bound, with no tokens', async () => {
    scripts.push({ events: [], yielded: 0 });
    const err = await thrown(spawnInline(step(40), { task: 't' }, CONFIG, TOOLS));
    expect(String((err as Error).message)).toMatch(/timed out/);
    const spent = stepSpendOnThrow(err);
    expect(spent?.tokensIn).toBe(0);
    expect(spent?.tokensOut).toBe(0);
    expect(spent?.stoppedCallUsd).toBeGreaterThan(0);
  });

  it('a call cut off mid-answer, before its turn end, carries its bound', async () => {
    scripts.push({ events: [
      { type: 'message_start', message: { usage: { ...usage } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Here is the first part' } },
    ], yielded: 0 });
    const err = await thrown(spawnInline(step(40), { task: 't' }, CONFIG, TOOLS));
    const spent = stepSpendOnThrow(err);
    expect(spent?.tokensOut).toBe(0);
    expect(spent?.stoppedCallUsd).toBeGreaterThan(0);
  });

  it('a call cut off after its turn end was counted carries that turn once, and no bound for it', async () => {
    scripts.push({ events: [
      { type: 'message_start', message: { usage: { ...usage } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'The whole answer' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 30 } },
      // The stream stalls before message_stop: the turn end went out, the call never closed.
    ], yielded: 0 });
    const err = await thrown(spawnInline(step(40), { task: 't' }, CONFIG, TOOLS));
    const spent = stepSpendOnThrow(err);
    expect(spent?.tokensOut).toBe(30);
    expect(spent?.stoppedCallUsd).toBe(0);
  });
});

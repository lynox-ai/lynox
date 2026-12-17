/**
 * The prompt a run records (`promptHash` and its snapshot) is assembled a second time in
 * `Session.run`, beside the one `_createAgent` builds. Both must carry what bulk runs are and
 * whether they are off: a run on an instance with bulk runs off recorded without it would read,
 * in the run history, as if the model had been told nothing. A real Engine and Session; only the
 * provider's stream is stubbed.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

// No endpoint is on the lock list in production (bulk-plan-unlocked.test.ts holds that); the
// Mistral API, the endpoint locked before, stands in for one here so the locked path stays tested.
vi.mock('./bulk-plan-model-lock.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./bulk-plan-model-lock.js')>();
  const { isMistralHost } = await import('../types/models.js');
  return { ...real, bulkPlanLocked: (on: boolean, url: string | undefined): boolean => on && isMistralHost(url) };
});
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface Script { events: Array<Record<string, unknown>>; yielded: number }

const { scripts } = vi.hoisted(() => ({ scripts: [] as Script[] }));

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic {
    beta = {
      messages: {
        stream: () => ({
          finalMessage: async () => ({ content: [{ type: 'text', text: '' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }),
          [Symbol.asyncIterator]() {
            const script = scripts.shift();
            if (!script) throw new Error('no scripted reply left');
            return {
              next: async () => (script.yielded < script.events.length
                ? { done: false, value: script.events[script.yielded++] }
                : { done: true, value: undefined }),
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

import { Engine } from './engine.js';
import { reloadConfig } from './config.js';
import { BULK_PLAN_MODEL_LOCKED_TEXT, bulkRunsPromptSuffix } from './prompts.js';
import type { Agent } from './agent.js';
import type { LynoxConfig } from '../types/index.js';

const usage = { input_tokens: 100, output_tokens: 0, cache_creation: null, cache_creation_input_tokens: null, cache_read_input_tokens: null, inference_geo: null, iterations: null, server_tool_use: null, service_tier: null, speed: null };

function textReply(text: string): void {
  scripts.push({ yielded: 0, events: [
    { type: 'message_start', message: { usage: { ...usage } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 20 } },
    { type: 'message_stop' },
  ] });
}

const ENV_KEYS = ['LYNOX_DATA_DIR', 'LYNOX_VAULT_KEY', 'ANTHROPIC_API_KEY', 'LYNOX_MANAGED_INSTANCE_ID', 'LYNOX_EMBEDDING_PROVIDER',
  'LYNOX_BILLING_TIER', 'LYNOX_FEATURE_BULK_RUNS', 'ANTHROPIC_BASE_URL'] as const;
const saved = new Map<string, string | undefined>();
const dirs: string[] = [];
const engines: Engine[] = [];

function setEnv(key: string, value: string | undefined): void {
  if (!saved.has(key)) saved.set(key, process.env[key]);
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
}

afterEach(async () => {
  scripts.length = 0;
  for (const e of engines) { try { await e.shutdown(); } catch { /* best effort */ } }
  engines.length = 0;
  for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  saved.clear();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
  reloadConfig();
}, 30_000);

async function recordedRun(bulkRunsEnabled: boolean, config: Record<string, unknown> = {}): Promise<{ snapshot: string; agentLocked: boolean; agentPrompt: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-bulkprompt-'));
  dirs.push(dir);
  for (const k of ENV_KEYS) setEnv(k, undefined);
  setEnv('LYNOX_DATA_DIR', dir);
  setEnv('ANTHROPIC_API_KEY', 'test-key-not-real');
  setEnv('LYNOX_EMBEDDING_PROVIDER', 'local');
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ bulk_runs_enabled: bulkRunsEnabled, ...config }));
  reloadConfig();
  const engine = new Engine({} as LynoxConfig);
  engines.push(engine);
  await engine.init();
  expect(engine.getBulkLedger() !== null, 'the switch reached the engine').toBe(bulkRunsEnabled);
  const session = engine.createSession();
  textReply('Done.');
  await session.run('Was ist ein Massenlauf?');
  const history = engine.getRunHistory()!;
  const run = history.getRecentRuns(1, 0, { sessionId: session.sessionId })[0]!;
  const agent = (session as unknown as { agent: Agent | null }).agent!;
  return {
    snapshot: history.getPromptSnapshot(run.prompt_hash)?.prompt_text ?? '',
    agentLocked: agent.bulkPlanModelLocked,
    agentPrompt: (agent as unknown as { systemPrompt: string }).systemPrompt,
  };
}

async function recordedPrompt(bulkRunsEnabled: boolean): Promise<string> {
  return (await recordedRun(bulkRunsEnabled)).snapshot;
}

describe('the prompt a run records says what a bulk run is, and whether they are off', { timeout: 120_000 }, () => {
  it('with bulk runs off, records the sentence that they are off', async () => {
    const snapshot = await recordedPrompt(false);
    expect(snapshot).toContain(bulkRunsPromptSuffix(false));
  });

  it('with bulk runs on, records what they are without saying they are off', async () => {
    const snapshot = await recordedPrompt(true);
    expect(snapshot).toContain(bulkRunsPromptSuffix(true));
    expect(snapshot).not.toContain(bulkRunsPromptSuffix(false));
    expect(snapshot).not.toContain(BULK_PLAN_MODEL_LOCKED_TEXT);
  });

  // The run mirrors the agent's lock. The lock follows the endpoint alone, so a Mistral URL locks
  // the agent here though the provider stays Anthropic: only so that the stubbed stream answers.
  // A real Mistral chat runs as provider 'openai' and takes the same branch.
  it('with bulk runs on and a Mistral endpoint, records the lock sentence the agent was given', async () => {
    const { snapshot, agentLocked, agentPrompt } = await recordedRun(true, { api_base_url: 'https://api.mistral.ai/v1' });
    expect(agentLocked).toBe(true);
    expect(agentPrompt).toContain(BULK_PLAN_MODEL_LOCKED_TEXT);
    expect(snapshot).toContain(bulkRunsPromptSuffix(true, true));
    expect(snapshot).toContain(BULK_PLAN_MODEL_LOCKED_TEXT);
  });
});

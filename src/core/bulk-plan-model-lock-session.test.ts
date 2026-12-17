/**
 * The session wires the lock (`bulk-plan-model-lock.ts`) into the agent it builds: the endpoint
 * the agent's client uses decides both the withheld bulk_plan and the prompt sentence. The Mistral
 * API stands in for an endpoint on the lock list here (the mock below).
 * A real Engine and Session; no model call is made.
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

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic { beta = { messages: { stream: vi.fn() } }; }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});

import { Engine } from './engine.js';
import { chatBulkPlanLocked, sessionInitialTier } from './session.js';
import { reloadConfig } from './config.js';
import { BULK_PLAN_MODEL_LOCKED_TEXT } from './prompts.js';
import type { Agent } from './agent.js';
import type { LynoxConfig } from '../types/index.js';

const ENV_KEYS = ['LYNOX_DATA_DIR', 'LYNOX_VAULT_KEY', 'ANTHROPIC_API_KEY', 'MISTRAL_API_KEY', 'LYNOX_MANAGED_INSTANCE_ID', 'LYNOX_EMBEDDING_PROVIDER',
  'LYNOX_BILLING_TIER', 'LYNOX_FEATURE_BULK_RUNS', 'ANTHROPIC_BASE_URL', 'LYNOX_SHOPIFY_EXCHANGE'] as const;
const saved = new Map<string, string | undefined>();
const dirs: string[] = [];
const engines: Engine[] = [];

function setEnv(key: string, value: string | undefined): void {
  if (!saved.has(key)) saved.set(key, process.env[key]);
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
}

afterEach(async () => {
  for (const e of engines) { try { await e.shutdown(); } catch { /* best effort */ } }
  engines.length = 0;
  for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  saved.clear();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
  reloadConfig();
}, 30_000);

async function builtAgent(config: Record<string, unknown>, shopifyExchange = false, bulkRunsOn = true): Promise<{ agent: Agent; prompt: string; routeSaysLocked: boolean; configSaysLocked: boolean }> {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-bulklock-'));
  dirs.push(dir);
  for (const k of ENV_KEYS) setEnv(k, undefined);
  setEnv('LYNOX_DATA_DIR', dir);
  setEnv('ANTHROPIC_API_KEY', 'test-key-not-real');
  setEnv('MISTRAL_API_KEY', 'test-key-not-real');
  setEnv('LYNOX_EMBEDDING_PROVIDER', 'local');
  if (shopifyExchange) setEnv('LYNOX_SHOPIFY_EXCHANGE', '1');
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ bulk_runs_enabled: bulkRunsOn, ...config }));
  reloadConfig();
  const engine = new Engine({} as LynoxConfig);
  engines.push(engine);
  await engine.init();
  expect(engine.getBulkLedger() !== null, 'the bulk switch reached the engine').toBe(bulkRunsOn);
  const session = engine.createSession();
  // What the run route reads before the agent exists, for a chat's loaded context.
  const routeSaysLocked = session.bulkPlanLocked();
  // What GET /api/config answers as `bulk_runs.plan_locked`: a new chat, no profile.
  const configSaysLocked = chatBulkPlanLocked(engine, sessionInitialTier(engine, undefined), null, null);
  const inner = session as unknown as { _createAgent(): void; agent: Agent | null };
  inner._createAgent();
  const agent = inner.agent!;
  return { agent, prompt: (agent as unknown as { systemPrompt: string }).systemPrompt, routeSaysLocked, configSaysLocked };
}

describe('the session builds a locked agent on Mistral, an unlocked one elsewhere', { timeout: 120_000 }, () => {
  it('on the Mistral API: bulk_plan withheld, bulk_status kept, the prompt says why', async () => {
    const { agent, prompt, routeSaysLocked } = await builtAgent({ provider: 'openai', api_base_url: 'https://api.mistral.ai/v1', openai_model_id: 'mistral-large-2512' });
    expect(agent.bulkPlanModelLocked).toBe(true);
    expect(routeSaysLocked).toBe(true);
    const names = agent.getAvailableTools().map(t => t.definition.name);
    expect(names).not.toContain('bulk_plan');
    expect(names).toContain('bulk_status');
    expect(prompt).toContain(BULK_PLAN_MODEL_LOCKED_TEXT);
  });

  it('on Anthropic: bulk_plan offered, no lock sentence', async () => {
    const { agent, prompt, routeSaysLocked } = await builtAgent({});
    expect(agent.bulkPlanModelLocked).toBe(false);
    expect(routeSaysLocked).toBe(false);
    expect(agent.getAvailableTools().map(t => t.definition.name)).toContain('bulk_plan');
    expect(prompt).not.toContain(BULK_PLAN_MODEL_LOCKED_TEXT);
  });

  it('with the Shopify exchange on, a locked agent is not told how to plan a store change, an unlocked one is', async () => {
    const locked = await builtAgent({ provider: 'openai', api_base_url: 'https://api.mistral.ai/v1', openai_model_id: 'mistral-large-2512' }, true);
    expect(locked.agent.bulkPlanModelLocked).toBe(true);
    expect(locked.prompt).toContain('## Changing a Shopify store');
    expect(locked.prompt).not.toContain('Plan the bulk run with source_list.filters.title');
    expect(locked.prompt).not.toContain('plan the change in a new chat with one click');
    const open = await builtAgent({}, true);
    expect(open.prompt).toContain('Plan the bulk run with source_list.filters.title');
    expect(open.prompt).toContain('plan the change in a new chat with one click');
  });

  it('the agent, the run route and the prompt agree on the lock: bulk runs on or off, Mistral or not', async () => {
    const MISTRAL = { provider: 'openai', api_base_url: 'https://api.mistral.ai/v1', openai_model_id: 'mistral-large-2512' };
    for (const [bulkOn, config, locked] of [[true, MISTRAL, true], [true, {}, false], [false, MISTRAL, false], [false, {}, false]] as const) {
      const built = await builtAgent(config, false, bulkOn);
      const label = `bulk runs ${bulkOn ? 'on' : 'off'}, ${config === MISTRAL ? 'Mistral' : 'Anthropic'}`;
      expect(built.agent.bulkPlanModelLocked, label).toBe(locked);
      expect(built.routeSaysLocked, label).toBe(locked);
      expect(built.configSaysLocked, label).toBe(locked);
      expect(built.prompt.includes(BULK_PLAN_MODEL_LOCKED_TEXT), label).toBe(locked);
    }
  });

  it('the config answer reads a hybrid slot as the agent does: Mistral on the chat tier locks, Mistral on another tier does not', async () => {
    const MISTRAL_SLOT = { provider: 'openai', model_id: 'mistral-large-2512', api_key: 'test-key-not-real', api_base_url: 'https://api.mistral.ai/v1' };
    const ANTHROPIC_SLOT = { provider: 'anthropic', model_id: 'claude-sonnet-5', api_key: 'test-key-not-real' };
    const MISTRAL = { provider: 'openai', api_base_url: 'https://api.mistral.ai/v1', openai_model_id: 'mistral-large-2512' };
    for (const [label, config, locked] of [
      ['Anthropic base, chat tier on Mistral', { routing_mode: 'hybrid', tier_set: { balanced: MISTRAL_SLOT } }, true],
      ['Anthropic base, only another tier on Mistral', { routing_mode: 'hybrid', tier_set: { fast: MISTRAL_SLOT } }, false],
      ['Mistral base, chat tier on Anthropic', { ...MISTRAL, routing_mode: 'hybrid', tier_set: { balanced: ANTHROPIC_SLOT } }, false],
    ] as const) {
      const built = await builtAgent(config);
      expect(built.agent.bulkPlanModelLocked, label).toBe(locked);
      expect(built.configSaysLocked, label).toBe(locked);
      expect(built.routeSaysLocked, label).toBe(locked);
    }
  });
});

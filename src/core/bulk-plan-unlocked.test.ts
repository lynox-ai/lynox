/**
 * In production no endpoint is on the lock list (`PLAN_LOCKED_ENDPOINTS`): a chat on the Mistral
 * API plans a bulk run like any other. The tests of the locked path put the Mistral API on the list
 * through a mock; this file has none, so an entry that slips into the real list fails here.
 * A real Engine and Session; no model call is made.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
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
import { PLAN_LOCKED_ENDPOINTS, bulkPlanLocked } from './bulk-plan-model-lock.js';
import { isMistralHost } from '../types/models.js';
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

describe('no endpoint is on the lock list', () => {
  it('the list is empty, and the Mistral API, EU and global, is not locked while bulk runs are on', () => {
    expect(PLAN_LOCKED_ENDPOINTS).toHaveLength(0);
    expect(bulkPlanLocked(true, 'https://api.eu.mistral.ai/v1')).toBe(false);
    expect(bulkPlanLocked(true, 'https://api.mistral.ai/v1')).toBe(false);
  });

  it('a session on the Mistral API with bulk runs and the Shopify exchange on offers bulk_plan and tells how to plan a store change', { timeout: 120_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-bulkunlock-'));
    dirs.push(dir);
    for (const k of ENV_KEYS) setEnv(k, undefined);
    setEnv('LYNOX_DATA_DIR', dir);
    setEnv('ANTHROPIC_API_KEY', 'test-key-not-real');
    setEnv('MISTRAL_API_KEY', 'test-key-not-real');
    setEnv('LYNOX_EMBEDDING_PROVIDER', 'local');
    setEnv('LYNOX_SHOPIFY_EXCHANGE', '1');
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ bulk_runs_enabled: true, provider: 'openai', api_base_url: 'https://api.mistral.ai/v1', openai_model_id: 'mistral-large-2512' }));
    reloadConfig();
    const engine = new Engine({} as LynoxConfig);
    engines.push(engine);
    await engine.init();
    expect(engine.getBulkLedger() !== null, 'the bulk switch reached the engine').toBe(true);
    const session = engine.createSession();
    expect(session.bulkPlanLocked(), 'the run route').toBe(false);
    expect(chatBulkPlanLocked(engine, sessionInitialTier(engine, undefined), null, null), 'GET /api/config plan_locked').toBe(false);
    const inner = session as unknown as { _createAgent(): void; agent: Agent | null };
    inner._createAgent();
    const agent = inner.agent!;
    const prompt = (agent as unknown as { systemPrompt: string }).systemPrompt;
    expect(isMistralHost((agent as unknown as { inheritedApiBaseURL: string | undefined }).inheritedApiBaseURL), 'the agent runs on the Mistral API').toBe(true);
    expect(agent.bulkPlanModelLocked).toBe(false);
    expect(agent.getAvailableTools().map(t => t.definition.name)).toContain('bulk_plan');
    expect(prompt).not.toContain(BULK_PLAN_MODEL_LOCKED_TEXT);
    expect(prompt).toContain('Plan the bulk run with bulk_plan in this turn');
  });
});

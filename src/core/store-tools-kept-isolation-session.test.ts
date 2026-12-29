/**
 * The session says a chat that read a store can keep what it finds in tables and reports only
 * where the instance can keep store data: its shell runs in the sidecar. Elsewhere every such
 * write is refused (`stamp-write-rule.ts`, `no_isolation`), and the sentence would promise what
 * the store refuses. A real Engine and Session; no model call is made.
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
import { keepsStoreData } from './session.js';
import { reloadConfig } from './config.js';
import type { Agent } from './agent.js';
import type { LynoxConfig } from '../types/index.js';
import type { ShellIsolation } from './shell-isolation.js';

const KEPT = 'It can keep what it finds in tables and reports.';
const ENV_KEYS = ['LYNOX_DATA_DIR', 'LYNOX_VAULT_KEY', 'ANTHROPIC_API_KEY', 'LYNOX_MANAGED_INSTANCE_ID', 'LYNOX_EMBEDDING_PROVIDER',
  'LYNOX_BILLING_TIER', 'LYNOX_SHOPIFY_EXCHANGE', 'LYNOX_FEATURE_CONTAINED_TOOLS'] as const;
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

async function built(containedTools: boolean, isolation: ShellIsolation | null): Promise<{ engine: Engine; prompt: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-kept-'));
  dirs.push(dir);
  for (const k of ENV_KEYS) setEnv(k, undefined);
  setEnv('LYNOX_DATA_DIR', dir);
  setEnv('ANTHROPIC_API_KEY', 'test-key-not-real');
  setEnv('LYNOX_EMBEDDING_PROVIDER', 'local');
  setEnv('LYNOX_SHOPIFY_EXCHANGE', '1');
  if (containedTools) setEnv('LYNOX_FEATURE_CONTAINED_TOOLS', '1');
  writeFileSync(join(dir, 'config.json'), JSON.stringify({}));
  reloadConfig();
  const engine = new Engine({} as LynoxConfig);
  engines.push(engine);
  await engine.init();
  // The process held here runs its shell locally; the sidecar case swaps in the held object the
  // way the engine reads it, through its tool context.
  if (isolation !== null) (engine.getToolContext() as { shellIsolation: ShellIsolation }).shellIsolation = isolation;
  const session = engine.createSession();
  const inner = session as unknown as { _createAgent(): void; agent: Agent | null };
  inner._createAgent();
  return { engine, prompt: (inner.agent as unknown as { systemPrompt: string }).systemPrompt };
}

const SIDECAR = { kind: 'sidecar', socket: '/run/lynox/shell.sock', root: {} } as unknown as ShellIsolation;

describe('the sentence about keeping tables and reports follows the shell isolation', { timeout: 120_000 }, () => {
  it('is left out where the shell runs locally, though the switch is on', async () => {
    const { engine, prompt } = await built(true, null);
    expect(engine.getToolContext().shellIsolation.kind).toBe('local');
    expect(keepsStoreData(engine)).toBe(false);
    expect(prompt).toContain('## Changing a Shopify store');
    expect(prompt).not.toContain(KEPT);
  });

  it('is said where the shell runs in the sidecar and the switch is on', async () => {
    const { engine, prompt } = await built(true, SIDECAR);
    expect(keepsStoreData(engine)).toBe(true);
    expect(prompt).toContain(KEPT);
  });

  it('is left out with the switch off, also in the sidecar', async () => {
    const { prompt } = await built(false, SIDECAR);
    expect(prompt).toContain('## Changing a Shopify store');
    expect(prompt).not.toContain(KEPT);
  });
});

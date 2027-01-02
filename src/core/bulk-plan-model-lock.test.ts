/**
 * A turn on an endpoint on the lock list is not offered bulk_plan (`bulk-plan-model-lock.ts`);
 * bulk_status stays, so a run planned before a switch is not cut off. The list is empty in
 * production; the Mistral API stands in for an entry here (the mock below). Decided per agent
 * from the endpoint its own client uses, so a session that rebuilds its agent for another model
 * gets the other answer.
 */

import { describe, it, expect, vi } from 'vitest';

// No endpoint is on the lock list in production (bulk-plan-unlocked.test.ts holds that); the
// Mistral API, the endpoint locked before, stands in for one here so the locked path stays tested.
vi.mock('./bulk-plan-model-lock.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./bulk-plan-model-lock.js')>();
  const { isMistralHost } = await import('../types/models.js');
  return { ...real, bulkPlanLocked: (on: boolean, url: string | undefined): boolean => on && isMistralHost(url) };
});
import { createHash } from 'node:crypto';

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic { beta = { messages: { stream: vi.fn() } }; }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});

vi.mock('../tools/permission-guard.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tools/permission-guard.js')>()),
  isDangerous: vi.fn().mockReturnValue(null),
  isDangerousDetailed: vi.fn().mockReturnValue(null),
}));

import { Agent } from './agent.js';
import { BULK_PLAN_TOOL_NAME, LOCKED_WAY, PLAN_WAY_SOURCES, bulkPlanLocked, planWayFor } from './bulk-plan-model-lock.js';
import { containedCallRefusal, CONTAINED_PLAN_REFUSAL, CONTAINED_WRITE_REFUSAL } from './containment.js';
import { requestLimitMessage } from '../tools/builtin/http.js';
import { BULK_PLAN_MODEL_LOCKED_TEXT, SHOPIFY_PRESET_PROMPT_SUFFIX, bulkRunsPromptSuffix, shopifyPresetSuffix } from './prompts.js';
import { CONTAINED_ORIGIN_CONTEXT, containedOriginContext, type ContainedWayOutState } from './chat-context.js';
import { bulkPlanTool, bulkStatusTool } from '../tools/builtin/bulk.js';
import type { ToolEntry } from '../types/index.js';
import { copyToolContext, createToolContext, type ToolContext } from './tool-context.js';

const MISTRAL_EU = 'https://api.eu.mistral.ai/v1';
const MISTRAL_GLOBAL = 'https://api.mistral.ai/v1';

/** A tool context with bulk runs on: it holds a ledger, as `Engine._applyBulkSwitch` leaves it. */
function bulkOnContext(): ToolContext {
  const ctx = createToolContext({});
  ctx.bulkLedger = {} as NonNullable<ToolContext['bulkLedger']>;
  return ctx;
}

function agentOn(apiBaseURL: string | undefined, model: string, tools: ToolEntry[] = [bulkPlanTool as ToolEntry, bulkStatusTool as ToolEntry], toolContext: ToolContext = bulkOnContext()): Agent {
  return new Agent({
    name: 'test',
    model,
    tools,
    toolContext,
    ...(apiBaseURL !== undefined ? { apiBaseURL, provider: 'openai' as const, apiKey: 'k' } : {}),
  });
}

const call = (agent: Agent, name: string): Promise<{ content: unknown; is_error?: boolean }> =>
  (agent as unknown as { _executeOneInner(tc: unknown): Promise<{ content: unknown; is_error?: boolean }> })
    ._executeOneInner({ type: 'tool_use', id: 'tu_1', name, input: {} });

describe('bulkPlanLocked with an endpoint on the list (the stand-in above)', () => {
  it('locks that endpoint, EU and global, while bulk runs are on', () => {
    expect(bulkPlanLocked(true, MISTRAL_EU)).toBe(true);
    expect(bulkPlanLocked(true, MISTRAL_GLOBAL)).toBe(true);
  });

  it('leaves Anthropic (no endpoint), another endpoint and a spoofed host unlocked', () => {
    expect(bulkPlanLocked(true, undefined)).toBe(false);
    expect(bulkPlanLocked(true, 'https://api.fireworks.ai/inference/v1')).toBe(false);
    expect(bulkPlanLocked(true, 'https://api.mistral.ai.example.com/v1')).toBe(false);
  });

  it('locks nothing while bulk runs are off: a model switch would not help', () => {
    expect(bulkPlanLocked(false, MISTRAL_EU)).toBe(false);
  });
});

describe('an agent on Mistral', () => {
  it('is not offered bulk_plan, keeps bulk_status, and refuses a bulk_plan call before its handler', async () => {
    const agent = agentOn(MISTRAL_EU, 'mistral-medium-2604');
    expect(agent.bulkPlanModelLocked).toBe(true);
    const names = agent.getAvailableTools().map(t => t.definition.name);
    expect(names).not.toContain(BULK_PLAN_TOOL_NAME);
    expect(names).toContain('bulk_status');
    const r = await call(agent, BULK_PLAN_TOOL_NAME);
    expect(r.is_error).toBe(true);
    expect(String(r.content)).toContain('Tool not available in this session: bulk_plan');
  });

  it('a bulk_status call is not refused by the lock', async () => {
    const agent = agentOn(MISTRAL_GLOBAL, 'mistral-large-2512');
    const r = await call(agent, 'bulk_status');
    expect(String(r.content)).not.toContain('Tool not available in this session');
  });
});

describe('an agent on another model', () => {
  it('is offered both tools', () => {
    const agent = agentOn(undefined, 'claude-sonnet-4-6');
    expect(agent.bulkPlanModelLocked).toBe(false);
    const names = agent.getAvailableTools().map(t => t.definition.name);
    expect(names).toContain(BULK_PLAN_TOOL_NAME);
    expect(names).toContain('bulk_status');
  });
});

describe('the bulk run prompt', () => {
  it('names the lock and the way out only when bulk runs are on and the model is locked', () => {
    expect(bulkRunsPromptSuffix(true, true)).toContain(BULK_PLAN_MODEL_LOCKED_TEXT);
    expect(bulkRunsPromptSuffix(true, false)).not.toContain(BULK_PLAN_MODEL_LOCKED_TEXT);
    expect(bulkRunsPromptSuffix(true)).toBe(bulkRunsPromptSuffix(true, false));
    // Off wins: the off text says why, the locked text would offer a switch that does not help.
    expect(bulkRunsPromptSuffix(false, true)).not.toContain(BULK_PLAN_MODEL_LOCKED_TEXT);
    expect(BULK_PLAN_MODEL_LOCKED_TEXT).toMatch(/Settings → Configuration → Main chat model \(in German: Einstellungen → Konfiguration → Haupt-Chat-Modell\)/);
    // No precedence clause: what would contradict it is not said at all under the lock.
    expect(BULK_PLAN_MODEL_LOCKED_TEXT).not.toMatch(/hold over/);
    // A model that solves the missing store first offered to set up the connection and asked for a token.
    // The whole text, as worded for the product: the trigger, the sentence and the planned run's page included.
    expect(BULK_PLAN_MODEL_LOCKED_TEXT).toBe(`\nThe current chat model cannot plan a bulk run, so bulk_plan is not offered to it. When the user asks for a bulk run or for a change to many entries at once, say in one sentence that ${LOCKED_WAY}. Answer with only that sentence, then stop. Do not describe the plan, do not read the data first, do not ask for access to the store or for a token, and suggest no other way to make the change at once. A run that is already planned can still be looked at, approved and started on its page.`);
  });
});

describe('under the lock, no instruction to plan a bulk run is generated', () => {
  const PLAN_STEPS = [
    'Plan the bulk run with source_list.filters.title',
    'plan the change in a new chat with one click',
    'A change is planned as a bulk run in a chat that has not read the store',
  ];

  it('the Shopify part leaves out its planning steps and keeps the rest', () => {
    const locked = shopifyPresetSuffix(true, true);
    for (const step of PLAN_STEPS) {
      expect(SHOPIFY_PRESET_PROMPT_SUFFIX).toContain(step);
      expect(locked).not.toContain(step);
    }
    expect(locked).toContain('A chat that has read a store only reads from then on');
    expect(locked).toContain('- The user asks to change collections, pages, or metafields of anything but products');
    expect(locked).toContain('- The user asks what a planned bulk run writes for a product');
    expect(locked).toContain('auth.oauth.preset_id "shopify"');
  });

  it('without the lock, or with the switch off, the Shopify part is unchanged', () => {
    expect(shopifyPresetSuffix(true, false)).toBe(SHOPIFY_PRESET_PROMPT_SUFFIX);
    expect(shopifyPresetSuffix(true)).toBe(SHOPIFY_PRESET_PROMPT_SUFFIX);
    expect(shopifyPresetSuffix(false, true)).toBe('');
  });

  const OPEN: ContainedWayOutState = { bulkRuns: true, bulkRunsBy: 'config', shopifyBulk: true, managed: false };

  it('a chat opened from a read-only one is not told to plan the change as a bulk run', () => {
    const locked = containedOriginContext({ ...OPEN, bulkPlanLocked: true });
    expect(locked).not.toContain('bulk_plan');
    expect(locked).not.toMatch(/plan it as a bulk run/);
    expect(locked).toContain('do not read the store with http_request here');
    expect(locked).toContain('If the user wants a request to another service, run it here');
  });

  it('without the lock that chat is told as before', () => {
    expect(containedOriginContext(OPEN)).toBe(CONTAINED_ORIGIN_CONTEXT);
    expect(containedOriginContext({ ...OPEN, bulkPlanLocked: false })).toBe(CONTAINED_ORIGIN_CONTEXT);
  });
});

/** A sentence that sends the user to plan a bulk run, or to plan the change in a new chat. */
const PLANNING_WAY = /plan (?:it|the change|the run|a run|the bulk run|a bulk run)\b(?! with Mistral)|planned as a bulk run|new chat with one click|in a new chat/i;

// A locked refusal in a contained chat names the new chat only after the model switch: the switch
// is the step this model cannot skip, and containment still needs the new chat after it. So the
// planning way is checked on the text up to the switch, and the rest must be exactly the tail below.
const THEN_NEW_CHAT = /^, and that they then plan the (?:change|run) in a new chat, which they open themselves with "Plan in a new chat" \(you cannot open it for them\)\.$/;
function beforeSwitch(text: string): string {
  const at = text.indexOf(LOCKED_WAY);
  if (at < 0) return text;
  const rest = text.slice(at + LOCKED_WAY.length);
  if (rest === '.' || rest === '') return text;
  expect(rest).toMatch(THEN_NEW_CHAT);
  return text.slice(0, at + LOCKED_WAY.length);
}

describe('planWayFor: no source names a planned bulk run as the way when the model may not plan one', () => {
  it('each source names that way when open and not when locked', () => {
    expect(PLAN_WAY_SOURCES).toHaveLength(7);
    for (const source of PLAN_WAY_SOURCES) {
      expect(planWayFor(source, false), source).toMatch(PLANNING_WAY);
      const locked = planWayFor(source, true);
      expect(beforeSwitch(locked), source).not.toMatch(PLANNING_WAY);
      expect(locked, source).not.toContain('bulk_plan');
      expect(locked === '' || locked.includes(LOCKED_WAY) || !locked.includes('bulk run'), source).toBe(true);
    }
  });

  const WRITE = { url: 'https://acme.myshopify.com/admin/api/2025-10/products/1.json', method: 'PUT', body: '{}' };

  it('every caller, locked, says no planning way; open, its text is the frozen one from before the lock', () => {
    const locked = [
      shopifyPresetSuffix(true, true),
      containedOriginContext({ bulkRuns: true, bulkRunsBy: 'config', shopifyBulk: true, managed: false, bulkPlanLocked: true }),
      containedCallRefusal('http_request', WRITE, true)!.text,
      containedCallRefusal('bulk_plan', {}, true)!.text,
      requestLimitMessage(true),
    ];
    for (const text of locked) {
      expect(beforeSwitch(text)).not.toMatch(PLANNING_WAY);
      expect(text).not.toContain('bulk_plan');
    }
    expect(containedCallRefusal('http_request', WRITE, true)!.text).toContain(LOCKED_WAY);
    expect(containedCallRefusal('bulk_plan', {}, true)!.text).toContain(LOCKED_WAY);
    expect(containedCallRefusal('http_request', WRITE)!.text).toBe(CONTAINED_WRITE_REFUSAL);
    expect(containedCallRefusal('bulk_plan', {})!.text).toBe(CONTAINED_PLAN_REFUSAL);
    // Open, each text is the one it was before the lock existed: frozen as hashes taken from the
    // texts on the base this branch started from, not from anything this branch builds.
    const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
    // The Shopify suffix's hash moves on purpose with the bullet for changing many products
    // (plan first, ask back and read only by exception, a notice of its own with bulk runs
    // off), and with the bullet for a chat that has read the store (its time line names that, and the
    // way on is the new chat's prefilled input); prompts.test.ts and contained-turn.test.ts say what the bullets read.
    // It moves again with that bullet's one sentence about the new chat (lynox asks before it changes the store).
    // The two refusals' hashes moved on purpose: of what the new chat will do they allow only that sentence.
    expect(sha(SHOPIFY_PRESET_PROMPT_SUFFIX)).toBe('29849476c1f8b8cdc661fa84d24c61ea2cbd1eb29dac8c00d1d9057c03d34dc2');
    expect(sha(CONTAINED_ORIGIN_CONTEXT)).toBe('7b4801a0a4f175fe09b735673f67a570566fc68bd4dd716603b581d6dcf35964');
    expect(sha(CONTAINED_WRITE_REFUSAL)).toBe('98eeef9f7f4cb1ff5f6a961b0d44c6a1e144381346274931c36e70a351dec879');
    expect(sha(CONTAINED_PLAN_REFUSAL)).toBe('35356b1e2eb0716c10ec9f63aebaed54cf2469e3a34d252da1127eff1aa6b3b8');
    expect(sha(requestLimitMessage())).toBe('07934419f70d4ca7a05b89c2efa42423fa42df03e1cd2ee671b708a258bc6e0f');
    expect(BULK_PLAN_MODEL_LOCKED_TEXT).toContain(LOCKED_WAY);
  });

  // Containment holds after a model switch, so the locked forms still name the new chat.
  it('locked, a contained refusal names the model switch and then the new chat, per form', () => {
    expect(planWayFor('write-refusal', true)).toBe(`Tell the user in one sentence that this chat only reads now, that ${LOCKED_WAY}, and that they then plan the change in a new chat, which they open themselves with "Plan in a new chat" (you cannot open it for them).`);
    expect(planWayFor('plan-refusal', true)).toBe(`Tell the user in one sentence that this chat only reads now, that ${LOCKED_WAY}, and that they then plan the run in a new chat, which they open themselves with "Plan in a new chat" (you cannot open it for them).`);
    expect(containedCallRefusal('http_request', WRITE, true)!.text.endsWith(planWayFor('write-refusal', true))).toBe(true);
    expect(containedCallRefusal('bulk_plan', {}, true)!.text.endsWith(planWayFor('plan-refusal', true))).toBe(true);
  });
});

describe('"bulk runs on" comes from the bulk ledger, not from the agent\'s own tool list', () => {
  const BOTH = (): ToolEntry[] => [bulkPlanTool as ToolEntry, bulkStatusTool as ToolEntry];

  it('a child on Mistral of a locked Mistral parent is locked, though its list has no bulk_plan', () => {
    const ctx = bulkOnContext();
    const parent = agentOn(MISTRAL_EU, 'mistral-large-2512', BOTH(), ctx);
    expect(parent.bulkPlanModelLocked).toBe(true);
    const inherited = parent.getAvailableTools();
    expect(inherited.map(t => t.definition.name)).not.toContain(BULK_PLAN_TOOL_NAME);
    const child = agentOn(MISTRAL_EU, 'mistral-large-2512', [...inherited], copyToolContext(ctx));
    expect(child.bulkPlanModelLocked).toBe(true);
  });

  it('a child on Mistral of a parent on another model is locked', () => {
    const ctx = bulkOnContext();
    const parent = agentOn(undefined, 'claude-sonnet-4-6', BOTH(), ctx);
    expect(parent.bulkPlanModelLocked).toBe(false);
    const child = agentOn(MISTRAL_GLOBAL, 'mistral-large-2512', [...parent.getAvailableTools()], copyToolContext(ctx));
    expect(child.bulkPlanModelLocked).toBe(true);
    expect(child.getAvailableTools().map(t => t.definition.name)).not.toContain(BULK_PLAN_TOOL_NAME);
  });

  it('a workflow step on Mistral, which shares its parent\'s context and names no bulk_plan, is locked', () => {
    const ctx = bulkOnContext();
    const step = agentOn(MISTRAL_EU, 'mistral-large-2512', [bulkStatusTool as ToolEntry], ctx);
    expect(step.bulkPlanModelLocked).toBe(true);
  });

  it('a list a hook took bulk_plan out of does not change the lock', () => {
    expect(agentOn(MISTRAL_EU, 'mistral-large-2512', [bulkStatusTool as ToolEntry]).bulkPlanModelLocked).toBe(true);
    expect(agentOn(undefined, 'claude-sonnet-4-6', [bulkStatusTool as ToolEntry]).bulkPlanModelLocked).toBe(false);
  });

  it('without a ledger (bulk runs off) nothing is locked, whatever the list', () => {
    expect(agentOn(MISTRAL_EU, 'mistral-large-2512', BOTH(), createToolContext({})).bulkPlanModelLocked).toBe(false);
  });
});

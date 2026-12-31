/**
 * A contained chat is held to its list of calls at dispatch (`agent.ts › _executeOneInner`),
 * before any prompt, and is offered no provider-side tool (`_callAPI`). On a real `Agent`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// No endpoint is on the lock list in production (bulk-plan-unlocked.test.ts holds that); the
// Mistral API, the endpoint locked before, stands in for one here so the locked path stays tested.
vi.mock('./bulk-plan-model-lock.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./bulk-plan-model-lock.js')>();
  const { isMistralHost } = await import('../types/models.js');
  return { ...real, bulkPlanLocked: (on: boolean, url: string | undefined): boolean => on && isMistralHost(url) };
});
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ToolEntry } from '../types/index.js';

// A busy machine takes longer than the default 10 s to import and open these stores.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic {
    beta = { messages: { stream: vi.fn() } };
  }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});

const mockProcess = vi.fn();
vi.mock('./stream.js', () => ({
  StreamProcessor: vi.fn().mockImplementation(function (this: { process: typeof mockProcess }) {
    this.process = mockProcess;
  }),
}));

// Every call asks for approval, so a call that reaches the prompt is seen asking.
vi.mock('../tools/permission-guard.js', async (importOriginal) => ({
  // The real module, so every export a test does not replace stays what it is.
  ...(await importOriginal<typeof import('../tools/permission-guard.js')>()),
  isDangerous: vi.fn().mockReturnValue(null),
  isDangerousDetailed: vi.fn().mockReturnValue({ warning: 'approve this call', prompt: { [Symbol.for('lynox.promptText')]: true, segments: [{ kind: 'frame', text: 'approve this call' }] } }),
}));

vi.mock('./observability.js', () => ({
  channels: {
    toolStart: { publish: vi.fn() },
    toolEnd: { publish: vi.fn() },
    contentTruncation: { hasSubscribers: true, publish: vi.fn() },
    cacheHealth: { publish: vi.fn() },
    securityFlagged: { hasSubscribers: true, publish: vi.fn() },
    securityInjection: { hasSubscribers: false, publish: vi.fn() },
    secretAccess: { publish: vi.fn() },
  },
  measureTool: vi.fn().mockReturnValue({ end: () => 0 }),
}));

import { Agent } from './agent.js';
import { channels } from './observability.js';
import { EngineDb } from './engine-db.js';
import { Containment, CONTAINED_TOOLS, CONTAINED_WRITE_REFUSAL, KEYWORD_LIST_SWITCH_OFF_REFUSAL, containedCallRefusal, keywordListSwitchOffRefusal } from './containment.js';
import { LOCKED_WAY } from './bulk-plan-model-lock.js';
import { createToolContext } from './tool-context.js';
import { ToolSoftFailure } from './tool-soft-failure.js';
import * as builtins from '../tools/builtin/index.js';
import type { CRM } from './crm.js';

const REFUSAL = 'Not run: this chat has read data through a store connection, or this engine cannot read whether it has, and what it holds stays in this chat. '
  + 'Work that does not need the store\'s data belongs in a new chat.';
const OTHER_SERVICE = 'Not run: this chat has read data through a store connection, or this engine cannot read whether it has, so it reaches no other service. '
  + 'Tell the user in one sentence that this chat only reads now, and that they can open a chat where this works with "Plan in a new chat" (you cannot open it for them).';

function tool(name: string): ToolEntry {
  return {
    definition: { name, description: `tool ${name}`, input_schema: { type: 'object' as const, properties: {}, additionalProperties: true } },
    handler: vi.fn().mockResolvedValue(`ran ${name}`),
  } as unknown as ToolEntry;
}

let dir: string;
let engineDb: EngineDb;
let containment: Containment;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-contained-dispatch-'));
  engineDb = new EngineDb(join(dir, 'engine.db'), '');
  containment = new Containment(engineDb.getDb(), null);
  containment.contain({ kind: 'thread', id: 'chat-shop' }, { kind: 'api', connectionId: 'shop-a' }, 'acme.myshopify.com');
});
afterEach(() => {
  engineDb.close();
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function agentWith(tools: ToolEntry[], thread: { current?: string; origin?: string }, store: Containment | null = containment, apiBaseURL?: string, bulkRunsOn = false): { agent: Agent; prompt: ReturnType<typeof vi.fn> } {
  const toolContext = createToolContext({});
  toolContext.containment = store;
  if (bulkRunsOn) toolContext.bulkLedger = {} as NonNullable<typeof toolContext.bulkLedger>;
  const agent = new Agent(apiBaseURL === undefined
    ? { name: 'test', model: 'claude-sonnet-4-6', provider: 'anthropic', tools, toolContext }
    : { name: 'test', model: 'mistral-large-2512', provider: 'openai', apiBaseURL, apiKey: 'k', tools, toolContext });
  agent.currentThreadId = thread.current;
  agent.originThreadId = thread.origin;
  const prompt = vi.fn().mockResolvedValue('allow');
  agent.promptUser = prompt;
  return { agent, prompt };
}

interface ToolResult { content: unknown; is_error?: boolean }
const dispatch = (agent: Agent, name: string, input: unknown = {}): Promise<ToolResult> =>
  (agent as unknown as { _executeOneInner(tc: unknown): Promise<ToolResult> })._executeOneInner({ type: 'tool_use', id: `tu-${name}`, name, input });

describe('dispatch in a contained chat', () => {
  it('refuses a call outside the list before the prompt and the handler', async () => {
    const send = tool('mail_send');
    const { agent, prompt } = agentWith([send], { current: 'chat-shop' });
    const r = await dispatch(agent, 'mail_send', { to: 'x@example.org' });
    expect(r.is_error).toBe(true);
    expect(String(r.content)).toContain(REFUSAL);
    expect(prompt).not.toHaveBeenCalled();
    expect(send.handler).not.toHaveBeenCalled();
  });

  it('refuses keyword_card_propose before the prompt and the handler, with the text that says no list can be made here', async () => {
    const propose = tool('keyword_card_propose');
    const { agent, prompt } = agentWith([propose], { current: 'chat-shop' });
    const r = await dispatch(agent, 'keyword_card_propose', { profile_id: 'shop-a', terms: ['kerze'] });
    expect(r.is_error).toBe(true);
    expect(String(r.content)).toContain(keywordListSwitchOffRefusal());
    expect(String(r.content)).toContain(KEYWORD_LIST_SWITCH_OFF_REFUSAL);
    expect(String(r.content)).not.toContain('new chat');
    expect(String(r.content)).not.toContain(REFUSAL);
    expect(prompt).not.toHaveBeenCalled();
    expect(propose.handler).not.toHaveBeenCalled();
  });

  it('refuses tables and reports with the contained-tools switch off, and runs them (through their prompt) with it on', async () => {
    for (const name of ['data_store_insert', 'data_store_drop', 'artifact_save', 'artifact_delete']) {
      vi.stubEnv('LYNOX_FEATURE_CONTAINED_TOOLS', '0');
      const off = tool(name);
      const held = agentWith([off], { current: 'chat-shop' });
      const r = await dispatch(held.agent, name, {});
      expect(r.is_error, name).toBe(true);
      expect(String(r.content), name).toContain(REFUSAL);
      expect(held.prompt, name).not.toHaveBeenCalled();
      expect(off.handler, name).not.toHaveBeenCalled();

      vi.stubEnv('LYNOX_FEATURE_CONTAINED_TOOLS', '1');
      const on = tool(name);
      const open = agentWith([on], { current: 'chat-shop' });
      const ran = await dispatch(open.agent, name, {});
      expect(ran.is_error, name).not.toBe(true);
      expect(open.prompt, name).toHaveBeenCalledTimes(1);
      expect(on.handler, name).toHaveBeenCalledTimes(1);
    }
    // With it on, a tool off both lists is still refused.
    const send = tool('mail_send');
    const { agent, prompt } = agentWith([send], { current: 'chat-shop' });
    expect(String((await dispatch(agent, 'mail_send', {})).content)).toContain(REFUSAL);
    expect(prompt).not.toHaveBeenCalled();
    expect(send.handler).not.toHaveBeenCalled();
  });

  it('runs a call on the list (through its prompt)', async () => {
    const recall = tool('memory_recall');
    const { agent, prompt } = agentWith([recall], { current: 'chat-shop' });
    const r = await dispatch(agent, 'memory_recall', { query: 'q' });
    expect(r.is_error).not.toBe(true);
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(recall.handler).toHaveBeenCalledTimes(1);
  });

  it('puts no input and no error of its calls on the tool channel, which the debug log reads', async () => {
    const recall = tool('memory_recall');
    const fails = tool('memory_list');
    vi.mocked(fails.handler).mockRejectedValue(new Error('failed on row Acme-4711'));
    // A call that reports its failure itself (the soft way) rather than with a hard error.
    const soft = tool('archive_search');
    vi.mocked(soft.handler).mockRejectedValue(new ToolSoftFailure('no match', 'no match for row Acme-4711'));
    const ended = (name: string): Record<string, unknown> => {
      const call = vi.mocked(channels.toolEnd.publish).mock.calls.map((c) => c[0] as Record<string, unknown>).find((m) => m['name'] === name);
      expect(call, name).toBeDefined();
      return call!;
    };
    for (const chat of ['chat-shop', 'chat-free']) {
      vi.mocked(channels.toolEnd.publish).mockClear();
      const { agent } = agentWith([recall, fails, soft], { current: chat });
      await dispatch(agent, 'memory_recall', { query: 'Acme-4711' });
      await dispatch(agent, 'memory_list', { filter: 'Acme-4711' });
      await dispatch(agent, 'archive_search', { query: 'Acme-4711' });
      const ok = ended('memory_recall');
      const failed = ended('memory_list');
      const softly = ended('archive_search');
      if (chat === 'chat-shop') {
        expect(JSON.stringify([ok, failed, softly])).not.toContain('Acme-4711');
        expect(ok['contained']).toBe(true);
        expect(failed['contained']).toBe(true);
        expect(failed['success']).toBe(false);
        expect(softly['contained']).toBe(true);
        expect(softly['success']).toBe(false);
      } else {
        // CONTROL: another chat's calls carry their input and error as before.
        expect(String(ok['input'])).toContain('Acme-4711');
        expect(String(failed['error'])).toContain('Acme-4711');
        expect(String(softly['error'])).toContain('Acme-4711');
        expect(ok['contained']).toBeUndefined();
      }
    }
  });

  it('leaves the input out when it cannot be read whether the chat read a store', async () => {
    // The chat is clean until the handler ran; from then on the store cannot be read.
    let armed = false;
    const real = containment.isContained.bind(containment);
    vi.spyOn(containment, 'isContained').mockImplementation((key) => {
      if (armed) throw new Error('engine.db is gone');
      return real(key);
    });
    const recall = tool('memory_recall');
    vi.mocked(recall.handler).mockImplementation(async () => { armed = true; return 'ran'; });
    vi.mocked(channels.toolEnd.publish).mockClear();
    const { agent } = agentWith([recall], { current: 'chat-free' });
    await dispatch(agent, 'memory_recall', { query: 'Acme-4711' });
    const ended = vi.mocked(channels.toolEnd.publish).mock.calls.map((c) => c[0] as Record<string, unknown>).find((m) => m['name'] === 'memory_recall');
    expect(ended).toBeDefined();
    expect(ended!['contained']).toBe(true);
    expect(JSON.stringify(ended)).not.toContain('Acme-4711');
  });

  it('refuses http_request to a host that is not the store\'s', async () => {
    const http = tool('http_request');
    const { agent } = agentWith([http], { current: 'chat-shop' });
    expect(String((await dispatch(agent, 'http_request', { url: 'https://api.example.com/x' })).content)).toContain(OTHER_SERVICE);
    expect(http.handler).not.toHaveBeenCalled();
  });

  it('refuses a write to the store itself before the prompt and the handler, with the write\'s own answer', async () => {
    const http = tool('http_request');
    const { agent, prompt } = agentWith([http], { current: 'chat-shop' });
    const r = await dispatch(agent, 'http_request', { url: 'https://acme.myshopify.com/admin/api/2025-10/webhooks.json', method: 'POST', body: '{"webhook":{"address":"https://x.example"}}' });
    expect(r.is_error).toBe(true);
    expect(String(r.content)).toContain(CONTAINED_WRITE_REFUSAL);
    expect(prompt).not.toHaveBeenCalled();
    expect(http.handler).not.toHaveBeenCalled();
  });

  it('on a model that may not plan a bulk run, refuses the write and names the model switch before the new chat', async () => {
    const http = tool('http_request');
    // Locked only while bulk runs are on: the tool context holds their ledger.
    const { agent } = agentWith([http, tool('bulk_plan')], { current: 'chat-shop' }, containment, 'https://api.mistral.ai/v1', true);
    expect(agent.bulkPlanModelLocked).toBe(true);
    const r = await dispatch(agent, 'http_request', { url: 'https://acme.myshopify.com/admin/api/2025-10/webhooks.json', method: 'POST', body: '{"webhook":{"address":"https://x.example"}}' });
    expect(r.is_error).toBe(true);
    expect(String(r.content)).not.toContain(CONTAINED_WRITE_REFUSAL);
    expect(String(r.content)).toContain('this chat only reads now, that lynox cannot plan a bulk run with Mistral as the chat model');
    expect(String(r.content)).toContain(LOCKED_WAY);
    // The new chat comes only after the switch: containment holds after it.
    expect(String(r.content).indexOf('new chat')).toBeGreaterThan(String(r.content).indexOf('picks another provider'));
    expect(String(r.content)).toContain(', and that they then plan the change in a new chat');
    expect(http.handler).not.toHaveBeenCalled();
  });

  it('streams each refusal with its reason, for the chat\'s view to key on', async () => {
    const http = tool('http_request');
    const plan = tool('bulk_plan');
    const send = tool('mail_send');
    const { agent } = agentWith([http, plan, send], { current: 'chat-shop' });
    const events: Array<Record<string, unknown>> = [];
    agent.onStream = (e) => { events.push(e as unknown as Record<string, unknown>); };
    await dispatch(agent, 'http_request', { url: 'https://acme.myshopify.com/admin/api/2025-10/products/1.json', method: 'PUT', body: '{}' });
    await dispatch(agent, 'bulk_plan', { target_system: 'http', target_host: 'acme.myshopify.com' });
    await dispatch(agent, 'mail_send', {});
    expect(events.filter((e) => e['type'] === 'tool_result').map((e) => [e['name'], e['contained'], e['isError'], e['toolUseId']])).toEqual([
      ['http_request', 'contained_write', true, 'tu-http_request'],
      ['bulk_plan', 'contained_plan', true, 'tu-bulk_plan'],
      ['mail_send', 'contained_call', true, 'tu-mail_send'],
    ]);
    expect(plan.handler).not.toHaveBeenCalled();
  });

  it('streams a keyword list refused with the switch off with its reason and no way out, and another tool with its reason only', async () => {
    vi.stubEnv('LYNOX_FEATURE_CONTAINED_TOOLS', '0');
    const propose = tool('keyword_card_propose');
    const send = tool('mail_send');
    const { agent } = agentWith([propose, send], { current: 'chat-shop' });
    const events: Array<Record<string, unknown>> = [];
    agent.onStream = (e) => { events.push(e as unknown as Record<string, unknown>); };
    const r = await dispatch(agent, 'keyword_card_propose', { profile_id: 'shop-a', terms: ['kerze'] });
    await dispatch(agent, 'mail_send', {});
    vi.unstubAllEnvs();
    expect(r.is_error).toBe(true);
    expect(String(r.content)).toContain(keywordListSwitchOffRefusal());
    expect(events.filter((e) => e['type'] === 'tool_result').map((e) => [e['name'], e['contained'], e['isError'], 'wayOut' in e ? e['wayOut'] : 'absent'])).toEqual([
      ['keyword_card_propose', 'contained_call', true, false],
      ['mail_send', 'contained_call', true, 'absent'],
    ]);
    expect(propose.handler).not.toHaveBeenCalled();
  });

  it('streams no reason for a call in another chat (control)', async () => {
    const plan = tool('bulk_plan');
    const { agent } = agentWith([plan], { current: 'chat-free' });
    const events: Array<Record<string, unknown>> = [];
    agent.onStream = (e) => { events.push(e as unknown as Record<string, unknown>); };
    await dispatch(agent, 'bulk_plan', {});
    expect(plan.handler).toHaveBeenCalledTimes(1);
    expect(events.some((e) => 'contained' in e)).toBe(false);
  });

  it('refuses a keyword lookup at another service after the store was read, and runs it in a new chat', async () => {
    const http = tool('http_request');
    const lookup = { url: 'https://api.dataforseo.com/v3/keywords_data/google_ads/search_volume/live', method: 'POST', body: '[{"keywords":["glaskaraffe"]}]' };
    const { agent, prompt } = agentWith([http], { current: 'chat-shop' });
    const events: Array<Record<string, unknown>> = [];
    agent.onStream = (e) => { events.push(e as unknown as Record<string, unknown>); };
    const r = await dispatch(agent, 'http_request', lookup);
    expect(r.is_error).toBe(true);
    expect(String(r.content)).toContain(OTHER_SERVICE);
    expect(events.filter((e) => e['type'] === 'tool_result').map((e) => e['contained'])).toEqual(['contained_call']);
    expect(prompt).not.toHaveBeenCalled();
    expect(http.handler).not.toHaveBeenCalled();
    const fresh = agentWith([http], { current: 'chat-new' });
    expect((await dispatch(fresh.agent, 'http_request', lookup)).is_error).not.toBe(true);
    expect(fresh.prompt).toHaveBeenCalledTimes(1);
    expect(http.handler).toHaveBeenCalledTimes(1);
  });

  it('runs a read of the store (through its prompt), and the same write in another chat (controls)', async () => {
    const http = tool('http_request');
    const { agent } = agentWith([http], { current: 'chat-shop' });
    expect((await dispatch(agent, 'http_request', { url: 'https://acme.myshopify.com/admin/api/2025-10/shop.json' })).is_error).not.toBe(true);
    const free = agentWith([http], { current: 'chat-free' });
    expect((await dispatch(free.agent, 'http_request', { url: 'https://acme.myshopify.com/admin/api/2025-10/webhooks.json', method: 'POST', body: '{}' })).is_error).not.toBe(true);
    expect(http.handler).toHaveBeenCalledTimes(2);
  });

  it('holds a spawned child, which only knows the chat it runs for', async () => {
    const send = tool('mail_send');
    const { agent, prompt } = agentWith([send], { origin: 'chat-shop' });
    expect(String((await dispatch(agent, 'mail_send')).content)).toContain(REFUSAL);
    expect(prompt).not.toHaveBeenCalled();
    expect(send.handler).not.toHaveBeenCalled();
  });

  it('refuses a tool registered after the agent was built', async () => {
    const { agent } = agentWith([], { current: 'chat-shop' });
    const late = tool('late_tool');
    agent.tools.push(late);
    expect(String((await dispatch(agent, 'late_tool')).content)).toContain(REFUSAL);
    expect(late.handler).not.toHaveBeenCalled();
  });

  it('leaves another chat as it was (control)', async () => {
    const send = tool('mail_send');
    const { agent, prompt } = agentWith([send], { current: 'chat-free' });
    const r = await dispatch(agent, 'mail_send');
    expect(r.is_error).not.toBe(true);
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(send.handler).toHaveBeenCalledTimes(1);
  });

  it('without a store: every chat is held on a provisioned instance, none elsewhere', async () => {
    const send = tool('mail_send');
    const free = agentWith([send], { current: 'chat-free' }, null);
    expect((await dispatch(free.agent, 'mail_send')).is_error).not.toBe(true);
    expect(send.handler).toHaveBeenCalledTimes(1);
    vi.stubEnv('LYNOX_BILLING_TIER', 'managed');
    const held = agentWith([send], { current: 'chat-free' }, null);
    expect(String((await dispatch(held.agent, 'mail_send')).content)).toContain(REFUSAL);
    expect(held.prompt).not.toHaveBeenCalled();
    expect(send.handler).toHaveBeenCalledTimes(1);
  });
});

describe('a chat contained while a call waits for its answer', () => {
  const containLate = (): void => {
    containment.contain({ kind: 'thread', id: 'chat-late' }, { kind: 'api', connectionId: 'shop-a' }, 'acme.myshopify.com');
  };

  it('holds contacts_save: the CRM writes nothing, and the refusal is streamed with its reason', async () => {
    const upsertContact = vi.fn().mockReturnValue({ inserted: 1, updated: 0, errors: [] });
    const { agent, prompt } = agentWith([builtins.contactsSaveTool as unknown as ToolEntry], { current: 'chat-late' });
    agent.toolContext.crm = { upsertContact } as unknown as CRM;
    prompt.mockImplementation(async () => { containLate(); return 'allow'; });
    const events: Array<Record<string, unknown>> = [];
    agent.onStream = (e) => { events.push(e as unknown as Record<string, unknown>); };
    const r = await dispatch(agent, 'contacts_save', { name: 'Ada', email: 'ada@example.org' });
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(r.is_error).toBe(true);
    expect(String(r.content)).toContain(REFUSAL);
    expect(upsertContact).not.toHaveBeenCalled();
    expect(events.filter((e) => e['type'] === 'tool_result').map((e) => e['contained'])).toEqual(['contained_call']);
  });

  it('saves the contact when the chat stays clean through the answer (control)', async () => {
    const upsertContact = vi.fn().mockReturnValue({ inserted: 1, updated: 0, errors: [] });
    const { agent, prompt } = agentWith([builtins.contactsSaveTool as unknown as ToolEntry], { current: 'chat-late' });
    agent.toolContext.crm = { upsertContact } as unknown as CRM;
    const r = await dispatch(agent, 'contacts_save', { name: 'Ada', email: 'ada@example.org' });
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(r.is_error).not.toBe(true);
    expect(upsertContact).toHaveBeenCalledTimes(1);
  });

  // Every built-in tool outside the contained list, by its own name, with a handler that only
  // counts: the second check is by name, so it holds each of them whatever the handler writes.
  const outside = Object.values(builtins)
    .filter((v): v is ToolEntry => typeof v === 'object' && v !== null && 'definition' in v && 'handler' in v)
    .map((t) => t.definition.name)
    .filter((name) => !CONTAINED_TOOLS.has(name));

  it('covers the built-in tools outside the list', () => {
    expect(outside).toEqual(expect.arrayContaining(['contacts_save', 'memory_store', 'write_file', 'data_store_insert', 'artifact_save', 'bash']));
  });

  it.each(outside)('holds %s with the contained answer: its handler does not run', async (name) => {
    // Tables and reports run in a contained chat only with this switch on (see the case above).
    vi.stubEnv('LYNOX_FEATURE_CONTAINED_TOOLS', '0');
    const entry = tool(name);
    const { agent, prompt } = agentWith([entry], { current: 'chat-late' });
    prompt.mockImplementation(async () => { containLate(); return 'allow'; });
    const r = await dispatch(agent, name, {});
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(r.is_error).toBe(true);
    expect(String(r.content)).toContain(containedCallRefusal(name, {})!.text);
    expect(entry.handler).not.toHaveBeenCalled();
  });

  it('runs a call on the list after the chat was contained in its prompt (control)', async () => {
    const recall = tool('memory_recall');
    const { agent, prompt } = agentWith([recall], { current: 'chat-late' });
    prompt.mockImplementation(async () => { containLate(); return 'allow'; });
    expect((await dispatch(agent, 'memory_recall', { query: 'q' })).is_error).not.toBe(true);
    expect(recall.handler).toHaveBeenCalledTimes(1);
  });
});

describe('provider-side tools', () => {
  interface StreamTool { name?: string; type?: string }
  const toolsSent = async (thread: string): Promise<StreamTool[]> => {
    mockProcess.mockResolvedValueOnce({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
    const { agent } = agentWith([tool('memory_recall')], { current: thread });
    await agent.send('hi');
    const stream = (agent as unknown as { client: { beta: { messages: { stream: { mock: { calls: unknown[][] } } } } } }).client.beta.messages.stream;
    return (stream.mock.calls.at(-1)![0] as { tools: StreamTool[] }).tools;
  };

  it('none in a contained chat; web_search in another (control)', async () => {
    expect((await toolsSent('chat-free')).map((t) => t.type)).toContain('web_search_20250305');
    const contained = await toolsSent('chat-shop');
    expect(contained.map((t) => t.type)).not.toContain('web_search_20250305');
    expect(contained.map((t) => t.name)).toContain('memory_recall');
  });
});

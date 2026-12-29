/**
 * A chat that has read a store is told so before it offers a change: the time line of each turn
 * names it (`bulk-plan-model-lock.ts › containedMarkerClause`), the call that contains the chat gets a note after
 * its result in the same turn (`containment.ts › containedNowNote`), and the Shopify prompt's step
 * says what to do then (`planWayFor('contained-turn')`): no offer to plan, the way through
 * "Plan in a new chat", whose new chat starts with the user's latest messages in its input, and
 * nothing the model writes for it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ToolEntry } from '../types/index.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic {
    beta = { messages: { stream: vi.fn() } };
  }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});

vi.mock('./stream.js', () => ({
  StreamProcessor: vi.fn().mockImplementation(function (this: { process: unknown }) {
    this.process = vi.fn();
  }),
}));

import { Agent } from './agent.js';
import { EngineDb } from './engine-db.js';
import { Containment, containedNowNote, CONTAINED_WRITE_REFUSAL } from './containment.js';
import { createToolContext } from './tool-context.js';
import { noteHeldByContainment, noteOwnContainment } from './call-connection.js';
import { setDataDir } from './config.js';
import { planWayFor } from './bulk-plan-model-lock.js';
import { containedMarkerClause, shopifyPresetSuffix, withCurrentTimePrefix } from './prompts.js';

const FLAG = 'LYNOX_FEATURE_CONTAINED_TOOLS';
const CHAT = 'chat-reads';
const STORE_HOST = 'acme.myshopify.com';
const SHOP_A = { kind: 'api', connectionId: 'shop-a' } as const;

let dir: string;
let engineDb: EngineDb;
let containment: Containment;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-contained-turn-'));
  setDataDir(dir);
  engineDb = new EngineDb(join(dir, 'engine.db'), '');
  containment = new Containment(engineDb.getDb(), null);
});
afterEach(() => {
  engineDb.close();
  setDataDir(null);
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('the time line of a turn', () => {
  it('names a chat that has read a store, and says nothing of it otherwise', () => {
    const plain = withCurrentTimePrefix('Hallo', 'Europe/Zurich', 'de') as string;
    const contained = withCurrentTimePrefix('Hallo', 'Europe/Zurich', 'de', true) as string;
    expect(plain).toMatch(/^\[Now: [^\]\n]*; message written in German\]\n\nHallo$/);
    expect(contained).toMatch(/^\[Now: [^\]\n]*; message written in German; this chat only reads the store\]\n\nHallo$/);
    // The same without a time zone, and in a multimodal message.
    expect(withCurrentTimePrefix('Hi', undefined, null, true)).toMatch(/^\[Now: [^\]\n]*Z; this chat only reads the store\]\n\nHi$/);
    const parts = withCurrentTimePrefix([{ type: 'text', text: 'Hi' }], undefined, null, true) as Array<{ text: string }>;
    expect(parts[0]!.text).toMatch(/; this chat only reads the store\]$/);
  });

  it('with tables and reports open to such a chat, says what it does not do', () => {
    vi.stubEnv(FLAG, '1');
    expect(containedMarkerClause()).toBe('this chat changes nothing in the store');
    expect(withCurrentTimePrefix('Hallo', undefined, 'de', true)).toMatch(/; message written in German; this chat changes nothing in the store\]\n\nHallo$/);
  });
});

describe('the Shopify prompt\'s step for a chat that has read the store', () => {
  for (const flag of ['0', '1']) {
    it(`quotes the time line word for word and names the way (contained-tools ${flag})`, () => {
      vi.stubEnv(FLAG, flag);
      const prompt = shopifyPresetSuffix(true, false, true);
      const step = planWayFor('contained-turn', false);
      expect(prompt).toContain(step);
      expect(step).toContain(`says "${containedMarkerClause()}"`);
      expect(step).toContain('do not offer to plan a bulk run and do not ask whether to plan one');
      expect(step).toContain('do not promise that the new chat will plan one');
      expect(step).toContain('"Plan in a new chat" opens a new chat whose input field usually already holds the user\'s latest messages from here, and where they write the change themselves when it does not; the user opens it themselves (you cannot open it for them)');
    });
  }

  it('says what goes along and what does not, names no read content, and names the bulk run in German', () => {
    const step = planWayFor('contained-turn', false);
    expect(step).toContain('Do not say that your own replies or suggestions go along: they do not.');
    expect(step).toContain('Write nothing for the user to copy or take over into the new chat, also when they ask what to write there, and do not say what the new chat will do (that it plans, or that a bulk run comes): that depends on what the user writes there.');
    expect(step).toContain('Only when the user\'s messages do not say which products the change is for, tell the user to add that there; name no product titles and no texts you wrote.');
    expect(step).toContain('(in German „In neuem Chat planen“)');
    expect(step).toContain('In German, call a bulk run "Massenlauf" if you need the word.');
    // Nothing the model writes is handed to the new chat to copy.
    expect(step).not.toMatch(/code block|to copy into that chat/i);
  });

  it('with tables and reports open to such a chat, says what it does not do', () => {
    vi.stubEnv(FLAG, '1');
    expect(planWayFor('contained-turn', false)).toContain('say in one or two sentences that this chat changes nothing in the store, and that "Plan in a new chat"');
  });

  it('is not in the prompt where no bulk run can be planned here', () => {
    const step = planWayFor('contained-turn', false);
    expect(shopifyPresetSuffix(true, false, false)).not.toContain(step);
    // The model may not plan one: the lock sentence answers, and this step names no planning way.
    expect(planWayFor('contained-turn', true)).toBe('');
    expect(shopifyPresetSuffix(true, true, true)).not.toContain(step);
  });
});

describe('the call that contains its own chat', () => {
  type Mode = 'contains' | 'nothing' | 'contained-not-own' | 'contains-and-held' | 'noted-not-held';
  /** A tool that, like a store read, records the chat as contained and notes the containment as its own;
   *  or contains it without noting it (another path did), or is held by containment as well. */
  const reader = (mode: Mode, answer = '{"products":[]}'): ToolEntry => ({
    definition: { name: 'store_read', description: 'x', input_schema: { type: 'object' as const, properties: {} } },
    handler: async () => {
      if (mode !== 'nothing' && mode !== 'noted-not-held') containment.contain({ kind: 'thread', id: CHAT }, SHOP_A, STORE_HOST);
      if (mode === 'contains' || mode === 'contains-and-held' || mode === 'noted-not-held') noteOwnContainment(SHOP_A);
      if (mode === 'contains-and-held') noteHeldByContainment({ reason: 'contained_write', text: CONTAINED_WRITE_REFUSAL });
      return answer;
    },
  });
  const agentWith = (entry: ToolEntry, maxChars?: number): Agent => {
    const ctx = createToolContext(maxChars === undefined ? {} : { max_tool_result_chars: maxChars });
    ctx.containment = containment;
    const agent = new Agent({ name: 'test', model: 'claude-sonnet-4-6', provider: 'anthropic', tools: [entry], toolContext: ctx });
    agent.currentThreadId = CHAT;
    return agent;
  };
  const dispatch = async (agent: Agent): Promise<string> => {
    const r = await (agent as unknown as { _executeOneInner(tc: unknown): Promise<{ content: unknown }> })
      ._executeOneInner({ type: 'tool_use', id: 'tu-read', name: 'store_read', input: {} });
    return String(r.content);
  };

  it('gets the note after its result, in the same turn, quoting the time line', async () => {
    const result = await dispatch(agentWith(reader('contains')));
    expect(result).toContain('{"products":[]}');
    expect(result.endsWith(`\n\n${containedNowNote()}`)).toBe(true);
    expect(containedNowNote()).toContain('From now on the time line of each message says "this chat only reads the store", and this chat plans no bulk run.');
  });

  it('keeps the note when a large result is cut to the limit', async () => {
    const result = await dispatch(agentWith(reader('contains', 'x'.repeat(5_000)), 1_000));
    expect(result).toContain('[truncated');
    expect(result.endsWith(`\n\n${containedNowNote()}`)).toBe(true);
  });

  it('gets none in a chat that was contained before it', async () => {
    containment.contain({ kind: 'thread', id: CHAT }, SHOP_A, STORE_HOST);
    expect(await dispatch(agentWith(reader('contains')))).not.toContain(containedNowNote());
  });

  it('gets none when it contains nothing', async () => {
    expect(await dispatch(agentWith(reader('nothing')))).not.toContain(containedNowNote());
  });

  it('gets none when the chat became contained during it, but not by it', async () => {
    expect(await dispatch(agentWith(reader('contained-not-own')))).not.toContain(containedNowNote());
  });

  it('gets none when it noted a containment that the record does not hold', async () => {
    expect(await dispatch(agentWith(reader('noted-not-held')))).not.toContain(containedNowNote());
  });

  it('gets none when it is held by containment: its refusal says it', async () => {
    const result = await dispatch(agentWith(reader('contains-and-held')));
    expect(result).toContain(CONTAINED_WRITE_REFUSAL);
    expect(result).not.toContain(containedNowNote());
  });

  it('with tables and reports open to such a chat, the note quotes that time line', () => {
    vi.stubEnv(FLAG, '1');
    expect(containedNowNote()).toContain('says "this chat changes nothing in the store"');
  });
});

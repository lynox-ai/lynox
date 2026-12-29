/**
 * A chat that has read a store is told so before it offers a change: the time line of each turn
 * names it (`prompts.ts › containedMarkerClause`), the call that contains the chat gets a note after
 * its result in the same turn (`containment.ts › containedNowNote`), and the Shopify prompt's step
 * says what to do then (`planWayFor('contained-turn')`): no offer to plan, the way through
 * "Plan in a new chat", and a copy block with only the user's words and a rule for the products.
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
import { Containment, containedNowNote } from './containment.js';
import { createToolContext } from './tool-context.js';
import { noteOwnContainment } from './call-connection.js';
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
      expect(step).toContain('which they open themselves with "Plan in a new chat" (you cannot open it for them)');
    });
  }

  it('lets the copy block carry only the user\'s words and a rule for the products, and names the bulk run in German', () => {
    const step = planWayFor('contained-turn', false);
    expect(step).toContain('one code block to copy into that chat: the change in the user\'s own words from their own messages, and which products it is for as a rule');
    expect(step).toContain('Put no product titles, no texts you wrote, and no IDs, prices or stock into that block; the new chat reads the products itself.');
    expect(step).toContain('In German, call a bulk run "Massenlauf".');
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
  /** A tool that, like a store read, records the chat as contained and notes the containment as its own. */
  const reader = (contains: boolean): ToolEntry => ({
    definition: { name: 'store_read', description: 'x', input_schema: { type: 'object' as const, properties: {} } },
    handler: async () => {
      if (contains) {
        containment.contain({ kind: 'thread', id: CHAT }, SHOP_A, STORE_HOST);
        noteOwnContainment(SHOP_A);
      }
      return '{"products":[]}';
    },
  });
  const agentWith = (entry: ToolEntry): Agent => {
    const ctx = createToolContext({});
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

  it('gets the note after its result, in the same turn', async () => {
    const result = await dispatch(agentWith(reader(true)));
    expect(result).toContain('{"products":[]}');
    expect(result.endsWith(`\n\n${containedNowNote()}`)).toBe(true);
    expect(containedNowNote()).toContain('from now on it only reads the store and plans no bulk run');
  });

  it('gets none in a chat that was contained before it', async () => {
    containment.contain({ kind: 'thread', id: CHAT }, SHOP_A, STORE_HOST);
    expect(await dispatch(agentWith(reader(true)))).not.toContain(containedNowNote());
  });

  it('gets none when it contains nothing', async () => {
    expect(await dispatch(agentWith(reader(false)))).not.toContain(containedNowNote());
  });

  it('with tables and reports open to such a chat, the note says what it does not do', () => {
    vi.stubEnv(FLAG, '1');
    expect(containedNowNote()).toContain('from now on it changes nothing in the store and plans no bulk run');
  });
});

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
      expect(step).toContain('do not offer or ask to plan a bulk run');
      expect(step).toContain('that "Plan in a new chat" opens it, whose input field usually already holds their latest messages from here (they open it themselves; you cannot)');
    });
  }

  it('drafts no value the store keeps, also when the request does not say where the texts go', () => {
    const step = planWayFor('contained-turn', false);
    expect(step).toContain('When the user wants new values for fields the store keeps (product titles, descriptions, SEO fields, prices, tags), or you would suggest one, or asks for such texts without saying they are for somewhere else (for example "write me SEO titles"), do not draft them here, not even as suggestions or examples');
    expect(step).toContain('Before anything else, say in two or three sentences');
    expect(step).toContain('and that they add there what the values should do; name no product titles and no texts you wrote.');
  });

  it('hands nothing over and promises nothing of the new chat', () => {
    const step = planWayFor('contained-turn', false);
    expect(step).toContain('Do not tell them to copy, enter or take over anything, do not say that your replies go along, and of what the new chat will do say only this one sentence, word for word, as a plain sentence of yours, not in quotation marks: in German „Bevor lynox dort etwas im Shop ändert, fragt lynox dich.“, in English "Before lynox changes anything in the store there, lynox asks you.". Say nothing else it will do (no preview, no bulk run, no plan promised).');
    expect(step).not.toMatch(/code block|to copy into that chat/i);
  });

  it('still writes texts to read or for elsewhere, and names the button and the bulk run in German', () => {
    const step = planWayFor('contained-turn', false);
    expect(step).toContain('Texts only to read or for use elsewhere (a mail, a summary, an analysis) you still write here as usual.');
    expect(step).toContain('Name the button exactly as it reads, letter for letter: in German „In neuem Chat planen“, in English "Plan in a new chat".');
    expect(step).toContain('In German, call a bulk run "Massenlauf" if you need the word.');
  });

  it('with tables and reports open to such a chat, says what it does not do', () => {
    vi.stubEnv(FLAG, '1');
    expect(planWayFor('contained-turn', false)).toContain('say in two or three sentences that this chat changes nothing in the store, so the values');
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

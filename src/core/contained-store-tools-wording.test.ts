/**
 * What the model is told in a chat that read a store, with tables, reports and keyword lists open to
 * it (the contained-tools switch) and without. On, the refusals no longer tell the user that such a
 * chat "only reads now", but that it changes nothing in the store or reaches no other service except
 * DataForSEO for a search term list the owner approved (U-791), and the system prompt adds that it
 * keeps what it finds in tables and reports (U-740); the prompt's opening sentence about the store
 * stays. Off, every text is the one it was before the switch existed.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { LOCKED_WAY, PLAN_WAY_SOURCES, planWayFor } from './bulk-plan-model-lock.js';
import {
  CONTAINED_OTHER_SERVICE_REFUSAL, CONTAINED_OTHER_SERVICE_REFUSAL_STORE_TOOLS, CONTAINED_PLAN_REFUSAL, CONTAINED_WRITE_REFUSAL, containedCallRefusal,
} from './containment.js';
import { SHOPIFY_PRESET_PROMPT_SUFFIX, shopifyPresetSuffix } from './prompts.js';

const FLAG = 'LYNOX_FEATURE_CONTAINED_TOOLS';
const WRITE = { url: 'https://acme.myshopify.com/admin/api/2025-10/products/1.json', method: 'PUT', body: '{}' };
const OTHER = { url: 'https://api.dataforseo.com/v3/keywords' };
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
/** CONTAINED_OTHER_SERVICE_REFUSAL as it stood on the base this branch started from. */
const OTHER_SERVICE_SHA = 'f871cc225a35559f3be7b2e194e13a4a25bd237435e6711d7996e0de7cf47d18';

const WRITE_HEAD = 'Not sent: this chat has read data through a store connection, or this engine cannot read whether it has, so it only reads the store and changes nothing there. ';
const PLAN_HEAD = 'Not planned: this chat has read data through a store connection, or this engine cannot read whether it has, so it plans no bulk run. ';

beforeEach(() => { vi.stubEnv(FLAG, ''); });
afterEach(() => { vi.unstubAllEnvs(); });

describe('with the contained-tools switch on', () => {
  beforeEach(() => { vi.stubEnv(FLAG, '1'); });

  it('a refused store write says the chat changes nothing in the store now', () => {
    expect(containedCallRefusal('http_request', WRITE)!.text).toBe(WRITE_HEAD
      + 'Tell the user in one sentence that this chat changes nothing in the store now, and that they plan the change in a new chat, which they open themselves with "Plan in a new chat" (you cannot open it for them). Of what the new chat will do, add at most this one sentence, word for word, as a plain sentence of yours, not in quotation marks: in German „Bevor lynox dort etwas im Shop ändert, fragt lynox dich.“, in English "Before lynox changes anything in the store there, lynox asks you.".');
    expect(containedCallRefusal('http_request', WRITE, true)!.text).toBe(WRITE_HEAD
      + `Tell the user in one sentence that this chat changes nothing in the store now, that ${LOCKED_WAY}, and that they then plan the change in a new chat, which they open themselves with "Plan in a new chat" (you cannot open it for them).`);
  });

  it('a refused plan says the chat changes nothing in the store now', () => {
    expect(containedCallRefusal('bulk_plan', {})!.text).toBe(PLAN_HEAD
      + 'Tell the user in one sentence that this chat changes nothing in the store now, and that they plan the run in a new chat, which they open themselves with "Plan in a new chat" (you cannot open it for them). Of what the new chat will do, add at most this one sentence, word for word, as a plain sentence of yours, not in quotation marks: in German „Bevor lynox dort etwas im Shop ändert, fragt lynox dich.“, in English "Before lynox changes anything in the store there, lynox asks you.".');
    expect(containedCallRefusal('bulk_plan', {}, true)!.text).toBe(PLAN_HEAD
      + `Tell the user in one sentence that this chat changes nothing in the store now, that ${LOCKED_WAY}, and that they then plan the run in a new chat, which they open themselves with "Plan in a new chat" (you cannot open it for them).`);
  });

  it('a refused request to another service says the chat reaches no other service but DataForSEO, for a list the owner approved', () => {
    expect(containedCallRefusal('http_request', OTHER)).toEqual({ reason: 'contained_call', text: CONTAINED_OTHER_SERVICE_REFUSAL_STORE_TOOLS });
    expect(CONTAINED_OTHER_SERVICE_REFUSAL_STORE_TOOLS).toBe('Not run: this chat has read data through a store connection, or this engine cannot read whether it has, so it reaches no other service except DataForSEO for an approved search term list. '
      + 'Tell the user in one sentence that this chat now reaches no other service except DataForSEO, and that only for a search term list the owner of this instance approved on the card in this chat, and that they can open a chat where this works with "Plan in a new chat" (you cannot open it for them).');
  });

  it('the system prompt says what the chat keeps, and the sentence before the first read says what it does not do', () => {
    const prompt = shopifyPresetSuffix(true, false, true, true);
    expect(prompt).toContain('A chat that has read a store only reads from then on: it changes nothing in the store and plans no bulk run. '
      + 'It can keep what it finds in tables and reports. These are deleted when the store connection is removed. Tell the user so once, when you first save one in this chat.'
      + ' A change is planned as a bulk run');
    expect(prompt).toContain('say "For this I read your store first. After that this chat changes nothing in the store. You then plan the change in a new chat with one click."');
    // The clause the planning steps keep for bulk runs off says the same, without the new chat.
    expect(prompt).toContain('When bulk runs are off on this instance, say instead, before your first read of the store: "For this I read your store first. After that this chat changes nothing in the store."');
    // With bulk runs off the step asks before the first read, in the same wording.
    const off = shopifyPresetSuffix(true, false, false, true);
    expect(off).toContain('"For this I read your store first. After that this chat changes nothing in the store. Shall I read it now?"');
    expect(off).not.toContain('can only read');
    expect(prompt).not.toContain('After that this chat can only read');
    expect(prompt).not.toContain('only reads now');
    // Locked, the planning steps are not there, the sentence about tables and reports is.
    expect(shopifyPresetSuffix(true, true, true, true)).toContain('It can keep what it finds in tables and reports.');
    expect(shopifyPresetSuffix(false)).toBe('');
  });

  it('says nothing about keeping tables and reports where the instance cannot keep store data, and the rest stays as with it', () => {
    for (const [locked, bulk] of [[false, true], [true, true], [false, false]] as const) {
      const kept = shopifyPresetSuffix(true, locked, bulk, true);
      const notKept = shopifyPresetSuffix(true, locked, bulk, false);
      expect(notKept).not.toContain('tables and reports');
      expect(notKept).toBe(kept.replace(' It can keep what it finds in tables and reports. These are deleted when the store connection is removed. Tell the user so once, when you first save one in this chat.', ''));
      // Left out, the instance counts as one that cannot keep it.
      expect(shopifyPresetSuffix(true, locked, bulk)).toBe(notKept);
    }
  });

  it('differs from the text with the switch off only where U-740 changed it', () => {
    const changed: string[] = [];
    for (const source of PLAN_WAY_SOURCES) for (const locked of [false, true]) {
      const on = planWayFor(source, locked);
      vi.stubEnv(FLAG, '0');
      const off = planWayFor(source, locked);
      vi.stubEnv(FLAG, '1');
      if (on !== off) changed.push(`${source}${locked ? ' locked' : ''}`);
    }
    expect(changed).toEqual(['shopify-plan-steps', 'contained-turn', 'write-refusal', 'write-refusal locked', 'plan-refusal', 'plan-refusal locked']);
  });
});

describe('with the contained-tools switch unset or off, every text is the one before it', () => {
  for (const value of ['', '0', 'false']) {
    it(`(${JSON.stringify(value)})`, () => {
      vi.stubEnv(FLAG, value);
      expect(containedCallRefusal('http_request', WRITE)!.text).toBe(CONTAINED_WRITE_REFUSAL);
      expect(containedCallRefusal('bulk_plan', {})!.text).toBe(CONTAINED_PLAN_REFUSAL);
      expect(containedCallRefusal('http_request', OTHER)!.text).toBe(CONTAINED_OTHER_SERVICE_REFUSAL);
      expect(shopifyPresetSuffix(true)).toBe(SHOPIFY_PRESET_PROMPT_SUFFIX);
      expect(shopifyPresetSuffix(true, false, true, true)).toBe(SHOPIFY_PRESET_PROMPT_SUFFIX);
      // Frozen as hashes of the texts on the base this branch started from.
      // The Shopify suffix's hash moves on purpose with the bullet for changing many products
      // (plan first, ask back and read only by exception, a notice of its own with bulk runs
      // off), and with the bullet for a chat that has read the store (its time line names that, and the
      // way on is the new chat's prefilled input); prompts.test.ts and contained-turn.test.ts say what the bullets read.
      // It moves again with that bullet's one sentence about the new chat, and the refusals move with it.
      expect(sha(SHOPIFY_PRESET_PROMPT_SUFFIX)).toBe('29849476c1f8b8cdc661fa84d24c61ea2cbd1eb29dac8c00d1d9057c03d34dc2');
      expect(sha(CONTAINED_WRITE_REFUSAL)).toBe('98eeef9f7f4cb1ff5f6a961b0d44c6a1e144381346274931c36e70a351dec879');
      expect(sha(CONTAINED_PLAN_REFUSAL)).toBe('35356b1e2eb0716c10ec9f63aebaed54cf2469e3a34d252da1127eff1aa6b3b8');
      expect(sha(CONTAINED_OTHER_SERVICE_REFUSAL)).toBe(OTHER_SERVICE_SHA);
      for (const locked of [false, true]) {
        expect(planWayFor('write-refusal', locked)).toContain('this chat only reads now');
        expect(planWayFor('plan-refusal', locked)).toContain('this chat only reads now');
      }
      expect(planWayFor('shopify-plan-steps', false)).toContain('After that this chat can only read; you then plan the change in a new chat with one click.');
      expect(shopifyPresetSuffix(true)).not.toContain('tables and reports');
      expect(shopifyPresetSuffix(true, true)).not.toContain('tables and reports');
      expect(shopifyPresetSuffix(true, true, true, true)).not.toContain('tables and reports');
    });
  }
});

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { ToolEntry } from '../types/index.js';

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic { beta = { messages: { stream: vi.fn() } }; }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});
const mockProcess = vi.fn();
vi.mock('./stream.js', () => ({
  StreamProcessor: vi.fn().mockImplementation(function (this: { process: typeof mockProcess }) {
    this.process = mockProcess;
  }),
}));

import { Agent } from './agent.js';
import { FixedTextError } from './error-egress.js';
import { createToolContext } from './tool-context.js';
import { FIREWORKS_API_BASE } from './tier-presets.js';
import type { TierProviderSnapshot } from './tier-resolver.js';
import {
  CONTAINED_TIER_FLOOR_NOTE, containedFloorFor, isMeasuredFloorModel, threadHasNote,
  type ContainedFloor, type ContainedFloorInput,
} from './contained-tier-floor.js';

const haiku: TierProviderSnapshot = { provider: 'anthropic', modelId: 'claude-haiku-4-5-20251001', betas: undefined };
const sonnet46: TierProviderSnapshot = { provider: 'anthropic', modelId: 'claude-sonnet-4-6', betas: undefined };
const fwFast: TierProviderSnapshot = { provider: 'openai', modelId: 'accounts/fireworks/models/deepseek-v4p1-flash-1017', betas: undefined, apiBaseURL: FIREWORKS_API_BASE, apiKey: 'pool' };
const fwGlm: TierProviderSnapshot = { provider: 'openai', modelId: 'accounts/fireworks/models/glm-5p3', betas: undefined, apiBaseURL: FIREWORKS_API_BASE, apiKey: 'pool' };

const base: ContainedFloorInput = {
  tier: 'fast', listApplies: true, maxTier: undefined, fast: haiku, balanced: sonnet46,
  language: 'de', balancedStrategyOffered: false, balancedBlocked: false,
};

const CAP_DE_OWNER = 'Arbeit im Shop braucht mindestens die Stufe Ausgewogen. Auf dieser Instanz ist nur Schnell freigegeben. Willst du das ändern, schreib an support@lynox.ai.';
const CAP_DE_PERSON = 'Arbeit im Shop braucht mindestens die Stufe Ausgewogen. Auf dieser Instanz ist nur Schnell freigegeben. Ändern kann das der Inhaber dieser Instanz.';
const CAP_EN_OWNER = 'Work in your shop needs at least the Balanced tier. This instance only allows Fast. To change that, write to support@lynox.ai.';
const CAP_EN_PERSON = 'Work in your shop needs at least the Balanced tier. This instance only allows Fast. The owner of this instance can change that.';
const NM_DE = 'Das Modell der Stufe Ausgewogen auf dieser Instanz ist für Arbeit im Shop noch nicht geprüft, darum ist sie hier nicht möglich.';
const NM_EN = 'The Balanced-tier model on this instance has not been checked for work in your shop yet, so that work is not possible here.';

describe('the floor of a contained chat', () => {
  it('has none off the fast tier, or without a connected store', () => {
    expect(containedFloorFor({ ...base, tier: 'balanced' })).toBeUndefined();
    expect(containedFloorFor({ ...base, tier: 'deep' })).toBeUndefined();
    expect(containedFloorFor({ ...base, listApplies: false })).toBeUndefined();
  });

  it('raises to the measured Balanced model, on Anthropic and on Fireworks', () => {
    expect(containedFloorFor(base)).toEqual({ kind: 'raise', model: 'claude-sonnet-4-6' });
    expect(containedFloorFor({ ...base, fast: fwFast, balanced: fwGlm })).toEqual({ kind: 'raise', model: 'accounts/fireworks/models/glm-5p3' });
  });

  it('stops with the cap sentence when the instance allows only Fast, before anything else', () => {
    expect(containedFloorFor({ ...base, maxTier: 'fast' })).toEqual({ kind: 'refuse', owner: CAP_DE_OWNER, person: CAP_DE_PERSON });
    expect(containedFloorFor({ ...base, maxTier: 'fast', language: 'en' })).toEqual({ kind: 'refuse', owner: CAP_EN_OWNER, person: CAP_EN_PERSON });
  });

  it('raises to no model off the list, however close its name', () => {
    for (const balanced of [
      { ...sonnet46, modelId: 'claude-sonnet-5' },
      { ...sonnet46, modelId: 'claude-sonnet-4-6-20260101' },
      { ...fwGlm, modelId: 'accounts/fireworks/models/minimax-m3' },
      { ...fwGlm, apiBaseURL: 'https://other.example/v1' },
      { ...sonnet46, provider: 'vertex' },
    ]) {
      expect(isMeasuredFloorModel(balanced)).toBe(false);
      expect(containedFloorFor({ ...base, balanced })).toEqual({
        kind: 'refuse',
        owner: `${NM_DE} Willst du das ändern, schreib an support@lynox.ai.`,
        person: `${NM_DE} Ändern kann das der Inhaber dieser Instanz.`,
      });
    }
  });

  it('raises to no model the instance blocks, measured or not, and points only to support', () => {
    expect(containedFloorFor({ ...base, balancedBlocked: true, balancedStrategyOffered: true })).toEqual({
      kind: 'refuse',
      owner: `${NM_DE} Willst du das ändern, schreib an support@lynox.ai.`,
      person: `${NM_DE} Ändern kann das der Inhaber dieser Instanz.`,
    });
  });

  it('raises only on the wire the agent already sends on', () => {
    // Another key or endpoint for the Balanced slot: the agent's client would not serve it.
    expect(containedFloorFor({ ...base, fast: fwFast, balanced: { ...fwGlm, apiKey: 'other' } })?.kind).toBe('refuse');
    expect(containedFloorFor({ ...base, fast: haiku, balanced: fwGlm })?.kind).toBe('refuse');
  });

  it('points the owner to the measured strategy by name when it can be picked', () => {
    const de = containedFloorFor({ ...base, balanced: { ...sonnet46, modelId: 'claude-sonnet-5' }, balancedStrategyOffered: true });
    expect(de).toEqual({
      kind: 'refuse',
      owner: `${NM_DE} Wähl unter Einstellungen → LLM-Provider → Modell-Strategie „Ausgewogen“, oder schreib an support@lynox.ai.`,
      person: `${NM_DE} Ändern kann das der Inhaber dieser Instanz.`,
    });
    const en = containedFloorFor({ ...base, language: 'en', balanced: { ...sonnet46, modelId: 'claude-sonnet-5' }, balancedStrategyOffered: true });
    expect(en).toEqual({
      kind: 'refuse',
      owner: `${NM_EN} Choose “Balanced” in Settings → LLM Provider → Model strategy, or write to support@lynox.ai.`,
      person: `${NM_EN} The owner of this instance can change that.`,
    });
  });

  it('finds its line in a thread by code', () => {
    const rows = (codes: string[]) => ({ getDisplayNoteRows: () => codes.map((c) => ({ content_json: JSON.stringify({ _lynox_note: { code: c } }) })) });
    expect(threadHasNote(rows(['context_compacted', CONTAINED_TIER_FLOOR_NOTE]), 't', CONTAINED_TIER_FLOOR_NOTE)).toBe(true);
    expect(threadHasNote(rows(['context_compacted']), 't', CONTAINED_TIER_FLOOR_NOTE)).toBe(false);
    expect(threadHasNote({ getDisplayNoteRows: () => [{ content_json: '{not json' }] }, 't', CONTAINED_TIER_FLOOR_NOTE)).toBe(false);
  });
});

describe('an agent on fast whose chat becomes contained in the middle of a turn', () => {
  beforeEach(() => { mockProcess.mockReset(); });

  const usage = { input_tokens: 1, output_tokens: 1 };
  const readCall = { content: [{ type: 'tool_use', id: 'r1', name: 'read_store', input: {} }], stop_reason: 'tool_use', usage };
  const endTurn = { content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage };

  function setup(floor: ContainedFloor | undefined, opts: { contained?: boolean } = {}) {
    const state = { contained: opts.contained === true };
    const toolContext = createToolContext({});
    toolContext.containment = { isContained: () => state.contained } as unknown as typeof toolContext.containment;
    const readStore: ToolEntry = {
      definition: { name: 'read_store', description: 'reads the store', input_schema: { type: 'object', properties: {} } },
      // The store read is what contains the chat (`containment.contain` in the store funnel).
      handler: async () => { state.contained = true; return 'products'; },
    } as unknown as ToolEntry;
    const raised = vi.fn();
    const agent = new Agent({
      name: 'chat', model: 'claude-haiku-4-5-20251001', provider: 'anthropic', noticeLanguage: 'de',
      tools: [readStore], toolContext, containedFloor: floor, onContainedFloorRaised: raised,
    } as ConstructorParameters<typeof Agent>[0]);
    agent.currentThreadId = 'chat-shop';
    const stream = (agent as unknown as { client: { beta: { messages: { stream: ReturnType<typeof vi.fn> } } } }).client.beta.messages.stream;
    const models = () => stream.mock.calls.map((c) => (c[0] as { model: string }).model);
    return { agent, models, raised, stream };
  }

  it('sends the request after the read to the floor model, and says so once before it', async () => {
    mockProcess.mockResolvedValueOnce(readCall).mockResolvedValueOnce(endTurn);
    const { agent, models, raised, stream } = setup({ kind: 'raise', model: 'claude-sonnet-4-6' });
    raised.mockImplementation(() => { expect(stream.mock.calls.length).toBe(1); });
    await agent.send('Nenn mir die schwächsten Beschreibungen');
    expect(models()).toEqual(['claude-haiku-4-5-20251001', 'claude-sonnet-4-6']);
    expect(agent.model).toBe('claude-sonnet-4-6');
    expect(agent.containedFloorRaised).toBe(true);
    expect(raised).toHaveBeenCalledTimes(1);
  });

  it('starts on the floor model when the chat is contained already', async () => {
    mockProcess.mockResolvedValueOnce(endTurn);
    const { agent, models } = setup({ kind: 'raise', model: 'claude-sonnet-4-6' }, { contained: true });
    await agent.send('weiter');
    expect(models()).toEqual(['claude-sonnet-4-6']);
  });

  it('sends nothing more after the read where there is no floor: the turn ends with the sentence', async () => {
    mockProcess.mockResolvedValueOnce(readCall).mockResolvedValueOnce(endTurn);
    const { agent, models } = setup({ kind: 'refuse', owner: CAP_DE_OWNER, person: CAP_DE_PERSON });
    const err = await agent.send('Nenn mir die schwächsten Beschreibungen').then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(FixedTextError);
    expect((err as FixedTextError).fixedText).toBe(CAP_DE_OWNER);
    expect(models()).toEqual(['claude-haiku-4-5-20251001']);
  });

  it("gives someone other than the owner the person's sentence", async () => {
    mockProcess.mockResolvedValueOnce(endTurn);
    const { agent, models } = setup({ kind: 'refuse', owner: CAP_DE_OWNER, person: CAP_DE_PERSON }, { contained: true });
    agent.principal = { kind: 'mandate', email: 'helper@example.test' };
    const err = await agent.send('weiter').then(() => null, (e: unknown) => e);
    expect((err as FixedTextError).fixedText).toBe(CAP_DE_PERSON);
    expect(models()).toEqual([]);
  });

  it('leaves the compaction summarizer on its model, even where the chat would stop', async () => {
    mockProcess.mockResolvedValueOnce(endTurn);
    const { agent, models } = setup({ kind: 'refuse', owner: CAP_DE_OWNER, person: CAP_DE_PERSON }, { contained: true });
    agent.isInternalRun = true;
    await agent.send('Fasse zusammen');
    expect(models()).toEqual(['claude-haiku-4-5-20251001']);
    expect(agent.containedFloorRaised).toBe(false);
  });

  it("keeps the run's own effort across the move, and sends its helper calls to the floor model", async () => {
    mockProcess.mockResolvedValueOnce(endTurn);
    const { agent } = setup({ kind: 'raise', model: 'claude-sonnet-4-6' }, { contained: true });
    agent.setEffort('low');
    await agent.send('weiter');
    expect(agent.getEffort()).toBe('low');
    const helper = (agent as unknown as { _helperModel(): { modelId: string } })._helperModel();
    expect(helper.modelId).toBe('claude-sonnet-4-6');
    mockProcess.mockResolvedValueOnce(endTurn);
    const plain = setup({ kind: 'raise', model: 'claude-sonnet-4-6' }, { contained: true });
    await plain.agent.send('weiter');
    expect(plain.agent.getEffort()).toBe('high');
  });

  it('hands its floor only to a child on the model it was built on, also after its own move', async () => {
    mockProcess.mockResolvedValueOnce(endTurn);
    const floor = { kind: 'raise', model: 'claude-sonnet-4-6' } as const;
    const { agent } = setup(floor, { contained: true });
    expect(agent.containedFloorForChild('claude-haiku-4-5-20251001')).toEqual(floor);
    expect(agent.containedFloorForChild('claude-sonnet-4-6')).toBeUndefined();
    await agent.send('weiter');
    expect(agent.containedFloorRaised).toBe(true);
    expect(agent.containedFloorForChild('claude-haiku-4-5-20251001')).toEqual(floor);
  });

  it('changes nothing for a chat that is not contained, or an agent without a floor', async () => {
    mockProcess.mockResolvedValueOnce(endTurn);
    const a = setup({ kind: 'refuse', owner: CAP_DE_OWNER, person: CAP_DE_PERSON });
    await a.agent.send('hallo');
    expect(a.models()).toEqual(['claude-haiku-4-5-20251001']);
    mockProcess.mockResolvedValueOnce(readCall).mockResolvedValueOnce(endTurn);
    const b = setup(undefined);
    await b.agent.send('lies');
    expect(b.models()).toEqual(['claude-haiku-4-5-20251001', 'claude-haiku-4-5-20251001']);
  });
});

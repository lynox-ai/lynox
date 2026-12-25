import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import { RetrievalEngine } from './retrieval-engine.js';
import { AgentMemoryDb } from './agent-memory-db.js';
import { LocalProvider } from './embedding.js';
import { EntityResolver } from './entity-resolver.js';
import type { MemoryScopeRef } from '../types/index.js';

/**
 * PR #569 cleanup-owe: direct tests for the RetrievalEngine.setAnthropicClient
 * setter that's invoked by KnowledgeLayer.setAnthropicClient during a runtime
 * provider switch. Without these, a regression that drops the propagation
 * would only surface as an EU-residency leak in HyDE retrieval calls.
 */
describe('RetrievalEngine.setAnthropicClient — provider-switch propagation', () => {
  let tempDir: string;
  let db: AgentMemoryDb;
  let engine: RetrievalEngine;
  const scope: MemoryScopeRef = { type: 'context', id: 'test-retrieval' };

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'lynox-retrieval-setter-'));
    const embedding = new LocalProvider();
    db = new AgentMemoryDb(join(tempDir, 'test.db'));
    db.setEmbeddingDimensions(embedding.dimensions);
    const entityResolver = new EntityResolver(db, embedding);
    engine = new RetrievalEngine(db, embedding, entityResolver, undefined, undefined);
  });

  afterAll(async () => {
    db.close();
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it('updates the internal anthropicClient field with the new reference', () => {
    const fakeClient = { beta: { messages: { stream: () => ({}) } } } as unknown as Anthropic;
    engine.setAnthropicClient(fakeClient);

    const stored = (engine as unknown as { anthropicClient: Anthropic | undefined }).anthropicClient;
    expect(stored).toBe(fakeClient);
  });

  it('accepts undefined to clear the client (e.g. on switch back to anthropic without key)', () => {
    const fakeClient = { beta: { messages: { stream: () => ({}) } } } as unknown as Anthropic;
    engine.setAnthropicClient(fakeClient);
    engine.setAnthropicClient(undefined);

    const stored = (engine as unknown as { anthropicClient: Anthropic | undefined }).anthropicClient;
    expect(stored).toBeUndefined();
  });

  it('overwrites successive client references (each call replaces, not merges)', () => {
    const c1 = { beta: { messages: { stream: () => ({}) } }, _id: 'c1' } as unknown as Anthropic;
    const c2 = { beta: { messages: { stream: () => ({}) } }, _id: 'c2' } as unknown as Anthropic;

    engine.setAnthropicClient(c1);
    expect((engine as unknown as { anthropicClient: Anthropic | undefined }).anthropicClient).toBe(c1);

    engine.setAnthropicClient(c2);
    expect((engine as unknown as { anthropicClient: Anthropic | undefined }).anthropicClient).toBe(c2);
  });

  it('a HyDE-enabled retrieve() routes through the NEW client after setAnthropicClient', async () => {
    // Old client: tracks calls but errors out (so we'd notice if it's still active).
    const oldCalls: unknown[] = [];
    const oldClient = {
      beta: {
        messages: {
          stream: (params: unknown) => {
            oldCalls.push(params);
            return {
              finalMessage: () => Promise.resolve({
                content: [{ type: 'text', text: 'OLD-HYDE-ANSWER' }],
              }),
            };
          },
        },
      },
    } as unknown as Anthropic;

    // New client: tracks calls and returns a sentinel HyDE answer.
    const newCalls: unknown[] = [];
    const newClient = {
      beta: {
        messages: {
          stream: (params: unknown) => {
            newCalls.push(params);
            return {
              finalMessage: () => Promise.resolve({
                content: [{ type: 'text', text: 'NEW-HYDE-ANSWER' }],
              }),
            };
          },
        },
      },
    } as unknown as Anthropic;

    engine.setAnthropicClient(oldClient);
    engine.setAnthropicClient(newClient); // swap

    // Query must be >= 20 chars to trigger HyDE branch.
    const query = 'What database does the platform use for analytics?';
    await engine.retrieve(query, [scope], {
      topK: 5,
      threshold: 0.1,
      useHyDE: true,
      useGraphExpansion: false,
    });

    // The OLD client must NOT have been called after the swap.
    expect(oldCalls).toHaveLength(0);
    // The NEW client must have received the HyDE call.
    expect(newCalls.length).toBeGreaterThanOrEqual(1);
  });
});

describe('RetrievalEngine — HyDE pool-key debit (managed)', () => {
  let tempDir: string;
  let db: AgentMemoryDb;
  let engine: RetrievalEngine;
  const scope: MemoryScopeRef = { type: 'context', id: 'test-hyde-debit' };

  function hydeClient(usage: { input_tokens: number; output_tokens: number }): Anthropic {
    return {
      beta: { messages: { stream: () => ({
        finalMessage: () => Promise.resolve({
          content: [{ type: 'text', text: 'a hypothetical answer' }],
          usage,
        }),
      }) } },
    } as unknown as Anthropic;
  }

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'lynox-hyde-debit-'));
    const embedding = new LocalProvider();
    db = new AgentMemoryDb(join(tempDir, 'test.db'));
    db.setEmbeddingDimensions(embedding.dimensions);
    const entityResolver = new EntityResolver(db, embedding);
    engine = new RetrievalEngine(db, embedding, entityResolver, undefined, undefined);
  });

  afterAll(async () => {
    db.close();
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it('debits the HyDE pool-key call to the tenant balance on a fresh run id', async () => {
    engine.setAnthropicClient(hydeClient({ input_tokens: 300, output_tokens: 40 }));
    const onAfterRun = vi.fn();
    engine.setMeteredHost({ getHooks: () => [{ onAfterRun }], getContext: () => undefined });

    await engine.retrieve('Which CRM does the sales team rely on daily?', [scope], {
      topK: 5, threshold: 0.1, useHyDE: true, useGraphExpansion: false,
    });

    expect(onAfterRun).toHaveBeenCalledOnce();
    const [runId, cost, ctx] = onAfterRun.mock.calls[0]!;
    expect(runId).toMatch(/^[0-9a-f-]{36}$/);
    // Bounded (not just > 0) so a mispricing / NaN would fail: a ~340-token fast
    // call is well under a cent.
    expect(cost as number).toBeGreaterThan(0);
    expect(cost as number).toBeLessThan(0.1);
    expect((ctx as { modelTier?: string }).modelTier).toBe('fast');
  });

  it('does not debit on a cache hit — the same query makes no second pool-key call', async () => {
    engine.setAnthropicClient(hydeClient({ input_tokens: 100, output_tokens: 10 }));
    const onAfterRun = vi.fn();
    engine.setMeteredHost({ getHooks: () => [{ onAfterRun }], getContext: () => undefined });
    const q = 'A unique cached HyDE query about invoicing schedules?';

    await engine.retrieve(q, [scope], { topK: 5, threshold: 0.1, useHyDE: true, useGraphExpansion: false });
    expect(onAfterRun).toHaveBeenCalledOnce(); // cache miss → call → debit
    onAfterRun.mockClear();

    await engine.retrieve(q, [scope], { topK: 5, threshold: 0.1, useHyDE: true, useGraphExpansion: false });
    expect(onAfterRun).not.toHaveBeenCalled(); // cache hit → no call → no debit
  });

  it('is a no-op on self-host — HyDE runs but no host is set, so nothing is debited', async () => {
    engine.setAnthropicClient(hydeClient({ input_tokens: 100, output_tokens: 10 }));
    engine.setMeteredHost(null);
    // A fresh query (no cache) so the LLM path runs; with a null host the debit
    // branch is skipped and retrieve() still resolves normally.
    await expect(engine.retrieve('Self-host HyDE path with no metered host wired?', [scope], {
      topK: 5, threshold: 0.1, useHyDE: true, useGraphExpansion: false,
    })).resolves.toBeDefined();
  });
});

/**
 * The query side must not surface an entity whose memories were all deleted.
 *
 * `entities` has no is_active of its own: `memory_delete` deactivates the memory and
 * leaves the entity row alone, and the sweep that reaps orphans runs off an in-memory
 * run counter that resets on restart. Without a liveness check at the query site, the
 * NAME of a deleted memory's subject keeps reaching the model through the context
 * graph — measured on a production instance: 288 deactivated memories against 499
 * surviving entities.
 */
describe('RetrievalEngine — deleted memories must not keep surfacing their entities', () => {
  let tempDir: string;
  let db: AgentMemoryDb;
  let engine: RetrievalEngine;
  const embedding = new LocalProvider();
  const scopes: MemoryScopeRef[] = [{ type: 'global', id: 'global' }];

  type QueryResolver = {
    _resolveQueryEntities(
      entities: { name: string; type: string; confidence: number }[],
      scopes: MemoryScopeRef[],
    ): Promise<{ id: string }[]>;
  };

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'lynox-retrieval-liveness-'));
    db = new AgentMemoryDb(join(tempDir, 'liveness.db'));
    db.setEmbeddingDimensions(embedding.dimensions);
    engine = new RetrievalEngine(db, embedding, new EntityResolver(db, embedding), undefined, undefined);
  });

  afterAll(async () => {
    db.close();
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it('resolves the entity while its memory is live, and stops once the memory is deleted', async () => {
    const memoryId = db.createMemory({
      text: 'Jana Reber lives in Bern', namespace: 'knowledge',
      scopeType: 'global', scopeId: 'global', embedding: new Array(embedding.dimensions).fill(0).map((_, i) => (i === 0 ? 1 : 0)),
    });
    const entityId = db.createEntity({
      canonicalName: 'Jana Reber', entityType: 'person', scopeType: 'global', scopeId: 'global',
    });
    db.createMention(memoryId, entityId);

    const query = [{ name: 'Jana Reber', type: 'person', confidence: 1 }];
    const before = await (engine as unknown as QueryResolver)._resolveQueryEntities(query, scopes);
    expect(before.map(e => e.id)).toContain(entityId);

    db.deactivateMemoriesByPattern('Jana Reber');

    const after = await (engine as unknown as QueryResolver)._resolveQueryEntities(query, scopes);
    // The entity row still exists and is still findable by name — that is exactly why
    // the check has to live here rather than in the lookup.
    expect(db.getEntity(entityId)).not.toBeNull();
    expect(after.map(e => e.id)).not.toContain(entityId);
  });

  it('still resolves an entity that never had a mention', async () => {
    // The regression the first cut of this filter would have shipped: a bulk ingest that mints
    // one entity per collection without ever calling `createMention` would have been silently
    // dropped by a "has no active mentions" test. The producer that motivated this (the
    // DataStore→KG bridge) was removed 2026-08-24, so the case is currently unreachable in
    // production — the filter keeps the distinction as a fail-safe. Dormant means HAD mentions
    // and lost them all, not never had any.
    const collectionId = db.createEntity({
      canonicalName: 'invoices', entityType: 'collection', scopeType: 'global', scopeId: 'global',
      description: 'Data table: invoices — columns: id (text), total (number)',
    });

    const resolved = await (engine as unknown as QueryResolver)._resolveQueryEntities(
      [{ name: 'invoices', type: 'collection', confidence: 1 }], scopes,
    );

    expect(resolved.map(e => e.id)).toContain(collectionId);
  });
});

describe('RetrievalEngine.formatContext — a stored tier it does not know', () => {
  let tempDir: string;
  let db: AgentMemoryDb;
  let engine: RetrievalEngine;

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'lynox-retrieval-tier-'));
    const embedding = new LocalProvider();
    db = new AgentMemoryDb(join(tempDir, 'test.db'));
    db.setEmbeddingDimensions(embedding.dimensions);
    engine = new RetrievalEngine(db, embedding, new EntityResolver(db, embedding), undefined, undefined);
  });

  afterAll(async () => {
    db.close();
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  const memory = (id: string, sourceType: string) => ({
    id, text: `fact ${id}`, namespace: 'knowledge' as const, scopeType: 'context' as const, scopeId: 'c',
    score: 0.9, finalScore: 0.9, source: 'vector' as const,
    // The retrieval reader casts `memories.source_type` (TEXT, no CHECK) to the tier type.
    sourceType: sourceType as 'user_asserted', sourceToolName: null, confidence: 0.5, createdAt: '2026-10-13T00:00:00Z',
  });

  it('marks a recalled fact with an unknown tier as the lowest tier, and a known one as itself', () => {
    const out = engine.formatContext({
      memories: [memory('a', 'user_asserted '), memory('b', 'user_asserted')],
      entities: [], contextGraph: '',
    });
    expect(out).toMatch(/<fact kind="external_unverified"[^>]*>fact a<\/fact>/);
    expect(out).toMatch(/<fact kind="user_asserted"[^>]*>fact b<\/fact>/);
    expect(out).not.toContain('kind="user_asserted "');
  });

  it('names as shown exactly the facts the text still holds once it fits', () => {
    const low = { ...memory('low', 'external_unverified'), text: 'x'.repeat(400), finalScore: 0.1 };
    const high = memory('high', 'user_asserted');
    const whole = engine.formatContextShown({ memories: [low, high], entities: [], contextGraph: '' });
    expect(whole.shown.map(m => m.id), 'positive control: with room, both are shown').toEqual(['low', 'high']);
    const cut = engine.formatContextShown({ memories: [low, high], entities: [], contextGraph: '' }, whole.text.length - 1);
    expect(cut.shown.map(m => m.id)).toEqual(['high']);
    expect(cut.text).toContain('fact high');
    expect(cut.text).not.toContain('x'.repeat(400));
    expect(engine.formatContext({ memories: [low, high], entities: [], contextGraph: '' }, whole.text.length - 1)).toBe(cut.text);
  });

  it('says whether the text holds the knowledge graph, which no trimming drops', () => {
    const low = { ...memory('low', 'external_unverified'), text: 'x'.repeat(400), finalScore: 0.1 };
    const high = memory('high', 'user_asserted');
    const graph = '<knowledge_graph>Entities: Vendor A</knowledge_graph>';
    expect(engine.formatContextShown({ memories: [low, high], entities: [], contextGraph: '' }).showsGraph).toBe(false);
    const whole = engine.formatContextShown({ memories: [low, high], entities: [], contextGraph: graph });
    expect(whole.showsGraph).toBe(true);
    const cut = engine.formatContextShown({ memories: [low, high], entities: [], contextGraph: graph }, whole.text.length - 1);
    expect(cut.shown.map(m => m.id), 'positive control: the low memory is cut').toEqual(['high']);
    expect(cut.showsGraph).toBe(true);
    expect(cut.text).toContain('Entities: Vendor A');
  });
});


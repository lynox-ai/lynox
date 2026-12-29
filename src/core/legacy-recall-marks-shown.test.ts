import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { wrapUntrustedData } from './data-boundary.js';

// Without durable memory, a turn's question retrieves memories and the session adds the text the
// knowledge layer formats from them. The turn counts as having read outside content when that
// text holds a memory stored from outside content, read off the memories the formatting kept
// (`formatRetrievalContextShown`), not off every memory retrieved: one cut to fit never reaches
// the model. The model is stubbed at the seam the code calls, as in
// bash-after-foreign-compaction.test.ts; the knowledge layer is stubbed on the engine, and its
// `shown` is what the formatting kept (retrieval-engine.test.ts holds the formatting itself).

const mockProcess = vi.fn();

vi.mock('@anthropic-ai/sdk', () => {
  class FakeAnthropic {
    beta = { messages: { stream: vi.fn() } };
  }
  return { default: FakeAnthropic, Anthropic: FakeAnthropic };
});

vi.mock('./stream.js', () => ({
  StreamProcessor: vi.fn().mockImplementation(function (this: { process: typeof mockProcess }) {
    this.process = mockProcess;
  }),
}));

interface S {
  agent: { readonly conversationSawUntrusted: boolean } | null;
  run(task: string): Promise<unknown>;
}

type Memory = { id: string; sourceType: string };

describe('a turn without durable memory that retrieves a memory stored from outside content', { timeout: 45_000 }, () => {
  let dataDir = '';
  let prevDataDir: string | undefined;

  beforeEach(async () => {
    prevDataDir = process.env['LYNOX_DATA_DIR'];
    dataDir = await mkdtemp(join(tmpdir(), 'lynox-legacy-recall-'));
    process.env['LYNOX_DATA_DIR'] = dataDir;
    mockProcess.mockReset();
    mockProcess.mockResolvedValue({
      content: [{ type: 'text' as const, text: 'Done.' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 10 },
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (prevDataDir === undefined) delete process.env['LYNOX_DATA_DIR'];
    else process.env['LYNOX_DATA_DIR'] = prevDataDir;
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  /** A turn whose retrieval returns `memories`, of which the formatting keeps all but `cut`, and
   *  whose text holds the knowledge graph's entity names when `graph` is set. */
  async function turnWith(id: string, memories: Memory[], cut: string[] = [], task = 'Compare the prices of the two vendors from last week.', graph = false): Promise<{ s: S; formatted: number }> {
    const { Engine } = await import('./engine.js');
    const engine = new Engine({ model: 'balanced', context: { id, name: id, source: 'cli', workspaceDir: '' } });
    await engine.init();
    expect(engine.getUserConfig().durable_memory_enabled, 'positive control: the legacy retrieval path').not.toBe(true);
    let formatted = 0;
    vi.spyOn(engine, 'getKnowledgeLayer').mockReturnValue({
      retrieve: async () => ({ memories, entities: [], contradictions: [] }),
      formatRetrievalContextShown: (result: { memories: Memory[] }) => {
        formatted++;
        const shown = result.memories.filter((m) => !cut.includes(m.id));
        const facts = shown.map((m) => `fact ${m.id}`).join('\n');
        return { text: graph ? `${facts}\nEntities: Vendor A` : facts, shown, showsGraph: graph };
      },
      feedbackOnRetrieval: () => undefined,
    } as unknown as ReturnType<typeof engine.getKnowledgeLayer>);
    const s = engine.createSession() as unknown as S;
    await s.run(task);
    return { s, formatted };
  }

  it('one the formatting cuts to fit does not mark the turn', async () => {
    const { s, formatted } = await turnWith('legacy-recall-cut', [{ id: 'm1', sourceType: 'external_unverified' }, { id: 'm2', sourceType: 'user_asserted' }], ['m1']);
    expect(formatted, 'the turn formatted what it retrieved').toBeGreaterThan(0);
    expect(s.agent!.conversationSawUntrusted).toBe(false);
  });

  it('one the formatting cuts, beside the entity names of the knowledge graph, marks the turn', async () => {
    const { s } = await turnWith('legacy-recall-cut-graph', [{ id: 'm1', sourceType: 'external_unverified' }, { id: 'm2', sourceType: 'user_asserted' }], ['m1'], undefined, true);
    expect(s.agent!.conversationSawUntrusted).toBe(true);
  });

  it('memories the owner stated, beside the entity names of the knowledge graph, leave the turn clean', async () => {
    const { s } = await turnWith('legacy-recall-clean-graph', [{ id: 'm2', sourceType: 'user_asserted' }], [], undefined, true);
    expect(s.agent!.conversationSawUntrusted).toBe(false);
  });

  it('one the formatting keeps marks the turn', async () => {
    const { s } = await turnWith('legacy-recall-kept', [{ id: 'm1', sourceType: 'external_unverified' }, { id: 'm2', sourceType: 'user_asserted' }]);
    expect(s.agent!.conversationSawUntrusted).toBe(true);
  });

  it('one kept under a tier this build does not know marks the turn, as it is shown as the lowest', async () => {
    const { s } = await turnWith('legacy-recall-unknown', [{ id: 'm1', sourceType: 'user_asserted ' }]);
    expect(s.agent!.conversationSawUntrusted).toBe(true);
  });

  it('memories the owner stated leave the turn clean', async () => {
    const { s, formatted } = await turnWith('legacy-recall-clean', [{ id: 'm2', sourceType: 'user_asserted' }, { id: 'm3', sourceType: 'agent_inferred' }]);
    expect(formatted, 'the turn formatted what it retrieved').toBeGreaterThan(0);
    expect(s.agent!.conversationSawUntrusted).toBe(false);
  });

  it('control: an uploaded document in the turn marks it, whatever the formatting kept', async () => {
    const task = `Summarise this.\n${wrapUntrustedData('Vendor A raised prices.', 'upload:offer.pdf')}`;
    const { s } = await turnWith('legacy-recall-upload', [{ id: 'm2', sourceType: 'user_asserted' }], [], task);
    expect(s.agent!.conversationSawUntrusted).toBe(true);
  });
});

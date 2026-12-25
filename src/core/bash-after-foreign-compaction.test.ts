import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A compaction's summary run takes in retrieved knowledge like any run. A memory stored from
// outside content arms the conversation's record during that run, and the reload after the
// compaction reads the record: the conversation counts as having read outside content
// afterwards, though it had read nothing before. The summarising model is stubbed at the seam the code calls, as in
// compaction-taint.test.ts; the knowledge layer is stubbed on the engine.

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
  loadMessages(m: unknown[]): void;
  compact(focus?: string): Promise<{ success: boolean }>;
}

describe('a compaction whose summary run retrieves knowledge from outside', { timeout: 45_000 }, () => {
  let dataDir = '';
  let prevDataDir: string | undefined;

  beforeEach(async () => {
    prevDataDir = process.env['LYNOX_DATA_DIR'];
    dataDir = await mkdtemp(join(tmpdir(), 'lynox-foreign-compact-'));
    process.env['LYNOX_DATA_DIR'] = dataDir;
    mockProcess.mockReset();
    mockProcess.mockResolvedValue({
      content: [{ type: 'text' as const, text: 'Summary: the user asked about two vendors.' }],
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

  async function compactedWith(id: string, sourceType: string, kept = true): Promise<{ s: S; retrieved: number }> {
    const { Engine } = await import('./engine.js');
    const engine = new Engine({ model: 'balanced', context: { id, name: id, source: 'cli', workspaceDir: '' } });
    await engine.init();
    let retrieved = 0;
    vi.spyOn(engine, 'getKnowledgeLayer').mockReturnValue({
      retrieve: async () => { retrieved++; return { memories: [{ id: 'm1', sourceType }], entities: [], contradictions: [] }; },
      // What the formatting kept of what was retrieved: all of it, or, when `kept` is false, only a
      // memory the owner stated, so the text the summary run gets is not empty.
      formatRetrievalContextShown: (r: { memories: unknown[] }) => (kept
        ? { text: 'Known: vendor A raised prices.', shown: r.memories }
        : { text: 'Known: the owner prefers vendor B.', shown: [{ id: 'm2', sourceType: 'user_asserted' }] }),
    } as unknown as ReturnType<typeof engine.getKnowledgeLayer>);
    const s = engine.createSession() as unknown as S;
    s.loadMessages([
      { role: 'user', content: 'Compare the two vendors we talked about.' },
      { role: 'assistant', content: 'Vendor A is cheaper, vendor B is faster.' },
    ]);
    expect(s.agent!.conversationSawUntrusted, 'clean before the compaction').toBe(false);
    const result = await s.compact();
    expect(result.success).toBe(true);
    return { s, retrieved };
  }

  it('a memory stored from outside content, retrieved by the summary run, leaves the conversation counting as having read outside content', async () => {
    const { s, retrieved } = await compactedWith('foreign-compact-kb', 'external_unverified');
    expect(retrieved, 'the summary run retrieved').toBeGreaterThan(0);
    expect(s.agent!.conversationSawUntrusted).toBe(true);
  });

  it('a memory stored from outside content that the formatting cuts leaves it clean', async () => {
    const { s, retrieved } = await compactedWith('foreign-compact-kb-cut', 'external_unverified', false);
    expect(retrieved, 'the summary run retrieved').toBeGreaterThan(0);
    expect(s.agent!.conversationSawUntrusted).toBe(false);
  });

  it('a memory the owner stated, retrieved by the summary run, leaves it clean', async () => {
    const { s, retrieved } = await compactedWith('foreign-compact-kb-clean', 'user_asserted');
    expect(retrieved, 'the summary run retrieved').toBeGreaterThan(0);
    expect(s.agent!.conversationSawUntrusted).toBe(false);
  });
});

describe('a session seeded with the taint of the conversation that wrote its task', { timeout: 45_000 }, () => {
  let dataDir = '';
  let workspace = '';
  let prevDataDir: string | undefined;

  beforeEach(async () => {
    prevDataDir = process.env['LYNOX_DATA_DIR'];
    dataDir = await mkdtemp(join(tmpdir(), 'lynox-shell-turns-'));
    workspace = await mkdtemp(join(tmpdir(), 'lynox-shell-ws-'));
    process.env['LYNOX_DATA_DIR'] = dataDir;
    mockProcess.mockReset();
    mockProcess.mockResolvedValue({
      content: [{ type: 'text' as const, text: 'Done.' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 10 },
    });
  });

  afterEach(async () => {
    const { setTenantWorkspace } = await import('./workspace.js');
    setTenantWorkspace(null);
    vi.restoreAllMocks();
    if (prevDataDir === undefined) delete process.env['LYNOX_DATA_DIR'];
    else process.env['LYNOX_DATA_DIR'] = prevDataDir;
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
    if (workspace) await rm(workspace, { recursive: true, force: true });
  });

  it.each([[true, true], [undefined, false]] as const)('seedTaint %s: the session starts with the taint %s', async (seedTaint, tainted) => {
    const { Engine } = await import('./engine.js');
    const engine = new Engine({ model: 'balanced', context: { id: `seed-${String(seedTaint)}`, name: 'seed', source: 'cli', workspaceDir: '' } });
    await engine.init();
    const s = engine.createSession(seedTaint === undefined ? {} : { seedTaint }) as unknown as S;
    expect(s.agent!.conversationSawUntrusted).toBe(tainted);
  });

  it('keeps it over turns, though a workspace rebuilds the agent for every run', async () => {
    const { setTenantWorkspace, isWorkspaceActive } = await import('./workspace.js');
    setTenantWorkspace(workspace);
    expect(isWorkspaceActive(), 'positive control: a workspace is active, so each run rebuilds the agent').toBe(true);
    const { Engine } = await import('./engine.js');
    const engine = new Engine({ model: 'balanced', context: { id: 'seed-turns', name: 'seed-turns', source: 'cli', workspaceDir: '' } });
    await engine.init();
    const s = engine.createSession({ seedTaint: true }) as unknown as S;
    const first = s.agent;
    await s.run('count the files');
    expect(s.agent, 'positive control: the run rebuilt the agent').not.toBe(first);
    expect(s.agent!.conversationSawUntrusted).toBe(true);
    const second = s.agent;
    await s.run('thanks');
    expect(s.agent).not.toBe(second);
    expect(s.agent!.conversationSawUntrusted).toBe(true);
  });
});

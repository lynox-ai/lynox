import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A compaction's summary run takes in retrieved knowledge like any run. A memory stored from
// outside content arms the conversation's record during that run, and the reload after the
// compaction reads the record: the shell asks afterwards, though the conversation had read
// nothing before. The summarising model is stubbed at the seam the code calls, as in
// compaction-taint.test.ts; the knowledge layer is stubbed on the engine.

const mockProcess = vi.fn();

// The sidecar shell, whose own output stays out of the question (`shellOutputBounded`).
const shellMode = vi.hoisted(() => ({ bounded: true }));
vi.mock('./shell-output.js', () => ({ shellOutputBounded: () => shellMode.bounded }));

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
  agent: { readonly conversationSawUntrusted: boolean; readonly conversationSawForeign: boolean } | null;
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

  async function compactedWith(id: string, sourceType: string): Promise<{ s: S; retrieved: number }> {
    const { Engine } = await import('./engine.js');
    const engine = new Engine({ model: 'balanced', context: { id, name: id, source: 'cli', workspaceDir: '' } });
    await engine.init();
    let retrieved = 0;
    vi.spyOn(engine, 'getKnowledgeLayer').mockReturnValue({
      retrieve: async () => { retrieved++; return { memories: [{ id: 'm1', sourceType }], entities: [], contradictions: [] }; },
      formatRetrievalContext: () => 'Known: vendor A raised prices.',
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
    expect(s.agent!.conversationSawForeign).toBe(true);
  });

  it('a memory the owner stated, retrieved by the summary run, leaves it clean', async () => {
    const { s, retrieved } = await compactedWith('foreign-compact-kb-clean', 'user_stated');
    expect(retrieved, 'the summary run retrieved').toBeGreaterThan(0);
    expect(s.agent!.conversationSawUntrusted).toBe(false);
    expect(s.agent!.conversationSawForeign).toBe(false);
  });
});

describe('a conversation whose shell alone ran, over turns that rebuild its agent', { timeout: 45_000 }, () => {
  let dataDir = '';
  let workspace = '';
  let prevDataDir: string | undefined;

  beforeEach(async () => {
    prevDataDir = process.env['LYNOX_DATA_DIR'];
    dataDir = await mkdtemp(join(tmpdir(), 'lynox-shell-turns-'));
    workspace = await mkdtemp(join(tmpdir(), 'lynox-shell-ws-'));
    process.env['LYNOX_DATA_DIR'] = dataDir;
    shellMode.bounded = true;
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

  it.each([['shell-only', false], ['foreign', true]] as const)('a session started with the taint %s of the conversation that wrote its task starts holding it', async (seedTaint, foreign) => {
    const { Engine } = await import('./engine.js');
    const engine = new Engine({ model: 'balanced', context: { id: `seed-${seedTaint}`, name: 'seed', source: 'cli', workspaceDir: '' } });
    await engine.init();
    const s = engine.createSession({ seedTaint }) as unknown as S;
    expect(s.agent!.conversationSawUntrusted).toBe(true);
    expect(s.agent!.conversationSawForeign).toBe(foreign);
  });

  it('stays the shell alone in the next turn, though a workspace rebuilds the agent for every run', async () => {
    const { setTenantWorkspace, isWorkspaceActive } = await import('./workspace.js');
    setTenantWorkspace(workspace);
    expect(isWorkspaceActive(), 'positive control: a workspace is active, so each run rebuilds the agent').toBe(true);
    const { Engine } = await import('./engine.js');
    const engine = new Engine({ model: 'balanced', context: { id: 'shell-turns', name: 'shell-turns', source: 'cli', workspaceDir: '' } });
    await engine.init();
    const s = engine.createSession() as unknown as S & { agent: { restoreConversationTaint(foreign?: boolean): void } };
    // The first turn's shell command, as its dispatch arms it in this process, then its history.
    s.agent.restoreConversationTaint(false);
    s.loadMessages([
      { role: 'user', content: 'list the files' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'bash', input: { command: 'ls' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a.txt' }] },
      { role: 'assistant', content: 'There is a.txt.' },
    ]);
    expect(s.agent.conversationSawForeign, 'the shell alone before the first run').toBe(false);
    const first = s.agent;
    await s.run('and now count them');
    expect(s.agent, 'positive control: the run rebuilt the agent').not.toBe(first);
    expect(s.agent!.conversationSawUntrusted).toBe(true);
    expect(s.agent!.conversationSawForeign).toBe(false);
    const second = s.agent;
    await s.run('thanks');
    expect(s.agent).not.toBe(second);
    expect(s.agent!.conversationSawForeign).toBe(false);
  });
});

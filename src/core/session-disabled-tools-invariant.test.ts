/**
 * P1-PR-D: disabled_tools invariant — narrow-only, never widens.
 *
 * Pins the semantic invariant in `session.ts:957` (the `_createAgent` merge):
 *
 *   excludeTools: [
 *     ...(userConfig.disabled_tools ?? []),
 *     ...(this.agentOverrides.excludeTools ?? []),
 *   ]
 *
 * Property under test: the resulting Agent `excludeTools` is the *union* of
 * `userConfig.disabled_tools` (set in Settings → Privacy → Tool-Toggles) and
 * the session-level `agentOverrides.excludeTools` (e.g. spawn-agent isolation,
 * pipeline child agents). The merge MUST be a pure union — neither side can
 * narrow the other, neither side can re-enable a tool the other disabled.
 *
 * Why this matters (PRD-IA-CONSOLIDATION-V2 Round-1 Security finding S7):
 * The Tool-Toggles UI ships server-side enforcement: a disabled tool is never
 * passed to the Agent, so a prompt-injected agent cannot call it. A future
 * refactor that silently widens (e.g. by switching to a Set-difference, by
 * branching on `agentOverrides.excludeTools.length === 0`, or by adding an
 * `enable_tools` field that opens the gate) would defeat this guarantee.
 * These tests must fail noisily for any such drift.
 *
 * Test strategy: a real Engine + Session, with Agent + heavy dependencies
 * mocked so we can inspect the Agent constructor's `excludeTools` argument.
 * The `loadConfig` shim is the only seam needed to inject controlled
 * `disabled_tools` per-test.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// === Mocks ===

vi.mock('@anthropic-ai/sdk', () => ({
  default: vi.fn().mockImplementation(function () {
    // @ts-expect-error mock constructor
    this.beta = { messages: { stream: vi.fn() } };
    // @ts-expect-error mock constructor
    this.messages = { batches: { create: vi.fn(), retrieve: vi.fn(), results: vi.fn() } };
  }),
}));

vi.mock('./agent.js', () => ({
  Agent: vi.fn().mockImplementation(function (config?: { principal?: unknown }) {
    // @ts-expect-error mock constructor — like the real one: built for the config's principal,
    // the owner when it names none, and reassignable afterwards.
    this.principal = config?.principal ?? { kind: 'owner' };
    // @ts-expect-error mock constructor — which principal each send() went out under
    this.sentWith = [];
    // @ts-expect-error mock constructor
    this.send = vi.fn(function (this: { principal: unknown; sentWith: unknown[] }) {
      this.sentWith.push(this.principal);
      return Promise.resolve('response');
    });
    // @ts-expect-error mock constructor
    this.reset = vi.fn();
    // @ts-expect-error mock constructor
    this.abort = vi.fn();
    // @ts-expect-error mock constructor
    this.getMessages = vi.fn().mockReturnValue([]);
    // @ts-expect-error mock constructor — like the real one, ASSIGNS the latch from history. The
    // history here holds no untrusted marker (the post-compaction case), so it lands on false.
    this.loadMessages = vi.fn(function (this: { conversationSawUntrusted: boolean }) { this.conversationSawUntrusted = false; });
    // @ts-expect-error mock constructor
    this.setContinuationPrompt = vi.fn();
    // @ts-expect-error mock constructor
    this.setKnowledgeContext = vi.fn();
    // @ts-expect-error mock constructor
    this.setBriefing = vi.fn();
    // @ts-expect-error mock constructor
    this.setEffort = vi.fn();
    // @ts-expect-error mock constructor
    this.setThinking = vi.fn();
    // @ts-expect-error mock constructor
    this.promptUser = undefined;
    // @ts-expect-error mock constructor
    this.promptTabs = undefined;
    // @ts-expect-error mock constructor
    this.onStream = null;
    // @ts-expect-error mock constructor
    this.name = 'lynox';
    // @ts-expect-error mock constructor
    this.model = 'claude-sonnet-4-6';
    // @ts-expect-error mock constructor
    this.memory = null;
    // @ts-expect-error mock constructor
    this.tools = [];
    // @ts-expect-error mock constructor — read by Session.run after a turn
    this.getEstimatedOccupancyTokens = vi.fn().mockReturnValue(0);
    // @ts-expect-error mock constructor — the sticky taint latch a rebuild must carry
    this.conversationSawUntrusted = false;
    // @ts-expect-error mock constructor
    this.restoreConversationTaint = vi.fn(function (this: { conversationSawUntrusted: boolean }) { this.conversationSawUntrusted = true; });
    // @ts-expect-error mock constructor — the provider-search flag a rebuild carries
    this.heldProviderSearch = vi.fn().mockReturnValue(false);
    // @ts-expect-error mock constructor
    this.restoreProviderSearch = vi.fn();
  }),
}));

vi.mock('./memory.js', () => ({
  Memory: vi.fn().mockImplementation(function () {
    // @ts-expect-error mock constructor
    this.load = vi.fn();
    // @ts-expect-error mock constructor
    this.save = vi.fn();
    // @ts-expect-error mock constructor
    this.append = vi.fn();
    // @ts-expect-error mock constructor
    this.render = vi.fn().mockReturnValue('');
    // @ts-expect-error mock constructor
    this.loadAll = vi.fn().mockResolvedValue(undefined);
    // @ts-expect-error mock constructor
    this.maybeUpdate = vi.fn();
    // @ts-expect-error mock constructor
    this.setMeteredHost = vi.fn();
    // @ts-expect-error mock constructor
    this.appendScoped = vi.fn();
    // @ts-expect-error mock constructor
    this.loadScoped = vi.fn().mockResolvedValue(null);
    // @ts-expect-error mock constructor
    this.deleteScoped = vi.fn().mockResolvedValue(0);
    // @ts-expect-error mock constructor
    this.updateScoped = vi.fn().mockResolvedValue(false);
    // @ts-expect-error mock constructor
    this.setActiveScopes = vi.fn();
    // @ts-expect-error mock constructor
    this.setAutoScope = vi.fn();
  }),
}));

vi.mock('./batch-index.js', () => ({
  BatchIndex: vi.fn().mockImplementation(function () {
    // @ts-expect-error mock constructor
    this.save = vi.fn();
    // @ts-expect-error mock constructor
    this.load = vi.fn();
    // @ts-expect-error mock constructor
    this.list = vi.fn();
  }),
}));

const mockRegister = vi.fn().mockReturnThis();

vi.mock('../tools/registry.js', () => ({
  ToolRegistry: vi.fn().mockImplementation(function () {
    // @ts-expect-error mock constructor
    this.register = mockRegister;
    // @ts-expect-error mock constructor
    this.getEntries = vi.fn().mockReturnValue([]);
    // @ts-expect-error mock constructor
    this.find = vi.fn();
  }),
}));

vi.mock('../tools/builtin/index.js', () => ({
  bashTool: { definition: { name: 'bash' }, handler: vi.fn() },
  readFileTool: { definition: { name: 'read_file' }, handler: vi.fn() },
  writeFileTool: { definition: { name: 'write_file' }, handler: vi.fn() },
  editFileTool: { definition: { name: 'edit_file' }, handler: vi.fn() },
  memoryStoreTool: { definition: { name: 'memory_store' }, handler: vi.fn() },
  memoryRecallTool: { definition: { name: 'memory_recall' }, handler: vi.fn() },
  memoryDeleteTool: { definition: { name: 'memory_delete' }, handler: vi.fn() },
  memoryUpdateTool: { definition: { name: 'memory_update' }, handler: vi.fn() },
  memoryListTool: { definition: { name: 'memory_list' }, handler: vi.fn() },
  memoryPromoteTool: { definition: { name: 'memory_promote' }, handler: vi.fn() },
  spawnAgentTool: { definition: { name: 'spawn_agent' }, handler: vi.fn() },
  askUserTool: { definition: { name: 'ask_user' }, handler: vi.fn() },
  askSecretTool: { definition: { name: 'ask_secret' }, handler: vi.fn() },
  batchFilesTool: { definition: { name: 'batch_files' }, handler: vi.fn() },
  httpRequestTool: { definition: { name: 'http_request' }, handler: vi.fn() },
  runWorkflowTool: { definition: { name: 'run_workflow' }, handler: vi.fn() },
  updateWorkflowTool: { definition: { name: 'update_workflow_steps' }, handler: vi.fn() },
  exportWorkflowTool: { definition: { name: 'export_workflow' }, handler: vi.fn() },
  importWorkflowTool: { definition: { name: 'import_workflow' }, handler: vi.fn() },
  diagnoseWorkflowTool: { definition: { name: 'diagnose_workflow_run' }, handler: vi.fn() },
  setPipelineConfig: vi.fn(),
  setPlanTaskConfig: vi.fn(),
  taskCreateTool: { definition: { name: 'task_create' }, handler: vi.fn() },
  taskUpdateTool: { definition: { name: 'task_update' }, handler: vi.fn() },
  taskListTool: { definition: { name: 'task_list' }, handler: vi.fn() },
  setTaskManager: vi.fn(),
  planTaskTool: { definition: { name: 'plan_task' }, handler: vi.fn() },
  saveWorkflowTool: { definition: { name: 'save_workflow' }, handler: vi.fn() },
  setProcessConfig: vi.fn(),
  apiSetupTool: { definition: { name: 'api_setup' }, handler: vi.fn() },
  dataStoreCreateTool: { definition: { name: 'data_store_create' }, handler: vi.fn() },
  dataStoreInsertTool: { definition: { name: 'data_store_insert' }, handler: vi.fn() },
  dataStoreQueryTool: { definition: { name: 'data_store_query' }, handler: vi.fn() },
  dataStoreListTool: { definition: { name: 'data_store_list' }, handler: vi.fn() },
  dataStoreDeleteTool: { definition: { name: 'data_store_delete' }, handler: vi.fn() },
  dataStoreDropTool: { definition: { name: 'data_store_drop' }, handler: vi.fn() },
  artifactSaveTool: { definition: { name: 'artifact_save' }, handler: vi.fn() },
  artifactListTool: { definition: { name: 'artifact_list' }, handler: vi.fn() },
  artifactDeleteTool: { definition: { name: 'artifact_delete' }, handler: vi.fn() },
  artifactHistoryTool: { definition: { name: 'artifact_history' }, handler: vi.fn() },
  artifactRestoreTool: { definition: { name: 'artifact_restore' }, handler: vi.fn() },
  recallToolResultTool: { definition: { name: 'recall_tool_result' }, handler: vi.fn() },
  calendarReadTool: { definition: { name: 'calendar_read' }, handler: vi.fn() },
  CALENDAR_FEED_PREFIX: 'CALENDAR_FEED_',
  suggestFollowUpsTool: { definition: { name: 'suggest_follow_ups' }, handler: vi.fn() },
  mediaProcessTool: { definition: { name: 'media_process' }, handler: vi.fn() },
  keywordCardProposeTool: { definition: { name: 'keyword_card_propose' }, handler: vi.fn() },
}));

vi.mock('../integrations/mail/state.js', () => ({
  MailStateDb: vi.fn().mockImplementation(function () {
    // @ts-expect-error mock constructor
    this.close = vi.fn();
  }),
}));

vi.mock('../integrations/mail/context.js', () => ({
  MailContext: vi.fn().mockImplementation(function () {
    // @ts-expect-error mock constructor
    this.init = vi.fn().mockResolvedValue(undefined);
    // @ts-expect-error mock constructor
    this.tools = vi.fn().mockReturnValue([]);
    // @ts-expect-error mock constructor
    this.close = vi.fn().mockResolvedValue(undefined);
  }),
}));

// The session builds its changeset through `workspaceChangeset`; the stand-in calls the mocked
// class with the workspace, as the real factory does.
vi.mock('./changeset.js', async () => {
  const { getWorkspaceCwd } = await import('./workspace.js');
  const ChangesetManager = vi.fn().mockImplementation(function () {
    // @ts-expect-error mock constructor
    this.active = true;
    // @ts-expect-error mock constructor
    this.backupBeforeWrite = vi.fn();
    // @ts-expect-error mock constructor
    this.hasChanges = vi.fn().mockReturnValue(false);
    // @ts-expect-error mock constructor
    this.getChanges = vi.fn().mockReturnValue([]);
    // @ts-expect-error mock constructor
    this.rollbackAll = vi.fn();
    // @ts-expect-error mock constructor
    this.acceptAll = vi.fn();
    // @ts-expect-error mock constructor
    this.cleanup = vi.fn();
  });
  return { ChangesetManager, workspaceChangeset: (runId: string) => new ChangesetManager(getWorkspaceCwd(), runId) };
});

vi.mock('./task-manager.js', () => ({
  TaskManager: vi.fn().mockImplementation(function () {
    // @ts-expect-error mock constructor
    this.getBriefingSummary = vi.fn().mockReturnValue('');
    // @ts-expect-error mock constructor
    this.create = vi.fn();
    // @ts-expect-error mock constructor
    this.complete = vi.fn();
    // @ts-expect-error mock constructor
    this.update = vi.fn();
    // @ts-expect-error mock constructor
    this.list = vi.fn().mockReturnValue([]);
    // @ts-expect-error mock constructor
    this.getWeekSummary = vi.fn().mockReturnValue({ overdue: [], dueToday: [], dueThisWeek: [], inProgress: [] });
    // Called by Engine.init() when engine.db does not open and run history does.
    // @ts-expect-error mock constructor
    this.refuseTaskChangesWithoutStore = vi.fn();
  }),
  setPipelineModeLookup: vi.fn(),
}));

vi.mock('./artifact-store.js', () => ({
  ArtifactStore: vi.fn().mockImplementation(function () {
    // @ts-expect-error mock constructor
    this.save = vi.fn();
    // @ts-expect-error mock constructor
    this.setStampGate = vi.fn();
    // @ts-expect-error mock constructor
    this.list = vi.fn().mockReturnValue([]);
    // @ts-expect-error mock constructor
    this.delete = vi.fn();
  }),
}));

vi.mock('./data-store.js', () => ({
  CRM_OVERLAP_NAMES: new Set(['contacts', 'companies', 'people', 'deals', 'interactions']),
  SYSTEM_COLUMNS: new Set(['_id', '_created_at', '_updated_at', '_source_grants', '_source_run_id']),
  SOURCE_COLUMNS: ['_source_grants', '_source_run_id'],
  rowStampOf: () => ({ grants: null, runId: null }),
  DataStore: vi.fn().mockImplementation(function () {
    // @ts-expect-error mock constructor
    this.listCollections = vi.fn().mockReturnValue([]);
    // @ts-expect-error mock constructor
    this.createCollection = vi.fn();
    // @ts-expect-error mock constructor
    this.setStampGate = vi.fn();
    // @ts-expect-error mock constructor
    this.insertRecord = vi.fn();
    // @ts-expect-error mock constructor
    this.query = vi.fn().mockReturnValue([]);
    // @ts-expect-error mock constructor
    this.deleteCollection = vi.fn();
    // @ts-expect-error mock constructor
    this.dropEmptyCrmOverlaps = vi.fn().mockReturnValue([]);
    // @ts-expect-error mock constructor
    this.ensureSourceColumns = vi.fn().mockReturnValue({ migrated: [], missing: [], invalid: [], failed: [] });
    // @ts-expect-error mock constructor
    this.ensureCollectionIds = vi.fn().mockReturnValue({ assigned: 0, renumbered: [], failed: null, indexFailed: null });
  }),
}));

vi.mock('./embedding.js', () => ({
  createEmbeddingProvider: vi.fn().mockReturnValue({
    name: 'onnx',
    dimensions: 384,
    embed: vi.fn().mockResolvedValue(new Array(384).fill(0)),
  }),
}));

vi.mock('./project.js', () => ({
  detectProjectRoot: vi.fn().mockReturnValue({ root: '/mock/project', id: 'abc123def456' }),
  // `generateBriefing` returns `Fence | undefined`; `''` passed only because it
  // is falsy, and a non-empty string would reach `compose` and throw.
  generateBriefing: vi.fn().mockReturnValue(undefined),
  buildFileManifest: vi.fn().mockReturnValue(new Map()),
  diffManifest: vi.fn().mockReturnValue({ added: [], modified: [], removed: [] }),
  formatManifestDiff: vi.fn().mockReturnValue(''),
  saveManifest: vi.fn(),
  loadManifest: vi.fn().mockReturnValue(null),
}));

vi.mock('./run-history.js', () => ({
  RunHistory: vi.fn().mockImplementation(function () {
    // @ts-expect-error mock constructor
    this.insertRun = vi.fn().mockReturnValue('run-123');
    // @ts-expect-error mock constructor — the cost record the daily/monthly caps read. A
    // history without it is treated as no cost record, and every run is refused.
    this.getCostByDay = vi.fn().mockReturnValue([]);
    // @ts-expect-error mock constructor
    this.insertPromptSnapshot = vi.fn();
    // @ts-expect-error mock constructor
    this.updateRun = vi.fn();
    // @ts-expect-error mock constructor
    this.insertToolCall = vi.fn();
    // @ts-expect-error mock constructor
    this.getEmbeddings = vi.fn().mockReturnValue([]);
    // @ts-expect-error mock constructor
    this.getEmbeddingsFiltered = vi.fn().mockReturnValue([]);
    // @ts-expect-error mock constructor
    this.getEmbeddingsMultiScopeFiltered = vi.fn().mockReturnValue([]);
    // @ts-expect-error mock constructor
    this.getEmbeddingsByScope = vi.fn().mockReturnValue([]);
    // @ts-expect-error mock constructor
    this.insertScope = vi.fn();
    // @ts-expect-error mock constructor
    this.getScope = vi.fn().mockReturnValue(null);
    // @ts-expect-error mock constructor
    this.listScopes = vi.fn().mockReturnValue([]);
    // @ts-expect-error mock constructor
    this.close = vi.fn();
    // @ts-expect-error mock constructor — S3a verb-graph mirror wiring (engine.ts).
    this.setVerbGraph = vi.fn();
    // @ts-expect-error mock constructor — P1 provenance backfill gate (engine.ts boot):
    // 'done' → the one-shot backfill is skipped in this mocked-DB test.
    this.isModelProvenanceBackfillDone = vi.fn().mockReturnValue(true);
    // @ts-expect-error mock constructor
    this.getDb = vi.fn().mockReturnValue({
      prepare: vi.fn().mockReturnValue({ run: vi.fn(), get: vi.fn(), all: vi.fn().mockReturnValue([]) }),
      exec: vi.fn(),
      transaction: vi.fn().mockImplementation((fn: unknown) => fn),
    });
  }),
}));

// `loadConfig()` is the seam through which we inject `disabled_tools` for each
// test. We mock the module up-front and then re-assign the implementation per
// test via the local `currentUserConfig` reference. Importantly:
//   - `disabled_tools` lives on LynoxUserConfig (loaded from disk in prod), NOT
//     on LynoxConfig (Engine constructor arg). The Engine reads it via
//     `loadConfig()` in its constructor, so mocking this is the cleanest way
//     to drive the merge under test without writing temp config files.
//   - `saveUserConfig` is also mocked to a no-op so any code path that writes
//     back during the run doesn't try to touch disk.
import type { LynoxUserConfig } from '../types/index.js';
let currentUserConfig: LynoxUserConfig = {};

vi.mock('./config.js', async () => {
  const actual = await vi.importActual<typeof import('./config.js')>('./config.js');
  return {
    ...actual,
    loadConfig: vi.fn(() => currentUserConfig),
    reloadConfig: vi.fn(),
    saveUserConfig: vi.fn(),
  };
});

import { Engine } from './engine.js';
import type { Session } from './session.js';
import { Agent } from './agent.js';
import { principalTag } from './request-principal.js';

// === Helpers ===

type AgentCtorCall = { excludeTools?: string[] | undefined };
const agentCtor = Agent as unknown as { mock: { calls: Array<Array<AgentCtorCall>> } };

async function createEngineWithDisabledTools(disabledTools: string[] | undefined): Promise<Engine> {
  currentUserConfig = disabledTools === undefined ? {} : { disabled_tools: disabledTools };
  const engine = new Engine({} as import('../types/index.js').LynoxConfig);
  await engine.init();
  return engine;
}

function lastAgentExcludeTools(): readonly string[] {
  const lastCall = agentCtor.mock.calls.at(-1);
  expect(lastCall, 'Agent constructor was never called').toBeDefined();
  const config = lastCall![0];
  expect(config, 'Agent ctor config arg missing').toBeDefined();
  return config!.excludeTools ?? [];
}

// === Tests ===

describe('disabled_tools invariant: narrow-only, never widens', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRegister.mockReturnThis();
    currentUserConfig = {};
  });

  // -- Positive: each side independently narrows the tool surface --

  it('userConfig.disabled_tools alone propagates into Agent.excludeTools', async () => {
    // Settings → Privacy → Tool-Toggles disables mail_send.
    // Session has no agentOverrides.excludeTools (default session).
    const engine = await createEngineWithDisabledTools(['mail_send']);
    engine.createSession(); // Agent is constructed by Session, not by Engine.init()
    const exclude = lastAgentExcludeTools();
    expect(exclude).toContain('mail_send');
  });

  it('agentOverrides.excludeTools alone propagates into Agent.excludeTools', async () => {
    // No user-level Tool-Toggles, but a session-level isolation excludes
    // mail_send (e.g. an isolated researcher sub-agent).
    const engine = await createEngineWithDisabledTools(undefined);
    const session = engine.createSession();
    session._recreateAgent({ excludeTools: ['mail_send'] });
    const exclude = lastAgentExcludeTools();
    expect(exclude).toContain('mail_send');
  });

  // -- The S7 invariant: empty disabled_tools does NOT widen the surface --

  it('empty disabled_tools cannot re-enable a session-excluded tool', async () => {
    // S7 core property: an empty `disabled_tools` array on the user config
    // must not act as an enable-list. If a future refactor changed the merge
    // from union to "user-list overrides session-list when non-empty/empty",
    // this test would fail.
    const engine = await createEngineWithDisabledTools([]);
    const session = engine.createSession();
    session._recreateAgent({ excludeTools: ['mail_send'] });
    const exclude = lastAgentExcludeTools();
    expect(exclude).toContain('mail_send');
  });

  it('undefined disabled_tools cannot re-enable a session-excluded tool', async () => {
    // Same property as above but for `disabled_tools === undefined`, the
    // shape a fresh `~/.lynox/config.json` (or a managed user who never
    // touched the Tool-Toggles UI) produces.
    const engine = await createEngineWithDisabledTools(undefined);
    const session = engine.createSession();
    session._recreateAgent({ excludeTools: ['mail_send'] });
    const exclude = lastAgentExcludeTools();
    expect(exclude).toContain('mail_send');
  });

  it('empty session excludeTools cannot re-enable a user-disabled tool', async () => {
    // Inverse direction of S7: a session with no `excludeTools` override
    // (the default) must still honour the user's Tool-Toggles. This catches
    // the "session-override wins" refactor anti-pattern.
    const engine = await createEngineWithDisabledTools(['mail_send']);
    const session = engine.createSession();
    session._recreateAgent({}); // explicit no-op recreate, mirrors setModel/setEffort flow
    const exclude = lastAgentExcludeTools();
    expect(exclude).toContain('mail_send');
  });

  // -- Union semantics: both sides combine, neither subtracts --

  it('merge is a union of both sides (concat, no de-duplication required)', async () => {
    // The merge is a plain concat. We assert UNION semantics — every name
    // from either side appears in the result. We do NOT pin de-duplication
    // (the Agent rebuilds a Set anyway, so the source array can carry
    // duplicates without behavioural impact).
    const engine = await createEngineWithDisabledTools(['mail_send', 'http_request']);
    const session = engine.createSession();
    session._recreateAgent({ excludeTools: ['spawn_agent', 'bash'] });
    const exclude = lastAgentExcludeTools();
    expect(new Set(exclude)).toEqual(new Set(['mail_send', 'http_request', 'spawn_agent', 'bash']));
  });

  it('overlapping entries on both sides keep the tool excluded (no cancellation)', async () => {
    // Defensive: the same tool name appearing on BOTH sides must not somehow
    // cancel out. Sanity check against a hypothetical XOR-style merge.
    const engine = await createEngineWithDisabledTools(['mail_send']);
    const session = engine.createSession();
    session._recreateAgent({ excludeTools: ['mail_send'] });
    const exclude = lastAgentExcludeTools();
    expect(exclude).toContain('mail_send');
  });

  // -- The hard property: tool surface only shrinks across recreations --

  it('a recreate with empty overrides cannot widen the surface beyond user config', async () => {
    // Simulates a setModel/setEffort flow on a managed tenant where the user
    // has disabled mail_send. Each _recreateAgent must re-emit the user's
    // disabled list — a regression that dropped the userConfig read would
    // silently re-enable mail_send mid-session.
    const engine = await createEngineWithDisabledTools(['mail_send']);
    const session = engine.createSession();

    // Initial agent (created during engine.createSession()) carries the
    // user-disabled list.
    const initialExclude = lastAgentExcludeTools();
    expect(initialExclude).toContain('mail_send');

    // Now recreate (e.g. user changed model) — same constraint must hold.
    session._recreateAgent({});
    const afterRecreateExclude = lastAgentExcludeTools();
    expect(afterRecreateExclude).toContain('mail_send');
  });

  it('successive recreations with different session overrides never re-enable user disables', async () => {
    // Long-running session where multiple sub-agent isolations come and go.
    // Even after a recreate that clears excludeTools, the user's
    // Tool-Toggles must remain in force.
    const engine = await createEngineWithDisabledTools(['mail_send']);
    const session = engine.createSession();

    session._recreateAgent({ excludeTools: ['spawn_agent'] });
    expect(lastAgentExcludeTools()).toContain('mail_send');
    expect(lastAgentExcludeTools()).toContain('spawn_agent');

    session._recreateAgent({}); // session-level isolation lifted
    const exclude = lastAgentExcludeTools();
    expect(exclude).toContain('mail_send'); // user disable still in force
    expect(exclude).not.toContain('spawn_agent'); // session disable correctly lifted
  });
});

/**
 * Follow-up chip recovery — the WIRING, not the behaviour.
 *
 * Lives in this file because it needs the same thing the tests above need: a
 * real Engine + Session with the heavy dependencies mocked, so `_createAgent`
 * actually runs and we can inspect what the Session handed the Agent.
 *
 * These exist because the first version of this feature shipped with twelve
 * green tests that all called the recovery method directly — so when the wiring
 * from `SessionOptions` through `agentOverrides` to `Agent.followUpFallback`
 * was severed at BOTH ends, the entire suite (9000 tests) stayed green and the
 * feature was silently dead. The behaviour is covered in
 * `agent-follow-up-fallback.test.ts`; what follows covers the chain that
 * decides whether that behaviour is ever reached.
 */
describe('followUpFallback wiring: SessionOptions → agentOverrides → Agent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRegister.mockReturnThis();
    currentUserConfig = {};
  });

  /** The flag lands on the Agent INSTANCE (not the ctor config), so read it back. */
  function agentFlag(session: import('./session.js').Session): boolean | undefined {
    const inner = session as unknown as { agent: { followUpFallback?: boolean } | null };
    return inner.agent?.followUpFallback;
  }

  it('a Web-UI session (followUpFallback: true) reaches the Agent', async () => {
    const engine = await createEngineWithDisabledTools(undefined);
    const session = engine.createSession({ followUpFallback: true });
    expect(agentFlag(session)).toBe(true);
  });

  it('a session that did NOT ask for it leaves the Agent default-off (CLI / headless)', async () => {
    const engine = await createEngineWithDisabledTools(undefined);
    const session = engine.createSession();
    // Not `undefined`-tolerant on purpose: the Agent field defaults to false, and
    // a surface that never asked must never pay for a recovery call.
    expect(agentFlag(session)).toBeFalsy();
  });

  it('SURVIVES a rebuild — the flag is session identity, not a per-rebuild option', async () => {
    // `_recreateAgent` rebuilds the Agent on a registry hot-reload, a provider
    // swap, a tier change. It reconstructs `agentOverrides` field by field, so a
    // flag omitted from that list is silently dropped and the thread stops
    // recovering chips mid-conversation.
    const engine = await createEngineWithDisabledTools(undefined);
    const session = engine.createSession({ followUpFallback: true });
    session._recreateAgent({});
    expect(agentFlag(session)).toBe(true);
  });

  it('a rebuild does not INVENT it for a session that never asked', async () => {
    const engine = await createEngineWithDisabledTools(undefined);
    const session = engine.createSession();
    session._recreateAgent({});
    expect(agentFlag(session)).toBeFalsy();
  });
});

/**
 * The SAME chain for the turn-end capture pass, and it is here for the same reason
 * twice over: the sibling above was written after a severed wiring shipped green, and
 * the capture pass then repeated the failure in a WORSE form — the surface opt-in was
 * never written at all, so `http-api.ts` had `followUpFallback: true` and no
 * `captureFallback` line beside it. Seventeen green behaviour tests, a flag that was
 * false in every production process, and nothing to say so.
 *
 * The last test is the one that would have caught it: it asserts the Web-UI surface
 * actually asks. A wiring test that only proves `createSession({captureFallback:true})`
 * works proves nothing about whether anyone passes it.
 */
describe('captureFallback wiring: SessionOptions → agentOverrides → Agent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRegister.mockReturnThis();
    currentUserConfig = {};
  });

  function captureFlag(session: import('./session.js').Session): boolean | undefined {
    const inner = session as unknown as { agent: { captureFallback?: boolean } | null };
    return inner.agent?.captureFallback;
  }

  it('a Web-UI session (captureFallback: true) reaches the Agent', async () => {
    const engine = await createEngineWithDisabledTools(undefined);
    const session = engine.createSession({ captureFallback: true });
    expect(captureFlag(session)).toBe(true);
  });

  it('a session that did NOT ask for it leaves the Agent default-off', async () => {
    // Also the spawned-child case: a fan-out of three researchers must not each run
    // a paid extraction pass on top of the parent's.
    const engine = await createEngineWithDisabledTools(undefined);
    const session = engine.createSession();
    expect(captureFlag(session)).toBeFalsy();
  });

  it('SURVIVES a rebuild — a tier change mid-thread must not stop the capture', async () => {
    const engine = await createEngineWithDisabledTools(undefined);
    const session = engine.createSession({ captureFallback: true });
    session._recreateAgent({});
    expect(captureFlag(session)).toBe(true);
  });

  it('a rebuild does not INVENT it for a session that never asked', async () => {
    const engine = await createEngineWithDisabledTools(undefined);
    const session = engine.createSession();
    session._recreateAgent({});
    expect(captureFlag(session)).toBeFalsy();
  });

  it('the Web-UI SURFACE asks for it — the half that was actually missing', () => {
    // Source-read, not a session drive: this asserts that the HTTP surface passes the
    // option at all. Every test above can be green while no caller ever opts in, which
    // is exactly the state this branch was in until an adversarial round counted the
    // callers. Pinned next to its sibling so the two cannot drift apart again.
    const src = readFileSync(path.join(__dirname, '../server/http-api.ts'), 'utf8');
    expect(src, 'http-api no longer opts the Web-UI session into follow-up recovery')
      .toMatch(/followUpFallback:\s*true/);
    expect(src, 'http-api does not opt the Web-UI session into turn-end capture — the pass is DEAD in production')
      .toMatch(/captureFallback:\s*true/);
  });
});

describe('a Tool Toggles change reaches an open session', () => {
  // A session rebuilds its Agent only when the engine's config version moves. The toggle used to
  // leave it in place: the next turn of an open thread still ran on an agent that had the tool.
  beforeEach(() => {
    vi.clearAllMocks();
    mockRegister.mockReturnThis();
    currentUserConfig = {};
  });

  it('the next turn after disabling a tool runs on an agent that excludes it', async () => {
    const engine = await createEngineWithDisabledTools([]);
    const session = engine.createSession();
    await session.run('first');
    expect(lastAgentExcludeTools()).not.toContain('web_research');

    currentUserConfig = { disabled_tools: ['web_research'] };
    await engine.reloadUserConfig();
    await session.run('second');
    expect(lastAgentExcludeTools()).toContain('web_research');
  });

  it('rebuilds on a change to another field the agent is built from, not only disabled_tools', async () => {
    // The session reads more than the tool list when it builds the agent (context window, prompt
    // shape, memory flags). The whole config is compared, so any of them takes effect.
    const engine = await createEngineWithDisabledTools([]);
    const session = engine.createSession();
    await session.run('first');
    const before = agentCtor.mock.calls.length;

    currentUserConfig = { disabled_tools: [], max_context_window_tokens: 200_000 };
    await engine.reloadUserConfig();
    await session.run('second');
    expect(agentCtor.mock.calls.length).toBe(before + 1);
  });

  it('keeps the conversation taint latch across the rebuild a toggle triggers', async () => {
    // A rebuild is one Settings save away, in the middle of a thread that may have read
    // untrusted content. The latch arms the durable-write gate, and history alone cannot
    // re-derive it after a compaction, a workflow or a spawn.
    const engine = await createEngineWithDisabledTools([]);
    const session = engine.createSession();
    await session.run('first');
    const instances = (Agent as unknown as { mock: { instances: Array<{ conversationSawUntrusted: boolean }> } }).mock.instances;
    instances.at(-1)!.conversationSawUntrusted = true; // the thread has read untrusted content

    currentUserConfig = { disabled_tools: ['web_research'] };
    await engine.reloadUserConfig();
    await session.run('second');
    expect(lastAgentExcludeTools()).toContain('web_research'); // it did rebuild
    expect(instances.at(-1)!.conversationSawUntrusted).toBe(true);
  });

  it.each([
    ['setModel', (s: Session) => { s.setModel('fast'); }],
    ['setEffort', (s: Session) => { s.setEffort('high'); }],
    ['setThinking', (s: Session) => { s.setThinking({ type: 'adaptive' }); }],
    ['reloadUserConfig', async (s: Session) => { await s.reloadUserConfig(); }],
  ] as const)('keeps the taint latch across a %s rebuild too', async (_name, rebuild) => {
    // Every rebuild that keeps the conversation goes through one helper; each entry point is
    // pinned on its own, so a site that went back to a bare rebuild fails here.
    const engine = await createEngineWithDisabledTools([]);
    const session = engine.createSession();
    const instances = (Agent as unknown as { mock: { instances: Array<{ conversationSawUntrusted: boolean }> } }).mock.instances;
    const before = instances.length;
    instances.at(-1)!.conversationSawUntrusted = true;

    await rebuild(session);
    expect(instances.length).toBeGreaterThan(before); // it did rebuild
    expect(instances.at(-1)!.conversationSawUntrusted).toBe(true);
  });

  it('does not taint a clean thread on that rebuild', async () => {
    const engine = await createEngineWithDisabledTools([]);
    const session = engine.createSession();
    await session.run('first');
    const instances = (Agent as unknown as { mock: { instances: Array<{ conversationSawUntrusted: boolean }> } }).mock.instances;

    currentUserConfig = { disabled_tools: ['web_research'] };
    await engine.reloadUserConfig();
    await session.run('second');
    expect(lastAgentExcludeTools()).toContain('web_research');
    expect(instances.at(-1)!.conversationSawUntrusted).toBe(false);
  });

  it('a reload that changes nothing does not rebuild the agent', async () => {
    // The control: without it, a version bump on every reload would pass the case above.
    const engine = await createEngineWithDisabledTools(['mail_send']);
    const session = engine.createSession();
    await session.run('first');
    const before = agentCtor.mock.calls.length;

    currentUserConfig = { disabled_tools: ['mail_send'] };
    await engine.reloadUserConfig();
    await session.run('second');
    expect(agentCtor.mock.calls.length).toBe(before);
  });
});


/**
 * The tool lock follows the principal of the RUN, onto whichever agent sends (PRD
 * customer-granted-operator-access D1, §3.13). The real Agent applies the lock from its
 * `principal` (agent.test.ts, "mandate tool lock"); what this file pins is that the agent
 * that sends carries the right one, through the three ways a session reaches a send with
 * an agent the run did not build: an agent kept from an earlier run, a rebuild in the middle
 * of the run, and the compaction summary run, which names no principal.
 */
describe('request principal: every agent that sends carries the run\'s principal', () => {
  const MANDATE = Object.freeze({ kind: 'mandate' as const, email: 'setup@example.org' });
  const OWNER = Object.freeze({ kind: 'owner' as const });
  type Inst = { principal: unknown; sentWith: unknown[] };
  const instances = (): Inst[] => (Agent as unknown as { mock: { instances: Inst[] } }).mock.instances;
  const allSends = (): unknown[] => instances().flatMap(i => i.sentWith);
  // A run of the mandate writes only into a conversation of the mandate's (`Session.run`); the
  // store here sits on a mocked database that finds no row, so the row is given.
  const threadIsTheMandates = (engine: Engine): void => {
    vi.spyOn(engine.getThreadStore()!, 'getThread').mockReturnValue({ created_by: principalTag(MANDATE) } as never);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockRegister.mockReturnThis();
    currentUserConfig = {};
  });

  it('a mandate run reuses the agent an owner run built, and sends under the mandate', async () => {
    const engine = await createEngineWithDisabledTools([]);
    const session = engine.createSession();
    threadIsTheMandates(engine);
    await session.run('owner turn', { principal: OWNER });
    const built = agentCtor.mock.calls.length;
    await session.run('mandate turn', { principal: MANDATE });
    // No rebuild happened in between: the lock must reach the agent the session kept.
    expect(agentCtor.mock.calls.length).toBe(built);
    expect(instances().at(-1)!.sentWith.at(-1)).toEqual(MANDATE);
  });

  it('a run that names no principal keeps the one before — it never reads as the owner', async () => {
    // The compaction summary run is the caller that names none (session.ts, `compact`).
    const engine = await createEngineWithDisabledTools([]);
    const session = engine.createSession();
    threadIsTheMandates(engine);
    await session.run('mandate turn', { principal: MANDATE });
    await session.run('summary', { internal: true, noTools: true });
    expect(allSends()).toEqual([MANDATE, MANDATE]);
  });

  it('a rebuild in the middle of a principal-less run (the compaction tier swap) keeps the lock', async () => {
    // `modelTier` rebuilds the agent before the send and again in the finally — the shape of
    // the compaction summary run. Both new agents must be built for the mandate: the second
    // one outlives the run and is the agent the session keeps.
    const engine = await createEngineWithDisabledTools([]);
    const session = engine.createSession();
    threadIsTheMandates(engine);
    await session.run('mandate turn', { principal: MANDATE });
    const before = agentCtor.mock.calls.length;
    await session.run('summary', { internal: true, noTools: true, modelTier: 'fast' });
    const rebuilt = instances().slice(before);
    expect(rebuilt.length, 'the tier override rebuilds the agent').toBeGreaterThanOrEqual(2);
    for (const agent of rebuilt) expect(agent.principal).toEqual(MANDATE);
    expect(allSends().at(-1)).toEqual(MANDATE);
  });

  it('a rebuild between runs (a model switch) stays locked until a run names the owner', async () => {
    const engine = await createEngineWithDisabledTools([]);
    const session = engine.createSession();
    threadIsTheMandates(engine);
    await session.run('mandate turn', { principal: MANDATE });
    session._recreateAgent({});
    expect(instances().at(-1)!.principal).toEqual(MANDATE);
    await session.run('owner turn', { principal: OWNER });
    expect(allSends().at(-1)).toEqual(OWNER);
  });

  it('a session built for a mandate builds its first agent for the mandate', async () => {
    const engine = await createEngineWithDisabledTools([]);
    engine.createSession({ principal: MANDATE });
    expect(instances().at(-1)!.principal).toEqual(MANDATE);
  });

  it('control: a session nobody named stays the owner\'s', async () => {
    const engine = await createEngineWithDisabledTools([]);
    const session = engine.createSession();
    await session.run('turn');
    expect(allSends()).toEqual([OWNER]);
  });
});

/**
 * A config without `provider` and a key saved only in the store (the empty chat's key form):
 * the chat's agent gets that key, with nothing in the environment. Before, the session chose no
 * slot for an unset provider and the agent was built without a key. Same Engine + Session harness
 * as `session-disabled-tools-invariant.test.ts`; the store's answer is set per test.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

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
import { Agent } from './agent.js';
import { ANTHROPIC_KEY_PREFIX } from './llm/anthropic-key-shape.js';

const STORED_KEY = `${ANTHROPIC_KEY_PREFIX}${'s'.repeat(32)}`;
const agentCtor = Agent as unknown as { mock: { calls: Array<Array<{ apiKey?: string | undefined }>> } };

async function chatAgentKey(config: LynoxUserConfig): Promise<string | undefined> {
  currentUserConfig = config;
  const engine = new Engine({} as import('../types/index.js').LynoxConfig);
  await engine.init();
  const store = engine.getSecretStore();
  expect(store, 'the engine has a secret store').not.toBeNull();
  vi.spyOn(store!, 'resolve').mockImplementation((name: string) => (name === 'ANTHROPIC_API_KEY' ? STORED_KEY : null));
  engine.createSession();
  const lastCall = agentCtor.mock.calls.at(-1);
  expect(lastCall, 'Agent constructor was never called').toBeDefined();
  return lastCall![0]?.apiKey;
}

describe('the chat agent of a config without provider gets the stored Anthropic key', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRegister.mockReturnThis();
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('ANTHROPIC_BASE_URL', '');
    vi.stubEnv('LYNOX_BILLING_TIER', '');
    vi.stubEnv('LYNOX_CUSTOM_ENDPOINT_ACCEPTED', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('builds the agent with the stored key', async () => {
    expect(await chatAgentKey({})).toBe(STORED_KEY);
  });

  it('builds it without the key when the base URL is another host', async () => {
    expect(await chatAgentKey({
      api_base_url: 'https://llm-proxy.example.com',
      accepted_custom_endpoints: [{ host: 'llm-proxy.example.com', accepted_at: '2026-12-27T00:00:00.000Z' }],
    })).toBeUndefined();
  });
});

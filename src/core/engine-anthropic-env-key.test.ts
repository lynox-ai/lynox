import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * The engine copies the Anthropic key it resolved into `process.env.ANTHROPIC_API_KEY` for
 * SDK instances built without a base URL; those go to `ANTHROPIC_BASE_URL`, else to
 * api.anthropic.com. A key resolved for a proxy named in config.json is copied there only
 * when it has the Anthropic key form: otherwise (a) such an instance would send it to
 * Anthropic, and (b) the copy would outrank the stored value's check once the proxy is gone.
 * Mocks as in `engine-endpoint-reload-gate.test.ts`; the real resolver is used for (b).
 */

// ── Mocks (as in engine-endpoint-reload-gate.test.ts) ──

const mockLoadConfig = vi.fn();
vi.mock('./config.js', () => ({
  loadConfig: () => mockLoadConfig(),
  getLynoxDir: () => '/tmp/lynox-test',
  setVaultApiKeyExists: vi.fn(),
}));

const mockResolveProviderApiKey = vi.fn();
vi.mock('./llm/provider-keys.js', () => ({
  resolveProviderApiKey: (opts: unknown) => mockResolveProviderApiKey(opts),
}));

const mockCreateLLMClient = vi.fn();
const mockInitLLMProvider = vi.fn().mockResolvedValue(undefined);
vi.mock('./llm-client.js', () => ({
  createLLMClient: (opts: unknown) => mockCreateLLMClient(opts),
  initLLMProvider: (provider: unknown) => mockInitLLMProvider(provider),
  getActiveProvider: vi.fn().mockReturnValue('anthropic'),
  isCustomProvider: vi.fn().mockReturnValue(false),
}));

vi.mock('../types/index.js', async () => {
  const actual = await vi.importActual<typeof import('../types/index.js')>('../types/index.js');
  return {
    ...actual,
    setOpenAIModelResolver: vi.fn(),
    getOpenAIModelMap: vi.fn().mockReturnValue(new Map()),
  };
});

vi.mock('../tools/builtin/index.js', () => ({
  bashTool: { name: 'bash' },
  readFileTool: { name: 'read_file' },
  writeFileTool: { name: 'write_file' },
  memoryStoreTool: { name: 'memory_store' },
  memoryRecallTool: { name: 'memory_recall' },
  memoryDeleteTool: { name: 'memory_delete' },
  memoryUpdateTool: { name: 'memory_update' },
  memoryListTool: { name: 'memory_list' },
  memoryPromoteTool: { name: 'memory_promote' },
  spawnAgentTool: { name: 'spawn_agent' },
  askUserTool: { name: 'ask_user' },
  askSecretTool: { name: 'ask_secret' },
  batchFilesTool: { name: 'batch_files' },
  httpRequestTool: { name: 'http_request' },
  runWorkflowTool: { name: 'run_workflow' },
  updateWorkflowTool: { name: 'update_workflow_steps' },
  exportWorkflowTool: { name: 'export_workflow' },
  importWorkflowTool: { name: 'import_workflow' },
  diagnoseWorkflowTool: { name: 'diagnose_workflow_run' },
  taskCreateTool: { name: 'task_create' },
  taskUpdateTool: { name: 'task_update' },
  taskListTool: { name: 'task_list' },
  planTaskTool: { name: 'plan_task' },
  dataStoreCreateTool: { name: 'data_store_create' },
  dataStoreInsertTool: { name: 'data_store_insert' },
  dataStoreQueryTool: { name: 'data_store_query' },
  dataStoreListTool: { name: 'data_store_list' },
  dataStoreDeleteTool: { name: 'data_store_delete' },
  dataStoreDropTool: { name: 'data_store_drop' },
  saveWorkflowTool: { name: 'save_workflow' },
  apiSetupTool: { name: 'api_setup' },
  artifactSaveTool: { name: 'artifact_save' },
  artifactListTool: { name: 'artifact_list' },
  artifactDeleteTool: { name: 'artifact_delete' },
  artifactHistoryTool: { name: 'artifact_history' },
  artifactRestoreTool: { name: 'artifact_restore' },
  recallToolResultTool: { name: 'recall_tool_result' },
  calendarReadTool: { definition: { name: 'calendar_read' }, handler: vi.fn() },
  CALENDAR_FEED_PREFIX: 'CALENDAR_FEED_',
  suggestFollowUpsTool: { name: 'suggest_follow_ups' },
}));

vi.mock('./tool-context.js', () => ({
  createToolContext: vi.fn().mockReturnValue({}),
  // A reload re-applies the egress settings onto the ToolContext.
  applyEnforceHttps: vi.fn(),
  applyNetworkPolicy: vi.fn(),
}));

// Import AFTER mocks.
import { Engine } from './engine.js';
import { ANTHROPIC_KEY_PREFIX, resetEngineAnthropicEnvCopyForTests } from './llm/anthropic-key-shape.js';
import type { LynoxConfig, LynoxUserConfig } from '../types/index.js';

const FOREIGN = 'placeholder-proxy-key-0000000000000000';
const ANTHROPIC_SHAPED = `${ANTHROPIC_KEY_PREFIX}${'A'.repeat(40)}`;
const PROXY = 'https://llm-proxy.example.com';

const PROXY_CONFIG: LynoxUserConfig = {
  provider: 'anthropic',
  api_base_url: PROXY,
  accepted_custom_endpoints: [{ host: 'llm-proxy.example.com', accepted_at: '2026-12-05T00:00:00.000Z' }],
};

/** Build an engine, then reload its credentials with `config` and the resolver answering `key`. */
async function reloadWith(config: LynoxUserConfig, key: string): Promise<Engine> {
  mockLoadConfig.mockReturnValue({ provider: 'anthropic' });
  mockResolveProviderApiKey.mockReturnValue(undefined);
  const engine = new Engine({ model: 'balanced' } satisfies LynoxConfig);
  mockLoadConfig.mockReturnValue(config);
  mockResolveProviderApiKey.mockReturnValue(key);
  await engine.reloadCredentials();
  return engine;
}

describe('Engine — the resolved Anthropic key goes into the environment only where it may be sent', () => {
  beforeEach(() => {
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('ANTHROPIC_BASE_URL', '');
    vi.stubEnv('LYNOX_CUSTOM_ENDPOINT_ACCEPTED', '');
    mockCreateLLMClient.mockReset();
    mockCreateLLMClient.mockImplementation(() => ({ _provider: 'mock', beta: { messages: { stream: vi.fn() } } }));
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    mockLoadConfig.mockReset();
    mockResolveProviderApiKey.mockReset();
    resetEngineAnthropicEnvCopyForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('(a) does not put a proxy key into the environment, where a client without a base URL sends it to Anthropic', async () => {
    await reloadWith(PROXY_CONFIG, FOREIGN);
    expect(process.env['ANTHROPIC_API_KEY']).toBe('');
  });

  it('(b) leaves no environment copy that would outrank the stored value once the proxy is gone', async () => {
    await reloadWith(PROXY_CONFIG, FOREIGN);
    const { resolveProviderApiKey } = await vi.importActual<typeof import('./llm/provider-keys.js')>('./llm/provider-keys.js');
    const store = { resolve: (n: string) => (n === 'ANTHROPIC_API_KEY' ? FOREIGN : null) };
    expect(resolveProviderApiKey({ provider: 'anthropic', apiBaseURL: 'https://api.anthropic.com', secretStore: store })).toBeUndefined();
  });

  it('CONTROL: an Anthropic key resolved for the proxy is still put into the environment', async () => {
    await reloadWith(PROXY_CONFIG, ANTHROPIC_SHAPED);
    expect(process.env['ANTHROPIC_API_KEY']).toBe(ANTHROPIC_SHAPED);
  });

  it('CONTROL: a proxy key is put into the environment when ANTHROPIC_BASE_URL sends those clients to the proxy too', async () => {
    vi.stubEnv('ANTHROPIC_BASE_URL', PROXY);
    await reloadWith(PROXY_CONFIG, FOREIGN);
    expect(process.env['ANTHROPIC_API_KEY']).toBe(FOREIGN);
  });

  it('a copy made for the proxy is checked as a stored value: none of it goes to api.anthropic.com', async () => {
    vi.stubEnv('ANTHROPIC_BASE_URL', PROXY);
    await reloadWith(PROXY_CONFIG, FOREIGN);
    const { resolveProviderApiKey } = await vi.importActual<typeof import('./llm/provider-keys.js')>('./llm/provider-keys.js');
    expect(resolveProviderApiKey({ provider: 'anthropic', apiBaseURL: 'https://api.anthropic.com', secretStore: null })).toBeUndefined();
    expect(resolveProviderApiKey({ provider: 'anthropic', apiBaseURL: PROXY, secretStore: null })).toBe(FOREIGN);
  });

  it('a key handed to setApiKey reaches the raw readers, and a client built from it sends nothing', async () => {
    const engine = await reloadWith({ provider: 'anthropic' }, ANTHROPIC_SHAPED);
    engine.setApiKey(FOREIGN);
    const { apiKey, apiBaseURL, provider } = engine.getApiConfig();
    const { createLLMClient, STORED_KEY_NOT_ANTHROPIC } = await vi.importActual<typeof import('./llm-client.js')>('./llm-client.js');
    const client = createLLMClient({ provider, apiKey, apiBaseURL });
    expect(() => client.messages.create({ model: 'm', max_tokens: 1, messages: [] })).toThrow(STORED_KEY_NOT_ANTHROPIC);
  });

  it.each([
    ['openai', { provider: 'openai', api_base_url: 'https://api.mistral.ai/v1', openai_model_id: 'mistral-large-latest' }],
    ['custom', { provider: 'custom', api_base_url: PROXY, accepted_custom_endpoints: PROXY_CONFIG.accepted_custom_endpoints }],
  ] as const)('does not put a key resolved for %s into the environment', async (_provider, config) => {
    vi.stubEnv('ANTHROPIC_BASE_URL', PROXY);
    await reloadWith(config as LynoxUserConfig, FOREIGN);
    expect(process.env['ANTHROPIC_API_KEY']).toBe('');
  });

  it('CONTROL: a key the user set in the environment is theirs and is not checked', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', FOREIGN);
    const { resolveProviderApiKey } = await vi.importActual<typeof import('./llm/provider-keys.js')>('./llm/provider-keys.js');
    expect(resolveProviderApiKey({ provider: 'anthropic', apiBaseURL: 'https://api.anthropic.com', secretStore: null })).toBe(FOREIGN);
  });
});

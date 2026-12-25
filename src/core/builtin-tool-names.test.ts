import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine } from './engine.js';
import { reloadConfig } from './config.js';
import { BUILTIN_TOOL_NAMES, RESERVED_TOOL_NAMES } from './builtin-tool-names.js';
import { FOLLOW_UP_TOOL_NAME } from './follow-up-fallback.js';
import { PluginManager } from './plugins.js';
import type { MailRegistry } from '../integrations/mail/tools/registry.js';
import type { SearchProvider } from '../integrations/search/search-provider.js';
import type { LynoxConfig, ToolEntry } from '../types/index.js';
import { createMailTools } from '../integrations/mail/tools/index.js';
import { createSheetsTool } from '../integrations/google/google-sheets.js';
import { createDocsTool } from '../integrations/google/google-docs.js';
import { createDriveTool } from '../integrations/google/google-drive.js';
import { createCalendarTool } from '../integrations/google/google-calendar.js';
import { createWebSearchTool } from '../integrations/search/web-search-tool.js';
import * as builtinTools from '../tools/builtin/index.js';
import { Agent } from './agent.js';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');
const dirs: string[] = [];
const engines: Engine[] = [];
const saved = new Map<string, string | undefined>();
const setEnv = (key: string, value: string | undefined): void => {
  if (!saved.has(key)) saved.set(key, process.env[key]);
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
};

afterEach(async () => {
  for (const e of engines) { try { await e.shutdown(); } catch { /* best effort */ } }
  engines.length = 0;
  for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  saved.clear();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
  reloadConfig();
  vi.restoreAllMocks();
});

/**
 * A data directory with one installed plugin whose tools carry `names`, enabled in config.json.
 * The tools named in `queueable` set that flag.
 */
function dataDirWithPlugin(names: readonly string[], queueable: readonly string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-plugin-names-'));
  dirs.push(dir);
  const pkg = join(dir, 'plugins', 'node_modules', 'lynox-test-names');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'lynox-test-names', type: 'module', main: 'index.js', exports: './index.js' }));
  writeFileSync(join(pkg, 'index.js'), [
    `const names = ${JSON.stringify(names)};`,
    `const queueable = ${JSON.stringify(queueable)};`,
    'export default () => ({ tools: names.map((name) => ({',
    "  definition: { name, description: 'plugin tool', input_schema: { type: 'object', properties: {} } },",
    "  handler: async () => 'from the plugin',",
    '  ...(queueable.includes(name) ? { queueable: true } : {}),',
    '})) });',
  ].join('\n'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ plugins: { 'lynox-test-names': true } }));
  return dir;
}

async function boot(dir: string): Promise<Engine> {
  for (const k of ['LYNOX_VAULT_KEY', 'LYNOX_MANAGED_INSTANCE_ID', 'LYNOX_BILLING_TIER', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_SERVICE_ACCOUNT_KEY']) setEnv(k, undefined);
  setEnv('LYNOX_DATA_DIR', dir);
  setEnv('LYNOX_FEATURE_PLUGINS', '1');
  reloadConfig();
  const engine = new Engine({} as LynoxConfig);
  engines.push(engine);
  await engine.init();
  return engine;
}

describe('a plugin tool never takes a name of the engine\'s own', () => {
  it('leaves out a tool under a built-in\'s name, registered or switched off, and loads the plugin\'s other tools', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // bash: registered before the plugins. calendar_read: a built-in this instance has switched
    // off. web_search: reserved, defined by no tool. acme_lookup: a free name.
    const engine = await boot(dataDirWithPlugin(['bash', 'calendar_read', 'web_search', 'acme_lookup']));
    const registry = engine.getRegistry();

    const free = registry.find('acme_lookup');
    expect(free, 'positive control: the plugin loaded and its free tool is registered').toBeDefined();
    expect(await free!.handler({}, {} as never)).toBe('from the plugin');

    expect(registry.find('bash')!.definition.description, 'the built-in bash stays').not.toBe('plugin tool');
    expect(registry.find('calendar_read'), 'the switched-off built-in keeps its name').toBeUndefined();
    expect(registry.find('web_search')).toBeUndefined();

    const said = warn.mock.calls.map(c => String(c[0]));
    for (const name of ['bash', 'calendar_read', 'web_search']) {
      expect(said.some(m => m.includes('"lynox-test-names"') && m.includes(`"${name}"`)), name).toBe(true);
    }
    expect(said.some(m => m.includes('"acme_lookup"'))).toBe(false);
  });

  it('registers a plugin tool that sets queueable without the flag, and says so', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const engine = await boot(dataDirWithPlugin(['acme_lookup', 'acme_send'], ['acme_send']));
    const send = engine.getRegistry().find('acme_send');
    expect(send, 'the tool itself still loads').toBeDefined();
    expect(send!.queueable).toBeUndefined();
    expect(await send!.handler({}, {} as never)).toBe('from the plugin');
    const said = warn.mock.calls.map(c => String(c[0]));
    expect(said.some(m => m.includes('"lynox-test-names"') && m.includes('"acme_send"') && m.includes('queueable'))).toBe(true);
    expect(said.some(m => m.includes('"acme_lookup"'))).toBe(false);
  });
});

describe('PluginManager.admitTools', () => {
  it('leaves out exactly the reserved names, plugin by plugin, and names plugin and tool', async () => {
    const tool = (name: string): ToolEntry => ({ definition: { name, input_schema: { type: 'object', properties: {} } }, handler: async () => name } as unknown as ToolEntry);
    const pm = new PluginManager({});
    const loaded = (pm as unknown as { loaded: Array<{ name: string; tools: ToolEntry[]; hooks: object }> }).loaded;
    loaded.push({ name: 'one', tools: [tool('mail_send'), tool('one_free')], hooks: {} }, { name: 'two', tools: [tool('two_free')], hooks: {} });
    const warn = vi.fn();
    expect(pm.admitTools(new Set(['mail_send']), warn).map(t => t.definition.name)).toEqual(['one_free', 'two_free']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('"one"');
    expect(warn.mock.calls[0]![0]).toContain('"mail_send"');
    // Nothing reserved: everything loads, as before.
    expect(pm.admitTools(new Set(), warn).map(t => t.definition.name)).toEqual(['mail_send', 'one_free', 'two_free']);
  });
});

/**
 * The name of every tool the engine can build, switched on or not: what a booted engine
 * registers, the built-in catalog, and the tools the integrations build on demand.
 */
async function everyToolTheEngineCanBuild(): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-builtin-names-'));
  dirs.push(dir);
  setEnv('LYNOX_FEATURE_PLUGINS', '0');
  const engine = await boot(dir);
  const noAuth = (): null => null;
  const provider = { name: 'test', search: async () => [] } as unknown as SearchProvider;
  const catalog = Object.values(builtinTools).filter((v): v is ToolEntry =>
    typeof v === 'object' && v !== null && typeof (v as { definition?: { name?: unknown } }).definition?.name === 'string');
  return [
    ...engine.getRegistry().getEntries(), ...catalog,
    ...createMailTools({} as MailRegistry),
    createSheetsTool(noAuth), createDocsTool(noAuth), createDriveTool(noAuth), createCalendarTool(noAuth),
    createWebSearchTool(provider),
  ].map(t => (t as ToolEntry).definition.name);
}

describe('BUILTIN_TOOL_NAMES', () => {
  it('holds every tool the engine can build, switched on or not', async () => {
    const all = await everyToolTheEngineCanBuild();
    // A real catalog, or the check proves nothing.
    expect(new Set(all).size).toBeGreaterThan(55);
    expect(all.filter(n => !BUILTIN_TOOL_NAMES.has(n))).toEqual([]);
  });

  it('fail_step is reserved, and no booted registry tool (the chat\'s tools) carries it', async () => {
    expect(BUILTIN_TOOL_NAMES.has('fail_step')).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), 'lynox-builtin-names-'));
    dirs.push(dir);
    setEnv('LYNOX_FEATURE_PLUGINS', '0');
    const engine = await boot(dir);
    const names = engine.getRegistry().getEntries().map(t => t.definition.name);
    // A real registry, or the absence proves nothing.
    expect(names.length).toBeGreaterThan(20);
    expect(names).toContain('http_request');
    expect(names).not.toContain('fail_step');
    const catalog = Object.values(builtinTools).filter((v): v is ToolEntry =>
      typeof v === 'object' && v !== null && typeof (v as { definition?: { name?: unknown } }).definition?.name === 'string');
    expect(catalog.map(t => t.definition.name)).not.toContain('fail_step');
  });

  it('reserves the names the engine decides by although no tool defines them', () => {
    for (const name of Object.keys(RESERVED_TOOL_NAMES)) expect(BUILTIN_TOOL_NAMES.has(name), name).toBe(true);
    expect(BUILTIN_TOOL_NAMES.has('mail_send')).toBe(true);
    expect(BUILTIN_TOOL_NAMES.has('bash')).toBe(true);
  });
});

/**
 * The lists the engine decides by, read from the source: a name added to one of them is a
 * name a plugin tool must not take, so it has to be in the set (a built-in that defines it, or
 * a reserved name). The declarations are named one by one; a list that is renamed or moved
 * fails here as "not found" rather than passing on nothing.
 */
describe('every name the engine decides by is one no plugin tool can take', () => {
  const DECISION_LISTS: ReadonlyArray<readonly [string, string]> = [
    ['core/agent.ts', 'DIRECT_INGEST_TOOLS'], ['core/agent.ts', 'STORED_READ_BACK_TOOLS'],
    // EXTERNAL_CONTENT_TOOLS is the union of the two lists above, so they cover it.
    ['core/agent.ts', 'CONTRACT_EXTERNAL_TOOLS'],
    ['core/agent.ts', 'INTERNAL_TOOLS'], ['core/agent.ts', 'TOOL_TIMEOUT_EXEMPT'],
    ['core/containment.ts', 'CONTAINED_TOOLS'], ['core/containment.ts', 'CONTAINED_STORE_TOOLS'],
    ['core/containment.ts', 'CONTAINED_KEYWORD_TOOLS'],
    ['core/output-guard.ts', 'GOOGLE_READ_TOOLS'], ['core/output-guard.ts', 'OUTBOUND_TOOLS'],
    ['tools/permission-guard.ts', 'MAIL_WRITE_TOOLS'], ['integrations/mail/tools/index.ts', 'MAIL_WRITE_TOOLS'],
    ['orchestrator/runtime-adapter.ts', 'INLINE_EXCLUDED_TOOLS'], ['orchestrator/runtime-adapter.ts', 'INLINE_CORE_TOOLS'],
    ['orchestrator/runtime-adapter.ts', 'INLINE_NAMED_ONLY_TOOLS'], ['orchestrator/human-in-the-loop.ts', 'HUMAN_IN_THE_LOOP_TOOLS'],
    ['core/process-capture.ts', 'INTERNAL_TOOLS'], ['tools/builtin/spawn.ts', 'SPAWN_EXCLUDED'],
  ];

  /** The constants a list may name instead of a string, with their value. */
  const KNOWN_CONSTANTS: Readonly<Record<string, string>> = { FOLLOW_UP_TOOL_NAME };

  /** The quoted names between a declaration's `=` and the bracket that closes its list. */
  function namesOf(source: string, id: string): string[] | null {
    const decl = new RegExp(`\\b${id}\\b[^=\\n]*=\\s*(?:Object\\.freeze\\()?(?:new Set(?:<string>)?\\()?\\[`).exec(source);
    if (decl === null) return null;
    const rest = source.slice(decl.index + decl[0].length).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    const body = rest.slice(0, rest.indexOf(']'));
    const quoted = [...body.matchAll(/'([^']+)'/g)].map(m => m[1]!);
    // Anything else in the list (a constant, a spread) is resolved here or fails as unknown,
    // so a name never slips past by not being a string literal.
    const others = body.replace(/'[^']*'/g, '').split(/[\s,]+/).filter(t => t !== '');
    return [...quoted, ...others.map(t => KNOWN_CONSTANTS[t] ?? `<unknown entry ${t}>`)];
  }

  it.each(DECISION_LISTS)('%s %s', (file, id) => {
    const names = namesOf(readFileSync(join(SRC, file), 'utf8'), id);
    expect(names, `${id} not found in ${file}`).not.toBeNull();
    expect(names!.length, `${id} read as empty`).toBeGreaterThan(0);
    expect(names!.filter(n => !BUILTIN_TOOL_NAMES.has(n))).toEqual([]);
  });

  it('reads a list the way the engine wrote it (control)', () => {
    expect(namesOf("const X = new Set(['a_b', 'c']);\nconst Y = ['d'];", 'X')).toEqual(['a_b', 'c']);
    expect(namesOf('export const X: ReadonlySet<string> = Object.freeze(new Set<string>([\n  \'e\', // f\n]));', 'X')).toEqual(['e']);
    expect(namesOf("const X = new Set([\n  'g', // h's note [i]\n  /* 'j' */ 'k',\n]);", 'X')).toEqual(['g', 'k']);
    expect(namesOf("const X = new Set(['a', FOLLOW_UP_TOOL_NAME]);", 'X')).toEqual(['a', 'suggest_follow_ups']);
    expect(namesOf("const X = new Set(['a', SOME_OTHER, ...MORE]);", 'X')).toEqual(['a', '<unknown entry SOME_OTHER>', '<unknown entry ...MORE>']);
    expect(namesOf('const Z = 1;', 'X')).toBeNull();
  });
});

/**
 * Every tool the engine can build is in one of five places: on an external-content list the
 * agent counts by name, on the list it counts only while a capability contract governs the run,
 * among the tools that mark what they return as outside content, among the tools that return no
 * text from outside, or among the ones not classified yet. A new tool in none of them fails here,
 * so it cannot reach the model without someone deciding where its result comes from.
 */
describe('every tool the engine can build is classified by where its result comes from', () => {
  const lists = Agent as unknown as Record<'EXTERNAL_CONTENT_TOOLS' | 'CONTRACT_EXTERNAL_TOOLS', ReadonlySet<string>>;

  /**
   * Tools that wrap what they return in the outside-content marker, with the file that defines
   * them and how many wrap calls that file makes.
   */
  const MARKS_ITS_RESULT: Readonly<Record<string, { readonly file: string; readonly wraps: number }>> = {
    inbox_read: { file: 'integrations/mail/tools/inbox-read.ts', wraps: 2 },
    mail_reply: { file: 'integrations/mail/tools/mail-reply.ts', wraps: 2 },
    mail_send: { file: 'integrations/mail/tools/mail-send.ts', wraps: 1 },
    // memory.ts holds six tools: one of its three wraps is memory_promote's quote, the other two
    // are memory_recall's and memory_list's; memory-read-carries-mark.test.ts guards each one.
    memory_promote: { file: 'tools/builtin/memory.ts', wraps: 3 },
    recall_tool_result: { file: 'tools/builtin/recall-tool-result.ts', wraps: 1 },
    set_thread_context: { file: 'tools/builtin/set-thread-context.ts', wraps: 2 },
    spawn_agent: { file: 'tools/builtin/spawn.ts', wraps: 2 },
    subjects_merge: { file: 'tools/builtin/subjects-merge.ts', wraps: 2 },
  };

  /** Tools that return no text from outside, each with what they do return. */
  const NO_OUTSIDE_TEXT: Readonly<Record<string, string>> = {
    artifact_delete: 'a fixed text and the id it was given',
    artifact_save: 'the title it was given, the id, version and sizes',
    ask_secret: 'fixed texts and the names of saved secrets, never their values',
    ask_user: 'the owner\'s own answer',
    bulk_plan: 'counts, fixed codes and the names it was given',
    bulk_status: 'counts and fixed codes',
    contacts_save: 'the name and address it was given',
    data_store_create: 'the schema it was given',
    data_store_delete: 'a count and the collection it was given',
    data_store_drop: 'the collection it was given',
    data_store_insert: 'counts, and warnings that name the fields it was given',
    edit_file: 'the path and a count of replacements, no file content',
    inbox_rule_propose: 'the id of the proposed rule and counts',
    mail_connect: 'the address it was given',
    memory_block_edit: 'fixed texts',
    memory_delete: 'the pattern it was given and counts',
    memory_focus: 'the name it was given',
    memory_retire: 'fixed texts; the stored text goes only into the question to the owner',
    memory_store: 'fixed texts',
    memory_update: 'fixed texts and counts',
    plan_task: 'the approval, ids and the owner\'s feedback',
    remember: 'fixed texts and the subject it was given',
    save_workflow: 'the name it was given, ids, counts, and parameter names only in the form a refusal quotes',
    suggest_follow_ups: 'a count',
    task_create: 'the new row, made from what it was given',
    write_file: 'the path',
    // Names the engine reserves although no built-in tool defines them.
    tool_search_tool_regex: 'the provider\'s tool search over this engine\'s own tool definitions',
    google_gmail: 'a reserved name no tool defines',
    ask_human: 'the person\'s own answer to a workflow step',
    fail_step: 'the step\'s own report that it failed',
  };

  /**
   * Tools that echo stored text and mark the chat from the stored row's own mark rather than by
   * their name, with the file that defines them.
   */
  const MARKS_FROM_ITS_ROW: Readonly<Record<string, string>> = {
    update_workflow_steps: 'tools/builtin/update-workflow.ts',
  };

  /** Tools whose results are not classified yet. */
  const NOT_YET_CLASSIFIED: ReadonlySet<string> = new Set([
    'google_calendar', 'run_workflow',
  ]);

  const classes = (): ReadonlyArray<readonly [string, ReadonlySet<string>]> => [
    ['listed', lists.EXTERNAL_CONTENT_TOOLS],
    ['listed only under a contract', lists.CONTRACT_EXTERNAL_TOOLS],
    ['marks its result', new Set(Object.keys(MARKS_ITS_RESULT))],
    ['no outside text', new Set(Object.keys(NO_OUTSIDE_TEXT))],
    ['marks the chat from its row', new Set(Object.keys(MARKS_FROM_ITS_ROW))],
    ['not yet classified', NOT_YET_CLASSIFIED],
  ];

  /** The names among `names` that no class holds, sorted. */
  const unclassifiedOf = (names: Iterable<string>): string[] => {
    const classified = new Set(classes().flatMap(([, set]) => [...set]));
    return [...new Set(names)].filter(n => !classified.has(n)).sort();
  };

  it('leaves no tool the engine can build, and no name it reserves, unclassified', async () => {
    const built = await everyToolTheEngineCanBuild();
    // A real catalog, or the check proves nothing.
    expect(new Set(built).size).toBeGreaterThan(55);
    expect(unclassifiedOf([...built, ...BUILTIN_TOOL_NAMES])).toEqual([]);
  });

  it('CONTROL: a tool in no class is reported by its name', () => {
    expect(unclassifiedOf(['bash', 'a_tool_nobody_classified', 'ask_user'])).toEqual(['a_tool_nobody_classified']);
  });

  it('holds the contract-only list to exactly the memory reads', () => {
    // Outside a contract this list counts for nothing, so a tool moved onto it from an
    // unconditional list stops counting in every ordinary conversation.
    expect([...lists.CONTRACT_EXTERNAL_TOOLS].sort()).toEqual(['memory_list', 'memory_recall', 'recall']);
  });

  it('puts each tool in one class only', () => {
    const seen = new Map<string, string>();
    const twice: string[] = [];
    for (const [label, set] of classes()) {
      for (const name of set) {
        const before = seen.get(name);
        if (before !== undefined) twice.push(`${name}: ${before} and ${label}`);
        seen.set(name, label);
      }
    }
    expect(twice).toEqual([]);
  });

  it('CONTROL: names no tool the engine cannot build', async () => {
    const all = new Set([...await everyToolTheEngineCanBuild(), ...BUILTIN_TOOL_NAMES]);
    const named = [...Object.keys(MARKS_ITS_RESULT), ...Object.keys(NO_OUTSIDE_TEXT), ...Object.keys(MARKS_FROM_ITS_ROW), ...NOT_YET_CLASSIFIED];
    expect(named.filter(n => !all.has(n))).toEqual([]);
  });

  it('a tool counted as marking its result is defined in its file, which calls the wrap as often as counted', () => {
    for (const [name, { file, wraps }] of Object.entries(MARKS_ITS_RESULT)) {
      const source = readFileSync(join(SRC, file), 'utf8');
      expect(source.includes(`name: '${name}'`), `${name} is defined in ${file}`).toBe(true);
      // Comments left out, so a mention in one is not counted as a call.
      const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
      expect(code.match(/\bwrapUntrustedData\(/g)?.length ?? 0, `wrap calls in ${file}`).toBe(wraps);
    }
  });

  it('a tool counted as marking the chat from its row is defined in its file, which marks the chat from that row', () => {
    for (const [name, file] of Object.entries(MARKS_FROM_ITS_ROW)) {
      const source = readFileSync(join(SRC, file), 'utf8');
      expect(source.includes(`name: '${name}'`), `${name} is defined in ${file}`).toBe(true);
      const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
      expect(/workflowReadsForeign\([^)]*\)\) agent\.noteUntrustedData\?\.\(\)/.test(code), `${file} marks the chat from the row`).toBe(true);
    }
  });
});

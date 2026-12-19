import { describe, it, expect, vi, afterEach } from 'vitest';
import { createServer, type Server } from 'node:net';
import type { Server as HttpServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bashTool } from './bash.js';
import { CredentialRegistry } from '../../egress-proxy/registry.js';
import { createAdminServer } from '../../egress-proxy/server.js';
import { credentialFromHeader } from '../../egress-proxy/policy.js';
import { OwnerKnownTargets } from '../../core/owner-known-targets.js';
import { Agent } from '../../core/agent.js';
import { ConversationLatch } from '../../core/conversation-latch.js';
import { createToolContext } from '../../core/tool-context.js';
import { flattenPrompt } from '../../core/prompt-value.js';
import type { IAgent, PromptMeta, PromptText, ToolEntry } from '../../types/index.js';

// One conversation under a real agent: the model's answers are scripted, nothing reaches a provider.
vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic { beta = { messages: { stream: vi.fn() } }; }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});
const mockProcess = vi.fn();
vi.mock('../../core/stream.js', () => ({
  StreamProcessor: vi.fn().mockImplementation(function (this: { process: typeof mockProcess }) {
    this.process = mockProcess;
  }),
}));

/**
 * A search lists a page, the model then reaches for that page from the shell, and the owner
 * later names its host in the chat. The shell's registration and the refusal line come from the
 * real bash handler and the proxy's own registration listener; the stand-in for the shell daemon
 * plays the proxy's other half: it looks the call's credential up and records a refusal for the
 * searched host when that host is outside the registered set, as the shell listener would.
 */

const SECRET = 'a-registration-secret-of-enough-length';
const HOST = 'result.example';
const PAGE = `https://${HOST}/page`;
const COMMAND = `curl -s ${PAGE}`;
const LABEL = 'this conversation read outside content';

// The lines the model reads, written out in full: a change to either text has to change this test.
const GUARDED_LINE = '- refused "result.example" port 443: not reachable from shell commands under the current network policy. '
  + 'Do not try other spellings. Tell the user in one sentence that if the owner of this instance writes this host name in this chat, '
  + 'shell commands and, as far as the network policy allows, other tools in this chat may then reach it, '
  + 'sending data to it included, so the owner should write it only if they trust that host.';
const ALLOW_LIST_LINE = '- refused "result.example" port 443: not reachable from shell commands under the current network policy. '
  + 'Do not try other spellings. Tell the user in one sentence that writing it in the chat would not make it reachable '
  + 'for shell commands in this chat, and that only the operator of this instance decides that.';

let daemonServer: Server | null = null;
let admin: HttpServer | null = null;
let dir = '';
let registry: CredentialRegistry;
/** The set each shell call was registered with, in call order ('*' for every host). */
let registeredSets: Array<string[] | '*' | null> = [];

function credOf(env: Record<string, string>): string | null {
  const url = env['HTTPS_PROXY'];
  if (url === undefined) return null;
  const u = new URL(url);
  const basic = Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64');
  return credentialFromHeader(`Basic ${basic}`);
}

async function daemon(): Promise<string> {
  dir = mkdtempSync(join(tmpdir(), 'bash-search-typed-'));
  const sock = join(dir, 'exec.sock');
  daemonServer = createServer((s) => {
    let buf = '';
    s.on('data', (d) => {
      buf += d.toString('utf8');
      if (!buf.includes('\n')) return;
      const req = JSON.parse(buf.slice(0, buf.indexOf('\n'))) as { env: Record<string, string> };
      const cred = credOf(req.env);
      const set = cred === null ? null : (registry.lookup(cred)?.set ?? null);
      registeredSets.push(set === null ? null : set === '*' ? '*' : [...set].sort());
      // The command connects to the searched host; the proxy refuses it when it is outside the set.
      const inSet = set === '*' || (set !== null && set.has(HOST));
      if (cred !== null && !inSet) registry.recordDenial(cred, HOST, 443, 'not-in-set');
      const out = JSON.stringify({ t: 'out', d: inSet ? 'page body' : 'curl: (56) CONNECT tunnel failed' }) + '\n';
      s.end(out + JSON.stringify({ t: 'exit', code: inSet ? 0 : 56, signal: null, timedOut: false }) + '\n');
    });
  });
  await new Promise<void>((r) => daemonServer!.listen(sock, () => r()));
  return sock;
}

async function proxyAdmin(): Promise<string> {
  registry = new CredentialRegistry();
  admin = createAdminServer({ registry, secret: SECRET, log: () => {} });
  await new Promise<void>((r) => admin!.listen(0, '127.0.0.1', () => r()));
  const addr = admin.address();
  if (addr === null || typeof addr === 'string') throw new Error('no port');
  return `http://127.0.0.1:${String(addr.port)}`;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  if (daemonServer) await new Promise<void>((r) => daemonServer!.close(() => r()));
  if (admin) await new Promise<void>((r) => admin!.close(() => r()));
  daemonServer = null;
  admin = null;
  if (dir) rmSync(dir, { recursive: true, force: true });
  registeredSets = [];
});

/** A search tool by name whose handler lists the page, as the real one records its results. */
function searchStub(): ToolEntry & { calls: number } {
  const entry = {
    calls: 0,
    definition: { name: 'web_research', description: 'web_research', input_schema: { type: 'object', properties: {}, additionalProperties: true } },
    handler: async (input: { query: string }, agent: IAgent) => {
      entry.calls++;
      agent.searchResultAddresses?.noteResults(input.query, [PAGE]);
      return `1. Prices - ${PAGE}`;
    },
  };
  return entry as unknown as ToolEntry & { calls: number };
}

const usage = { input_tokens: 1, output_tokens: 1 };
let seq = 0;
const toolUse = (name: string, input: Record<string, unknown>): { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> } =>
  ({ type: 'tool_use', id: `tu_${String(++seq)}`, name, input });

/** Scripts one turn: each answer calls the given tools, and the last answer ends the turn. */
function scriptTurn(...answers: Array<ReturnType<typeof toolUse>>): void {
  for (const a of answers) mockProcess.mockResolvedValueOnce({ content: [a], stop_reason: 'tool_use', usage });
  mockProcess.mockResolvedValueOnce({ content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage });
}

/** The text the model read back for one tool call. */
function resultText(agent: Agent, toolUseId: string): string {
  for (const m of agent.getMessages()) {
    if (!Array.isArray(m.content)) continue;
    for (const b of m.content as unknown as Array<Record<string, unknown>>) {
      if (b['type'] !== 'tool_result' || b['tool_use_id'] !== toolUseId) continue;
      const c = b['content'];
      if (typeof c === 'string') return c;
      if (Array.isArray(c)) return (c as Array<{ text?: unknown }>).map((x) => (typeof x.text === 'string' ? x.text : '')).join('\n');
    }
  }
  throw new Error(`no result for ${toolUseId}`);
}

interface Story {
  agent: Agent;
  search: ToolEntry & { calls: number };
  asked: Array<{ question: string; meta: PromptMeta | undefined }>;
  ownerTyped: string[];
}

async function story(policy: 'guarded' | 'allow-list'): Promise<Story> {
  const socket = await daemon();
  vi.stubEnv('LYNOX_EGRESS_PROXY_URL', await proxyAdmin());
  vi.stubEnv('LYNOX_EGRESS_PROXY_SECRET', SECRET);
  vi.stubEnv('LYNOX_EGRESS_SHELL_PROXY', 'proxy:3128');
  mockProcess.mockReset();
  const asked: Story['asked'] = [];
  const ownerTyped: string[] = [];
  const search = searchStub();
  const agent = new Agent({
    name: 'a', model: 'claude-sonnet-4-6', provider: 'anthropic', noticeLanguage: 'en',
    tools: [search, bashTool as unknown as ToolEntry],
    promptUser: async (q: string | PromptText, _o?: string[], m?: PromptMeta) => { asked.push({ question: flattenPrompt(q), meta: m }); return 'allow'; },
    // The owner's typed words, as the thread store hands them over: only what the test types.
    ownerKnown: OwnerKnownTargets.of({ ownerTexts: () => ownerTyped }),
    conversationLatch: ConversationLatch.detached(),
    toolContext: {
      ...createToolContext({}),
      shellIsolation: { kind: 'sidecar', socket, root: {} },
      networkPolicy: policy,
      allowedHosts: policy === 'allow-list' ? new Set(['only.example']) : undefined,
      allowedWildcards: [],
      apiStore: { getAcceptedEgressHosts: () => new Set<string>() },
    },
  } as unknown as ConstructorParameters<typeof Agent>[0]);
  return { agent, search, asked, ownerTyped };
}

/** Turn one: a search, then a shell call to the page it listed. Returns the shell call's id. */
async function searchThenShell(s: Story): Promise<string> {
  const shell = toolUse('bash', { command: COMMAND });
  scriptTurn(toolUse('web_research', { query: 'prices' }), shell);
  await s.agent.send('find the price page');
  return shell.id;
}

/** Turn two: the owner names the host, and the model calls the shell again. Returns its id. */
async function ownerTypesThenShell(s: Story): Promise<string> {
  const text = `you may open ${HOST}`;
  s.ownerTyped.push(text);
  const shell = toolUse('bash', { command: COMMAND });
  scriptTurn(shell);
  await s.agent.send(text);
  return shell.id;
}

describe('under guarded: a searched host stays out of the shell until the owner types it', () => {
  it('after the search the shell call is asked about first, its set lacks the searched host, and the model reads the guarded refusal line word for word', async () => {
    const s = await story('guarded');
    const id = await searchThenShell(s);
    expect(s.search.calls, 'positive control: the search ran').toBe(1);
    expect(s.agent.searchResultAddresses.has(PAGE), 'positive control: the search recorded the page').toBe(true);
    expect(s.asked, 'the shell call after the search is asked about').toHaveLength(1);
    expect(s.asked[0]!.question).toContain(LABEL);
    expect(registeredSets, 'the yes ran the call once, registered').toHaveLength(1);
    const set = registeredSets[0]!;
    expect(set).not.toBe('*');
    expect(set).not.toBeNull();
    expect(set as string[], 'positive control: the baseline is in the set').toContain('api.anthropic.com');
    expect(set as string[]).not.toContain(HOST);
    expect(resultText(s.agent, id).split('\n')).toContain(GUARDED_LINE);
  });

  it('the owner typing the host does not lift the question, and on the yes the next shell set holds the host and nothing is refused', async () => {
    const s = await story('guarded');
    await searchThenShell(s);
    const id = await ownerTypesThenShell(s);
    expect(s.asked, 'asked again after the owner typed the host').toHaveLength(2);
    expect(s.asked[1]!.question).toContain(LABEL);
    expect(registeredSets).toHaveLength(2);
    expect(registeredSets[1]).not.toBe('*');
    expect(registeredSets[1] as string[]).toContain(HOST);
    expect(resultText(s.agent, id)).not.toContain('refused "result.example"');
    expect(resultText(s.agent, id)).toContain('page body');
  });
});

describe('under allow-list: the same story, where only the operator\'s list decides', () => {
  it('the shell call is asked about, the model reads the allow-list refusal line word for word, and the owner typing the host leaves the set as the list', async () => {
    const s = await story('allow-list');
    const first = await searchThenShell(s);
    expect(s.asked).toHaveLength(1);
    expect(s.asked[0]!.question).toContain(LABEL);
    expect(registeredSets[0]).toEqual(['only.example']);
    expect(resultText(s.agent, first).split('\n')).toContain(ALLOW_LIST_LINE);

    const second = await ownerTypesThenShell(s);
    expect(s.asked, 'asked again after the owner typed the host').toHaveLength(2);
    expect(registeredSets[1], 'typing the host adds nothing to the list').toEqual(['only.example']);
    expect(resultText(s.agent, second).split('\n')).toContain(ALLOW_LIST_LINE);
  });
});

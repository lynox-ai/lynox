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
import { computeShellSet, MAX_SHELL_SET } from '../../shell-sidecar/egress.js';
import type { IAgent, ToolEntry } from '../../types/index.js';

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
 * Whether the line a refused host gets tells the truth about what the owner writing that host in
 * the chat does. For every case the test drives the real path twice: a shell call to the host,
 * whose refusal line is read; then the owner writes the host, and the next shell call's
 * registered set shows whether it took the host. The line must say "admits" exactly when the set
 * then holds it. The comparison is made here, between the line and the set, not by reading code.
 * The shell bash handler, the owner's typed hosts, the set and the proxy's registration listener
 * are the real ones; the stand-in for the shell daemon only records a refusal for a target outside
 * the registered set, as the proxy's shell listener would.
 */

vi.setConfig({ testTimeout: 60_000 });

const SECRET = 'a-registration-secret-of-enough-length';
const OTHER = 'other.example';
/** The host the shell call connects to in the current case. */
let target = 'evil.example';

const ADMITS = 'not reachable from shell commands under the current network policy. Do not try other spellings. '
  + 'Tell the user in one sentence that if the owner of this instance writes this host name in this chat, shell commands and, '
  + 'as far as the network policy allows, other tools in this chat may then reach it, sending data to it included, '
  + 'so the owner should write it only if they trust that host.';
// Under guarded a typed host lets no other tool's read pass after outside content (`typedHostNamesRead`).
const ADMITS_SHELL_ONLY = 'not reachable from shell commands under the current network policy. Do not try other spellings. '
  + 'Tell the user in one sentence that if the owner of this instance writes this host name in this chat, shell commands in this chat '
  + 'may then reach it, sending data to it included, so the owner should write it only if they trust that host.';
const DOES_NOT_ADMIT = 'not reachable from shell commands under the current network policy. Do not try other spellings. '
  + 'Tell the user in one sentence that writing it in the chat would not make it reachable for shell commands in this chat, '
  + 'and that only the operator of this instance decides that.';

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
  dir = mkdtempSync(join(tmpdir(), 'bash-typed-sentence-'));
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
      // The command connects to the target; the proxy refuses it when it is outside the set.
      const inSet = set === '*' || (set !== null && set.has(target));
      if (cred !== null && !inSet) registry.recordDenial(cred, target, 443, 'not-in-set');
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
      agent.searchResultAddresses?.noteResults(input.query, [`https://${target}/page`]);
      return `1. Prices - https://${target}/page`;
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

type Policy = 'guarded' | 'allow-all' | 'none' | 'allow-list';
type Room = 'open' | 'one' | 'full';
type Position = 'new' | 'first';
type Outcome = 'in the set already' | 'admits' | 'does not admit';

/** Policy hosts that leave room for `room` typed hosts after the baseline. */
function policyHosts(room: Room): Set<string> | undefined {
  if (room === 'open') return undefined;
  const base = computeShellSet({ networkPolicy: 'guarded', allowedHosts: undefined, allowedWildcards: [], ackHosts: undefined, tainted: true });
  const baseCount = base.kind === 'hosts' ? base.hosts.length : 0;
  return new Set(Array.from({ length: MAX_SHELL_SET - baseCount - (room === 'one' ? 1 : 0) }, (_, i) => `p${String(i)}.example`));
}

/**
 * One chat. Before the first shell call the owner has already written OTHER (so a room for one is
 * taken), and for `first` the target before it (so the target is the older of the two).
 */
async function chat(policy: Policy, room: Room, position: Position): Promise<{ agent: Agent; ownerTyped: string[] }> {
  const socket = await daemon();
  vi.stubEnv('LYNOX_EGRESS_PROXY_URL', await proxyAdmin());
  vi.stubEnv('LYNOX_EGRESS_PROXY_SECRET', SECRET);
  vi.stubEnv('LYNOX_EGRESS_SHELL_PROXY', 'proxy:3128');
  mockProcess.mockReset();
  const ownerTyped = position === 'first' ? [`you may open ${target}`, `and ${OTHER}`] : [`and ${OTHER}`];
  const agent = new Agent({
    name: 'a', model: 'claude-sonnet-4-6', provider: 'anthropic', noticeLanguage: 'en',
    tools: [searchStub(), bashTool as unknown as ToolEntry],
    promptUser: async () => 'allow',
    ownerKnown: OwnerKnownTargets.of({ ownerTexts: () => ownerTyped }),
    conversationLatch: ConversationLatch.detached(),
    toolContext: {
      ...createToolContext({}),
      shellIsolation: { kind: 'sidecar', socket, root: {} },
      networkPolicy: policy === 'none' ? undefined : policy,
      allowedHosts: policy === 'allow-list' ? new Set(['only.example']) : policyHosts(room),
      allowedWildcards: [],
      apiStore: { getAcceptedEgressHosts: () => new Set<string>() },
    },
  } as unknown as ConstructorParameters<typeof Agent>[0]);
  return { agent, ownerTyped };
}

/** What the rules say should happen; the test checks the line against the set, and both against this. */
function expected(policy: Policy, tainted: boolean, address: boolean, room: Room, position: Position): Outcome {
  const everyHost = (policy === 'allow-all' || policy === 'none') && !tainted;
  if (everyHost) return 'in the set already';
  if (address || policy === 'allow-list') return 'does not admit';
  if (room === 'full') return 'does not admit';
  if (room === 'open') return position === 'first' ? 'in the set already' : 'admits';
  return position === 'first' ? 'does not admit' : 'admits';
}

const cases: Array<[Policy, boolean, string, Room, Position]> = [];
for (const policy of ['guarded', 'allow-all', 'none', 'allow-list'] as const) {
  for (const tainted of [true, false]) {
    for (const position of ['new', 'first'] as const) {
      for (const room of ['open', 'one', 'full'] as const) cases.push([policy, tainted, 'evil.example', room, position]);
      cases.push([policy, tainted, '203.0.113.7', 'open', position]);
    }
  }
}

describe('the line a refused host gets says what writing it in the chat then does to the shell set', () => {
  it.each(cases)('%s, tainted %s, %s, room %s, host typed %s', async (policy, tainted, host, room, position) => {
    target = host;
    const want = expected(policy, tainted, host === '203.0.113.7', room, position);
    const c = await chat(policy, room, position);
    const first = toolUse('bash', { command: `curl -s https://${host}/page` });
    if (tainted) scriptTurn(toolUse('web_research', { query: 'prices' }), first);
    else scriptTurn(first);
    await c.agent.send('find the price page');
    expect(registeredSets, 'the first shell call was registered').toHaveLength(1);
    const inFirst = registeredSets[0] === '*' || (Array.isArray(registeredSets[0]) && registeredSets[0].includes(host));
    const refused = resultText(c.agent, first.id).split('\n').filter((l) => l.startsWith(`- refused ${JSON.stringify(host)}`));

    if (inFirst) {
      expect(refused, 'a host in the set is not refused').toEqual([]);
      expect(want).toBe('in the set already');
      return;
    }
    expect(refused, 'exactly one line for the refused host').toHaveLength(1);
    const admits = policy === 'guarded' ? ADMITS_SHELL_ONLY : ADMITS;
    const says: Outcome = refused[0] === `- refused ${JSON.stringify(host)} port 443: ${admits}` ? 'admits'
      : refused[0] === `- refused ${JSON.stringify(host)} port 443: ${DOES_NOT_ADMIT}` ? 'does not admit' : ('neither' as Outcome);

    c.ownerTyped.push(`you may open ${host}`);
    const second = toolUse('bash', { command: `curl -s https://${host}/page` });
    scriptTurn(second);
    await c.agent.send(`you may open ${host}`);
    expect(registeredSets, 'the second shell call was registered').toHaveLength(2);
    const inSecond = registeredSets[1] === '*' || (Array.isArray(registeredSets[1]) && registeredSets[1].includes(host));

    expect(says, 'the line says what the next set does').toBe(inSecond ? 'admits' : 'does not admit');
    expect(says, 'and that is what the rules say').toBe(want);
  });

  it('positive control: the cases cover both lines and a host already in the set', () => {
    const outcomes = new Set(cases.map(([p, t, h, r, pos]) => expected(p, t, h === '203.0.113.7', r, pos)));
    expect([...outcomes].sort()).toEqual(['admits', 'does not admit', 'in the set already']);
  });
});

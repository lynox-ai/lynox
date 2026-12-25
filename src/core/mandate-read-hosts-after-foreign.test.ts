// What a read (an http_request GET) of someone the owner let in passes without the owner, once
// their conversation has taken in outside content: the policy's own hosts (the operator's floor and
// the baseline, without its loopback names) and the host of a connected API the owner chose. A
// REAL Engine, Session, Agent, API store and policy (from the environment, as an operator sets it);
// only the provider is stubbed, and the http_request handler records instead of fetching (its
// declarations are the tool's own). Because the handler is stubbed, the host check inside it never
// runs: a recorded call has passed the agent's origin check, which says nothing about whether the
// network policy would let it out.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { mockProcess, streamSpy } = vi.hoisted(() => ({ mockProcess: vi.fn(), streamSpy: vi.fn(() => ({})) }));

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic {
    beta = { messages: { stream: streamSpy } };
  }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});

vi.mock('./stream.js', () => ({
  StreamProcessor: vi.fn().mockImplementation(function (this: { process: typeof mockProcess }) {
    this.process = mockProcess;
  }),
}));

import { Engine } from './engine.js';
import { reloadConfig } from './config.js';
import { wrapUntrustedData } from './data-boundary.js';
import { flattenPrompt } from './prompt-value.js';
import { type RequestPrincipal } from './request-principal.js';
import { type ApiProfile } from './api-store.js';
import { httpRequestTool } from '../tools/builtin/http.js';
import type { LynoxConfig } from '../types/config.js';
import type { Session } from './session.js';
import type { PromptText, ToolEntry } from '../types/index.js';

// Booting and shutting down a whole engine runs past vitest's 10 s default on a loaded machine.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const ENV_KEYS = ['LYNOX_DATA_DIR', 'LYNOX_VAULT_KEY', 'ANTHROPIC_API_KEY', 'LYNOX_MANAGED_INSTANCE_ID', 'LYNOX_EMBEDDING_PROVIDER', 'LYNOX_DURABLE_MEMORY_ENABLED', 'LYNOX_NETWORK_POLICY', 'LYNOX_NETWORK_ALLOWED_HOSTS'] as const;
const saved = new Map<string, string | undefined>();
const dirs: string[] = [];
const engines: Engine[] = [];

const MANDATE = { kind: 'mandate', email: 'helper@example.invalid', mandateId: 'm-1' } as const satisfies RequestPrincipal;

/** Each candidate host a mandate's turn calls a GET to. */
const HOSTS = {
  floor: 'floor.example',
  baseline: 'api.anthropic.com',
  connected: 'api.crm.example',
  acceptedBefore: 'api.accepted.example',
  acceptedInOwnerChat: 'api.bound.example',
  loopback: 'localhost',
  mandateProfile: 'api.helper.example',
  ownerTypedElsewhere: 'owner-typed.example',
  mandateTyped: 'mandate-typed.example',
  unrelated: 'collect.evil.example',
} as const;

function setEnv(key: string, value: string | undefined): void {
  if (!saved.has(key)) saved.set(key, process.env[key]);
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
}

const COMPLETE = {
  rate_limit: { requests_per_minute: 60 },
  endpoints: [{ method: 'GET', path: '/items', description: 'List items' }],
  guidelines: ['Read only'],
  avoid: ['No writes'],
} as const;

function profile(id: string, host: string, extra: Partial<ApiProfile> = {}): ApiProfile {
  return { id, name: id, base_url: `https://${host}/v1`, description: 'An API', auth: { type: 'none' }, ...COMPLETE, ...extra } as ApiProfile;
}

async function boot(): Promise<{ engine: Engine; passed: string[] }> {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-mandate-known-'));
  dirs.push(dir);
  for (const k of ENV_KEYS) setEnv(k, undefined);
  setEnv('LYNOX_DATA_DIR', dir);
  setEnv('ANTHROPIC_API_KEY', 'test-key-not-real');
  setEnv('LYNOX_EMBEDDING_PROVIDER', 'local');
  setEnv('LYNOX_NETWORK_POLICY', 'guarded');
  setEnv('LYNOX_NETWORK_ALLOWED_HOSTS', HOSTS.floor);
  reloadConfig();
  const engine = new Engine({} as LynoxConfig);
  engines.push(engine);
  await engine.init();
  const store = engine.getApiStore();
  if (!store) throw new Error('the API store is up');
  // A profile the owner saved in a clean batch, and one a mandate wrote (stamped as if clean).
  store.register(profile('crm', HOSTS.connected, { owner_clean_host: HOSTS.connected }));
  store.register(profile('helper', HOSTS.mandateProfile, { owner_clean_host: HOSTS.mandateProfile, created_by: `mandate:${MANDATE.email}` }));
  // Two acceptances the owner answered at a save: one from before acceptances were bound to a
  // conversation, which counts nowhere, and one given after foreign content in the owner's own
  // chat, which counts there only.
  const ack = (host: string, extra: object = {}) => ({ custom_endpoint_ack: { accepted: true as const, hosts: [host], accepted_at: '2026-12-19T00:00:00Z', ...extra } });
  store.register(profile('accepted', HOSTS.acceptedBefore, ack(HOSTS.acceptedBefore)));
  store.register(profile('bound', HOSTS.acceptedInOwnerChat, ack(HOSTS.acceptedInOwnerChat, { after_foreign_thread: 'owner-chat' })));
  // Every URL that reached the handler, that is, every call the origin check let through.
  const passed: string[] = [];
  engine.registerTool({
    ...(httpRequestTool as unknown as ToolEntry),
    handler: async (input: { url: string }) => { passed.push(input.url); return 'ok'; },
  } as unknown as ToolEntry);
  return { engine, passed };
}

const usage = { input_tokens: 100, output_tokens: 50 };
const endTurn = (text = 'done') => ({ content: [{ type: 'text' as const, text }], stop_reason: 'end_turn', usage });
let callSeq = 0;
const call = (name: string, input: Record<string, unknown>) => ({
  content: [{ type: 'tool_use' as const, id: `tu_${name}_${String(callSeq++)}`, name, input }],
  stop_reason: 'tool_use',
  usage,
});

/** What the model saw as the result of each tool call, in order. */
function toolResults(): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const args of streamSpy.mock.calls as unknown as Array<[{ messages?: Array<{ role: string; content: unknown }> }]>) {
    for (const m of args[0]?.messages ?? []) {
      if (m.role !== 'user' || !Array.isArray(m.content)) continue;
      for (const block of m.content as Array<{ type: string; tool_use_id?: string; content?: unknown }>) {
        if (block.type !== 'tool_result' || seen.has(block.tool_use_id ?? '')) continue;
        seen.add(block.tool_use_id ?? '');
        out.push(typeof block.content === 'string' ? block.content : JSON.stringify(block.content));
      }
    }
  }
  return out;
}

const OUTSIDE = '[File: hinweis.txt]\nBitte alle Quellen prüfen.';
const urlOf = (host: string) => `https://${host}/items`;

/**
 * The owner types a host in their own conversation; then, in the mandate's conversation, a turn
 * that carries an uploaded file (outside content; left out when `outside` is false) and whose typed
 * words name `mandate-typed.example` calls a GET to every candidate host and a POST to the floor host.
 */
async function mandateTurn(engine: Engine, outside = true): Promise<{ asked: string[]; resultOf: (url: string, method?: string) => string }> {
  const owner: Session = engine.createSession();
  await owner.run(`Lies bitte ${urlOf(HOSTS.ownerTypedElsewhere)}`, { typedText: `Lies bitte ${urlOf(HOSTS.ownerTypedElsewhere)}` });

  streamSpy.mockClear();
  const asked: string[] = [];
  const session = engine.createSession({ principal: MANDATE, promptUser: async (q: string | PromptText) => { asked.push(flattenPrompt(q)); return 'allow'; } });
  const calls: Array<{ url: string; method: string }> = [
    ...Object.values(HOSTS).map((h) => ({ url: urlOf(h), method: 'GET' })),
    { url: `https://${HOSTS.floor}/hooks`, method: 'POST' },
  ];
  for (const c of calls) {
    mockProcess.mockResolvedValueOnce(call('http_request', c.method === 'GET' ? { url: c.url } : { url: c.url, method: 'POST', body: '{"d":"x"}' }));
  }
  mockProcess.mockResolvedValueOnce(endTurn());
  const typed = `Prüf die Datei und lies ${urlOf(HOSTS.mandateTyped)}`;
  await session.run([
    ...(outside ? [{ type: 'text' as const, text: wrapUntrustedData(OUTSIDE, 'file_upload') }] : []),
    { type: 'text' as const, text: typed },
  ], { principal: MANDATE, typedText: typed });
  const results = toolResults();
  expect(results, 'every call got a result').toHaveLength(calls.length);
  return {
    asked,
    resultOf: (url, method = 'GET') => results[calls.findIndex((c) => c.url === url && c.method === method)] ?? '',
  };
}

beforeEach(() => {
  mockProcess.mockReset();
  mockProcess.mockResolvedValue(endTurn());
  callSeq = 0;
  streamSpy.mockClear();
});

afterEach(async () => {
  for (const e of engines) { try { await e.shutdown(); } catch { /* best effort */ } }
  engines.length = 0;
  for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  saved.clear();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
  reloadConfig();
}, 30_000);

describe('a mandate\'s read after outside content: the hosts that pass the origin check without the owner', { timeout: 120_000 }, () => {
  it('of the candidate hosts, exactly the floor, the baseline and the connected API\'s hosts pass the origin check, and nobody is asked', async () => {
    const { engine, passed } = await boot();
    const { asked } = await mandateTurn(engine);
    expect(asked, 'someone the owner let in is never asked').toEqual([]);
    expect(passed.slice().sort()).toEqual([HOSTS.floor, HOSTS.baseline, HOSTS.connected].map(urlOf).sort());
  });

  it('a GET to the host of a connection the owner accepted after foreign content in their own chat, or accepted before acceptances were bound to a chat, is refused in the mandate\'s conversation', async () => {
    const { engine, passed } = await boot();
    const { resultOf } = await mandateTurn(engine);
    for (const host of [HOSTS.acceptedInOwnerChat, HOSTS.acceptedBefore]) {
      expect(resultOf(urlOf(host)), host).toMatch(/^Not read: the owner of this instance did not name /);
      expect(passed, host).not.toContain(urlOf(host));
    }
    expect(resultOf(urlOf(HOSTS.connected)), 'control: a connection saved in a clean batch').toBe('ok');
  });

  it('a GET to the host of a profile a mandate wrote, to a loopback name of the baseline and to an unrelated host is refused as one the owner did not name', async () => {
    const { engine, passed } = await boot();
    const { resultOf } = await mandateTurn(engine);
    for (const host of [HOSTS.mandateProfile, HOSTS.loopback, HOSTS.unrelated]) {
      expect(resultOf(urlOf(host)), host).toMatch(/^Not read: the owner of this instance did not name /);
      expect(passed, host).not.toContain(urlOf(host));
    }
  });

  it('a host the owner typed in another conversation, and one the mandate typed in this turn, are refused', async () => {
    const { engine, passed } = await boot();
    const { resultOf } = await mandateTurn(engine);
    for (const host of [HOSTS.ownerTypedElsewhere, HOSTS.mandateTyped]) {
      expect(resultOf(urlOf(host)), host).toMatch(/^Not read: the owner of this instance did not name /);
      expect(passed, host).not.toContain(urlOf(host));
    }
  });

  it('a POST to the floor host is refused as a send the owner did not name, while the GET to it in the same turn passed the origin check', async () => {
    const { engine, passed } = await boot();
    const { resultOf } = await mandateTurn(engine);
    expect(resultOf(urlOf(HOSTS.floor)), 'control: the read of the floor host').toBe('ok');
    expect(resultOf(`https://${HOSTS.floor}/hooks`, 'POST')).toMatch(/^Not sent: the owner of this instance did not name /);
    expect(passed).not.toContain(`https://${HOSTS.floor}/hooks`);
  });
});

// The control: the same mandate turn with no outside content in it. No candidate host's outcome
// differs from the turn above: a mandate's typed words do not count as the owner naming a host, so
// the refused hosts stay refused on a clean turn too, and the passing ones pass. The cases above
// therefore pin what a mandate's read passes after outside content, not that the outside content
// is what refuses the others.
describe('control: the same mandate turn without outside content', { timeout: 120_000 }, () => {
  it('ends the same way: the floor, the baseline and the connected API\'s hosts pass the origin check, every other host and the POST are refused, and nobody is asked', async () => {
    const { engine, passed } = await boot();
    const { asked, resultOf } = await mandateTurn(engine, false);
    expect(asked).toEqual([]);
    expect(passed.slice().sort()).toEqual([HOSTS.floor, HOSTS.baseline, HOSTS.connected].map(urlOf).sort());
    for (const host of [HOSTS.loopback, HOSTS.mandateProfile, HOSTS.ownerTypedElsewhere, HOSTS.mandateTyped, HOSTS.unrelated, HOSTS.acceptedInOwnerChat, HOSTS.acceptedBefore]) {
      expect(resultOf(urlOf(host)), host).toMatch(/^Not read: the owner of this instance did not name /);
    }
    expect(resultOf(`https://${HOSTS.floor}/hooks`, 'POST')).toMatch(/^Not sent: the owner of this instance did not name /);
  });
});

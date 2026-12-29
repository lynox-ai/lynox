import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolEntry, PromptMeta, PromptText } from '../types/index.js';

/**
 * The read question's button on the read host of a saved connection (`ConnectionHostYes`): after
 * content from outside, under `guarded`, a read of a host whose connections the owner may allow for
 * one chat (`ApiStore.connectionsForChatYes`) offers "Allow in this chat". That answer lets every
 * further read of the host in this chat pass, a query and headers included, as a connection accepted
 * in this chat does; never a watch, never in another chat, never for anyone but the owner, and only
 * while one of the recorded connections still reads from the host and none there came from a
 * mandate (`ApiStore.chatYesHolds`). The tools are the real entries; only their handlers are
 * replaced, so no request leaves the test.
 */

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic { beta = { messages: { stream: vi.fn() } }; }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});
vi.mock('./stream.js', () => ({ StreamProcessor: vi.fn() }));

import { Agent } from './agent.js';
import { ApiStore, type ApiProfile } from './api-store.js';
import { OwnerKnownTargets } from './owner-known-targets.js';
import { ConversationLatch } from './conversation-latch.js';
import { flattenPrompt } from './prompt-value.js';
import { createToolContext } from './tool-context.js';
import { ConnectionHostYes } from './connection-host-yes.js';
import { ReadHostYes } from './read-host-yes.js';
import { RunHistory } from './run-history.js';
import { ThreadStore } from './thread-store.js';
import { httpRequestTool } from '../tools/builtin/http.js';
import { taskCreateTool } from '../tools/builtin/task.js';
import { testAuditLog } from '../../tests/helpers/audit-log.js';

type Result = { content: unknown; is_error?: boolean };
type Exec = { _executeOneInner(tc: unknown): Promise<Result> };

const HOST = 'api.shop.example';
const BASE = `https://${HOST}/v2`;

function profile(id: string, extra: Partial<ApiProfile> = {}): ApiProfile {
  return {
    id, name: `Shop ${id}`, base_url: BASE, description: 'An API', auth: { type: 'none' },
    rate_limit: { requests_per_minute: 60 }, endpoints: [{ method: 'GET', path: '/items', description: 'List items' }],
    guidelines: ['Read only'], avoid: ['No writes'],
    // Accepted by the owner in another chat: it does not count in this one (`readKnownHosts`).
    custom_endpoint_ack: { accepted: true, hosts: [HOST], accepted_at: '2026-12-20T00:00:00Z', after_foreign_thread: 'elsewhere' },
    ...extra,
  } as ApiProfile;
}

/** The real http_request entry with a handler that only records what it would send. */
function http(): ToolEntry & { sent: Array<{ url: string; headers: Record<string, string> }> } {
  const sent: Array<{ url: string; headers: Record<string, string> }> = [];
  return { ...(httpRequestTool as unknown as ToolEntry), sent, handler: async (input: { url: string; headers?: Record<string, string> }) => { sent.push({ url: input.url, headers: input.headers ?? {} }); return 'ok'; } } as unknown as ToolEntry & { sent: Array<{ url: string; headers: Record<string, string> }> };
}

/** The real task_create entry with a handler that only records the watch it would create. */
function taskCreate(): ToolEntry & { created: string[] } {
  const created: string[] = [];
  return { ...(taskCreateTool as unknown as ToolEntry), created, handler: async (input: { watch_url?: string }) => { created.push(input.watch_url ?? ''); return 'ok'; } } as unknown as ToolEntry & { created: string[] };
}

interface Asked { text: string; options: string[] | undefined; consent: unknown }
function asker(...answers: string[]): { fn: (q: string | PromptText, o?: string[], m?: PromptMeta) => Promise<string>; asked: Asked[] } {
  const asked: Asked[] = [];
  return { asked, fn: async (q, o, m) => { asked.push({ text: flattenPrompt(q), options: o, consent: (m as { consent?: unknown } | undefined)?.consent }); return answers[Math.min(asked.length - 1, answers.length - 1)] ?? 'deny'; } };
}

const dirs: string[] = [];
const histories: RunHistory[] = [];
afterEach(() => {
  for (const h of histories) { try { h.close(); } catch { /* closed */ } }
  histories.length = 0;
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

/** A history.db with two threads, as the engine keeps them. */
function openHistory(): RunHistory {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-connection-host-yes-'));
  dirs.push(dir);
  const history = new RunHistory(join(dir, 'history.db'));
  histories.push(history);
  const store = new ThreadStore(history.getDb());
  store.createThread('th');
  store.createThread('other');
  return history;
}

interface Opts {
  store: ApiStore;
  history: RunHistory;
  promptUser?: (q: string | PromptText, o?: string[], m?: PromptMeta) => Promise<string>;
  thread?: string;
  autonomy?: 'autonomous';
  principal?: unknown;
  lang?: 'en' | 'de';
}

function agentOf(tools: ToolEntry[], o: Opts): Agent {
  const agent = new Agent({
    name: 'a', model: 'claude-sonnet-4-6', provider: 'anthropic', noticeLanguage: o.lang ?? 'en',
    tools,
    ...(o.promptUser !== undefined ? { promptUser: o.promptUser } : {}),
    // An instance log, so a read of someone the owner let in reaches the origin check at all.
    toolContext: { ...createToolContext({}), networkPolicy: 'guarded', apiStore: o.store, auditLog: testAuditLog().log },
    ownerKnown: OwnerKnownTargets.of({ ownerTexts: () => ['look at my shop'] }),
    conversationLatch: ConversationLatch.detached(),
    // New objects over the same store each time, as a reloaded session builds them.
    readHostYes: new ReadHostYes(() => new ThreadStore(o.history.getDb())),
    connectionHostYes: new ConnectionHostYes(() => new ThreadStore(o.history.getDb())),
    ...(o.autonomy !== undefined ? { autonomy: o.autonomy } : {}),
    ...(o.principal !== undefined ? { principal: o.principal } : {}),
  } as ConstructorParameters<typeof Agent>[0]);
  agent.currentThreadId = o.thread ?? 'th';
  agent.restoreConversationTaint();
  return agent;
}

const get = (agent: Agent, url: string, headers?: Record<string, string>): Promise<Result> =>
  (agent as unknown as Exec)._executeOneInner({ type: 'tool_use', id: `t${Math.random()}`, name: 'http_request', input: { url, ...(headers !== undefined ? { headers } : {}) } });

const watch = (agent: Agent, url: string): Promise<Result> =>
  (agent as unknown as Exec)._executeOneInner({ type: 'tool_use', id: `w${Math.random()}`, name: 'task_create', input: { title: 'Watch', watch_url: url } });

const connectionRows = (h: RunHistory): Array<{ thread_id: string; host: string; profile_id: string }> =>
  h.getDb().prepare('SELECT thread_id, host, profile_id FROM thread_connection_host_yes ORDER BY thread_id, host, profile_id').all() as Array<{ thread_id: string; host: string; profile_id: string }>;

const hostRows = (h: RunHistory): Array<{ host: string }> =>
  h.getDb().prepare('SELECT host FROM thread_read_host_yes').all() as Array<{ host: string }>;

function storeWith(...profiles: ApiProfile[]): ApiStore {
  const store = new ApiStore();
  for (const p of profiles) store.register(p);
  return store;
}

const PARAGRAPH_EN = `\n\n“Allow in this chat” also allows further requests to "${HOST}", in this chat only. "${HOST}" belongs to your saved connection "Shop crm". For other hosts, subdomains included, lynox still asks.`;
const PARAGRAPH_DE = `\n\n„In diesem Gespräch erlauben“ erlaubt auch weitere Anfragen an „${HOST}“, nur in diesem Gespräch. „${HOST}“ gehört zu deiner gespeicherten Verbindung „Shop crm“. Bei anderen Hosts, auch Unterdomains, fragt lynox weiter.`;
const WATCH_NOTE_EN = '\n\nYour yes for this chat does not cover a watch, because it keeps reading outside this chat.';

describe('ApiStore.connectionsForChatYes and chatYesHolds', () => {
  it('lists the connections on a host, and none when a mandate brought one of them', () => {
    expect(storeWith(profile('crm')).connectionsForChatYes(HOST)).toEqual([{ id: 'crm', name: 'Shop crm' }]);
    expect(storeWith(profile('crm')).connectionsForChatYes('other.example')).toBeNull();
    expect(storeWith(profile('crm'), profile('helper', { created_by: 'mandate:helper@example.org' })).connectionsForChatYes(HOST)).toBeNull();
    expect(storeWith(profile('crm', { endpoint_from_mandate: true })).connectionsForChatYes(HOST)).toBeNull();
  });

  it('holds while a recorded connection still reads from the host and none there came from a mandate', () => {
    const ids = new Set(['crm']);
    expect(storeWith(profile('crm')).chatYesHolds(HOST, ids)).toBe(true);
    // Deleted, moved to another host, an id that now reads elsewhere, a mandate's connection beside it.
    expect(storeWith(profile('other')).chatYesHolds(HOST, ids)).toBe(false);
    expect(storeWith(profile('crm', { base_url: 'https://api.moved.example/v2' })).chatYesHolds(HOST, ids)).toBe(false);
    expect(storeWith(profile('crm'), profile('helper', { created_by: 'mandate:helper@example.org' })).chatYesHolds(HOST, ids)).toBe(false);
    expect(storeWith(profile('crm', { endpoint_from_mandate: true })).chatYesHolds(HOST, ids)).toBe(false);
    expect(storeWith(profile('crm')).chatYesHolds(HOST, new Set())).toBe(false);
  });
});

describe('under guarded, a read of a saved connection\'s host after foreign content', () => {
  it('offers "Allow in this chat" with the connection paragraph, and that answer lets further reads with a query and headers pass in this chat', async () => {
    const history = openHistory();
    const store = storeWith(profile('crm'));
    const req = http();
    const ask = asker('allow-host');
    const agent = agentOf([req], { store, history, promptUser: ask.fn });
    await get(agent, `${BASE}/items`);
    expect(ask.asked).toHaveLength(1);
    expect(ask.asked[0]!.options).toEqual(['allow', 'allow-host', 'deny']);
    expect(ask.asked[0]!.text.endsWith(PARAGRAPH_EN)).toBe(true);
    expect(ask.asked[0]!.text).not.toContain('further pages');
    expect(connectionRows(history)).toEqual([{ thread_id: 'th', host: HOST, profile_id: 'crm' }]);
    // The page button's record stays empty: this yes is the connection's.
    expect(hostRows(history)).toEqual([]);
    // A query, headers, another path: no question, in a new object over the same record too.
    await get(agent, `${BASE}/items?page=2`);
    await get(agentOf([req], { store, history, promptUser: ask.fn }), `${BASE}/orders`, { Accept: 'application/json' });
    expect(ask.asked).toHaveLength(1);
    expect(req.sent.map((s) => s.url)).toEqual([`${BASE}/items`, `${BASE}/items?page=2`, `${BASE}/orders`]);
  });

  it('says the paragraph in German too', async () => {
    const ask = asker('deny');
    await get(agentOf([http()], { store: storeWith(profile('crm')), history: openHistory(), promptUser: ask.fn, lang: 'de' }), `${BASE}/items`);
    expect(ask.asked[0]!.text.endsWith(PARAGRAPH_DE)).toBe(true);
  });

  it('names every connection on the host, in the plural', async () => {
    const ask = asker('allow-host');
    const history = openHistory();
    await get(agentOf([http()], { store: storeWith(profile('crm'), profile('erp')), history, promptUser: ask.fn }), `${BASE}/items`);
    expect(ask.asked[0]!.text).toContain(`"${HOST}" belongs to your saved connections "Shop crm" and "Shop erp". For other hosts`);
    expect(connectionRows(history).map((r) => r.profile_id)).toEqual(['crm', 'erp']);
  });

  it('says the plural for two connections with one name', async () => {
    const ask = asker('deny');
    await get(agentOf([http()], { store: storeWith(profile('crm', { name: 'Shop' }), profile('erp', { name: 'Shop' })), history: openHistory(), promptUser: ask.fn }), `${BASE}/items`);
    expect(ask.asked[0]!.text).toContain(`"${HOST}" belongs to your saved connections "Shop" and "Shop". For other hosts`);
  });

  it('records only the named connections still there when the answer comes in, and nothing once a mandate\'s connection arrived while it waited', async () => {
    const history = openHistory();
    const store = storeWith(profile('crm'));
    const later = (change: () => void) => async (): Promise<string> => { change(); return 'allow-host'; };
    await get(agentOf([http()], { store, history, promptUser: later(() => { store.register(profile('erp')); }) }), `${BASE}/items`);
    expect(connectionRows(history).map((r) => r.profile_id)).toEqual(['crm']);
    // The named one gone while it waited, another there instead: no yes.
    const gone = openHistory();
    const swapped = storeWith(profile('crm'));
    await get(agentOf([http()], { store: swapped, history: gone, promptUser: later(() => { swapped.unregister('crm'); swapped.register(profile('erp')); }) }), `${BASE}/items`);
    expect(connectionRows(gone)).toEqual([]);
    const other = openHistory();
    const mixed = storeWith(profile('crm'));
    await get(agentOf([http()], { store: mixed, history: other, promptUser: later(() => { mixed.register(profile('helper', { created_by: 'mandate:helper@example.org' })); }) }), `${BASE}/items`);
    expect(connectionRows(other)).toEqual([]);
  });

  it('records nothing on a plain "Allow"', async () => {
    const history = openHistory();
    const ask = asker('allow', 'deny');
    const agent = agentOf([http()], { store: storeWith(profile('crm')), history, promptUser: ask.fn });
    await get(agent, `${BASE}/items`);
    await get(agent, `${BASE}/items`);
    expect(ask.asked).toHaveLength(2);
    expect(connectionRows(history)).toEqual([]);
  });

  it('asks again in another chat', async () => {
    const history = openHistory();
    const store = storeWith(profile('crm'));
    await get(agentOf([http()], { store, history, promptUser: asker('allow-host').fn }), `${BASE}/items`);
    const ask = asker('deny');
    await get(agentOf([http()], { store, history, promptUser: ask.fn, thread: 'other' }), `${BASE}/items`);
    expect(ask.asked).toHaveLength(1);
  });

  it('asks again once the named connection is deleted, though one saved after the question remains', async () => {
    const history = openHistory();
    const store = storeWith(profile('crm'));
    await get(agentOf([http()], { store, history, promptUser: async () => { store.register(profile('erp')); return 'allow-host'; } }), `${BASE}/items`);
    store.unregister('crm');
    const ask = asker('deny');
    const req = http();
    await get(agentOf([req], { store, history, promptUser: ask.fn }), `${BASE}/items`);
    expect(ask.asked).toHaveLength(1);
    expect(req.sent).toEqual([]);
  });

  it('asks again once a mandate brings a connection on the host, or the connection moves', async () => {
    const history = openHistory();
    await get(agentOf([http()], { store: storeWith(profile('crm')), history, promptUser: asker('allow-host').fn }), `${BASE}/items`);
    for (const store of [storeWith(profile('crm'), profile('helper', { created_by: 'mandate:helper@example.org' })), storeWith(profile('crm', { base_url: 'https://api.moved.example/v2' }))]) {
      const ask = asker('deny');
      const req = http();
      await get(agentOf([req], { store, history, promptUser: ask.fn }), `${BASE}/items`);
      expect(ask.asked).toHaveLength(1);
      expect(req.sent).toEqual([]);
    }
  });

  it('offers no connection button for a host with a mandate\'s connection: the page button stays as before', async () => {
    const history = openHistory();
    const ask = asker('allow-host');
    await get(agentOf([http()], { store: storeWith(profile('crm'), profile('helper', { created_by: 'mandate:helper@example.org' })), history, promptUser: ask.fn }), `${BASE}/items`);
    expect(ask.asked[0]!.options).toEqual(['allow', 'allow-host', 'deny']);
    expect(ask.asked[0]!.text).toContain('also allows further pages of');
    expect(connectionRows(history)).toEqual([]);
    expect(hostRows(history)).toEqual([{ host: HOST }]);
  });

  it('lets no yes count for someone the owner let in, in the same chat', async () => {
    const history = openHistory();
    const store = storeWith(profile('crm'));
    await get(agentOf([http()], { store, history, promptUser: asker('allow-host').fn }), `${BASE}/items`);
    const ask = asker('allow');
    const req = http();
    const result = await get(agentOf([req], { store, history, promptUser: ask.fn, principal: { kind: 'mandate', email: 'helper@example.org', mandateId: 'M-1' } }), `${BASE}/items`);
    expect(result.is_error).toBe(true);
    expect(ask.asked).toEqual([]);
    expect(req.sent).toEqual([]);
    // CONTROL: the same person reads a host the owner saved clean, so the refusal above is the yes not counting.
    const clean = http();
    await get(agentOf([clean], { store: storeWith(profile('crm', { owner_clean_host: HOST })), history, principal: { kind: 'mandate', email: 'helper@example.org', mandateId: 'M-1' } }), `${BASE}/items`);
    expect(clean.sent.map((x) => x.url)).toEqual([`${BASE}/items`]);
  });

  it('lets no yes count in an autonomous run of the same thread', async () => {
    const history = openHistory();
    const store = storeWith(profile('crm'));
    await get(agentOf([http()], { store, history, promptUser: asker('allow-host').fn }), `${BASE}/items`);
    const req = http();
    const result = await get(agentOf([req], { store, history, autonomy: 'autonomous' }), `${BASE}/items`);
    expect(result.is_error).toBe(true);
    expect(req.sent).toEqual([]);
  });

  it('still asks about headers that carry data after the yes', async () => {
    const history = openHistory();
    const ask = asker('allow-host', 'deny');
    const req = http();
    const agent = agentOf([req], { store: storeWith(profile('crm')), history, promptUser: ask.fn });
    await get(agent, `${BASE}/items`);
    await get(agent, `${BASE}/items`, { 'X-Note': 'QmFzZTY0IGVuY29kZWQgZGF0YSB0aGF0IGlzIGxvbmcgZW5vdWdoIHRvIGJlIGZsYWdnZWQ' });
    expect(ask.asked).toHaveLength(2);
    expect(ask.asked[1]!.options).toEqual(['allow', 'deny']);
    expect(req.sent).toHaveLength(1);
  });

  it('never covers a watch: it is asked about without the button, and says why only once a yes exists', async () => {
    const history = openHistory();
    const store = storeWith(profile('crm'));
    const first = asker('deny');
    await watch(agentOf([taskCreate()], { store, history, promptUser: first.fn }), `${BASE}/changes`);
    expect(first.asked[0]!.options).toEqual(['allow', 'deny']);
    expect(first.asked[0]!.text).not.toContain('Your yes for this chat');
    await get(agentOf([http()], { store, history, promptUser: asker('allow-host').fn }), `${BASE}/items`);
    const ask = asker('deny');
    const task = taskCreate();
    await watch(agentOf([task], { store, history, promptUser: ask.fn }), `${BASE}/changes`);
    expect(ask.asked).toHaveLength(1);
    expect(ask.asked[0]!.options).toEqual(['allow', 'deny']);
    expect(ask.asked[0]!.text.endsWith(WATCH_NOTE_EN)).toBe(true);
    expect(task.created).toEqual([]);
  });
});

describe('a refused read of a saved connection in the owner\'s run nobody watches', () => {
  const refusal = async (store: ApiStore): Promise<string> =>
    String((await get(agentOf([http()], { store, history: openHistory() }), `${BASE}/items`)).content);

  it('names the setting for a connection accepted in another chat, with its own reason', async () => {
    const text = await refusal(storeWith(profile('crm')));
    expect(text).toContain(`Add that the connection to "${HOST}" is saved, but after content from outside, a run reads from a saved connection only if the owner allowed reading from it without asking. Add that the owner can allow it in Settings → API connections with "Allow reading without asking" ("Lesen ohne Rückfrage erlauben" in German) on this connection, and that later runs then read from it without asking. Suggest no other way.`);
    expect(text).not.toContain('could not');
  });

  it('names it for a connection without an acceptance too', async () => {
    const { custom_endpoint_ack: _ack, ...bare } = profile('crm');
    expect(await refusal(storeWith(bare as ApiProfile))).toContain('only if the owner allowed reading from it without asking');
  });

  it('keeps the old text for an acceptance without a mark, and names nothing beside a mandate\'s connection', async () => {
    const unmarked = await refusal(storeWith(profile('crm', { custom_endpoint_ack: { accepted: true, hosts: [HOST], accepted_at: '2026-11-20T00:00:00Z' } })));
    expect(unmarked).toContain('only if lynox could check that the owner saved it, and for this connection it could not. Add that the owner can allow it in Settings');
    const beside = await refusal(storeWith(profile('crm'), profile('helper', { created_by: 'mandate:helper@example.org' })));
    expect(beside).not.toContain('Allow reading without asking');
    expect(beside).toContain('the owner can ask lynox in the chat');
  });
});

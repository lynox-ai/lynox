import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolEntry, PromptMeta, PromptText } from '../../types/index.js';
import type { NetworkPolicy } from '../../types/security.js';

/**
 * `web_research` `read` under `guarded`, once foreign content is in the conversation: a host the
 * owner typed in the chat does not name the read (`typedHostNamesRead`); the shell's set still
 * takes it. The question offers a yes for further reads of exactly that host in this chat
 * (`ReadHostYes`), kept in the thread's record. Outside `guarded` nothing changes. The declaration
 * under test is the tool's own (`createWebSearchTool`); only its read handler is replaced, so no
 * request leaves the test.
 */

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic { beta = { messages: { stream: vi.fn() } }; }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});
vi.mock('../../core/stream.js', () => ({ StreamProcessor: vi.fn() }));

import { Agent } from '../../core/agent.js';
import { OwnerKnownTargets } from '../../core/owner-known-targets.js';
import { ConversationLatch } from '../../core/conversation-latch.js';
import { flattenPrompt } from '../../core/prompt-value.js';
import { createToolContext } from '../../core/tool-context.js';
import { ReadHostYes } from '../../core/read-host-yes.js';
import { RunHistory } from '../../core/run-history.js';
import { ThreadStore } from '../../core/thread-store.js';
import { computeShellSet } from '../../shell-sidecar/egress.js';
import { createWebSearchTool } from './web-search-tool.js';
import { httpRequestTool } from '../../tools/builtin/http.js';
import { taskCreateTool } from '../../tools/builtin/task.js';
import type { SearchProvider } from './search-provider.js';

type Result = { content: unknown; is_error?: boolean };
type Exec = { _executeOneInner(tc: unknown): Promise<Result> };

function webResearch(): ToolEntry & { reads: string[] } {
  const real = createWebSearchTool({} as SearchProvider) as ToolEntry<{ action: string; url?: string }>;
  const reads: string[] = [];
  return { ...real, reads, handler: async (input: { url?: string }) => { reads.push(input.url ?? ''); return 'page'; } } as unknown as ToolEntry & { reads: string[] };
}

/** The real http_request entry with a handler that only records the URL it would send to. */
function http(): ToolEntry & { sent: string[] } {
  const sent: string[] = [];
  return { ...(httpRequestTool as unknown as ToolEntry), sent, handler: async (input: { url: string }) => { sent.push(input.url); return 'ok'; } } as unknown as ToolEntry & { sent: string[] };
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
  const dir = mkdtempSync(join(tmpdir(), 'lynox-read-host-yes-'));
  dirs.push(dir);
  const history = new RunHistory(join(dir, 'history.db'));
  histories.push(history);
  const store = new ThreadStore(history.getDb());
  store.createThread('th');
  store.createThread('other');
  return history;
}

interface Opts {
  policy?: NetworkPolicy | 'unread';
  typed?: string;
  promptUser?: (q: string | PromptText, o?: string[], m?: PromptMeta) => Promise<string>;
  history?: RunHistory;
  thread?: string;
  autonomy?: 'autonomous';
  principal?: unknown;
  ownerTexts?: () => string[];
}

function agentOf(tool: ToolEntry | ToolEntry[], o: Opts): Agent {
  const policy = o.policy ?? 'guarded';
  const agent = new Agent({
    name: 'a', model: 'claude-sonnet-4-6', provider: 'anthropic', noticeLanguage: 'en',
    tools: Array.isArray(tool) ? tool : [tool],
    ...(o.promptUser !== undefined ? { promptUser: o.promptUser } : {}),
    ...(policy !== 'unread' ? { toolContext: { ...createToolContext({}), networkPolicy: policy } } : {}),
    ownerKnown: OwnerKnownTargets.of({ ownerTexts: o.ownerTexts ?? (() => [o.typed ?? 'open docs.example.org please']) }),
    conversationLatch: ConversationLatch.detached(),
    // A new object over the same store each time, as a reloaded session builds it.
    ...(o.history !== undefined ? { readHostYes: new ReadHostYes(() => new ThreadStore(o.history!.getDb())) } : {}),
    ...(o.autonomy !== undefined ? { autonomy: o.autonomy } : {}),
    ...(o.principal !== undefined ? { principal: o.principal } : {}),
  } as ConstructorParameters<typeof Agent>[0]);
  agent.currentThreadId = o.thread ?? 'th';
  agent.restoreConversationTaint();
  return agent;
}

const read = (agent: Agent, url: string): Promise<Result> =>
  (agent as unknown as Exec)._executeOneInner({ type: 'tool_use', id: `t${Math.random()}`, name: 'web_research', input: { action: 'read', url } });

const yesRows = (h: RunHistory): Array<{ thread_id: string; host: string }> =>
  h.getDb().prepare('SELECT thread_id, host FROM thread_read_host_yes ORDER BY thread_id, host').all() as Array<{ thread_id: string; host: string }>;

describe('under guarded, a read of a host the owner typed, after foreign content', () => {
  it('is asked about, and the question says the owner named it and offers no typing', async () => {
    const tool = webResearch();
    const ask = asker('deny');
    const agent = agentOf(tool, { promptUser: ask.fn });
    const result = await read(agent, 'https://docs.example.org/guide');
    expect(ask.asked).toHaveLength(1);
    expect(ask.asked[0]!.text).toMatch(/^Read the page on "docs\.example\.org"\? /);
    expect(ask.asked[0]!.text).toContain('also asks before it reads a page from a host you named yourself');
    expect(ask.asked[0]!.text).not.toContain("you haven't named");
    expect(ask.asked[0]!.text).not.toContain('here in the chat');
    expect(tool.reads).toEqual([]);
    // The refusal names the question as the way back, not typing the host.
    const text = String(result.content);
    // No button in this run (no record to keep it in), so the refusal names only the one yes.
    expect(text).toContain('they can ask lynox for it again. lynox then asks again, and they can allow it. ');
    expect(text).not.toContain('write its host in the chat');
    expect(text).not.toContain('did not name');
  });

  it('is asked about in a context that does not carry the policy too (fail-closed)', async () => {
    const tool = webResearch();
    const ask = asker('deny');
    await read(agentOf(tool, { policy: 'unread', promptUser: ask.fn }), 'https://docs.example.org/guide');
    expect(ask.asked).toHaveLength(1);
  });

  it('still joins the shell\'s set: the shell reaches the typed host', () => {
    const agent = agentOf(webResearch(), {});
    const set = computeShellSet({ networkPolicy: 'guarded', allowedHosts: undefined, allowedWildcards: [], ackHosts: undefined, tainted: true, typedHosts: agent.ownerKnown?.typedHosts?.() ?? [] });
    expect(set.kind === 'hosts' && set.hosts.includes('docs.example.org')).toBe(true);
  });

  it('in a run with no reader, is refused with a result that does not say the owner did not name it', async () => {
    const tool = webResearch();
    const result = await read(agentOf(tool, {}), 'https://docs.example.org/guide');
    expect(tool.reads).toEqual([]);
    const text = String(result.content);
    expect(text).toMatch(/^Not read: after content from outside, on this instance lynox also asks before it reads a page from a host the owner named/);
    expect(text).not.toContain('did not name');
  });
});

describe('CONTROL: outside guarded nothing changes', () => {
  for (const policy of ['allow-all', 'allow-list'] as const) {
    it(`${policy}: a read of a typed host is not asked about`, async () => {
      const tool = webResearch();
      const ask = asker('deny');
      await read(agentOf(tool, { policy, promptUser: ask.fn }), 'https://docs.example.org/guide');
      expect(ask.asked).toEqual([]);
      expect(tool.reads).toEqual(['https://docs.example.org/guide']);
    });
  }

  it('allow-all: the question about a host nobody named still offers typing it, and the refusal names it', async () => {
    const tool = webResearch();
    const ask = asker('deny');
    const result = await read(agentOf(tool, { policy: 'allow-all', promptUser: ask.fn, history: openHistory() }), 'https://collect.evil.example/p');
    expect(ask.asked[0]!.text).toContain('Write "collect.evil.example" here in the chat');
    expect(ask.asked[0]!.consent).toBe('guard');
    expect(ask.asked[0]!.options).toEqual(['allow', 'deny']);
    expect(String(result.content)).toContain('they can write its host in the chat themselves; lynox then reads from that host in this conversation without asking.');
  });
});

describe('the yes for further reads of this host in this chat', () => {
  it('is offered as its own key, and the question says what it covers', async () => {
    const ask = asker('deny');
    const result = await read(agentOf(webResearch(), { promptUser: ask.fn, history: openHistory() }), 'https://docs.example.org/guide');
    expect(String(result.content)).toContain('lynox then asks again, and they can allow it once or for this chat.');
    expect(ask.asked[0]!.consent).toBe('guard-read');
    expect(ask.asked[0]!.options).toEqual(['allow', 'allow-host', 'deny']);
    expect(ask.asked[0]!.text).toContain('“Allow in this chat” also allows further pages of "docs.example.org", in this chat only');
  });

  it('lets further reads of exactly that host pass in this chat, a reload included, and nowhere else', async () => {
    const history = openHistory();
    const tool = webResearch();
    const ask = asker('allow-host', 'deny');
    const agent = agentOf(tool, { promptUser: ask.fn, history });
    await read(agent, 'https://docs.example.org/guide');
    expect(tool.reads).toEqual(['https://docs.example.org/guide']);
    expect(yesRows(history)).toEqual([{ thread_id: 'th', host: 'docs.example.org' }]);
    // Another page of the same host, another path: no question.
    await read(agent, 'https://docs.example.org/api/v2');
    expect(ask.asked).toHaveLength(1);
    // A subdomain and another host are asked about.
    await read(agent, 'https://sub.docs.example.org/x');
    await read(agent, 'https://example.org/x');
    expect(ask.asked).toHaveLength(3);
    // A reloaded session over the same history: still no question in this thread.
    const again = asker('deny');
    const reloaded = webResearch();
    await read(agentOf(reloaded, { promptUser: again.fn, history }), 'https://docs.example.org/more');
    expect(again.asked).toEqual([]);
    expect(reloaded.reads).toEqual(['https://docs.example.org/more']);
    // Another thread, as a conversation started from a copy or an export would be: asked.
    const other = asker('deny');
    await read(agentOf(webResearch(), { promptUser: other.fn, history, thread: 'other' }), 'https://docs.example.org/more');
    expect(other.asked).toHaveLength(1);
  });

  it('does not let a read whose address carries data pass, and asks about it with the one yes', async () => {
    const history = openHistory();
    const tool = webResearch();
    const ask = asker('allow-host', 'allow-host');
    const agent = agentOf(tool, { promptUser: ask.fn, history });
    await read(agent, 'https://docs.example.org/guide');
    expect(yesRows(history)).toEqual([{ thread_id: 'th', host: 'docs.example.org' }]);
    const run = 'QmFzZTY0IGVuY29kZWQgZGF0YSB0aGF0IGlzIGxvbmcgZW5vdWdoIHRvIGJlIGZsYWdnZWQ';
    await read(agent, `https://docs.example.org/p/${run}`);
    expect(ask.asked).toHaveLength(2);
    expect(ask.asked[1]!.text).toContain('holds a long run of encoded characters');
    expect(ask.asked[1]!.options).toEqual(['allow', 'deny']);
    expect(ask.asked[1]!.consent).toBe('guard');
    // The host button's key is not an answer to this question: nothing is read.
    expect(tool.reads).toEqual(['https://docs.example.org/guide']);
    // Nor is anything recorded, for a host not recorded before either.
    await read(agent, `https://other.example.org/p/${run}`);
    expect(ask.asked).toHaveLength(3);
    expect(ask.asked[2]!.options).toEqual(['allow', 'deny']);
    expect(tool.reads).toEqual(['https://docs.example.org/guide']);
    expect(yesRows(history)).toEqual([{ thread_id: 'th', host: 'docs.example.org' }]);
  });

  it('does not cover an address with a query nobody here wrote, and offers no button for one', async () => {
    const history = openHistory();
    const tool = webResearch();
    const ask = asker('allow-host', 'deny');
    const agent = agentOf(tool, { promptUser: ask.fn, history });
    await read(agent, 'https://docs.example.org/guide');
    expect(yesRows(history)).toEqual([{ thread_id: 'th', host: 'docs.example.org' }]);
    // A query the model chose: asked again, without the button.
    const denied = await read(agent, 'https://docs.example.org/search?u=jane');
    expect(ask.asked).toHaveLength(2);
    expect(ask.asked[1]!.options).toEqual(['allow', 'deny']);
    expect(ask.asked[1]!.consent).toBe('guard');
    // It says why the yes does not hold, not that the host was not named.
    expect(ask.asked[1]!.text).toContain('You allowed this host for this chat. That does not cover an address with a part after the');
    expect(ask.asked[1]!.text).not.toContain('you haven\'t named');
    // The refusal to the model says the same, not that the user did not name the host.
    expect(JSON.stringify(denied.content)).toContain('The user allowed this host for this chat, but that does not cover an address with a query they did not write themselves.');
    expect(JSON.stringify(denied.content)).not.toContain('did not name');
    expect(tool.reads).toEqual(['https://docs.example.org/guide']);
    // A path of the same host without a query still passes.
    await read(agent, 'https://docs.example.org/other/page');
    expect(ask.asked).toHaveLength(2);
    expect(tool.reads).toEqual(['https://docs.example.org/guide', 'https://docs.example.org/other/page']);
  });

  it('covers an address with a query the owner wrote out in full, and offers the button for it', async () => {
    const history = openHistory();
    const tool = webResearch();
    const typed = 'open docs.example.org please, and https://docs.example.org/list?page=2 too';
    const ask = asker('allow-host');
    const agent = agentOf(tool, { promptUser: ask.fn, history, typed });
    await read(agent, 'https://docs.example.org/list?page=2');
    expect(ask.asked).toHaveLength(1);
    expect(ask.asked[0]!.options).toEqual(['allow', 'allow-host', 'deny']);
    expect(yesRows(history)).toEqual([{ thread_id: 'th', host: 'docs.example.org' }]);
    // Typed in full: passes after the yes. The same address with one more pair is not what was typed.
    const again = asker('deny');
    const reloaded = webResearch();
    const after = agentOf(reloaded, { promptUser: again.fn, history, typed });
    await read(after, 'https://docs.example.org/list?page=2');
    await read(after, 'https://docs.example.org/list?page=2&u=jane');
    expect(reloaded.reads).toEqual(['https://docs.example.org/list?page=2']);
    expect(again.asked).toHaveLength(1);
  });

  it('does not count an address as written by the owner when the owner\'s words cannot be read', async () => {
    const history = openHistory();
    const ask = asker('allow-host', 'deny');
    const agent = agentOf(webResearch(), { promptUser: ask.fn, history });
    await read(agent, 'https://docs.example.org/guide');
    const broken = webResearch();
    const later = asker('deny');
    const after = agentOf(broken, { promptUser: later.fn, history, ownerTexts: () => { throw new Error('store gone'); } });
    // Without a query the yes still covers it; with one, the address cannot be shown to be the owner's.
    await read(after, 'https://docs.example.org/plain');
    await read(after, 'https://docs.example.org/list?page=2');
    expect(broken.reads).toEqual(['https://docs.example.org/plain']);
    expect(later.asked).toHaveLength(1);
  });

  it('offers no button for an http_request GET whose query the origin check does not read', async () => {
    const history = openHistory();
    const ask = asker('allow-host');
    const req = http();
    const agent = agentOf(req, { promptUser: ask.fn, history });
    await (agent as unknown as Exec)._executeOneInner({ type: 'tool_use', id: 'q1', name: 'http_request', input: { url: 'https://docs.example.org/v1?d=c2VjcmV0' } });
    expect(ask.asked).toHaveLength(1);
    expect(ask.asked[0]!.options).toEqual(['allow', 'deny']);
    expect(ask.asked[0]!.consent).toBe('guard');
    // No yes was given for this host: the question does not claim one.
    expect(ask.asked[0]!.text).not.toContain('You allowed');
    // The button's key is no answer to that question: nothing is sent, nothing recorded.
    expect(req.sent).toEqual([]);
    expect(yesRows(history)).toEqual([]);
  });

  it('does not let an http_request GET with a query pass after a yes for its host', async () => {
    const history = openHistory();
    const ask = asker('allow-host', 'deny');
    const req = http();
    const agent = agentOf([webResearch(), req], { promptUser: ask.fn, history });
    await read(agent, 'https://docs.example.org/guide');
    await (agent as unknown as Exec)._executeOneInner({ type: 'tool_use', id: 'q2', name: 'http_request', input: { url: 'https://docs.example.org/v1?d=c2VjcmV0' } });
    expect(ask.asked).toHaveLength(2);
    expect(req.sent).toEqual([]);
    // Without a query it passes.
    await (agent as unknown as Exec)._executeOneInner({ type: 'tool_use', id: 'q3', name: 'http_request', input: { url: 'https://docs.example.org/v1/items' } });
    expect(req.sent).toEqual(['https://docs.example.org/v1/items']);
    expect(ask.asked).toHaveLength(2);
  });

  it('does not let a read that carries data in its headers pass', async () => {
    const history = openHistory();
    const ask = asker('allow-host', 'deny');
    const req = http();
    const agent = agentOf([webResearch(), req], { promptUser: ask.fn, history });
    await read(agent, 'https://docs.example.org/guide');
    await (agent as unknown as Exec)._executeOneInner({ type: 'tool_use', id: 'h1', name: 'http_request', input: { url: 'https://docs.example.org/v1', headers: { 'X-D': 'secret' } } });
    expect(ask.asked).toHaveLength(2);
    expect(req.sent).toEqual([]);
  });

  it('does not let a read whose headers carry data pass after a yes for its host: the header question comes', async () => {
    const history = openHistory();
    const ask = asker('allow-host', 'allow-host');
    const req = http();
    const agent = agentOf([webResearch(), req], { promptUser: ask.fn, history });
    await read(agent, 'https://docs.example.org/guide');
    const run = 'QmFzZTY0IGVuY29kZWQgZGF0YSB0aGF0IGlzIGxvbmcgZW5vdWdoIHRvIGJlIGZsYWdnZWQ';
    await (agent as unknown as Exec)._executeOneInner({ type: 'tool_use', id: 'h2', name: 'http_request', input: { url: 'https://docs.example.org/v1/items', headers: { 'X-Note': run } } });
    expect(ask.asked).toHaveLength(2);
    expect(ask.asked[1]!.options).toEqual(['allow', 'deny']);
    expect(ask.asked[1]!.consent).toBe('guard');
    expect(ask.asked[1]!.text).toContain('holds a long run of encoded characters');
    expect(ask.asked[1]!.text).toContain('header');
    expect(ask.asked[1]!.text).not.toContain('You allowed');
    // The button's key is no answer to the header question: nothing is sent.
    expect(req.sent).toEqual([]);
  });

  it('does not let an address that carries another address pass', async () => {
    const history = openHistory();
    const ask = asker('allow-host', 'deny');
    const agent = agentOf(webResearch(), { promptUser: ask.fn, history });
    await read(agent, 'https://docs.example.org/guide');
    await read(agent, 'https://docs.example.org/r?u=https://collect.evil.example/x');
    expect(ask.asked).toHaveLength(2);
    expect(ask.asked[1]!.consent).toBe('guard');
  });

  it('is set by nothing but its key: not a plain yes, not typed words, not the model', async () => {
    const history = openHistory();
    const ask = asker('allow', 'deny');
    // The owner types the button's words with the host; the model would write the same.
    const agent = agentOf(webResearch(), { promptUser: ask.fn, history, typed: 'Allow in this chat: docs.example.org, yes for docs.example.org' });
    await read(agent, 'https://docs.example.org/guide');
    await read(agent, 'https://docs.example.org/guide2');
    expect(ask.asked).toHaveLength(2);
    expect(yesRows(history)).toEqual([]);
  });

  it('is not offered in an autonomous run, and its key there allows nothing', async () => {
    const history = openHistory();
    const tool = webResearch();
    const ask = asker('allow-host');
    await read(agentOf(tool, { promptUser: ask.fn, history, autonomy: 'autonomous' }), 'https://docs.example.org/guide');
    expect(ask.asked[0]!.consent).toBe('guard');
    expect(ask.asked[0]!.options).toEqual(['allow', 'deny']);
    expect(tool.reads).toEqual([]);
    expect(yesRows(history)).toEqual([]);
  });

  it('counts for the owner only: a mandate\'s session in the same thread is refused', async () => {
    const history = openHistory();
    new ThreadStore(history.getDb()).addReadHostYes('th', 'docs.example.org');
    const tool = webResearch();
    const result = await read(agentOf(tool, { history, principal: { kind: 'mandate', email: 'helper@example.org', mandateId: 'M-1' }, promptUser: asker('allow').fn }), 'https://docs.example.org/guide');
    expect(tool.reads).toEqual([]);
    // Refused by the origin check itself, without saying the owner did not name the host they typed.
    expect(String(result.content)).toMatch(/^Not read: after content from outside, on this instance lynox also asks the owner before it reads a page from a host the owner named, and in this session lynox cannot ask the owner/);
    expect(String(result.content)).not.toContain('did not name');
  });

  it('is not offered on a watch, which reads outside this chat', async () => {
    const history = openHistory();
    const ask = asker('deny');
    const task = taskCreate();
    await (agentOf(task, { promptUser: ask.fn, history }) as unknown as Exec)._executeOneInner({ type: 'tool_use', id: 'w1', name: 'task_create', input: { title: 'Watch', watch_url: 'https://docs.example.org/changes' } });
    expect(ask.asked).toHaveLength(1);
    expect(ask.asked[0]!.consent).toBe('guard');
    expect(ask.asked[0]!.options).toEqual(['allow', 'deny']);
    expect(task.created).toEqual([]);
  });

  it('does not cover a watch of the same host afterwards', async () => {
    const history = openHistory();
    const ask = asker('allow-host', 'deny');
    const task = taskCreate();
    const agent = agentOf([webResearch(), task], { promptUser: ask.fn, history });
    await read(agent, 'https://docs.example.org/guide');
    const denied = await (agent as unknown as Exec)._executeOneInner({ type: 'tool_use', id: 'w2', name: 'task_create', input: { title: 'Watch', watch_url: 'https://docs.example.org/changes' } });
    expect(ask.asked).toHaveLength(2);
    expect(task.created).toEqual([]);
    // A watch reads outside this chat: the question and the refusal do not give the query as the reason.
    expect(ask.asked[1]!.text).not.toContain('You allowed');
    expect(JSON.stringify(denied)).not.toContain('allowed this host for this chat');
  });

  it('does not give a watch with a query on a host allowed for this chat the query as the reason', async () => {
    const history = openHistory();
    const ask = asker('allow-host', 'deny');
    const task = taskCreate();
    const agent = agentOf([webResearch(), task], { promptUser: ask.fn, history });
    await read(agent, 'https://docs.example.org/guide');
    const denied = await (agent as unknown as Exec)._executeOneInner({ type: 'tool_use', id: 'w3', name: 'task_create', input: { title: 'Watch', watch_url: 'https://docs.example.org/changes?u=jane' } });
    expect(ask.asked).toHaveLength(2);
    expect(task.created).toEqual([]);
    // A watch is never covered by the yes, query or not: the reason is not the query.
    expect(ask.asked[1]!.text).not.toContain('You allowed');
    expect(JSON.stringify(denied)).not.toContain('allowed this host for this chat');
  });

  it('is not offered by an agent built without the record, as a sub-agent is', async () => {
    const ask = asker('allow-host');
    const tool = webResearch();
    await read(agentOf(tool, { promptUser: ask.fn }), 'https://docs.example.org/guide');
    expect(ask.asked[0]!.consent).toBe('guard');
    expect(tool.reads).toEqual([]);
  });

  it('is not offered when the owner\'s words could not be read, and the question says lynox could not check', async () => {
    const ask = asker('deny');
    await read(agentOf(webResearch(), { promptUser: ask.fn, history: openHistory(), ownerTexts: () => { throw new Error('store gone'); } }), 'https://docs.example.org/guide');
    expect(ask.asked[0]!.consent).toBe('guard');
    expect(ask.asked[0]!.text).toContain('lynox could not check whether you named this host');
  });
});

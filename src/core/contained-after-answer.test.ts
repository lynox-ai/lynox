/**
 * A chat that becomes contained while a call waits for the answer to its handler's own question
 * (`agent.ts › promptUser`, `call-connection.ts › heldIfContainedSince`): the answer reads as
 * dismissed, nothing is written, and the call is answered with the containment's refusal. Driven
 * on a real `Agent` with real tools (`_executeOneInner`), and for `http_request` once more at its
 * own handler, in a slot like the agent's but without the agent's answer wrapper, where the
 * check right before the request goes out holds alone.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// No endpoint is on the lock list in production (bulk-plan-unlocked.test.ts holds that); the
// Mistral API, the endpoint locked before, stands in for one here so the locked path stays tested.
vi.mock('./bulk-plan-model-lock.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./bulk-plan-model-lock.js')>();
  const { isMistralHost } = await import('../types/models.js');
  return { ...real, bulkPlanLocked: (on: boolean, url: string | undefined): boolean => on && isMistralHost(url) };
});
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHmac } from 'node:crypto';
import type { IAgent, PromptMeta, ToolEntry } from '../types/index.js';

// A busy machine takes longer than the default 10 s to import and open these stores.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic {
    beta = { messages: { stream: vi.fn() } };
  }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});

vi.mock('./stream.js', () => ({
  StreamProcessor: vi.fn().mockImplementation(function (this: { process: unknown }) {
    this.process = vi.fn();
  }),
}));

// Every request resolves to a public address; the socket is the transport below.
vi.mock('node:dns/promises', () => ({ default: { lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]) } }));

import { Agent } from './agent.js';
import { EngineDb } from './engine-db.js';
import { chatContainedBeyond, Containment, CONTAINED_AFTER_ANSWER, CONTAINED_WRITE_REFUSAL, containedCallRefusal } from './containment.js';
import { createToolContext, type ToolContext } from './tool-context.js';
import { currentCallContainedBeyondOwn, currentCallSignal, heldIfContainedSince, runInCallSlot, type CallSlot } from './call-connection.js';
import { setPinnedTransportForTests } from './network-guard.js';
import { setDataDir } from './config.js';
import { SubjectStore } from './subject-store.js';
import { KnowledgeStore } from './knowledge-store.js';
import { ToolSoftFailure } from './tool-soft-failure.js';
import { accessTokenKey, ApiStore, type ApiProfile } from './api-store.js';
import { ExactClearance } from './exact-clearance.js';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { flattenPrompt } from './prompt-value.js';
import { consentOptions } from './consent-ask.js';
import { httpRequestTool } from '../tools/builtin/http.js';
import { subjectsMergeTool } from '../tools/builtin/subjects-merge.js';
import { memoryRetireTool } from '../tools/builtin/knowledge.js';
import { askUserTool } from '../tools/builtin/ask-user.js';
import { createMailSendTool } from '../integrations/mail/tools/mail-send.js';
import { InMemoryMailRegistry } from '../integrations/mail/tools/registry.js';
import { resetMailRateLimits } from '../integrations/mail/tools/rate-limit.js';
import type { MailEnvelope, MailMessage, MailProvider, MailSendInput, MailSendResult, MailWatchHandle } from '../integrations/mail/provider.js';
import { createSheetsTool } from '../integrations/google/google-sheets.js';
import { FULL_SCOPES, type GoogleAuth } from '../integrations/google/google-auth.js';
import { bindingsAsMigrated } from '../../tests/helpers/vault-bindings.js';
import { LOCKED_WAY } from './bulk-plan-model-lock.js';
import { KeywordCardStore, type KeywordCardSettings } from './keyword-cards.js';
import { createKeywordLookupTool, KEYWORD_LOOKUP_TOOL } from '../tools/builtin/keyword-lookup.js';
import { createKeywordExpandTool, KEYWORD_EXPAND_TOOL } from '../tools/builtin/keyword-expand.js';

const CHAT = 'chat-late';
const STORE_HOST = 'acme.myshopify.com';
const ORIGIN = `https://${STORE_HOST}`;
const SHOP_READ = `${ORIGIN}/admin/api/2025-10/shop.json`;
const OTHER_SERVICE_POST = { url: 'https://api.example.com/x', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"a":1}' };
const STORE_WRITE = { url: `${ORIGIN}/admin/api/2025-10/products/1.json`, method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{"product":{"title":"x"}}' };

let dir: string;
let engineDb: EngineDb;
let containment: Containment;
/** Every request that reached the socket. */
let sent: { url: string; method: string }[];
let answerOf: (url: string) => Response;
let restoreTransport: () => void;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-contained-after-answer-'));
  setDataDir(dir);
  engineDb = new EngineDb(join(dir, 'engine.db'), '');
  containment = new Containment(engineDb.getDb(), null);
  sent = [];
  answerOf = () => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
  restoreTransport = setPinnedTransportForTests(async (input) => {
    sent.push({ url: input.url, method: input.method });
    return answerOf(input.url);
  });
  resetMailRateLimits();
});
afterEach(() => {
  restoreTransport();
  engineDb.close();
  setDataDir(null);
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const containChat = (): void => {
  containment.contain({ kind: 'thread', id: CHAT }, { kind: 'api', connectionId: 'shop-a' }, STORE_HOST);
};

interface Asked { inCall: boolean; consent: unknown; question: string }

/**
 * A real agent in the chat `CHAT`. Its prompt answers `yes` to every question, and records for
 * each one whether it was raised inside the call (by the handler: the call's slot is set) or by
 * the agent before it. With `containInCall`, the first question raised inside the call contains
 * the chat before it is answered.
 */
function agentWith(entry: ToolEntry, yes: string, containInCall: boolean, ctx: ToolContext = createToolContext({})): { agent: Agent; asked: Asked[]; events: Array<Record<string, unknown>> } {
  ctx.containment = containment;
  const agent = new Agent({ name: 'test', model: 'claude-sonnet-4-6', provider: 'anthropic', tools: [entry], toolContext: ctx });
  agent.currentThreadId = CHAT;
  const asked: Asked[] = [];
  agent.promptUser = vi.fn(async (question: unknown, _options?: string[], meta?: PromptMeta) => {
    const inCall = currentCallSignal() !== undefined;
    asked.push({ inCall, consent: meta?.consent, question: flattenPrompt(question as never) });
    if (inCall && containInCall && !containment.isContained({ threadId: CHAT })) containChat();
    // The agent's own guard question is answered with its own yes; the handler's with the tool's.
    return inCall ? yes : 'allow';
  }) as never;
  const events: Array<Record<string, unknown>> = [];
  agent.onStream = (e) => { events.push(e as unknown as Record<string, unknown>); };
  return { agent, asked, events };
}

interface ToolResult { content: unknown; is_error?: boolean }
const dispatch = (agent: Agent, name: string, input: unknown): Promise<ToolResult> =>
  (agent as unknown as { _executeOneInner(tc: unknown): Promise<ToolResult> })._executeOneInner({ type: 'tool_use', id: `tu-${name}`, name, input });

const resultEvents = (events: Array<Record<string, unknown>>): Array<Record<string, unknown>> => events.filter((e) => e['type'] === 'tool_result');

/** The handler's question is the one that contained the chat: exactly one question was raised in the call, of the tool's own consent kind. */
function expectContainedByHandlersQuestion(asked: Asked[], consent: string): void {
  const inCall = asked.filter((a) => a.inCall);
  expect(inCall).toHaveLength(1);
  expect(inCall[0]!.consent).toBe(consent);
}

/**
 * The call was answered with the containment's refusal after the answer (the model reads exactly
 * that sentence and the refusal), recorded as a failed call, and streamed as an error with its
 * reason.
 */
function expectHeld(r: ToolResult, events: Array<Record<string, unknown>>, name: string, input: unknown, planLocked = false): void {
  const refusal = containedCallRefusal(name, input, planLocked)!;
  expect(refusal).not.toBeNull();
  expect(String(r.content)).toBe(`${CONTAINED_AFTER_ANSWER} ${refusal.text}`);
  expect(r.is_error).toBe(true);
  const settled = resultEvents(events);
  expect(settled).toHaveLength(1);
  expect(settled[0]!['result']).toBe(`${CONTAINED_AFTER_ANSWER} ${refusal.text}`);
  expect(settled[0]!['contained']).toBe(refusal.reason);
  expect(settled[0]!['isError']).toBe(true);
  expect(settled[0]!['softFailure']).toBe(true);
}

// ── mail_send ────────────────────────────────────────────────────────────────

class FakeProvider implements MailProvider {
  readonly accountId = 'acct';
  readonly address = 'acct@example.com';
  readonly authType = 'imap' as const;
  list = vi.fn(async (): Promise<ReadonlyArray<MailEnvelope>> => []);
  fetch = vi.fn(async (): Promise<MailMessage> => { throw new Error('not configured'); });
  search = vi.fn(async (): Promise<ReadonlyArray<MailEnvelope>> => []);
  send = vi.fn(async (_input: MailSendInput): Promise<MailSendResult> => ({ messageId: '<sent@x>', accepted: ['ada@example.org'], rejected: [] }));
  watch = vi.fn(async (): Promise<MailWatchHandle> => ({ stop: async () => {} }));
  close = vi.fn(async () => {});
}

function mailSetup(): { entry: ToolEntry; provider: FakeProvider } {
  const provider = new FakeProvider();
  const registry = new InMemoryMailRegistry();
  registry.add(provider);
  registry.setDefault(provider.accountId);
  return { entry: createMailSendTool(registry) as unknown as ToolEntry, provider };
}

const MAIL = { to: 'ada@example.org', subject: 'Offer', body: 'Here is the offer.' };
const SEND_YES = consentOptions('send')[0]!;

describe('mail_send: the chat is contained while its send question is open', () => {
  it('sends nothing on the yes, and answers with the refusal after the answer, streamed with its reason', async () => {
    const { entry, provider } = mailSetup();
    const { agent, asked, events } = agentWith(entry, SEND_YES, true);
    const r = await dispatch(agent, 'mail_send', MAIL);
    expectContainedByHandlersQuestion(asked, 'send');
    expect(provider.send).not.toHaveBeenCalled();
    expectHeld(r, events, 'mail_send', MAIL);
  });

  it('sends the mail once on the same yes when the chat stays clean (control)', async () => {
    const { entry, provider } = mailSetup();
    const { agent, asked, events } = agentWith(entry, SEND_YES, false);
    const r = await dispatch(agent, 'mail_send', MAIL);
    expectContainedByHandlersQuestion(asked, 'send');
    expect(r.is_error).not.toBe(true);
    expect(provider.send).toHaveBeenCalledTimes(1);
    expect(resultEvents(events).some((e) => 'contained' in e)).toBe(false);
  });
});

// ── google_sheets ────────────────────────────────────────────────────────────

function sheetsSetup(): ToolEntry {
  const auth = {
    getAccessToken: vi.fn().mockResolvedValue('mock-token'),
    hasScope: vi.fn().mockImplementation((s: string) => (FULL_SCOPES as readonly string[]).includes(s)),
    hasOwnClientPair: vi.fn().mockReturnValue(true),
    usesServiceAccount: vi.fn().mockReturnValue(false),
  } as unknown as GoogleAuth;
  answerOf = () => new Response(JSON.stringify({ updatedRange: 'Sheet1!A1:B1', updatedRows: 1, updatedColumns: 2, updatedCells: 2 }), { status: 200, headers: { 'content-type': 'application/json' } });
  return createSheetsTool(() => auth) as unknown as ToolEntry;
}

const SHEETS_WRITE = { action: 'write', spreadsheet_id: 'Sheet_id_0123456789', range: 'Sheet1!A1:B1', values: [['Name', 'Score']] };
const GOOGLE_YES = consentOptions('google')[0]!;
const sheetsWrites = (): { url: string; method: string }[] => sent.filter((s) => s.url.startsWith('https://sheets.googleapis.com/') && s.method !== 'GET');

describe('google_sheets: the chat is contained while its write question is open', () => {
  it('writes no cell on the yes, and answers with the refusal after the answer, streamed with its reason', async () => {
    const { agent, asked, events } = agentWith(sheetsSetup(), GOOGLE_YES, true);
    const r = await dispatch(agent, 'google_sheets', SHEETS_WRITE);
    expectContainedByHandlersQuestion(asked, 'google');
    expect(sheetsWrites()).toEqual([]);
    expectHeld(r, events, 'google_sheets', SHEETS_WRITE);
  });

  it('writes the range once on the same yes when the chat stays clean (control)', async () => {
    const { agent, asked } = agentWith(sheetsSetup(), GOOGLE_YES, false);
    const r = await dispatch(agent, 'google_sheets', SHEETS_WRITE);
    expectContainedByHandlersQuestion(asked, 'google');
    expect(r.is_error).not.toBe(true);
    expect(String(r.content)).toContain('Data written successfully');
    expect(sheetsWrites()).toHaveLength(1);
    expect(sheetsWrites()[0]!.method).toBe('PUT');
  });
});

// ── subjects_merge ───────────────────────────────────────────────────────────

function mergeSetup(): { entry: ToolEntry; ctx: ToolContext; subjects: SubjectStore; dupId: string; canonId: string; merge: ReturnType<typeof vi.spyOn> } {
  const subjects = new SubjectStore(engineDb);
  const dupId = subjects.createSubject({ kind: 'person', name: 'Ada' });
  const canonId = subjects.createSubject({ kind: 'person', name: 'Dr. Ada Lovelace' });
  const merge = vi.spyOn(subjects, 'executeMerge');
  const ctx = createToolContext({});
  ctx.subjectStore = subjects;
  return { entry: subjectsMergeTool as unknown as ToolEntry, ctx, subjects, dupId, canonId, merge };
}

const MERGE = { duplicate: 'Ada', canonical: 'Dr. Ada Lovelace' };
const MERGE_YES = consentOptions('merge')[0]!;
const mergedInto = (subjects: SubjectStore, id: string): string | null => subjects.getSubject(id)?.merged_into ?? null;

describe('subjects_merge: the chat is contained while its merge question is open', () => {
  it('merges nothing on the yes, and answers with the refusal after the answer, streamed with its reason', async () => {
    const { entry, ctx, subjects, dupId, canonId, merge } = mergeSetup();
    const { agent, asked, events } = agentWith(entry, MERGE_YES, true, ctx);
    const r = await dispatch(agent, 'subjects_merge', MERGE);
    expectContainedByHandlersQuestion(asked, 'merge');
    expect(merge).not.toHaveBeenCalled();
    expect(mergedInto(subjects, dupId)).toBeNull();
    expect(mergedInto(subjects, canonId)).toBeNull();
    expectHeld(r, events, 'subjects_merge', MERGE);
  });

  it('merges the two once on the same yes when the chat stays clean (control)', async () => {
    const { entry, ctx, subjects, dupId, canonId, merge } = mergeSetup();
    const { agent, asked } = agentWith(entry, MERGE_YES, false, ctx);
    const r = await dispatch(agent, 'subjects_merge', MERGE);
    expectContainedByHandlersQuestion(asked, 'merge');
    expect(r.is_error).not.toBe(true);
    expect(String(r.content)).toContain('Merged the duplicate subject');
    expect(merge).toHaveBeenCalledTimes(1);
    expect(mergedInto(subjects, dupId)).toBe(canonId);
  });
});

// ── memory_retire ────────────────────────────────────────────────────────────

function retireSetup(): { entry: ToolEntry; ctx: ToolContext; ks: KnowledgeStore; id: string; retire: ReturnType<typeof vi.spyOn> } {
  const ks = new KnowledgeStore(engineDb, new SubjectStore(engineDb));
  const id = ks.write({ text: 'ACME uses the old portal', subjectName: 'ACME', sourceChannel: 'agent', sourceUntrusted: false }).id;
  const retire = vi.spyOn(ks, 'retireEntry');
  const ctx = createToolContext({});
  ctx.knowledgeStore = ks;
  return { entry: memoryRetireTool as unknown as ToolEntry, ctx, ks, id, retire };
}

const RETIRE_YES = consentOptions('retire')[0]!;

describe('memory_retire: the chat is contained while its retire question is open', () => {
  it('retires nothing on the yes, and answers with the refusal after the answer, streamed with its reason', async () => {
    const { entry, ctx, ks, id, retire } = retireSetup();
    const { agent, asked, events } = agentWith(entry, RETIRE_YES, true, ctx);
    const input = { id: id.slice(0, 8) };
    const r = await dispatch(agent, 'memory_retire', input);
    expectContainedByHandlersQuestion(asked, 'retire');
    expect(retire).not.toHaveBeenCalled();
    expect(ks.getEntry(id)?.status).toBe('active');
    expectHeld(r, events, 'memory_retire', input);
  });

  it('retires the entry once on the same yes when the chat stays clean (control)', async () => {
    const { entry, ctx, ks, id, retire } = retireSetup();
    const { agent, asked } = agentWith(entry, RETIRE_YES, false, ctx);
    const r = await dispatch(agent, 'memory_retire', { id: id.slice(0, 8) });
    expectContainedByHandlersQuestion(asked, 'retire');
    expect(r.is_error).not.toBe(true);
    expect(retire).toHaveBeenCalledTimes(1);
    expect(ks.getEntry(id)?.status).toBe('superseded');
  });
});

// ── http_request, through the agent ─────────────────────────────────────────

const GUARD_YES = consentOptions('guard')[0]!;
const otherServiceSends = (): { url: string; method: string }[] => sent.filter((s) => s.url.startsWith('https://api.example.com/'));

describe('http_request: the chat is contained while its outbound question is open', () => {
  it('sends nothing to the other service on the yes, and answers with the refusal after the answer, streamed with its reason', async () => {
    const { agent, asked, events } = agentWith(httpRequestTool as unknown as ToolEntry, GUARD_YES, true);
    const r = await dispatch(agent, 'http_request', OTHER_SERVICE_POST);
    expectContainedByHandlersQuestion(asked, 'guard');
    // The question raised in the call is the handler's outbound question, which names the host.
    expect(asked.find((a) => a.inCall)!.question).toContain('api.example.com');
    expect(otherServiceSends()).toEqual([]);
    expectHeld(r, events, 'http_request', OTHER_SERVICE_POST);
  });

  it('sends the request once on the same yes when the chat stays clean (control)', async () => {
    const { agent, asked } = agentWith(httpRequestTool as unknown as ToolEntry, GUARD_YES, false);
    const r = await dispatch(agent, 'http_request', OTHER_SERVICE_POST);
    expectContainedByHandlersQuestion(asked, 'guard');
    expect(r.is_error).not.toBe(true);
    expect(otherServiceSends()).toEqual([{ url: OTHER_SERVICE_POST.url, method: 'POST' }]);
  });
});

// ── ask_user, a call on the list ─────────────────────────────────────────────

describe('chatContainedBeyond: what else holds the chat besides the call\'s own connection', () => {
  const agent = (): Pick<IAgent, 'currentThreadId' | 'originThreadId' | 'toolContext'> => ({ currentThreadId: CHAT, toolContext: { containment } as unknown as ToolContext });
  const OWN = [{ kind: 'api' as const, connectionId: 'shop-a' }];

  it('does not count the call\'s own connection (control)', () => {
    containChat();
    expect(chatContainedBeyond(agent(), OWN)).toBe(false);
  });

  it('counts the chat as held when its record cannot be read', () => {
    containChat();
    vi.spyOn(containment, 'threadConnections').mockImplementation(() => { throw new Error('database is closed'); });
    expect(chatContainedBeyond(agent(), OWN)).toBe(true);
  });
});

describe('ask_user: the chat is contained while its question is open', () => {
  it('passes the answer on unchanged, and the chat is contained after it', async () => {
    const { agent, asked, events } = agentWith(askUserTool as unknown as ToolEntry, 'Blue', true);
    const r = await dispatch(agent, 'ask_user', { question: 'Which colour?' });
    expect(asked.filter((a) => a.inCall)).toHaveLength(1);
    expect(containment.isContained({ threadId: CHAT })).toBe(true);
    expect(r.is_error).not.toBe(true);
    expect(r.content).toBe('Blue');
    expect(resultEvents(events).some((e) => 'contained' in e)).toBe(false);
  });
});

// ── http_request at its own handler, without the agent's answer wrapper ─────

describe('http_request in a contained chat, at the handler alone', () => {
  const TOKEN = 'shpat-store-value';
  const KEY = 'vault-key-of-this-instance';
  const bind = (id: string, origin: string, value: string): string => createHmac('sha256', KEY).update(`${id}|${origin}|${value}`).digest('hex');
  let ctx: ToolContext;
  let asked: number;
  /** The chat becomes contained while the handler's question is open, after every check before it. */
  let containDuringQuestion: boolean;
  /** Another store connection contains the chat while the handler's question is open. */
  let containOtherDuringQuestion: boolean;

  beforeEach(() => {
    vi.stubEnv('LYNOX_MANAGED_CONTROL_PLANE_URL', 'https://cp.example.invalid');
    vi.stubEnv('LYNOX_MANAGED_INSTANCE_ID', 'inst-1');
    vi.stubEnv('LYNOX_HTTP_SECRET', 's');
    asked = 0;
    containDuringQuestion = false;
    containOtherDuringQuestion = false;
    const store = new ApiStore();
    store.register({
      id: 'shop-a', name: 'Acme', base_url: ORIGIN, description: 'stub',
      auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop: 'acme' }, client_id_key: 'S_CID', client_secret_key: 'S_CSECRET' } },
      custom_endpoint_ack: { accepted: true, hosts: [STORE_HOST], accepted_at: '2026-10-18T00:00:00.000Z' },
      oauth_grant: { origin: 'callback', state: 'connected', granted_scope: ['write_products', 'write_files', 'write_translations', 'read_locales'], store_binding: bind('shop-a', ORIGIN, TOKEN) },
    } as ApiProfile);
    ctx = createToolContext({});
    ctx.shellIsolation = { kind: 'sidecar', socket: '/run/lynox/shell.sock', root: {} } as never;
    ctx.apiStore = store;
    ctx.exactClearance = new ExactClearance(
      { url: 'https://cp.example.invalid', instanceId: 'inst-1', secret: 's' },
      { isSet: () => false, set: () => undefined },
      { fetch: (async () => new Response('{"ok":true}', { status: 200 })) as unknown as typeof fetch },
    );
    ctx.storeBindingDigest = bind;
    ctx.containment = containment;
    ctx.vaultNameBindings = bindingsAsMigrated(store);
    ctx.threadStore = { getThread: (id: string) => ({ id, skip_extraction: 1 }), updateThread: () => undefined } as never;
    answerOf = (url) => (url.startsWith(ORIGIN)
      ? new Response('{"shop":{"name":"Acme"}}', { status: 200, headers: { 'content-type': 'application/json' } })
      : new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }));
  });

  /** An owner who answers Allow to every question: a refusal below is the containment's, not a missing consent. */
  function owner(): IAgent {
    return {
      toolContext: ctx,
      sessionCounters: { httpRequests: 0, writeBytes: 0 },
      principal: OWNER_PRINCIPAL,
      currentThreadId: CHAT,
      governingContract: () => ({ contract: undefined, withheld: 'none' }),
      promptUser: async () => {
        asked++;
        if (containDuringQuestion) containChat();
        if (containOtherDuringQuestion) containment.contain({ kind: 'thread', id: CHAT }, { kind: 'api', connectionId: 'shop-b' }, 'other.myshopify.com');
        return GUARD_YES;
      },
      secretStore: {
        resolve: (n: string) => (n === accessTokenKey('shop-a') ? TOKEN : null),
        containsSecret: () => false,
        maskSecrets: (t: string) => t,
        listNames: () => [accessTokenKey('shop-a')],
      },
    } as unknown as IAgent;
  }

  /** The handler inside a slot as the agent builds it for a call it dispatched: it knows what the
   *  call contained its own chat for, and nothing turns the stub's answers into a no. */
  async function send(input: { url: string; method: string; headers?: Record<string, string>; body?: string }, inCall = true, planLocked = false): Promise<string> {
    const agent = planLocked ? { ...owner(), bulkPlanModelLocked: true } as IAgent : owner();
    const slot: CallSlot = {};
    slot.containedBeyondOwn = () => chatContainedBeyond(agent, slot.ownContainment ?? []);
    try {
      return await (inCall ? runInCallSlot(slot, () => httpRequestTool.handler(input, agent)) : httpRequestTool.handler(input, agent));
    } catch (err) {
      if (err instanceof ToolSoftFailure) return err.agentVisibleResult;
      return `thrown: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  it('refuses a POST to another service when the chat is contained during its question: the containment\'s own text, and nothing is sent', async () => {
    containDuringQuestion = true;
    const out = await send(OTHER_SERVICE_POST);
    // The chat was clean through every check before the question, and the answer is a yes: the
    // refusal comes from the check right before the request goes out.
    expect(asked).toBe(1);
    expect(containment.isContained({ threadId: CHAT })).toBe(true);
    expect(out).toBe(containedCallRefusal('http_request', OTHER_SERVICE_POST)!.text);
    expect(sent).toEqual([]);
  });

  it('sends a write to the store from a clean chat: the containment its own request causes does not hold it', async () => {
    const out = await send(STORE_WRITE);
    expect(asked).toBe(1);
    expect(containment.isContained({ threadId: CHAT })).toBe(true);
    expect(out).not.toContain(CONTAINED_WRITE_REFUSAL);
    expect(sent.map((s) => [s.url, s.method]), out).toEqual([[STORE_WRITE.url, 'PUT']]);
  });

  it('refuses the same write when another store connection contains the chat during its question, and sends nothing', async () => {
    containOtherDuringQuestion = true;
    const out = await send(STORE_WRITE);
    expect(asked).toBe(1);
    expect(out).toBe(containedCallRefusal('http_request', STORE_WRITE)!.text);
    expect(sent).toEqual([]);
  });

  it('on a model that may not plan a bulk run, refuses that write before the send with the text that names the model switch', async () => {
    containOtherDuringQuestion = true;
    const out = await send(STORE_WRITE, true, true);
    expect(asked).toBe(1);
    expect(out).toBe(containedCallRefusal('http_request', STORE_WRITE, true)!.text);
    expect(out).toContain(LOCKED_WAY);
    expect(sent).toEqual([]);
  });

  it('sends the POST to another service outside a dispatched call, where the check before the send does not run (control)', async () => {
    containDuringQuestion = true;
    const out = await send(OTHER_SERVICE_POST, false);
    expect(asked).toBe(1);
    expect(otherServiceSends(), out).toEqual([{ url: OTHER_SERVICE_POST.url, method: 'POST' }]);
  });

  /** The real agent over the same store: its answer wrapper and its slot decide, with the
   *  containment the call's own store request causes. */
  function storeAgent(containOther: boolean, planLocked = false): { agent: Agent; asked: Asked[]; events: Array<Record<string, unknown>> } {
    // Locked only on Mistral while bulk runs are on: the tool context holds their ledger.
    if (planLocked) ctx.bulkLedger = {} as NonNullable<typeof ctx.bulkLedger>;
    const agent = new Agent({
      name: 'test', tools: [httpRequestTool as unknown as ToolEntry], toolContext: ctx,
      ...(planLocked
        ? { model: 'mistral-large-2512', provider: 'openai' as const, apiBaseURL: 'https://api.mistral.ai/v1', apiKey: 'k' }
        : { model: 'claude-sonnet-4-6', provider: 'anthropic' as const }),
      secretStore: {
        resolve: (n: string) => (n === accessTokenKey('shop-a') ? TOKEN : null),
        containsSecret: () => false,
        maskSecrets: (t: string) => t,
        listNames: () => [accessTokenKey('shop-a')],
        hasConsent: () => true,
        resolveSecretRefs: (x: unknown) => x,
        extractSecretNames: () => [],
      } as never,
    });
    agent.currentThreadId = CHAT;
    const asked: Asked[] = [];
    agent.promptUser = vi.fn(async (question: unknown, _options?: string[], meta?: PromptMeta) => {
      const inCall = currentCallSignal() !== undefined;
      asked.push({ inCall, consent: meta?.consent, question: flattenPrompt(question as never) });
      if (inCall && containOther) containment.contain({ kind: 'thread', id: CHAT }, { kind: 'api', connectionId: 'shop-b' }, 'other.myshopify.com');
      return inCall ? GUARD_YES : 'allow';
    }) as never;
    const events: Array<Record<string, unknown>> = [];
    agent.onStream = (e) => { events.push(e as unknown as Record<string, unknown>); };
    return { agent, asked, events };
  }

  it('through the agent, sends a write to the store from a clean chat once: the containment its own request causes does not hold it', async () => {
    const { agent, asked, events } = storeAgent(false);
    const r = await dispatch(agent, 'http_request', STORE_WRITE);
    expect(asked.filter((a) => a.inCall)).toHaveLength(1);
    expect(containment.isContained({ threadId: CHAT })).toBe(true);
    expect(r.is_error, String(r.content)).not.toBe(true);
    expect(sent.map((s) => [s.url, s.method])).toEqual([[STORE_WRITE.url, 'PUT']]);
    expect(resultEvents(events).some((e) => 'contained' in e)).toBe(false);
  });

  it('through the agent, holds the same write when another store connection contains the chat during its question, and sends nothing', async () => {
    const { agent, asked, events } = storeAgent(true);
    const r = await dispatch(agent, 'http_request', STORE_WRITE);
    expect(asked.filter((a) => a.inCall)).toHaveLength(1);
    expectHeld(r, events, 'http_request', STORE_WRITE);
    expect(sent).toEqual([]);
  });

  it('through the agent on a model that may not plan a bulk run, holds that write with the text that names the model switch', async () => {
    const { agent, asked, events } = storeAgent(true, true);
    expect(agent.bulkPlanModelLocked).toBe(true);
    const r = await dispatch(agent, 'http_request', STORE_WRITE);
    expect(asked.filter((a) => a.inCall)).toHaveLength(1);
    expectHeld(r, events, 'http_request', STORE_WRITE, true);
    expect(String(r.content)).toContain(LOCKED_WAY);
    expect(sent).toEqual([]);
  });

  /** Calls of one tool batch, each in a slot of its own with the agent's containment checks and
   *  answer wrapper (not its twins count): twins wait on one question, and a later call of the
   *  batch reads what it left. */
  function batchOf(answer: string, containDuring: boolean): { send: (input: typeof OTHER_SERVICE_POST) => Promise<string> } {
    const batch = {};
    const base = owner() as unknown as Record<string, unknown>;
    const ask = async (): Promise<string> => {
      asked++;
      if (containDuring) containChat();
      return answer;
    };
    return {
      send: async (input) => {
        const slot: CallSlot = {};
        const agent = {
          ...base,
          approvalBatch: () => batch,
          promptUser: () => heldIfContainedSince(ask(), '__dismissed__'),
        } as unknown as IAgent;
        slot.containedBeyondOwn = () => chatContainedBeyond(agent, slot.ownContainment ?? []);
        slot.containedNow = () => (slot.containedBeyondOwn!() ? containedCallRefusal('http_request', input) : null);
        try {
          return await runInCallSlot(slot, () => httpRequestTool.handler(input, agent));
        } catch (err) {
          if (err instanceof ToolSoftFailure) return err.agentVisibleResult;
          return `thrown: ${err instanceof Error ? err.message : String(err)}`;
        }
      },
    };
  }

  it('answers both twins of a batch with the containment\'s refusal when the chat is contained during their one question, not as denied by the user', async () => {
    const { send } = batchOf(GUARD_YES, true);
    const refusal = containedCallRefusal('http_request', OTHER_SERVICE_POST)!.text;
    const [a, b] = await Promise.all([send(OTHER_SERVICE_POST), send(OTHER_SERVICE_POST)]);
    expect(asked).toBe(1);
    expect([a, b]).toEqual([refusal, refusal]);
    expect(sent).toEqual([]);
  });

  it('asks a second call of the batch to the same host itself when the first one\'s answer was held, not as denied earlier', async () => {
    const { send } = batchOf(GUARD_YES, true);
    const refusal = containedCallRefusal('http_request', OTHER_SERVICE_POST)!.text;
    const other = { ...OTHER_SERVICE_POST, body: '{"a":2}' };
    const [a, b] = await Promise.all([send(OTHER_SERVICE_POST), send(other)]);
    expect(asked).toBe(2);
    expect([a, b]).toEqual([refusal, containedCallRefusal('http_request', other)!.text]);
    for (const out of [a, b]) expect(out).not.toContain('did not get a yes earlier in this batch');
    expect(sent).toEqual([]);
  });

  it('keeps a real no in a clean chat as the user\'s denial for the twin and the rest of the batch (control)', async () => {
    const { send } = batchOf(consentOptions('guard')[1]!, false);
    const [a, b] = await Promise.all([send(OTHER_SERVICE_POST), send(OTHER_SERVICE_POST)]);
    expect(asked).toBe(1);
    for (const out of [a, b]) expect(out).toContain('declined this request when asked');
    const later = await send(OTHER_SERVICE_POST);
    expect(asked).toBe(1);
    expect(later).toContain('did not get a yes earlier in this batch');
    expect(sent).toEqual([]);
  });

  it('sends the same POST from a chat that is not contained (control)', async () => {
    const out = await send(OTHER_SERVICE_POST);
    expect(asked).toBe(1);
    expect(out).not.toContain(containedCallRefusal('http_request', OTHER_SERVICE_POST)!.text);
    expect(otherServiceSends()).toEqual([{ url: OTHER_SERVICE_POST.url, method: 'POST' }]);
  });

  it('sends a read of the store from the same contained chat (control)', async () => {
    containChat();
    const out = await send({ url: SHOP_READ, method: 'GET' });
    expect(containedCallRefusal('http_request', { url: SHOP_READ, method: 'GET' })).toBeNull();
    expect(sent.map((s) => [s.url, s.method]), out).toEqual([[SHOP_READ, 'GET']]);
    expect(out).toContain('Acme');
  });
});

// ── keyword_lookup ───────────────────────────────────────────────────────────

describe('keyword_lookup: the chat is contained while its key is attached', () => {
  /** A real agent in `CHAT`, watched by the owner, with one approved keyword list of that chat. */
  function keywordSetup(attachContains: boolean): { agent: Agent; events: Array<Record<string, unknown>>; cards: KeywordCardStore; cardId: string } {
    const cards = new KeywordCardStore(engineDb.getDb());
    const settings: KeywordCardSettings = { params: () => ({ endpoint: 'search_volume', locationCode: 2756, languageCode: 'de' }) };
    const proposed = cards.propose(CHAT, [{ kind: 'api', connectionId: 'shop-a', host: STORE_HOST }], { accepted: [{ input: 'lampe', catalogForm: 'lampe' }], notInCatalog: [], truncated: null, nothingPublic: false });
    if (!proposed.ok) throw new Error('propose');
    const decided = cards.decide(proposed.card.id, proposed.card.version, ['lampe'], settings, { locationCode: 2756, languageCode: 'de' });
    if (!decided.ok) throw new Error('decide');
    const entry = createKeywordLookupTool({
      cards: () => cards,
      fetch: (async () => new Response('{}', { status: 200 })) as never,
      attach: (async (_url: string, headers: Record<string, string>) => {
        headers['Authorization'] = 'Basic eDp5';
        if (attachContains) containChat();
        return { ok: true as const, slot: 'authorization' };
      }) as never,
    }) as unknown as ToolEntry;
    const ctx = createToolContext({});
    (ctx as { apiStore: unknown }).apiStore = { getByHostname: () => ({ id: 'dfs', auth: { type: 'basic', basic_format: 'user_pass_split' } }) };
    const { agent, events } = agentWith(entry, 'yes', false, ctx);
    agent.currentRunId = 'run-k';
    agent.ownerWatching = true;
    return { agent, events, cards, cardId: decided.card.id };
  }

  it('answers with the refusal the dispatch gives a contained chat, byte for byte, streamed with its reason, and the list stays approved', async () => {
    const { agent, events, cards, cardId } = keywordSetup(true);
    const held = await dispatch(agent, KEYWORD_LOOKUP_TOOL, { card_id: cardId });
    const refusal = containedCallRefusal(KEYWORD_LOOKUP_TOOL, { card_id: cardId })!;
    expect(String(held.content)).not.toContain(CONTAINED_AFTER_ANSWER);
    expect(held.is_error).toBe(true);
    const settled = resultEvents(events);
    expect(settled).toHaveLength(1);
    expect(settled[0]!['result']).toBe(refusal.text);
    expect(settled[0]!['contained']).toBe(refusal.reason);
    expect(cards.get(cardId)!.state).toBe('decided');
    // The same call, now refused by the dispatch before the handler runs: the same answer.
    const atDispatch = await dispatch(agent, KEYWORD_LOOKUP_TOOL, { card_id: cardId });
    expect(String(held.content)).toBe(String(atDispatch.content));
    expect(cards.get(cardId)!.state).toBe('decided');
  });

  it('uses the list when the chat stays open (control)', async () => {
    const { agent, cards, cardId } = keywordSetup(false);
    const r = await dispatch(agent, KEYWORD_LOOKUP_TOOL, { card_id: cardId });
    expect(r.is_error).not.toBe(true);
    expect(cards.get(cardId)!.state).toBe('consumed');
  });
});

describe('keyword_expand: the chat is contained before the card is used or during the run', () => {
  /** A real agent in `CHAT`, watched by the owner, with one keyword list of that chat approved with two rounds. */
  function expandSetup(containAt: 'attach' | 'first_answer' | null): { agent: Agent; events: Array<Record<string, unknown>>; cards: KeywordCardStore; cardId: string; sends: () => number } {
    const cards = new KeywordCardStore(engineDb.getDb());
    const settings: KeywordCardSettings = { params: () => ({ endpoint: 'search_volume', locationCode: 2756, languageCode: 'de' }) };
    const proposed = cards.propose(CHAT, [{ kind: 'api', connectionId: 'shop-a', host: STORE_HOST }], { accepted: [{ input: 'lampe', catalogForm: 'lampe' }], notInCatalog: [], truncated: null, nothingPublic: false });
    if (!proposed.ok) throw new Error('propose');
    const fanout = { endpoint: 'related_keywords' as const, rounds: 2, perRound: 1, capCents: 5, rule: 'top_volume' as const };
    const decided = cards.decide(proposed.card.id, proposed.card.version, ['lampe'], settings, { locationCode: 2756, languageCode: 'de' }, fanout);
    if (!decided.ok) throw new Error('decide');
    let sends = 0;
    const answer = { status_code: 20000, tasks: [{ status_code: 20000, result: [{ items: [{ depth: 1, keyword_data: { keyword: 'stehlampe', keyword_info: { search_volume: 9 } } }] }] }] };
    const entry = createKeywordExpandTool({
      cards: () => cards,
      fetch: (async () => {
        sends += 1;
        if (containAt === 'first_answer') containChat();
        return new Response(JSON.stringify(answer), { status: 200 });
      }) as never,
      attach: (async (_url: string, headers: Record<string, string>) => {
        headers['Authorization'] = 'Basic eDp5';
        if (containAt === 'attach') containChat();
        return { ok: true as const, slot: 'authorization' };
      }) as never,
    }) as unknown as ToolEntry;
    const ctx = createToolContext({});
    (ctx as { apiStore: unknown }).apiStore = { getByHostname: () => ({ id: 'dfs', auth: { type: 'basic', basic_format: 'user_pass_split' } }) };
    const { agent, events } = agentWith(entry, 'yes', false, ctx);
    agent.currentRunId = 'run-x';
    agent.ownerWatching = true;
    return { agent, events, cards, cardId: decided.card.id, sends: () => sends };
  }

  it('answers with the refusal the dispatch gives a contained chat when the chat is contained while the key is attached, and the list stays approved', async () => {
    const { agent, events, cards, cardId, sends } = expandSetup('attach');
    const held = await dispatch(agent, KEYWORD_EXPAND_TOOL, { card_id: cardId });
    const refusal = containedCallRefusal(KEYWORD_EXPAND_TOOL, { card_id: cardId })!;
    expect(held.is_error).toBe(true);
    expect(resultEvents(events)[0]!['result']).toBe(refusal.text);
    expect(sends()).toBe(0);
    expect(cards.get(cardId)!.state).toBe('decided');
  });

  it('sends no further round once the chat is contained during the run', async () => {
    const { agent, cards, cardId, sends } = expandSetup('first_answer');
    const r = await dispatch(agent, KEYWORD_EXPAND_TOOL, { card_id: cardId });
    expect(sends()).toBe(1);
    expect(String(r.content)).toContain('"stoppedBy":"contained"');
    expect(cards.get(cardId)!.sentRounds).toHaveLength(1);
  });

  it('with the contained-tools switch on runs both rounds in a chat already contained for the card\'s store', async () => {
    vi.stubEnv('LYNOX_FEATURE_CONTAINED_TOOLS', '1');
    try {
      const { agent, cards, cardId, sends } = expandSetup(null);
      containChat();
      const r = await dispatch(agent, KEYWORD_EXPAND_TOOL, { card_id: cardId });
      expect(r.is_error, String(r.content)).not.toBe(true);
      expect(sends()).toBe(2);
      expect(String(r.content)).toContain('"stoppedBy":"rounds"');
      expect(cards.get(cardId)!.state).toBe('consumed');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('runs both rounds when the chat stays open (control)', async () => {
    const { agent, cards, cardId, sends } = expandSetup(null);
    const r = await dispatch(agent, KEYWORD_EXPAND_TOOL, { card_id: cardId });
    expect(r.is_error).not.toBe(true);
    expect(sends()).toBe(2);
    expect(cards.get(cardId)!.sentRounds.map((x) => x.sent)).toEqual([['lampe'], ['stehlampe']]);
  });
});

describe('the question whether a call\'s chat is contained, with connections the handler counts as its own', () => {
  it('leaves out a containment on a connection the handler names, and counts it without', async () => {
    const seen: Array<boolean | undefined> = [];
    const entry = {
      definition: { name: 'probe_contained', description: 'probe', input_schema: { type: 'object' as const, properties: {} } },
      handler: async () => {
        containChat();
        seen.push(currentCallContainedBeyondOwn(), currentCallContainedBeyondOwn([{ kind: 'api', connectionId: 'shop-a' }]), currentCallContainedBeyondOwn([{ kind: 'api', connectionId: 'shop-b' }]));
        return 'ok';
      },
    } as unknown as ToolEntry;
    const { agent } = agentWith(entry, 'yes', false);
    await dispatch(agent, 'probe_contained', {});
    expect(seen).toEqual([true, false, true]);
  });
});

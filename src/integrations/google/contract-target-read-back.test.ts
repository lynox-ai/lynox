import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import type { ToolEntry } from '../../types/index.js';

/**
 * A reviewed workflow that reads its fixed spreadsheet and writes it back, in a run nobody watches.
 * A write to a file this conversation read is otherwise asked about after foreign content, and a
 * run without a reader refuses it. The fixed target of the reviewed contract is the exception, in
 * the one form a fixed target lifts, and only while Drive says, read at the write, that the file is
 * still the account's own and shared with no one. The tools are the real ones; only the network is
 * replaced.
 */

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic { beta = { messages: { stream: vi.fn() } }; }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});
vi.mock('../../core/stream.js', () => ({ StreamProcessor: vi.fn() }));
vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn(async () => dnsLookupStub()) },
}));

import { installPinnedFetchBridge, dnsLookupStub } from '../../../tests/helpers/pinned-fetch-bridge.js';
import { Agent } from '../../core/agent.js';
import { ConversationLatch } from '../../core/conversation-latch.js';
import type { CapabilityContract } from '../../types/capability-contract.js';
import { acceptedWorkflowContract } from '../../../tests/helpers/contract-brands.js';
import { createSheetsTool } from './google-sheets.js';
import { flattenPrompt } from '../../core/prompt-value.js';
import type { GoogleAuth } from './google-auth.js';
import { FULL_SCOPES } from './google-auth.js';

let restoreBridge: (() => void) | undefined;
beforeAll(() => { restoreBridge = installPinnedFetchBridge(); });
afterAll(() => { restoreBridge?.(); });

const SHEET = 'NamedSheet_0123456789abc';
const SPREADSHEET = 'application/vnd.google-apps.spreadsheet';

/** What Drive answers for the file at the moment of the write. */
let drive: { status: number; body: Record<string, unknown> | string } = { status: 200, body: {} };
/** What Drive answers for the file's revisions at the moment of the write. */
let revisions: { status: number; body: Record<string, unknown> } = { status: 200, body: {} };
/** Set by a test: Drive does not answer the file's read until the request is aborted. */
let driveHangs = false;
const unpublished = (): { status: number; body: Record<string, unknown> } => ({ status: 200, body: { revisions: [{ id: '1', published: false }] } });
const ownPrivate = (): { status: number; body: Record<string, unknown> } => ({ status: 200, body: { id: SHEET, name: 'Plan', mimeType: SPREADSHEET, ownedByMe: true, shared: false } });

const sent: Array<{ method: string; url: string }> = [];
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
  const method = init?.method ?? 'GET';
  sent.push({ method, url });
  if (url.startsWith('https://www.googleapis.com/drive/v3/files/') && url.includes('/revisions?')) return json(revisions.body, revisions.status);
  if (url.startsWith('https://www.googleapis.com/drive/v3/files/') && url.includes('ownedByMe') && driveHangs) {
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted === true) { reject(new Error('aborted')); return; }
      signal?.addEventListener('abort', () => { reject(new Error('aborted')); }, { once: true });
    });
  }
  if (url.startsWith('https://www.googleapis.com/drive/v3/files/') && url.includes('ownedByMe')) {
    return typeof drive.body === 'string' ? new Response(drive.body, { status: drive.status }) : json(drive.body, drive.status);
  }
  // The sheets of the file, read before a lifted write: the bound sheet is `Data`.
  if (url.startsWith('https://sheets.googleapis.com/') && url.includes('?fields=') && method === 'GET') {
    return json({ sheets: [{ properties: { sheetId: 0, title: 'Sheet1' } }, { properties: { sheetId: 7, title: 'Data' } }] });
  }
  if (url.startsWith('https://sheets.googleapis.com/') && url.includes('/values/') && method === 'GET') {
    return json({ range: 'A1:B2', values: [['month', 'total'], ['Nov', '12']] });
  }
  if (url.includes(':append')) return json({ updates: { updatedRange: 'A3:B3', updatedRows: 1, updatedCells: 2 } });
  if (url.includes(':batchUpdate')) return json({ replies: [{}] });
  if (url.startsWith('https://sheets.googleapis.com/') && method === 'PUT') return json({ updatedRange: 'A1:B1', updatedRows: 1, updatedColumns: 2, updatedCells: 2 });
  return new Response('unexpected', { status: 500 });
}));

const ENV = 'LYNOX_FEATURE_WORKFLOW_REVIEWED_TARGETS';
let savedEnv: string | undefined;
beforeEach(() => { sent.length = 0; drive = ownPrivate(); revisions = unpublished(); driveHangs = false; savedEnv = process.env[ENV]; process.env[ENV] = '1'; });
afterEach(() => { if (savedEnv === undefined) delete process.env[ENV]; else process.env[ENV] = savedEnv; });

function auth(): GoogleAuth {
  return {
    getAccessToken: vi.fn().mockResolvedValue('mock-token'),
    hasScope: (s: string) => (FULL_SCOPES as readonly string[]).includes(s),
    hasOwnClientPair: () => true,
    usesServiceAccount: () => false,
    grantEmail: 'owner@example.invalid',
  } as unknown as GoogleAuth;
}

const contract = acceptedWorkflowContract({
  version: 1, origin: 'reviewed', grantedTools: [], httpMethods: [], hostPatterns: [], pathPatterns: [], paramConstraints: {},
  targets: { documents: [SHEET], calendars: [], sheets: { [SHEET]: 7 } },
} satisfies CapabilityContract, { grantId: 'grant-1' });

/** A run nobody watches: autonomous, no prompt, the workflow's reviewed contract. */
function runAgent(over: Record<string, unknown> = {}): Agent {
  return new Agent({ name: 'a', model: 'claude-sonnet-4-6', provider: 'anthropic', noticeLanguage: 'en', tools: [createSheetsTool(() => auth())] as unknown as ToolEntry[], autonomy: 'autonomous', conversationLatch: ConversationLatch.detached(), capabilityContract: contract, ...over } as ConstructorParameters<typeof Agent>[0]);
}

type Result = { content: unknown; is_error?: boolean };
const call = (agent: Agent, input: Record<string, unknown>): Promise<Result> =>
  (agent as unknown as { _executeOneInner(tc: unknown): Promise<Result> })._executeOneInner({ type: 'tool_use', id: `t${Math.random()}`, name: 'google_sheets', input });

const read = { action: 'read', spreadsheet_id: SHEET, range: 'A1:B2' };
/** A run nobody watches refuses a write that is not lifted at the guard, before any read-back question. */
const NOT_LIFTED = 'Permission denied (non-interactive): google_sheets';
const writesSince = (from: number): Array<{ method: string; url: string }> =>
  sent.slice(from).filter((r) => r.url.startsWith('https://sheets.googleapis.com/') && (r.method !== 'GET' || r.url.includes(':batchUpdate')));
/** Every Drive request since `from`: the file's own read and its revisions. */
const driveReadsSince = (from: number): number => sent.slice(from).filter((r) => r.url.includes('/drive/v3/files/') && r.url.includes('ownedByMe')).length;
const driveCallsSince = (from: number): number => sent.slice(from).filter((r) => r.url.includes('/drive/v3/')).length;

/** The run read its fixed spreadsheet, which takes in foreign content. */
async function afterRead(over: Record<string, unknown> = {}): Promise<Agent> {
  const agent = runAgent(over);
  const r = await call(agent, read);
  expect(r.is_error).not.toBe(true);
  expect(agent.conversationSawUntrusted).toBe(true);
  return agent;
}

/** A call the agent would lift, with the sheet the contract binds, as the agent hands it to the check. */
const liftedCall = { input: { action: 'write', spreadsheet_id: SHEET, range: 'Data!A1', values: [['x']] }, sheetId: 7 };

describe('the check before a lifted write, stopped while Google has not answered', () => {
  it('the stop aborts the request in flight: the check ends without an answer, and nothing more is read', async () => {
    driveHangs = true;
    const tool = createSheetsTool(() => auth()) as unknown as ToolEntry;
    const stop = new AbortController();
    const from = sent.length;
    const answer = tool.targetPrivateNow!({ kind: 'document', value: SHEET }, stop.signal, liftedCall);
    await vi.waitFor(() => { expect(driveReadsSince(from)).toBe(1); });
    stop.abort();
    // The request ends with the stop itself, not with the 30-second timeout of each request: within
    // a second, and rejected (the agent takes a check that throws as not private,
    // `_liftedTargetPrivateNow`).
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      answer.then(() => 'answered', () => 'rejected'),
      // run-group-starter: test-only deadline for the race, cleared below, never part of a run.
      new Promise<string>((resolve) => { deadline = setTimeout(() => { resolve('still waiting'); }, 1000); }),
    ]);
    clearTimeout(deadline);
    expect(outcome).toBe('rejected');
    expect(sent.slice(from).filter((r) => r.url.includes('/revisions?'))).toEqual([]);
  });

  it('a run already stopped reads nothing, not even a token', async () => {
    const a = auth();
    const tool = createSheetsTool(() => a) as unknown as ToolEntry;
    const from = sent.length;
    await expect(tool.targetPrivateNow!({ kind: 'document', value: SHEET }, AbortSignal.abort(), liftedCall)).rejects.toThrow('stopped');
    expect(a.getAccessToken).not.toHaveBeenCalled();
    expect(sent.slice(from)).toEqual([]);
  });
});

describe('a reviewed workflow that reads its fixed spreadsheet and writes it back, nobody watching', () => {
  it.each([
    ['write', { action: 'write', spreadsheet_id: SHEET, range: 'Data!A3:B3', values: [['Dec', '15']] }],
    ['append', { action: 'append', spreadsheet_id: SHEET, range: 'Data!A1', values: [['Dec', '15']] }],
  ])('a %s to it is written, Drive asked at the write whether it is still private', async (_action, input) => {
    const agent = await afterRead();
    const from = sent.length;
    const result = await call(agent, input);
    expect(result.is_error, String(result.content)).not.toBe(true);
    expect(driveReadsSince(from)).toBe(1);
    expect(writesSince(from).length).toBe(1);
    // Drive is read before the write goes out.
    const since = sent.slice(from);
    expect(since.findIndex((r) => r.url.includes('ownedByMe'))).toBeLessThan(since.indexOf(writesSince(from)[0]!));
    // Lifted, so written as plain text: no cell is read as a formula.
    expect(writesSince(from)[0]!.url).toContain('valueInputOption=RAW');
  });

  it('the file was shared after the grant was accepted: the write is not lifted, the guard refuses it, and nothing is written', async () => {
    const agent = await afterRead();
    drive = { status: 200, body: { ...ownPrivate().body, shared: true } };
    const from = sent.length;
    const result = await call(agent, { action: 'write', spreadsheet_id: SHEET, range: 'Data!A3:B3', values: [['Dec', '15']] });
    expect(result.is_error).toBe(true);
    expect(driveReadsSince(from)).toBe(1);
    expect(String(result.content)).toBe(NOT_LIFTED);
    expect(writesSince(from)).toEqual([]);
  });

  it('the file was published to the web after the grant was accepted: the write is not lifted, the guard refuses it, and nothing is written', async () => {
    const agent = await afterRead();
    revisions = { status: 200, body: { revisions: [{ id: '1', published: false }, { id: '2', published: true }] } };
    const from = sent.length;
    const result = await call(agent, { action: 'append', spreadsheet_id: SHEET, range: 'Data!A1', values: [['Dec', '15']] });
    expect(result.is_error).toBe(true);
    expect(sent.slice(from).filter((r) => r.url.includes('/revisions?'))).toHaveLength(1);
    expect(String(result.content)).toBe(NOT_LIFTED);
    expect(writesSince(from)).toEqual([]);
  });

  it('the revisions cannot be read (403): the write is not lifted, the guard refuses it, and nothing is written', async () => {
    const agent = await afterRead();
    revisions = { status: 403, body: {} };
    const from = sent.length;
    const result = await call(agent, { action: 'write', spreadsheet_id: SHEET, range: 'Data!A3:B3', values: [['Dec', '15']] });
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toBe(NOT_LIFTED);
    expect(writesSince(from)).toEqual([]);
  });

  it('the file is no longer the account\'s own: not lifted, refused, and nothing is written', async () => {
    const agent = await afterRead();
    drive = { status: 200, body: { ...ownPrivate().body, ownedByMe: false } };
    const from = sent.length;
    const result = await call(agent, { action: 'append', spreadsheet_id: SHEET, range: 'Data!A1', values: [['Dec', '15']] });
    expect(result.is_error).toBe(true);
    expect(driveReadsSince(from)).toBe(1);
    expect(String(result.content)).toBe(NOT_LIFTED);
    expect(writesSince(from)).toEqual([]);
  });

  it.each([
    ['an error answer', { status: 403, body: {} }],
    ['an answer without the sharing field', { status: 200, body: { id: SHEET, name: 'Plan', mimeType: SPREADSHEET, ownedByMe: true } }],
    ['an answer that is not JSON, so reading it throws', { status: 200, body: 'not json' }],
  ])('Drive gives %s: no exception, not lifted, refused, and nothing is written', async (_what, answer) => {
    const agent = await afterRead();
    drive = answer;
    const from = sent.length;
    const result = await call(agent, { action: 'write', spreadsheet_id: SHEET, range: 'Data!A3:B3', values: [['Dec', '15']] });
    expect(result.is_error).toBe(true);
    expect(driveReadsSince(from)).toBe(1);
    expect(String(result.content)).toBe(NOT_LIFTED);
    expect(writesSince(from)).toEqual([]);
  });

  it('a format of the fixed spreadsheet after the read is not the lifted form: refused, and Drive is not asked', async () => {
    const agent = await afterRead();
    const from = sent.length;
    const result = await call(agent, { action: 'format', spreadsheet_id: SHEET, format_requests: [{ mergeCells: { range: {} } }] });
    expect(result.is_error).toBe(true);
    expect(driveCallsSince(from)).toBe(0);
    expect(writesSince(from)).toEqual([]);
  });

  it('a write with a field the lifted form does not take is not lifted: the guard refuses it, and Drive is not asked', async () => {
    const agent = await afterRead();
    const from = sent.length;
    const result = await call(agent, { action: 'write', spreadsheet_id: SHEET, range: 'Data!A3:B3', values: [['Dec', '15']], value_input_option: 'USER_ENTERED' });
    expect(result.is_error).toBe(true);
    // Refused by the guard as any write nobody can be asked about, not by the read-back check.
    expect(String(result.content)).toBe('Permission denied (non-interactive): google_sheets');
    expect(driveCallsSince(from)).toBe(0);
    expect(writesSince(from)).toEqual([]);
  });

  describe('a write to the fixed spreadsheet the run did not read', () => {
    /** A run whose conversation took in foreign content elsewhere, not from the spreadsheet. */
    const taintedRun = (): Agent => {
      const agent = runAgent();
      agent.restoreConversationTaint();
      expect(agent.conversationSawUntrusted).toBe(true);
      return agent;
    };

    it('CONTROL: still private, it is written, and Drive was asked at the write', async () => {
      const agent = taintedRun();
      const from = sent.length;
      const result = await call(agent, { action: 'append', spreadsheet_id: SHEET, range: 'Data!A1', values: [['Dec', '15']] });
      expect(result.is_error, String(result.content)).not.toBe(true);
      expect(driveReadsSince(from)).toBe(1);
      expect(writesSince(from).length).toBe(1);
    });

    it.each([
      ['shared', (): void => { drive = { status: 200, body: { ...ownPrivate().body, shared: true } }; }],
      ['published to the web', (): void => { revisions = { status: 200, body: { revisions: [{ id: '1', published: true }] } }; }],
    ])('%s after the grant was accepted: not lifted, refused, and nothing is written', async (_what, change) => {
      const agent = taintedRun();
      change();
      const from = sent.length;
      const result = await call(agent, { action: 'write', spreadsheet_id: SHEET, range: 'Data!A3:B3', values: [['Dec', '15']] });
      expect(result.is_error).toBe(true);
      expect(driveReadsSince(from)).toBe(1);
      expect(String(result.content)).toBe(NOT_LIFTED);
      expect(writesSince(from)).toEqual([]);
    });
  });

  it('a run someone watches, the file shared since: the owner is asked about the read-back, and a no writes nothing', async () => {
    const asked: string[] = [];
    const agent = await afterRead({ promptUser: async (q: unknown, o?: string[]) => { const t = flattenPrompt(q as Parameters<typeof flattenPrompt>[0]); asked.push(t); return /lynox read the spreadsheet/.test(t) ? 'deny' : (o?.[0] ?? 'allow'); } });
    drive = { status: 200, body: { ...ownPrivate().body, shared: true } };
    const from = sent.length;
    const result = await call(agent, { action: 'write', spreadsheet_id: SHEET, range: 'Data!A3:B3', values: [['Dec', '15']] });
    expect(asked.filter((t) => /lynox read the spreadsheet/.test(t))).toHaveLength(1);
    expect(result.is_error).toBe(true);
    expect(driveReadsSince(from)).toBe(1);
    expect(writesSince(from)).toEqual([]);
  });

  it('CONTROL: without the targets switch, the same read-back is refused as before', async () => {
    process.env[ENV] = '0';
    const agent = await afterRead();
    const from = sent.length;
    const result = await call(agent, { action: 'write', spreadsheet_id: SHEET, range: 'Data!A3:B3', values: [['Dec', '15']] });
    expect(result.is_error).toBe(true);
    expect(writesSince(from)).toEqual([]);
  });

  it('CONTROL: a file the contract does not name, read and written back, is refused, and Drive is not asked', async () => {
    const OTHER = 'OtherSheet_0123456789abc';
    const agent = runAgent({ ownerKnown: undefined });
    await call(agent, { action: 'read', spreadsheet_id: OTHER, range: 'A1:B2' });
    const from = sent.length;
    const result = await call(agent, { action: 'write', spreadsheet_id: OTHER, range: 'A3:B3', values: [['Dec', '15']] });
    expect(result.is_error).toBe(true);
    expect(driveCallsSince(from)).toBe(0);
    expect(writesSince(from)).toEqual([]);
  });
});

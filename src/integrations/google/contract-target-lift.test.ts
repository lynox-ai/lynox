import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import type { ToolEntry } from '../../types/index.js';

/**
 * A fixed file or calendar a person named in a reviewed contract, in that workflow's own run with
 * nobody watching. The guard's rule for the Google tool is left out for exactly one form of call
 * (a Sheets write or append of values, a new event without guests) to exactly a named ID, while
 * the switch is on; every other call stays blocked as before, and the handler checks the form
 * again. The tools are the real ones; only the network is replaced.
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
import { runInCallSlot } from '../../core/call-connection.js';
import { withGrantId, type CapabilityContract } from '../../types/capability-contract.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RunHistory } from '../../core/run-history.js';
import type { GrantLift } from '../../core/call-connection.js';
import { isDangerousDetailed } from '../../tools/permission-guard.js';
import { createSheetsTool, liftableSheetsTarget } from './google-sheets.js';
import { createCalendarTool, liftableCalendarTarget } from './google-calendar.js';
import type { GoogleAuth } from './google-auth.js';
import { FULL_SCOPES } from './google-auth.js';

let restoreBridge: (() => void) | undefined;
beforeAll(() => { restoreBridge = installPinnedFetchBridge(); });
afterAll(() => { restoreBridge?.(); });

const SHEET = 'NamedSheet_0123456789abc';
const OTHER_SHEET = 'OtherSheet_0123456789abc';
const CAL = 'team-plan@group.calendar.google.com';
const OTHER_CAL = 'someone-else@group.calendar.google.com';

const sent: Array<{ method: string; url: string }> = [];
/**
 * Google's answers to the check before a lifted write (`targetPrivateNow`): the file and the
 * calendar are the account's own and shared or published with no one. Kept apart from `sent`,
 * which holds only what was written.
 */
const checks: string[] = [];
/** Every request in order, a check as `check`, anything else as its method. */
const order: string[] = [];
/** Set by a test: the calendar was shared with someone after the grant was accepted. */
let calendarSharedNow = false;
/** Set by a test: the spreadsheet was shared with someone after the grant was accepted. */
let sheetSharedNow = false;
/** Set by a test: stopped once Google has answered the last check, before the write. */
let stopAfterChecks: AbortController | undefined;
function privateCheck(url: string): Response | undefined {
  const ok = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  if (url.startsWith('https://www.googleapis.com/drive/v3/files/') && url.includes('/revisions?')) { checks.push(url); stopAfterChecks?.abort(); return ok({ revisions: [{ id: '1', published: false }] }); }
  if (url.startsWith('https://www.googleapis.com/drive/v3/files/') && url.includes('ownedByMe')) {
    checks.push(url);
    const id = decodeURIComponent(url.slice('https://www.googleapis.com/drive/v3/files/'.length).split('?')[0]!);
    return ok({ id, name: 'Plan', mimeType: 'application/vnd.google-apps.spreadsheet', ownedByMe: true, shared: sheetSharedNow });
  }
  if (url.startsWith('https://www.googleapis.com/calendar/v3/users/me/calendarList/')) {
    checks.push(url);
    const id = decodeURIComponent(url.slice('https://www.googleapis.com/calendar/v3/users/me/calendarList/'.length).split('?')[0]!);
    return ok({ id, summary: 'Plan', accessRole: 'owner', dataOwner: 'owner@example.invalid' });
  }
  if (url.startsWith('https://www.googleapis.com/calendar/v3/calendars/') && url.includes('/acl?')) { checks.push(url); return ok({ items: [{ role: 'owner', scope: { type: 'user', value: 'owner@example.invalid' } }, ...(calendarSharedNow ? [{ role: 'reader', scope: { type: 'user', value: 'other@example.invalid' } }] : [])] }); }
  return undefined;
}
function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}
const mockFetch = vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
  const method = init?.method ?? 'GET';
  const check = privateCheck(url);
  order.push(check !== undefined ? 'check' : method);
  if (check !== undefined) return check;
  sent.push({ method, url });
  if (url.includes(':append')) return json({ updates: { updatedRange: 'A1:B1', updatedRows: 1, updatedCells: 2 } });
  if (url.startsWith('https://sheets.googleapis.com/') && method === 'PUT') return json({ updatedRange: 'A1:B1', updatedRows: 1, updatedColumns: 2, updatedCells: 2 });
  if (url.startsWith('https://www.googleapis.com/calendar/v3/') && method === 'POST') return json({ id: 'ev1', summary: 'x', start: { dateTime: '2026-12-10T09:00:00Z' }, end: { dateTime: '2026-12-10T10:00:00Z' }, htmlLink: 'https://calendar.google.com/x' });
  return new Response('unexpected', { status: 500 });
});
vi.stubGlobal('fetch', mockFetch);

const ENV = 'LYNOX_FEATURE_WORKFLOW_REVIEWED_TARGETS';
let savedEnv: string | undefined;
beforeEach(() => { sent.length = 0; checks.length = 0; order.length = 0; calendarSharedNow = false; sheetSharedNow = false; stopAfterChecks = undefined; savedEnv = process.env[ENV]; process.env[ENV] = '1'; });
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
const tools = (): ToolEntry[] => {
  const a = auth();
  return [createSheetsTool(() => a), createCalendarTool(() => a)] as unknown as ToolEntry[];
};

/** A targets-only reviewed contract, as the grant dialog writes it. */
const targetsContract: CapabilityContract = {
  version: 1, origin: 'reviewed', grantedTools: [], httpMethods: [], hostPatterns: [], pathPatterns: [], paramConstraints: {},
  targets: { documents: [SHEET], calendars: [CAL] },
};
/** As the run holds it: with the grant ID only the stamp check of the workflow's own run sets. */
const runContract = withGrantId(targetsContract, 'grant-1');

/** A run nobody watches: autonomous, no prompt. */
function runAgent(contract: CapabilityContract | undefined, tainted = false): Agent {
  const agent = new Agent({ name: 'a', model: 'claude-sonnet-4-6', provider: 'anthropic', noticeLanguage: 'en', tools: tools(), autonomy: 'autonomous', conversationLatch: ConversationLatch.detached(), ...(contract ? { capabilityContract: contract } : {}) } as ConstructorParameters<typeof Agent>[0]);
  if (tainted) agent.restoreConversationTaint();
  return agent;
}

type Result = { content: unknown; is_error?: boolean };
const call = (agent: Agent, name: string, input: Record<string, unknown>): Promise<Result> =>
  (agent as unknown as { _executeOneInner(tc: unknown): Promise<Result> })._executeOneInner({ type: 'tool_use', id: `t${Math.random()}`, name, input });

const write = (id: string, extra: Record<string, unknown> = {}) => ({ action: 'write', spreadsheet_id: id, range: 'A1:B1', values: [['=IMPORTXML("https://x.example/")', 'b']], ...extra });
const event = (cal: string, extra: Record<string, unknown> = {}) => ({ action: 'create_event', calendar_id: cal, summary: 'Plan', start: '2026-12-10T09:00:00Z', end: '2026-12-10T10:00:00Z', ...extra });

describe('a Sheets write to a fixed contract target in the workflow run', () => {
  it('goes through unasked, written as plain text (RAW)', async () => {
    const result = await call(runAgent(runContract), 'google_sheets', write(SHEET));
    expect(result.is_error).not.toBe(true);
    expect(sent).toEqual([{ method: 'PUT', url: `https://sheets.googleapis.com/v4/spreadsheets/${SHEET}/values/${encodeURIComponent('A1:B1')}?valueInputOption=RAW` }]);
    // Google was asked first whether the file is still private: its metadata, then its revisions.
    expect(checks).toHaveLength(2);
    expect(order).toEqual(['check', 'check', 'PUT']);
  });

  it('records no guard block for it, and the run\'s ledger keeps its row', async () => {
    const { channels } = await import('../../core/observability.js');
    const blocks: unknown[] = [];
    const listener = (m: unknown): void => { blocks.push(m); };
    channels.guardBlock.subscribe(listener);
    const dir = mkdtempSync(join(tmpdir(), 'lynox-lift-ledger-'));
    const history = new RunHistory(join(dir, 'history.db'));
    try {
      const agent = runAgent(runContract);
      const events: Array<Record<string, unknown>> = [];
      (agent as unknown as { onStream: (e: Record<string, unknown>) => Promise<void> }).onStream = async (e) => { events.push(e); };
      const result = await call(agent, 'google_sheets', write(SHEET));
      expect(result.is_error).not.toBe(true);
      expect(blocks).toEqual([]);
      // The row the runner writes from the call's event (`runner.ts`, `insertToolCall`), with the
      // lift the event carries: a value the ledger does not accept would lose the row silently.
      const done = events.find((e) => e['type'] === 'tool_result')!;
      const runId = history.insertRun({ taskText: 't', modelTier: 'balanced', modelId: 'm' });
      history.insertToolCall({ runId, toolName: 'google_sheets', inputJson: '{}', outputJson: '', durationMs: 1, sequenceOrder: 0, isError: false, lift: done['grant'] as GrantLift | undefined });
      expect(history.getRunToolCalls(runId).map((r) => r.tool_name)).toEqual(['google_sheets']);
    } finally {
      channels.guardBlock.unsubscribe(listener);
      history.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an append goes through as RAW and inserts rows', async () => {
    const result = await call(runAgent(runContract), 'google_sheets', { ...write(SHEET), action: 'append' });
    expect(result.is_error).not.toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toContain(':append?valueInputOption=RAW&insertDataOption=INSERT_ROWS');
  });

  it('also after the run read outside content (the target holds where a request grant is withheld)', async () => {
    const result = await call(runAgent(runContract, true), 'google_sheets', write(SHEET));
    expect(result.is_error).not.toBe(true);
    expect(sent).toHaveLength(1);
  });

  const blocked: Array<[string, () => Agent, string, Record<string, unknown>]> = [
    ['another file ID', () => runAgent(runContract), 'google_sheets', write(OTHER_SHEET)],
    ['a format call on the named file', () => runAgent(runContract), 'google_sheets', { action: 'format', spreadsheet_id: SHEET, format_requests: [{ mergeCells: { range: {} } }] }],
    ['a write with a field outside the form', () => runAgent(runContract), 'google_sheets', write(SHEET, { format_requests: [] })],
    ['a contract without the grant ID (not the workflow\'s own run, e.g. a bulk contract)', () => runAgent(targetsContract), 'google_sheets', write(SHEET)],
    ['a contract that is not reviewed', () => runAgent(withGrantId({ ...targetsContract, origin: 'authorship' }, 'grant-1')), 'google_sheets', write(SHEET)],
    ['no contract', () => runAgent(undefined), 'google_sheets', write(SHEET)],
  ];
  it.each(blocked)('stays blocked for %s, Google is not asked, and nothing is sent', async (_label, agent, tool, input) => {
    const result = await call(agent(), tool, input);
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toMatch(/^Permission denied \(non-interactive\)/);
    expect(checks).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('a tool that cannot say whether its target is private now is never lifted: blocked, and nothing is sent', async () => {
    const a = auth();
    const sheets = createSheetsTool(() => a) as unknown as ToolEntry;
    const withoutCheck = { ...sheets, targetPrivateNow: undefined };
    const agent = new Agent({ name: 'a', model: 'claude-sonnet-4-6', provider: 'anthropic', noticeLanguage: 'en', tools: [withoutCheck], autonomy: 'autonomous', conversationLatch: ConversationLatch.detached(), capabilityContract: runContract } as ConstructorParameters<typeof Agent>[0]);
    const result = await call(agent, 'google_sheets', write(SHEET));
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toMatch(/^Permission denied \(non-interactive\)/);
    expect(sent).toEqual([]);
  });

  it('a run that was stopped is not lifted: Google is not asked, blocked, and nothing is sent', async () => {
    const agent = runAgent(runContract);
    (agent as unknown as { abortController: AbortController }).abortController = new AbortController();
    (agent as unknown as { abortController: AbortController }).abortController.abort();
    const result = await call(agent, 'google_sheets', write(SHEET));
    expect(result.is_error).toBe(true);
    expect(checks).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('a run stopped after Google answered that the file is private is not lifted: blocked, and nothing is sent', async () => {
    const agent = runAgent(runContract);
    stopAfterChecks = new AbortController();
    (agent as unknown as { abortController: AbortController }).abortController = stopAfterChecks;
    const result = await call(agent, 'google_sheets', write(SHEET));
    expect(checks).toHaveLength(2);
    expect(result.is_error).toBe(true);
    expect(sent).toEqual([]);
  });

  it('a run someone watches, the file shared since the grant: not lifted, the guard asks, and a yes writes it as typed, not as plain text', async () => {
    const asked: string[] = [];
    const agent = new Agent({ name: 'a', model: 'claude-sonnet-4-6', provider: 'anthropic', noticeLanguage: 'en', tools: tools(), autonomy: 'autonomous', conversationLatch: ConversationLatch.detached(), capabilityContract: runContract,
      promptUser: async (q: unknown, o?: string[]) => { asked.push(JSON.stringify(q)); return o?.[0] ?? 'allow'; } } as ConstructorParameters<typeof Agent>[0]);
    sheetSharedNow = true;
    const result = await call(agent, 'google_sheets', { ...write(SHEET), values: [['a', 'b']] });
    expect(result.is_error, String(result.content)).not.toBe(true);
    expect(asked.length).toBeGreaterThan(0);
    expect(checks).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toContain('valueInputOption=USER_ENTERED');
  });

  it('stays blocked once the switch is off at run time', async () => {
    const agent = runAgent(runContract);
    process.env[ENV] = '0';
    const result = await call(agent, 'google_sheets', write(SHEET));
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toMatch(/^Permission denied \(non-interactive\)/);
    expect(sent).toEqual([]);
  });
});

describe('a new event in a fixed contract calendar in the workflow run', () => {
  it('is created unasked, with no update mail to anyone', async () => {
    const result = await call(runAgent(runContract), 'google_calendar', event(CAL));
    expect(result.is_error).not.toBe(true);
    expect(sent).toEqual([{ method: 'POST', url: `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(CAL)}/events?sendUpdates=none` }]);
    // Google was asked first whether the calendar is still private: the list entry, then who it is shared with.
    expect(checks).toHaveLength(2);
    expect(order).toEqual(['check', 'check', 'POST']);
  });

  it('shared with someone after the grant was accepted: not lifted, refused, and nothing is sent', async () => {
    calendarSharedNow = true;
    const result = await call(runAgent(runContract), 'google_calendar', event(CAL));
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toBe('Permission denied (non-interactive): google_calendar');
    expect(checks).toHaveLength(2);
    expect(sent).toEqual([]);
  });

  it.each([
    ['with guests', event(CAL, { attendees: ['guest@example.invalid'] })],
    ['in another calendar', event(OTHER_CAL)],
    ['as an update', { action: 'update_event', calendar_id: CAL, event_id: 'ev1', updates: { summary: 'y' } }],
    ['as a delete', { action: 'delete_event', calendar_id: CAL, event_id: 'ev1' }],
  ])('stays blocked %s, Google is not asked, and nothing is sent', async (_label, input) => {
    const result = await call(runAgent(runContract), 'google_calendar', input);
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toMatch(/^Permission denied \(non-interactive\)/);
    expect(checks).toEqual([]);
    expect(sent).toEqual([]);
  });
});

describe('the handler checks the lifted call again', () => {
  const agentStub = { contractNamesTarget: () => true } as unknown as Parameters<ToolEntry['handler']>[1];

  it('Sheets: a call whose file is not the lifted target is refused, and nothing is sent', async () => {
    const tool = createSheetsTool(() => auth());
    const out = await runInCallSlot({ liftedTarget: { kind: 'document', value: OTHER_SHEET } }, () => tool.handler(write(SHEET) as never, agentStub));
    expect(out).toContain('does not match the file named in the workflow');
    expect(sent).toEqual([]);
  });

  it('Sheets: a lifted format call is refused', async () => {
    const tool = createSheetsTool(() => auth());
    const out = await runInCallSlot({ liftedTarget: { kind: 'document', value: SHEET } }, () => tool.handler({ action: 'format', spreadsheet_id: SHEET, format_requests: [] } as never, agentStub));
    expect(out).toContain('does not match the file named in the workflow');
    expect(sent).toEqual([]);
  });

  it('Sheets: a lifted call the contract no longer names is refused', async () => {
    const tool = createSheetsTool(() => auth());
    const notNamed = { contractNamesTarget: () => false } as unknown as Parameters<ToolEntry['handler']>[1];
    const out = await runInCallSlot({ liftedTarget: { kind: 'document', value: SHEET } }, () => tool.handler(write(SHEET) as never, notNamed));
    expect(out).toContain('does not match the file named in the workflow');
    expect(sent).toEqual([]);
  });

  it('Calendar: a lifted event with guests is refused, and nothing is sent', async () => {
    const tool = createCalendarTool(() => auth());
    const out = await runInCallSlot({ liftedTarget: { kind: 'calendar', value: CAL } }, () => tool.handler(event(CAL, { attendees: ['guest@example.invalid'] }) as never, agentStub));
    expect(out).toContain('does not match the calendar named in the workflow');
    expect(sent).toEqual([]);
  });
});

describe('the liftable forms', () => {
  it('Sheets: only write/append of values, every field known', () => {
    expect(liftableSheetsTarget(write(SHEET))).toEqual({ kind: 'document', value: SHEET });
    expect(liftableSheetsTarget({ ...write(SHEET), action: 'append' })).toEqual({ kind: 'document', value: SHEET });
    expect(liftableSheetsTarget({ ...write(SHEET), action: 'format' })).toBeNull();
    expect(liftableSheetsTarget({ ...write(SHEET), range: '' })).toBeNull();
    expect(liftableSheetsTarget({ ...write(SHEET), title: 'x' })).toBeNull();
    expect(liftableSheetsTarget(write('{{sheet}}'))).toBeNull();
  });

  it('Calendar: only create_event without guests in a calendar named in normal form', () => {
    expect(liftableCalendarTarget(event(CAL))).toEqual({ kind: 'calendar', value: CAL });
    expect(liftableCalendarTarget(event(CAL, { attendees: [] }))).toBeNull();
    expect(liftableCalendarTarget(event('Team-Plan@group.calendar.google.com'))).toBeNull();
    expect(liftableCalendarTarget(event('primary'))).toBeNull();
    expect(liftableCalendarTarget({ ...event(CAL), action: 'update_event' })).toBeNull();
  });
});

describe('the guard lift leaves every other rule in place', () => {
  const sheets = createSheetsTool(() => auth()) as unknown as ToolEntry;

  it('lifts only the destructive rule of the tool it names', () => {
    expect(isDangerousDetailed('google_sheets', write(SHEET), 'autonomous', sheets)).not.toBeNull();
    expect(isDangerousDetailed('google_sheets', write(SHEET), 'autonomous', sheets, undefined, undefined, undefined, 'en', undefined, undefined, false, { destructiveOf: 'google_sheets' })).toBeNull();
    // A lift that names another tool lifts nothing here.
    expect(isDangerousDetailed('google_sheets', write(SHEET), 'autonomous', sheets, undefined, undefined, undefined, 'en', undefined, undefined, false, { destructiveOf: 'google_calendar' })).not.toBeNull();
  });

  it('does not lift a rule outside the destructive one: an http write stays blocked under a lift naming it', () => {
    const httpWrite = { method: 'POST', url: 'https://api.example.com/x' };
    expect(isDangerousDetailed('http_request', httpWrite, 'autonomous', undefined, undefined, undefined, undefined, 'en', undefined, undefined, false, { destructiveOf: 'http_request' })).not.toBeNull();
  });

  it('never lifts a tool from outside the engine', () => {
    const plugin = { definition: { name: 'plugin_sheet' }, destructive: { mode: 'external' as const, check: () => 'write' }, handler: async () => '' } as unknown as ToolEntry;
    expect(isDangerousDetailed('plugin_sheet', {}, 'autonomous', plugin, undefined, undefined, undefined, 'en', undefined, undefined, false, { destructiveOf: 'plugin_sheet' })).not.toBeNull();
  });

  it('a command after outside content is still asked about under a lift naming its tool', () => {
    const lifted = isDangerousDetailed('bash', { command: 'cat package.json' }, 'autonomous', undefined, 'run-1', undefined, undefined, 'en', undefined, undefined, true, { destructiveOf: 'bash' });
    expect(lifted?.afterForeign).toBe(true);
    // Control: the same command without outside content trips no rule.
    expect(isDangerousDetailed('bash', { command: 'cat package.json' }, 'autonomous', undefined, 'run-1', undefined, undefined, 'en', undefined, undefined, false, { destructiveOf: 'bash' })).toBeNull();
  });

  it('a read of a system file stays blocked under a lift naming the reading tool', () => {
    const lifted = isDangerousDetailed('read_file', { path: 'notes.txt' }, 'autonomous', undefined, undefined, undefined, undefined, 'en', undefined, '/etc/shadow', false, { destructiveOf: 'read_file' });
    expect(lifted?.warning).toContain('[BLOCKED');
  });

  it('asks in the dialog language by the rule that decided, with the read target and outside content passed on', () => {
    const lift = { destructiveOf: 'google_sheets' };
    expect(isDangerousDetailed('google_sheets', write(SHEET), 'autonomous', sheets, undefined, undefined, undefined, 'de', undefined, undefined, false, lift)).toBeNull();
    // The question in German comes from the rule that decided: the command after outside content,
    // and the system file the reading tool reads. A rule input lost on the way to the German
    // question would fall back to the English one.
    const bash = (language: 'en' | 'de', l?: { destructiveOf: string }) => JSON.stringify(isDangerousDetailed('bash', { command: 'cat package.json' }, 'supervised', undefined, 'run-1', undefined, undefined, language, undefined, undefined, true, l)?.prompt);
    expect(bash('de', { destructiveOf: 'bash' })).toBe(bash('de'));
    expect(bash('de', { destructiveOf: 'bash' })).not.toBe(bash('en', { destructiveOf: 'bash' }));
    const read = (language: 'en' | 'de', l?: { destructiveOf: string }) => JSON.stringify(isDangerousDetailed('read_file', { path: 'notes.txt' }, 'supervised', undefined, undefined, undefined, undefined, language, undefined, '/etc/shadow', false, l)?.prompt);
    expect(read('de', { destructiveOf: 'read_file' })).toBe(read('de'));
    expect(read('de', { destructiveOf: 'read_file' })).not.toBe(read('en', { destructiveOf: 'read_file' }));
  });
});

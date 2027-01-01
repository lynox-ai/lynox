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
import { boundSheetId, withGrantId, type CapabilityContract } from '../../types/capability-contract.js';
import { acceptedWorkflowContract, approvedRunContract, engineReadContract } from '../../../tests/helpers/contract-brands.js';
import { issueWorkflowBrand } from '../../tools/contract-proof.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RunHistory } from '../../core/run-history.js';
import type { GrantLift } from '../../core/call-connection.js';
import { isDangerousDetailed } from '../../tools/permission-guard.js';
import { createSheetsTool, liftableSheetsTarget, sheetsPathProblem } from './google-sheets.js';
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
/** The body of each request in `sent`, in the same order. */
const bodies: string[] = [];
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
/** The bound sheet's ID in the contract below. */
const GID = 7;
/** The sheets of the named spreadsheet as the Sheets API lists them now; a test changes them. */
let sheetList: Array<{ sheetId: number; title: string }> = [];
/** Set by a test: the Sheets API does not answer the sheet list. */
let sheetListFails = false;
function privateCheck(url: string): Response | undefined {
  const ok = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  if (url.startsWith('https://www.googleapis.com/drive/v3/files/') && url.includes('/revisions?')) { checks.push(url); return ok({ revisions: [{ id: '1', published: false }] }); }
  if (url.startsWith('https://sheets.googleapis.com/v4/spreadsheets/') && url.includes('?fields=')) {
    checks.push(url);
    stopAfterChecks?.abort();
    return sheetListFails ? new Response('nope', { status: 500 }) : ok({ sheets: sheetList.map((properties) => ({ properties })) });
  }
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
  bodies.push(typeof init?.body === 'string' ? init.body : '');
  if (url.includes(':append')) return json({ updates: { updatedRange: 'A1:B1', updatedRows: 1, updatedCells: 2 } });
  if (url.startsWith('https://sheets.googleapis.com/') && method === 'PUT') return json({ updatedRange: 'A1:B1', updatedRows: 1, updatedColumns: 2, updatedCells: 2 });
  if (url.startsWith('https://www.googleapis.com/calendar/v3/') && method === 'POST') return json({ id: 'ev1', summary: 'x', start: { dateTime: '2026-12-10T09:00:00Z' }, end: { dateTime: '2026-12-10T10:00:00Z' }, htmlLink: 'https://calendar.google.com/x' });
  return new Response('unexpected', { status: 500 });
});
vi.stubGlobal('fetch', mockFetch);

const ENV = 'LYNOX_FEATURE_WORKFLOW_REVIEWED_TARGETS';
let savedEnv: string | undefined;
beforeEach(() => {
  sent.length = 0; bodies.length = 0; checks.length = 0; order.length = 0; calendarSharedNow = false; sheetSharedNow = false; stopAfterChecks = undefined;
  sheetList = [{ sheetId: 0, title: 'Sheet1' }, { sheetId: GID, title: 'Data' }]; sheetListFails = false;
  savedEnv = process.env[ENV]; process.env[ENV] = '1';
});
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
  targets: { documents: [SHEET], calendars: [CAL], sheets: { [SHEET]: GID } },
};
/** As the run holds it: decided and branded by the stamp check of the workflow's own run. */
const runContract = acceptedWorkflowContract(targetsContract, { grantId: 'grant-1' });
/** A grant accepted before sheets were bound: it names the file, but no sheet in it. */
const runContractWithoutSheet = acceptedWorkflowContract({ ...targetsContract, targets: { documents: [SHEET], calendars: [CAL] } }, { grantId: 'grant-1' });

/** A run nobody watches: autonomous, no prompt. */
function runAgent(contract: CapabilityContract | undefined, tainted = false): Agent {
  const agent = new Agent({ name: 'a', model: 'claude-sonnet-4-6', provider: 'anthropic', noticeLanguage: 'en', tools: tools(), autonomy: 'autonomous', conversationLatch: ConversationLatch.detached(), ...(contract ? { capabilityContract: contract } : {}) } as ConstructorParameters<typeof Agent>[0]);
  if (tainted) agent.restoreConversationTaint();
  return agent;
}

type Result = { content: unknown; is_error?: boolean };
const call = (agent: Agent, name: string, input: Record<string, unknown>): Promise<Result> =>
  (agent as unknown as { _executeOneInner(tc: unknown): Promise<Result> })._executeOneInner({ type: 'tool_use', id: `t${Math.random()}`, name, input });

const write = (id: string, extra: Record<string, unknown> = {}) => ({ action: 'write', spreadsheet_id: id, range: 'Data!A1:B1', values: [['=IMPORTXML("https://x.example/")', 'b']], ...extra });
/** The address a write to `range` of the named spreadsheet is sent to, written as plain text. */
const putUrl = (range: string): string => `https://sheets.googleapis.com/v4/spreadsheets/${SHEET}/values/${encodeURIComponent(range)}?valueInputOption=RAW`;
const event = (cal: string, extra: Record<string, unknown> = {}) => ({ action: 'create_event', calendar_id: cal, summary: 'Plan', start: '2026-12-10T09:00:00Z', end: '2026-12-10T10:00:00Z', ...extra });

describe('a Sheets write to a fixed contract target in the workflow run', () => {
  it('goes through unasked, written as plain text (RAW) to the bound sheet by its quoted title', async () => {
    const result = await call(runAgent(runContract), 'google_sheets', write(SHEET));
    expect(result.is_error).not.toBe(true);
    expect(sent).toEqual([{ method: 'PUT', url: putUrl("'Data'!A1:B1") }]);
    // Google was asked first whether the file is still private (its metadata, then its revisions)
    // and which sheets it has; the handler reads the sheets again before it writes.
    expect(checks).toHaveLength(4);
    expect(checks.filter((u) => u.startsWith('https://sheets.googleapis.com/'))).toHaveLength(2);
    expect(order).toEqual(['check', 'check', 'check', 'check', 'PUT']);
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
    ['the reviewed field and the grant ID with no acceptance the engine checked', () => runAgent(withGrantId(targetsContract, 'grant-1')), 'google_sheets', write(SHEET)],
    ['a bulk run\'s read contract', () => runAgent(engineReadContract(targetsContract)), 'google_sheets', write(SHEET)],
    ['an approved bulk run\'s contract, which names no grant', () => runAgent(approvedRunContract(targetsContract)), 'google_sheets', write(SHEET)],
    ['a copy of the run\'s contract, spread into a new object', () => runAgent({ ...runContract }), 'google_sheets', write(SHEET)],
    ['a contract that names another grant than the one its acceptance was checked for', () => runAgent(issueWorkflowBrand(withGrantId(targetsContract, 'grant-1'), 'grant-2')), 'google_sheets', write(SHEET)],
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
    expect(checks).toHaveLength(3);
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

describe('a lifted Sheets write the tool refuses before any question', () => {
  // A sheet named in quotes may hold any character, so this range has the form the lift takes
  // (`liftableSheetsTarget`), while the tool refuses it for the `secret:` reference (`sheetsPathProblem`).
  const refused = (): Record<string, unknown> => write(SHEET, { range: "'secret:API_KEY'!A1:B1" });

  it('has the lifted form and the tool refuses it (the premise of the next test)', () => {
    expect(liftableSheetsTarget(refused())).toEqual({ kind: 'document', value: SHEET });
    expect(sheetsPathProblem(refused() as never)).toContain('"range" must be an A1 range');
  });

  it('is refused with the tool\'s own text, and no request goes out: Google is not asked whether the file is private', async () => {
    const result = await call(runAgent(runContract), 'google_sheets', refused());
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toContain('"range" must be an A1 range');
    expect(order).toEqual([]);
  });

  it('records the guard\'s block for it, as for any write that is not lifted', async () => {
    const { channels } = await import('../../core/observability.js');
    const blocks: unknown[] = [];
    const listener = (m: unknown): void => { blocks.push(m); };
    channels.guardBlock.subscribe(listener);
    try {
      await call(runAgent(runContract), 'google_sheets', refused());
    } finally {
      channels.guardBlock.unsubscribe(listener);
    }
    expect(blocks).toEqual([expect.objectContaining({ toolName: 'google_sheets' })]);
  });

  it('a lifted write the tool allows still reads the file\'s sharing state once (control)', async () => {
    const result = await call(runAgent(runContract), 'google_sheets', write(SHEET));
    expect(result.is_error).not.toBe(true);
    expect(checks.filter((u) => u.includes('ownedByMe'))).toHaveLength(1);
    expect(checks.filter((u) => u.includes('/revisions?'))).toHaveLength(1);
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
  const agentStub = { contractNamesTarget: () => true, contractSheetOf: () => GID } as unknown as Parameters<ToolEntry['handler']>[1];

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
    const notNamed = { contractNamesTarget: () => false, contractSheetOf: () => GID } as unknown as Parameters<ToolEntry['handler']>[1];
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

describe('the sheet a lifted Sheets write names', () => {
  it('is matched without regard to case, and the write goes to the bound sheet\'s exact title', async () => {
    const result = await call(runAgent(runContract), 'google_sheets', write(SHEET, { range: 'dATA!A1:B1' }));
    expect(result.is_error, String(result.content)).not.toBe(true);
    expect(sent).toEqual([{ method: 'PUT', url: putUrl("'Data'!A1:B1") }]);
  });

  it('is matched when only the upper-case forms agree (ß against SS)', async () => {
    sheetList = [{ sheetId: 0, title: 'Sheet1' }, { sheetId: GID, title: 'Maße' }];
    const result = await call(runAgent(runContract), 'google_sheets', write(SHEET, { range: "'MASSE'!A1" }));
    expect(result.is_error, String(result.content)).not.toBe(true);
    expect(sent).toEqual([{ method: 'PUT', url: putUrl("'Maße'!A1") }]);
  });

  it('reads a doubled quote in a quoted name as one, and writes the title with it doubled again', async () => {
    sheetList = [{ sheetId: 0, title: 'Sheet1' }, { sheetId: GID, title: "Bob's" }];
    const result = await call(runAgent(runContract), 'google_sheets', write(SHEET, { range: "'Bob''s'!A1:B1" }));
    expect(result.is_error, String(result.content)).not.toBe(true);
    expect(sent).toEqual([{ method: 'PUT', url: putUrl("'Bob''s'!A1:B1") }]);
  });

  it('follows the bound sheet after a rename: its new title is lifted, the old one is not', async () => {
    sheetList = [{ sheetId: 0, title: 'Sheet1' }, { sheetId: GID, title: 'Renamed' }];
    const renamed = await call(runAgent(runContract), 'google_sheets', write(SHEET, { range: 'Renamed!A1:B1' }));
    expect(renamed.is_error, String(renamed.content)).not.toBe(true);
    expect(sent).toEqual([{ method: 'PUT', url: putUrl("'Renamed'!A1:B1") }]);
    sent.length = 0;
    const old = await call(runAgent(runContract), 'google_sheets', write(SHEET));
    expect(old.is_error).toBe(true);
    expect(String(old.content)).toMatch(/^Permission denied \(non-interactive\)/);
    expect(sent).toEqual([]);
  });

  it.each([
    ['cells without a sheet', 'A1:B1'],
    ['a sheet without cells', 'Data'],
  ])('a range with %s is not lifted: blocked, Google is not asked, and nothing is sent', async (_label, range) => {
    const result = await call(runAgent(runContract), 'google_sheets', write(SHEET, { range }));
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toMatch(/^Permission denied \(non-interactive\)/);
    expect(checks).toEqual([]);
    expect(sent).toEqual([]);
  });

  it.each([
    ['another sheet of the file', [{ sheetId: 0, title: 'Sheet1' }, { sheetId: GID, title: 'Data' }], 'Sheet1!A1'],
    ['a name two sheets answer to', [{ sheetId: GID, title: 'Data' }, { sheetId: 9, title: 'DATA' }], 'Data!A1'],
    ['a name no sheet has', [{ sheetId: GID, title: 'Data' }], 'Nowhere!A1'],
    // JavaScript lower-cases U+0130 to `i` plus a combining dot; a per-letter case rule maps it to `i`.
    ['a name a dotted capital I makes two sheets answer to', [{ sheetId: 0, title: '\u0130nfo' }, { sheetId: GID, title: 'info' }], 'info!A1'],
    // The bound sheet's exact title, but another title answers to it upper-cased: which one Google takes is not known.
    ['the exact title of the bound sheet another title answers to', [{ sheetId: 9, title: 'MASSE' }, { sheetId: GID, title: 'Ma\u00dfe' }], "'Ma\u00dfe'!A1"],
    // A per-letter rule upper-cases a dotless i to I and lower-cases that to i, as U+0130 lower-cases to i.
    ['a dotless i another title with a dotted capital I answers to', [{ sheetId: 9, title: '\u0130nfo' }, { sheetId: GID, title: '\u0131nfo' }], "'\u0131nfo'!A1"],
    // Unicode case folding takes both theta symbols to the small theta.
    ['a theta symbol the capital theta symbol answers to', [{ sheetId: 9, title: '\u03f4' }, { sheetId: GID, title: '\u03d1' }], "'\u03d1'!A1"],
    // Full case folding takes the capital sharp s to ss.
    ['a capital sharp s that SS answers to', [{ sheetId: 9, title: 'SS' }, { sheetId: GID, title: '\u1e9e' }], "'\u1e9e'!A1"],
    ['a sheet list Google does not give', null, 'Data!A1'],
  ])('a write to %s is not lifted: blocked after the check, and nothing is sent', async (_label, list, range) => {
    if (list === null) sheetListFails = true; else sheetList = list;
    const result = await call(runAgent(runContract), 'google_sheets', write(SHEET, { range }));
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toMatch(/^Permission denied \(non-interactive\)/);
    // The privacy check and the sheet list were read, the handler never ran.
    expect(checks.filter((u) => u.startsWith('https://sheets.googleapis.com/'))).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  it('a grant that names the file but no sheet lifts no write to it: blocked, Google is not asked, and nothing is sent', async () => {
    const result = await call(runAgent(runContractWithoutSheet), 'google_sheets', write(SHEET));
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toMatch(/^Permission denied \(non-interactive\)/);
    expect(checks).toEqual([]);
    expect(sent).toEqual([]);
  });
});

describe('the handler checks the sheet of a lifted call again', () => {
  const stub = (sheet: number | undefined) => ({ contractNamesTarget: () => true, contractSheetOf: () => sheet }) as unknown as Parameters<ToolEntry['handler']>[1];
  const lifted = { liftedTarget: { kind: 'document' as const, value: SHEET } };

  it('writes to the bound sheet\'s current title, quoted, in the address and in the body', async () => {
    const tool = createSheetsTool(() => auth());
    const out = await runInCallSlot(lifted, () => tool.handler(write(SHEET, { range: 'data!A1:B1' }) as never, stub(GID)));
    expect(out).toContain('Data written successfully');
    expect(sent).toEqual([{ method: 'PUT', url: putUrl("'Data'!A1:B1") }]);
    expect((JSON.parse(bodies[0]!) as { range: string }).range).toBe("'Data'!A1:B1");
  });

  it('refuses a write that names another sheet, and nothing is written', async () => {
    const tool = createSheetsTool(() => auth());
    const out = await runInCallSlot(lifted, () => tool.handler(write(SHEET, { range: 'Sheet1!A1' }) as never, stub(GID)));
    expect(out).toBe('Error: this write names a sheet other than the one in the workflow\'s grant, and nothing was written.');
    expect(checks.filter((u) => u.startsWith('https://sheets.googleapis.com/'))).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  it('refuses when the contract binds no sheet, and Google is not asked', async () => {
    const tool = createSheetsTool(() => auth());
    const out = await runInCallSlot(lifted, () => tool.handler(write(SHEET) as never, stub(undefined)));
    expect(out).toBe('Error: the workflow\'s grant names no sheet of this spreadsheet, and nothing was written.');
    expect(checks).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('refuses when the sheets cannot be read, and nothing is written', async () => {
    sheetListFails = true;
    const tool = createSheetsTool(() => auth());
    const out = await runInCallSlot(lifted, () => tool.handler(write(SHEET) as never, stub(GID)));
    expect(out).toBe('Error: the sheets of this spreadsheet could not be read from Google, and nothing was written.');
    expect(sent).toEqual([]);
  });
});

describe('the sheet the run\'s contract binds (contractSheetOf)', () => {
  const named = { kind: 'document' as const, value: SHEET };

  it('gives the bound sheet ID for the named file in the workflow\'s own run', () => {
    expect(runAgent(runContract).contractSheetOf(named)).toBe(GID);
  });

  it.each([
    ['the switch is off', () => { process.env[ENV] = '0'; return runAgent(runContract); }],
    ['the contract is not reviewed', () => runAgent(withGrantId({ ...targetsContract, origin: 'authorship' }, 'grant-1'))],
    ['the contract has no grant ID (not the workflow\'s own run)', () => runAgent(targetsContract)],
    ['no contract', () => runAgent(undefined)],
  ])('gives none when %s', (_label, agent) => {
    expect(agent().contractSheetOf(named)).toBeUndefined();
  });

  it('gives none for a file the contract does not name, for a calendar, and for a contract without sheets', () => {
    expect(runAgent(runContract).contractSheetOf({ kind: 'document', value: OTHER_SHEET })).toBeUndefined();
    expect(runAgent(runContract).contractSheetOf({ kind: 'calendar', value: CAL })).toBeUndefined();
    expect(runAgent(runContractWithoutSheet).contractSheetOf(named)).toBeUndefined();
  });

  it('reads only a sheet the contract holds itself, never one its prototype carries', () => {
    const inherited = Object.create({ [SHEET]: GID }) as Record<string, number>;
    expect(boundSheetId({ documents: [SHEET], calendars: [], sheets: inherited }, SHEET)).toBeUndefined();
    expect(boundSheetId({ documents: [SHEET], calendars: [], sheets: { [SHEET]: GID } }, SHEET)).toBe(GID);
  });
});

describe('the liftable forms', () => {
  it('Sheets: only a range that names its sheet with `!`, quoted or bare', () => {
    expect(liftableSheetsTarget({ ...write(SHEET), range: "'Q1 ''24'!A1" })).toEqual({ kind: 'document', value: SHEET });
    expect(liftableSheetsTarget({ ...write(SHEET), range: 'A1:B1' })).toBeNull();
    expect(liftableSheetsTarget({ ...write(SHEET), range: 'Data' })).toBeNull();
    expect(liftableSheetsTarget({ ...write(SHEET), range: "'Data'" })).toBeNull();
    expect(liftableSheetsTarget({ ...write(SHEET), range: 'Data!' })).toBeNull();
    expect(liftableSheetsTarget({ ...write(SHEET), range: '..!A1' })).toBeNull();
  });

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

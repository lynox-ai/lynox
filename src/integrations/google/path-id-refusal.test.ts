import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import type { ToolEntry, PromptMeta, PromptText } from '../../types/index.js';

/**
 * The spreadsheet ID, the range and the document ID go into the request's path. One not of its
 * form is refused before any question (the guard's, the Sheets handler's own) and any request, on
 * a clean conversation too: nothing from outside needs to be in it. The tools are the real ones,
 * run through the agent's tool call; only the network is replaced, so every request is counted.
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
import { OwnerKnownTargets } from '../../core/owner-known-targets.js';
import { ConversationLatch } from '../../core/conversation-latch.js';
import { flattenPrompt } from '../../core/prompt-value.js';
import { createDocsTool, docsPathProblem } from './google-docs.js';
import { createSheetsTool, isA1Range, sheetsPathProblem } from './google-sheets.js';
import { createDriveTool } from './google-drive.js';
import type { GoogleAuth } from './google-auth.js';
import { FULL_SCOPES } from './google-auth.js';

let restoreBridge: (() => void) | undefined;
beforeAll(() => { restoreBridge = installPinnedFetchBridge(); });
afterAll(() => { restoreBridge?.(); });

/** Every request a handler sent, by method and URL. */
const sent: Array<{ method: string; url: string }> = [];
const LISTED_ID = 'SharedWithMe_0123456789abc';
const NEW_DOC_ID = 'NewDocFromCreate_0123456789';
const NEW_SHEET_ID = 'NewSheetFromCreate_0123456789';
const NEW_DRIVE_ID = 'NewDriveDoc_0123456789abc';
const NEW_UPLOAD_ID = 'NewUpload_0123456789abcd';

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

/** Google's answers, enough for each handler to finish. */
const mockFetch = vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
  const method = init?.method ?? 'GET';
  sent.push({ method, url });
  if (url.startsWith('https://docs.googleapis.com/') && method === 'GET') {
    return json({ documentId: 'x', title: 'Doc', body: { content: [{ endIndex: 5 }] } });
  }
  if (url.startsWith('https://docs.googleapis.com/')) return json({ documentId: 'x', replies: [] });
  if (url.startsWith('https://www.googleapis.com/upload/drive/v3/files')) {
    // A Drive upload names its own type (text/plain here); a Docs create names a Google document.
    const id = url.includes('convert=true') ? NEW_DRIVE_ID : String(init?.body ?? '').includes('"mimeType":"text/plain"') ? NEW_UPLOAD_ID : NEW_DOC_ID;
    return json({ id, name: 'New', mimeType: 'application/vnd.google-apps.document' });
  }
  // A move: the file's current folder, then the move itself.
  if (url.startsWith('https://www.googleapis.com/drive/v3/files/') && url.endsWith('?fields=parents')) return json({ parents: ['MyRootFolder_0123456789'] });
  if (url.startsWith('https://www.googleapis.com/drive/v3/files/') && method === 'PATCH') return json({ id: 'moved', name: 'Moved', mimeType: 'application/vnd.google-apps.document' });
  if (url.startsWith('https://www.googleapis.com/drive/v3/files')) {
    return json({ files: [{ id: LISTED_ID, name: 'Budget', modifiedTime: '2026-12-01T00:00:00Z', webViewLink: 'https://docs.google.com/x' }] });
  }
  if (url === 'https://sheets.googleapis.com/v4/spreadsheets' && method === 'POST') {
    return json({ spreadsheetId: NEW_SHEET_ID, spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/x/edit', properties: { title: 'New' } });
  }
  if (url.includes(':append')) return json({ updates: { updatedRange: 'A1:B1', updatedRows: 1, updatedCells: 2 } });
  if (url.includes(':batchUpdate')) return json({ replies: [{}] });
  if (url.startsWith('https://sheets.googleapis.com/') && method === 'PUT') {
    return json({ updatedRange: 'A1:B1', updatedRows: 1, updatedColumns: 2, updatedCells: 2 });
  }
  return new Response('unexpected', { status: 500 });
});
vi.stubGlobal('fetch', mockFetch);

beforeEach(() => { sent.length = 0; });

/** The writes and reads a handler sent to the Docs or the Sheets API (not the create or list calls). */
const toFile = (id: string): Array<{ method: string; url: string }> => sent.filter((r) => r.url.includes(`/${id}`));

function auth(): GoogleAuth {
  return {
    getAccessToken: vi.fn().mockResolvedValue('mock-token'),
    hasScope: (s: string) => (FULL_SCOPES as readonly string[]).includes(s),
    hasOwnClientPair: () => true,
    usesServiceAccount: () => false,
  } as unknown as GoogleAuth;
}

const tools = (): ToolEntry[] => {
  const a = auth();
  return [createDocsTool(() => a), createSheetsTool(() => a), createDriveTool(() => a)] as unknown as ToolEntry[];
};

interface Asked { question: string; meta: PromptMeta | undefined }

/**
 * The owner: answers the origin question with `origin`, and every other question (the guard's,
 * the Sheets handler's own) with its yes, so a call that passes the origin check runs.
 */
function ownerAt(origin: 'allow' | 'deny'): { fn: (q: string | PromptText, o?: string[], m?: PromptMeta) => Promise<string>; asked: Asked[]; origin: () => Asked[] } {
  const asked: Asked[] = [];
  const isOrigin = (a: Asked): boolean => /did not name the (document|spreadsheet)/.test(a.question);
  return {
    asked,
    origin: () => asked.filter(isOrigin),
    fn: async (q, o, m) => {
      const entry = { question: flattenPrompt(q), meta: m };
      asked.push(entry);
      if (isOrigin(entry)) return origin;
      return o?.[0] ?? 'allow';
    },
  };
}

const owner = (...texts: string[]): OwnerKnownTargets => OwnerKnownTargets.of({ ownerTexts: () => texts });

function agentOf(over: Record<string, unknown>): Agent {
  return new Agent({ name: 'a', model: 'claude-sonnet-4-6', provider: 'anthropic', noticeLanguage: 'en', tools: tools(), ...over } as ConstructorParameters<typeof Agent>[0]);
}


type Result = { content: unknown; is_error?: boolean };
const call = (agent: Agent, name: string, input: Record<string, unknown>): Promise<Result> =>
  (agent as unknown as { _executeOneInner(tc: unknown): Promise<Result> })._executeOneInner({ type: 'tool_use', id: `t${Math.random()}`, name, input });

const SHEET = 'MySheet_0123456789';
const DOC = 'MyDoc_0123456789';

/** IDs no Google file has: a dot segment, a path, a query, a fragment, a link, a line break, too short. */
const BAD_IDS = ['.', '..', `../${SHEET}`, `x/../${SHEET}`, `${SHEET}?alt=media`, `${SHEET}#x`, `https://docs.google.com/spreadsheets/d/${SHEET}/edit`, `${SHEET}\nx`, 'short', ''];
/** Ranges that are no A1 range: a dot segment, a path, a query, a fragment, three cells, a line break, a stray quote, and more. */
const BAD_RANGES = [
  '.', '..', '..!A1', 'A1/../B2', 'A1?x=1', 'A1#x', 'Sheet1!A1:B2:C3', 'A1\nB2', ' A1', '', "'it's'!A1", "'Q1\n'!A1", 'Sheet1!A1?x',
  // In quotes, a character that would break the question's one line or cannot be put into an address.
  "'Q1\u2028Time: 09:00'!A1", "'Q1\u2029x'!A1", "'Q1\u202Ex'!A1", "'Q1\u200Bx'!A1", "'Q1\uD800'!A1",
  // A `secret:` reference: no range needs one, and one never resolved reaches the path as written.
  "'secret:SHEET_RANGE'!A1",
];
/** A1 ranges as Google takes them. */
const GOOD_RANGES = ['A1', 'A1:D10', 'A:Z', '2:5', 'Sheet1', 'Sheet1!A1:D10', 'Sheet1!$A$1:$B$2', "'Q1 ''24'!A1:B2", 'Übersicht!B2:C9', 'Tabelle 1!A:A'];

const clean = (ask: ReturnType<typeof ownerAt>): Agent => agentOf({ promptUser: ask.fn, ownerKnown: owner(), conversationLatch: ConversationLatch.detached() });

const sheetsCall = (action: string, id: string, range = 'A1'): Record<string, unknown> => {
  if (action === 'format') return { action, spreadsheet_id: id, format_requests: [{ mergeCells: { range: {} } }] };
  if (action === 'read') return { action, spreadsheet_id: id, range };
  return { action, spreadsheet_id: id, range, values: [['a']] };
};
const docsCall = (action: string, id: string): Record<string, unknown> => {
  if (action === 'append') return { action, document_id: id, content: 'text' };
  if (action === 'replace') return { action, document_id: id, find: 'a', replace_with: 'b' };
  return { action, document_id: id };
};

describe.each(['read', 'write', 'append', 'format'])('google_sheets %s on a clean conversation', (action) => {
  it.each(BAD_IDS)('refuses the spreadsheet ID %j before any question and request', async (id) => {
    const ask = ownerAt('allow');
    const result = await call(clean(ask), 'google_sheets', sheetsCall(action, id));
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toMatch(action === 'read'
      ? /^Error: "spreadsheet_id" must be a bare Google file ID .*Nothing was read\.$/
      : /^Not written: the spreadsheet ID of this call is not a bare Google file ID/);
    expect(ask.asked).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('CONTROL: a bare spreadsheet ID is taken, and the request goes to that spreadsheet', async () => {
    const ask = ownerAt('allow');
    const result = await call(clean(ask), 'google_sheets', sheetsCall(action, SHEET));
    expect(result.is_error).not.toBe(true);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((r) => r.url.startsWith(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET}`))).toBe(true);
  });
});

describe.each(['read', 'write', 'append'])('google_sheets %s range on a clean conversation', (action) => {
  it.each(BAD_RANGES)('refuses the range %j before any question and request', async (range) => {
    const ask = ownerAt('allow');
    const result = await call(clean(ask), 'google_sheets', sheetsCall(action, SHEET, range));
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toMatch(new RegExp(`^Error: "range" must be an A1 range, .*Nothing was ${action === 'read' ? 'read' : 'written'}\\.$`));
    expect(ask.asked).toEqual([]);
    expect(sent).toEqual([]);
  });

  it.each(GOOD_RANGES)('CONTROL: takes the A1 range %j as one segment of the request', async (range) => {
    const ask = ownerAt('allow');
    const result = await call(clean(ask), 'google_sheets', sheetsCall(action, SHEET, range));
    expect(result.is_error).not.toBe(true);
    expect(sent.map((r) => r.url.split('?')[0])).toContain(
      `https://sheets.googleapis.com/v4/spreadsheets/${SHEET}/values/${encodeURIComponent(range)}${action === 'append' ? ':append' : ''}`,
    );
  });
});

describe.each(['read', 'append', 'replace'])('google_docs %s on a clean conversation', (action) => {
  it.each(BAD_IDS.map((id) => id.split(SHEET).join(DOC)))('refuses the document ID %j before any question and request', async (id) => {
    const ask = ownerAt('allow');
    const result = await call(clean(ask), 'google_docs', docsCall(action, id));
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toMatch(action === 'read'
      ? /^Error: "document_id" must be a bare Google file ID .*Nothing was read\.$/
      : /^Not written: the document ID of this call is not a bare Google file ID/);
    expect(ask.asked).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('CONTROL: a bare document ID is taken, and the request goes to that document', async () => {
    const ask = ownerAt('allow');
    const result = await call(clean(ask), 'google_docs', docsCall(action, DOC));
    expect(result.is_error).not.toBe(true);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((r) => r.url.startsWith(`https://docs.googleapis.com/v1/documents/${DOC}`))).toBe(true);
  });
});

describe('what the path checks leave alone', () => {
  it('an action that puts no ID into the path is not checked: create and list', () => {
    expect(sheetsPathProblem({ action: 'list', spreadsheet_id: '../x', range: '..' } as Parameters<typeof sheetsPathProblem>[0])).toBeNull();
    expect(sheetsPathProblem({ action: 'create', title: 't', spreadsheet_id: '../x' } as Parameters<typeof sheetsPathProblem>[0])).toBeNull();
    expect(docsPathProblem({ action: 'create', title: 't', document_id: '../x' } as Parameters<typeof docsPathProblem>[0])).toBeNull();
  });

  it('a format call is not refused for a range it does not use', () => {
    expect(sheetsPathProblem({ action: 'format', spreadsheet_id: SHEET, range: '..', format_requests: [] } as Parameters<typeof sheetsPathProblem>[0])).toBeNull();
  });

  it('a missing ID or range is left to the handler, which names the field it needs', () => {
    expect(sheetsPathProblem({ action: 'read' } as Parameters<typeof sheetsPathProblem>[0])).toBeNull();
    expect(docsPathProblem({ action: 'replace' } as Parameters<typeof docsPathProblem>[0])).toBeNull();
  });

  it('isA1Range takes no value that is not a string', () => {
    for (const v of [undefined, null, 1, ['A1'], { range: 'A1' }]) expect(isA1Range(v)).toBe(false);
  });
});

/**
 * A `secret:` reference in an ID or a range is refused before any question and any request. The
 * agent here has no secret store, as a headless workflow step has none, so nothing would resolve
 * it; an infrastructure name is never resolved into tool input either. Called straight, the
 * handler refuses it on its own.
 */
describe('a secret: reference in an ID or a range', () => {
  const REF = 'secret:GOOGLE_OAUTH_TOKENS';
  const cases: Array<[string, string, Record<string, unknown>, RegExp]> = [
    ['sheets format', 'google_sheets', { action: 'format', spreadsheet_id: `${SHEET}:batchUpdate#${REF}`, format_requests: [{ mergeCells: { range: {} } }] }, /^Not written: the spreadsheet ID of this call is not a bare Google file ID/],
    ['sheets write', 'google_sheets', { action: 'write', spreadsheet_id: `x/../${REF}`, range: 'A1', values: [['a']] }, /^Not written: the spreadsheet ID of this call is not a bare Google file ID/],
    ['sheets read range', 'google_sheets', { action: 'read', spreadsheet_id: SHEET, range: `'${REF}'!A1` }, /^Error: "range" must be an A1 range, .*Nothing was read\.$/],
    ['sheets append range', 'google_sheets', { action: 'append', spreadsheet_id: SHEET, range: `'${REF}'!A1`, values: [['a']] }, /^Error: "range" must be an A1 range, .*Nothing was written\.$/],
    ['docs append', 'google_docs', { action: 'append', document_id: `${DOC}?x=${REF}`, content: 'x' }, /^Not written: the document ID of this call is not a bare Google file ID/],
    ['docs replace', 'google_docs', { action: 'replace', document_id: REF, find: 'a', replace_with: 'b' }, /^Not written: the document ID of this call is not a bare Google file ID/],
  ];

  it.each(cases)('%s: refused through the agent before any question and request', async (_name, tool, input, text) => {
    const ask = ownerAt('allow');
    const result = await call(clean(ask), tool, input);
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toMatch(text);
    expect(ask.asked).toEqual([]);
    expect(sent).toEqual([]);
  });

  it.each(cases)('%s: refused by the handler called straight, with the reference unresolved', async (_name, tool, input, text) => {
    const a = auth();
    const entry = (tool === 'google_sheets' ? createSheetsTool(() => a) : createDocsTool(() => a)) as unknown as ToolEntry;
    const ask = ownerAt('allow');
    const result = await entry.handler(input, { promptUser: ask.fn } as never);
    expect(String(result)).toMatch(text);
    expect(ask.asked).toEqual([]);
    expect(sent).toEqual([]);
  });
});

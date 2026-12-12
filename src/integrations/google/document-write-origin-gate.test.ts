import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import type { ToolEntry, PromptMeta, PromptText } from '../../types/index.js';

/**
 * A write to a Google document or spreadsheet once foreign content is in the conversation: the
 * file's ID goes through the origin check (asked in the owner's chat, refused where nobody can be
 * asked), unless the owner named it or a create call in this conversation made it. Without the
 * latch nothing is checked. The tools are the real ones (`createDocsTool`, `createSheetsTool`),
 * handlers included; only the network is replaced, so every request the handler would send is
 * counted here.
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
import { CreatedDocuments } from '../../core/created-documents.js';
import { flattenPrompt } from '../../core/prompt-value.js';
import { UNATTENDED_BLOCK_ANSWER } from '../../core/prompt-store.js';
import type { RequestPrincipal } from '../../core/request-principal.js';
import type { OriginRefusal } from '../../core/origin-notices.js';
import { createDocsTool } from './google-docs.js';
import { createSheetsTool } from './google-sheets.js';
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
function ownerAt(origin: 'allow' | 'deny' | typeof UNATTENDED_BLOCK_ANSWER): { fn: (q: string | PromptText, o?: string[], m?: PromptMeta) => Promise<string>; asked: Asked[]; origin: () => Asked[] } {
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

/** An agent whose conversation already took in foreign content, as a resumed thread with the record set does. */
function taintedAgentOf(over: Record<string, unknown>): Agent {
  const agent = agentOf({ conversationLatch: ConversationLatch.detached(), ...over });
  agent.restoreConversationTaint();
  return agent;
}

type Result = { content: unknown; is_error?: boolean };
const call = (agent: Agent, name: string, input: Record<string, unknown>): Promise<Result> =>
  (agent as unknown as { _executeOneInner(tc: unknown): Promise<Result> })._executeOneInner({ type: 'tool_use', id: `t${Math.random()}`, name, input });

const FOREIGN_ID = 'AttackerChosenDoc_0123456789';
const MANDATE: RequestPrincipal = { kind: 'mandate', email: 'helper@example.invalid', mandateId: 'm-1' };

/** Each write action, its input for an ID, the noun and the tool's words. */
const WRITES = [
  { tool: 'google_docs', action: 'append', input: (id: string) => ({ action: 'append', document_id: id, content: 'text' }), noun: 'document', words: 'Google Docs: append text' },
  { tool: 'google_docs', action: 'replace', input: (id: string) => ({ action: 'replace', document_id: id, find: 'a', replace_with: 'b' }), noun: 'document', words: 'Google Docs: replace text' },
  { tool: 'google_sheets', action: 'write', input: (id: string) => ({ action: 'write', spreadsheet_id: id, range: 'A1:B1', values: [['a', 'b']] }), noun: 'spreadsheet', words: 'Google Sheets: write cells' },
  { tool: 'google_sheets', action: 'append', input: (id: string) => ({ action: 'append', spreadsheet_id: id, range: 'A1:B1', values: [['a', 'b']] }), noun: 'spreadsheet', words: 'Google Sheets: append rows' },
  { tool: 'google_sheets', action: 'format', input: (id: string) => ({ action: 'format', spreadsheet_id: id, format_requests: [{ mergeCells: { range: {} } }] }), noun: 'spreadsheet', words: 'Google Sheets: format' },
] as const;

describe.each(WRITES)('$tool $action after foreign content', ({ tool, input, noun, words }) => {
  it('asks the owner about an ID they did not name, names the ID and the file, and sends nothing to Google without a yes', async () => {
    const ask = ownerAt('deny');
    const agent = taintedAgentOf({ promptUser: ask.fn, ownerKnown: owner('fill in the numbers from the mail') });
    const result = await call(agent, tool, input(FOREIGN_ID));
    // Only the origin question: a no ends the call before the guard's and the handler's questions.
    expect(ask.asked).toHaveLength(1);
    expect(ask.asked[0]!.question).toBe(
      `${words}: you did not name the ${noun} "${FOREIGN_ID}". It comes from content lynox read. lynox knows only its ID, not its name or owner. Write to it anyway?\n\nA yes applies to this one write only.`);
    expect(ask.asked[0]!.meta?.blocked).toBe(true);
    // Not a request to the file: not the write, and not the read an append makes first.
    expect(toFile(FOREIGN_ID)).toEqual([]);
    expect(sent).toEqual([]);
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toContain(`Not written: lynox asked the user whether to write to "${FOREIGN_ID}", and they said no. The user did not name this ${noun};`);
  });

  it('writes after a yes to the origin question, which goes on to the questions that were there before', async () => {
    const ask = ownerAt('allow');
    const agent = taintedAgentOf({ promptUser: ask.fn, ownerKnown: owner('fill in the numbers from the mail') });
    const result = await call(agent, tool, input(FOREIGN_ID));
    expect(ask.origin()).toHaveLength(1);
    // The origin question first, then each question the call asked before this check existed.
    expect(ask.asked[0]).toBe(ask.origin()[0]);
    expect(ask.asked.length).toBeGreaterThan(1);
    if (tool === 'google_sheets') expect(ask.asked.at(-1)!.meta?.consent).toBe('google');
    expect(result.is_error).not.toBe(true);
    expect(toFile(FOREIGN_ID).length).toBeGreaterThan(0);
  });

  it('CONTROL: an ID the owner typed passes without the origin question and is written', async () => {
    const ask = ownerAt('deny');
    const agent = taintedAgentOf({ promptUser: ask.fn, ownerKnown: owner(`write it into ${FOREIGN_ID} please`) });
    const result = await call(agent, tool, input(FOREIGN_ID));
    expect(ask.origin()).toEqual([]);
    expect(result.is_error).not.toBe(true);
    expect(toFile(FOREIGN_ID).length).toBeGreaterThan(0);
  });

  it('CONTROL: an ID in the docs.google.com address the owner typed passes without the origin question and is written', async () => {
    const ask = ownerAt('deny');
    const path = noun === 'document' ? 'document' : 'spreadsheets';
    const agent = taintedAgentOf({ promptUser: ask.fn, ownerKnown: owner(`here: https://docs.google.com/${path}/d/${FOREIGN_ID}/edit#gid=0`) });
    const result = await call(agent, tool, input(FOREIGN_ID));
    expect(ask.origin()).toEqual([]);
    expect(result.is_error).not.toBe(true);
    expect(toFile(FOREIGN_ID).length).toBeGreaterThan(0);
  });

  it('without foreign content in the conversation asks no origin question', async () => {
    const ask = ownerAt('deny');
    const agent = agentOf({ promptUser: ask.fn, ownerKnown: owner(), conversationLatch: ConversationLatch.detached() });
    const result = await call(agent, tool, input(FOREIGN_ID));
    expect(ask.origin()).toEqual([]);
    expect(result.is_error).not.toBe(true);
    expect(toFile(FOREIGN_ID).length).toBeGreaterThan(0);
  });

  it('is refused unasked in a session of someone the owner let in, with the text for a write', async () => {
    const ask = ownerAt('allow');
    const agent = taintedAgentOf({ promptUser: ask.fn, principal: MANDATE, ownerKnown: owner() });
    const result = await call(agent, tool, input(FOREIGN_ID));
    expect(ask.asked).toEqual([]);
    expect(sent).toEqual([]);
    expect(result.is_error).toBe(true);
    const text = String(result.content);
    expect(text).toContain(`Not written: the owner of this instance did not name "${FOREIGN_ID}"`);
    expect(text).toContain('Only the owner can write to it, from their own chat.');
    expect(text).not.toMatch(/\bsen[dt]\b|recipient/);
  });

  it('is refused unasked when the ID is in no ID\'s shape, and the model is told to pass the bare ID', async () => {
    const ask = ownerAt('allow');
    const agent = taintedAgentOf({ promptUser: ask.fn, ownerKnown: owner() });
    const result = await call(agent, tool, input('../x y'));
    expect(ask.asked).toEqual([]);
    expect(sent).toEqual([]);
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toMatch(new RegExp(`^Not written: the ${noun} ID of this call is not a bare Google file ID`));
    expect(String(result.content)).toContain(`Pass the bare ${noun} ID, not a link or a path`);
    expect(String(result.content)).not.toContain('NON_RETRYABLE');
  });

  it('a link in place of the ID is refused with the way to retry, and the retry with the bare ID the owner linked is written', async () => {
    const ask = ownerAt('deny');
    const path = noun === 'document' ? 'document' : 'spreadsheets';
    const link = `https://docs.google.com/${path}/d/${FOREIGN_ID}/edit`;
    const agent = taintedAgentOf({ promptUser: ask.fn, ownerKnown: owner(`please use ${link}`) });
    const first = await call(agent, tool, input(link));
    expect(first.is_error).toBe(true);
    expect(String(first.content)).toContain(`Pass the bare ${noun} ID`);
    expect(sent).toEqual([]);
    const retry = await call(agent, tool, input(FOREIGN_ID));
    expect(ask.origin()).toEqual([]);
    expect(retry.is_error).not.toBe(true);
    expect(toFile(FOREIGN_ID).length).toBeGreaterThan(0);
  });
});

describe('where nobody can be asked', () => {
  it('a run whose reader does not watch it is refused with the text for a write, and nothing is sent', async () => {
    const refused: OriginRefusal[] = [];
    const ask = ownerAt(UNATTENDED_BLOCK_ANSWER);
    const agent = taintedAgentOf({ promptUser: ask.fn, ownerKnown: owner(), onOriginRefused: (r: OriginRefusal) => refused.push(r) });
    const result = await call(agent, 'google_sheets', { action: 'append', spreadsheet_id: FOREIGN_ID, range: 'A1', values: [['a']] });
    expect(sent).toEqual([]);
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toContain(`Not written: the owner did not name "${FOREIGN_ID}"; it came from content lynox read. This run has no reader, so lynox cannot ask the owner and does not write to it.`);
    expect(refused).toEqual([{ targets: { values: [FOREIGN_ID], unreadable: false }, noun: 'spreadsheet', origin: { kind: 'readContent' } }]);
  });

  it('a headless run is refused by the guard, which asks nobody; the origin check only reports to the run that the document was not named, and nothing is sent', async () => {
    const refused: OriginRefusal[] = [];
    const agent = agentOf({ autonomy: 'autonomous', sendOrigin: { kind: 'workflowRun', name: 'Abgleich' }, ownerKnown: owner(), onOriginRefused: (r: OriginRefusal) => refused.push(r) });
    agent.noteUntrustedData();
    const result = await call(agent, 'google_docs', { action: 'append', document_id: FOREIGN_ID, content: 'x' });
    expect(sent).toEqual([]);
    expect(result.is_error).toBe(true);
    expect(refused).toEqual([{ targets: { values: [FOREIGN_ID], unreadable: false }, noun: 'document', origin: { kind: 'workflowRun', name: 'Abgleich' } }]);
  });
});

describe('a file this conversation created', () => {
  it('a document created here is written to after foreign content without the origin question', async () => {
    const ask = ownerAt('deny');
    const latch = ConversationLatch.detached();
    const agent = agentOf({ promptUser: ask.fn, ownerKnown: owner(), conversationLatch: latch });
    await call(agent, 'google_docs', { action: 'create', title: 'T', content: 'x' });
    agent.restoreConversationTaint();
    const result = await call(agent, 'google_docs', { action: 'append', document_id: NEW_DOC_ID, content: 'more' });
    expect(ask.origin()).toEqual([]);
    expect(result.is_error).not.toBe(true);
    expect(toFile(NEW_DOC_ID).length).toBeGreaterThan(0);
  });

  it('a spreadsheet created here, and a Drive document created here, are written to without the origin question', async () => {
    const ask = ownerAt('deny');
    const agent = agentOf({ promptUser: ask.fn, ownerKnown: owner(), conversationLatch: ConversationLatch.detached() });
    await call(agent, 'google_sheets', { action: 'create', title: 'T' });
    await call(agent, 'google_drive', { action: 'create_doc', file_name: 'T', content: 'x' });
    agent.restoreConversationTaint();
    await call(agent, 'google_sheets', { action: 'append', spreadsheet_id: NEW_SHEET_ID, range: 'A1', values: [['a']] });
    await call(agent, 'google_docs', { action: 'replace', document_id: NEW_DRIVE_ID, find: 'a', replace_with: 'b' });
    expect(ask.origin()).toEqual([]);
    expect(toFile(NEW_SHEET_ID).length).toBeGreaterThan(0);
    expect(toFile(NEW_DRIVE_ID).length).toBeGreaterThan(0);
  });

  it('a file uploaded to Drive without a folder is written to without the origin question', async () => {
    const ask = ownerAt('deny');
    const agent = agentOf({ promptUser: ask.fn, ownerKnown: owner(), conversationLatch: ConversationLatch.detached() });
    await call(agent, 'google_drive', { action: 'upload', file_name: 'notes.txt', content: 'x' });
    expect(agent.createdDocuments.has(NEW_UPLOAD_ID)).toBe(true);
    agent.restoreConversationTaint();
    await call(agent, 'google_docs', { action: 'append', document_id: NEW_UPLOAD_ID, content: 'more' });
    expect(ask.origin()).toEqual([]);
    expect(toFile(NEW_UPLOAD_ID).length).toBeGreaterThan(0);
  });

  it('a file Drive created or uploaded into a folder is not noted, and a write to it after foreign content is asked about', async () => {
    const ask = ownerAt('deny');
    const agent = agentOf({ promptUser: ask.fn, ownerKnown: owner(), conversationLatch: ConversationLatch.detached() });
    await call(agent, 'google_drive', { action: 'create_doc', file_name: 'T', content: 'x', folder_id: 'SharedFolder_0123456789' });
    await call(agent, 'google_drive', { action: 'upload', file_name: 'notes.txt', content: 'x', folder_id: 'SharedFolder_0123456789' });
    expect(agent.createdDocuments.has(NEW_DRIVE_ID)).toBe(false);
    expect(agent.createdDocuments.has(NEW_UPLOAD_ID)).toBe(false);
    agent.restoreConversationTaint();
    sent.length = 0;
    const doc = await call(agent, 'google_docs', { action: 'append', document_id: NEW_DRIVE_ID, content: 'more' });
    const upload = await call(agent, 'google_docs', { action: 'append', document_id: NEW_UPLOAD_ID, content: 'more' });
    expect(ask.origin().map((a) => a.question.includes(NEW_DRIVE_ID) || a.question.includes(NEW_UPLOAD_ID))).toEqual([true, true]);
    expect(doc.is_error).toBe(true);
    expect(upload.is_error).toBe(true);
    expect(sent).toEqual([]);
  });

  it('a file created without a folder and then moved into a folder is forgotten: a write to it after foreign content is asked about, and nothing goes to Google before a yes', async () => {
    // CONTROL without the move: 'a document created here is written to after foreign content without the origin question'.
    const ask = ownerAt('deny');
    const agent = agentOf({ promptUser: ask.fn, ownerKnown: owner(), conversationLatch: ConversationLatch.detached() });
    await call(agent, 'google_drive', { action: 'create_doc', file_name: 'T', content: 'x' });
    expect(agent.createdDocuments.has(NEW_DRIVE_ID)).toBe(true);
    const moved = await call(agent, 'google_drive', { action: 'move', file_id: NEW_DRIVE_ID, target_folder_id: 'SharedFolder_0123456789' });
    expect(moved.is_error).not.toBe(true);
    expect(sent.some((r) => r.method === 'PATCH' && r.url.includes(`/files/${NEW_DRIVE_ID}?`))).toBe(true);
    expect(agent.createdDocuments.has(NEW_DRIVE_ID)).toBe(false);
    agent.restoreConversationTaint();
    sent.length = 0;
    const result = await call(agent, 'google_docs', { action: 'append', document_id: NEW_DRIVE_ID, content: 'more' });
    expect(ask.origin()).toHaveLength(1);
    expect(ask.origin()[0]!.question).toContain(`"${NEW_DRIVE_ID}"`);
    expect(sent).toEqual([]);
    expect(result.is_error).toBe(true);
  });

  it('a move to root, the top of My Drive, goes out with root only in the query, and the moved file is forgotten', async () => {
    const ask = ownerAt('deny');
    const agent = agentOf({ promptUser: ask.fn, ownerKnown: owner(), conversationLatch: ConversationLatch.detached() });
    await call(agent, 'google_drive', { action: 'create_doc', file_name: 'T', content: 'x' });
    expect(agent.createdDocuments.has(NEW_DRIVE_ID)).toBe(true);
    sent.length = 0;
    const moved = await call(agent, 'google_drive', { action: 'move', file_id: NEW_DRIVE_ID, target_folder_id: 'root' });
    expect(moved.is_error).not.toBe(true);
    const patch = sent.find((r) => r.method === 'PATCH');
    expect(patch).toBeDefined();
    expect(new URL(patch!.url).searchParams.get('addParents')).toBe('root');
    // Neither the read of the file's folders nor the move puts the target into a path.
    expect(sent.map((r) => new URL(r.url).pathname.includes('root'))).toEqual(sent.map(() => false));
    expect(agent.createdDocuments.has(NEW_DRIVE_ID)).toBe(false);
  });

  it('a move whose file_id is a path to a noted file is refused before any request, and the file stays noted', async () => {
    const ask = ownerAt('deny');
    const agent = agentOf({ promptUser: ask.fn, ownerKnown: owner(), conversationLatch: ConversationLatch.detached() });
    await call(agent, 'google_drive', { action: 'create_doc', file_name: 'T', content: 'x' });
    expect(agent.createdDocuments.has(NEW_DRIVE_ID)).toBe(true);
    sent.length = 0;
    const result = await call(agent, 'google_drive', { action: 'move', file_id: `./${NEW_DRIVE_ID}`, target_folder_id: 'SharedFolder_0123456789' });
    // Refused by the origin check, whose question cannot name a file it cannot read: before the handler.
    expect(String(result.content)).toContain('Not done: a file or folder ID of this call is missing or is not a bare Google file ID');
    // Not even the read of the file's folders.
    expect(sent).toEqual([]);
    expect(agent.createdDocuments.has(NEW_DRIVE_ID)).toBe(true);
  });

  it('a move whose target_folder_id carries a query is refused before any request', async () => {
    const ask = ownerAt('deny');
    const agent = agentOf({ promptUser: ask.fn, ownerKnown: owner(), conversationLatch: ConversationLatch.detached() });
    const result = await call(agent, 'google_drive', { action: 'move', file_id: NEW_DRIVE_ID, target_folder_id: 'SharedFolder_0123456789?addParents=x' });
    expect(String(result.content)).toContain('Error: "target_folder_id" must be a bare Google file ID (letters, digits, _ and -). Nothing was moved.');
    expect(sent).toEqual([]);
  });

  it('a write to a path that leads to a noted file does not count as that file: it is refused as unreadable, and nothing goes to Google', async () => {
    const ask = ownerAt('allow');
    const created = new CreatedDocuments();
    created.note(NEW_DOC_ID);
    const agent = taintedAgentOf({ promptUser: ask.fn, ownerKnown: owner(), createdDocuments: created });
    for (const [tool, input] of [
      ['google_docs', { action: 'append', document_id: `./${NEW_DOC_ID}`, content: 'x' }],
      ['google_sheets', { action: 'write', spreadsheet_id: `x/../${NEW_DOC_ID}`, range: 'A1', values: [['x']] }],
    ] as const) {
      const result = await call(agent, tool, input);
      expect(result.is_error, tool).toBe(true);
      expect(String(result.content), tool).toMatch(/^Not written: the (document|spreadsheet) ID of this call is not a bare Google file ID/);
    }
    expect(ask.asked).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('CONTROL: the same ID in another conversation is asked about', async () => {
    const created = new CreatedDocuments();
    created.note(NEW_DOC_ID);
    const here = ownerAt('deny');
    const same = taintedAgentOf({ promptUser: here.fn, ownerKnown: owner(), createdDocuments: created });
    await call(same, 'google_docs', { action: 'append', document_id: NEW_DOC_ID, content: 'x' });
    expect(here.origin()).toEqual([]);
    const ask = ownerAt('deny');
    const other = taintedAgentOf({ promptUser: ask.fn, ownerKnown: owner() });
    const result = await call(other, 'google_docs', { action: 'append', document_id: NEW_DOC_ID, content: 'x' });
    expect(ask.origin()).toHaveLength(1);
    expect(result.is_error).toBe(true);
  });

  it('an ID a Sheets list returned is asked about', async () => {
    const ask = ownerAt('deny');
    const latch = ConversationLatch.detached();
    const agent = agentOf({ promptUser: ask.fn, ownerKnown: owner('show me my spreadsheets'), conversationLatch: latch });
    await call(agent, 'google_sheets', { action: 'list' });
    // The list took in content from outside: the next call is checked.
    expect(latch.isSet()).toBe(true);
    sent.length = 0;
    const result = await call(agent, 'google_sheets', { action: 'write', spreadsheet_id: LISTED_ID, range: 'A1', values: [['x']] });
    expect(ask.origin()).toHaveLength(1);
    expect(ask.origin()[0]!.question).toContain(`"${LISTED_ID}"`);
    expect(sent).toEqual([]);
    expect(result.is_error).toBe(true);
  });
});

describe('what declares no document', () => {
  it('create, read and list declare none; every write action declares its ID as a document target', () => {
    const [docs, sheets] = tools() as [ToolEntry, ToolEntry];
    for (const action of ['create', 'read']) expect(docs.writeTargetsWhenLatched?.({ action, document_id: FOREIGN_ID })).toBeNull();
    for (const action of ['create', 'read', 'list']) expect(sheets.writeTargetsWhenLatched?.({ action, spreadsheet_id: FOREIGN_ID })).toBeNull();
    for (const action of ['append', 'replace']) expect(docs.writeTargetsWhenLatched?.({ action, document_id: FOREIGN_ID })).toEqual([{ kind: 'document', value: FOREIGN_ID }]);
    for (const action of ['write', 'append', 'format']) expect(sheets.writeTargetsWhenLatched?.({ action, spreadsheet_id: FOREIGN_ID })).toEqual([{ kind: 'document', value: FOREIGN_ID }]);
    // A write, not a send and not a read: neither of the other two fields.
    for (const t of [docs, sheets]) {
      expect(t.sendTargets).toBeUndefined();
      expect(t.sendTargetsWhenLatched).toBeUndefined();
    }
  });
});

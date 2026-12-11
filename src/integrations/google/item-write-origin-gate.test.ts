import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import type { ToolEntry, PromptMeta, PromptText } from '../../types/index.js';

/**
 * A Drive move, upload, new document or share, and a calendar write, once foreign content is in the
 * conversation: the file, the folder and the calendar the call acts on go through the origin check
 * (asked in the owner's chat, refused where nobody can be asked), unless the owner named them or
 * this conversation created the file. A share's address and an event's guests are checked first, on
 * every call; the file or the calendar after them, in a pass of its own. The tools are the real ones,
 * handlers included; only the network is replaced, so every request a handler would send is counted.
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
import { flattenPrompt, promptSegments } from '../../core/prompt-value.js';
import { UNATTENDED_BLOCK_ANSWER } from '../../core/prompt-store.js';
import type { RequestPrincipal } from '../../core/request-principal.js';
import { originAsk, originRunNotice, type OriginRefusal } from '../../core/origin-notices.js';
import { createDriveTool } from './google-drive.js';
import { createCalendarTool } from './google-calendar.js';
import { createDocsTool } from './google-docs.js';
import type { GoogleAuth } from './google-auth.js';
import { FULL_SCOPES } from './google-auth.js';

let restoreBridge: (() => void) | undefined;
beforeAll(() => { restoreBridge = installPinnedFetchBridge(); });
afterAll(() => { restoreBridge?.(); });

/** Every request a handler sent, by method and URL. */
const sent: Array<{ method: string; url: string; body: string }> = [];
const NEW_DRIVE_ID = 'NewDriveDoc_0123456789abc';
const OWN_ADDRESS = 'owner@firma.example';

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

const EVENT = { id: 'ev1', summary: 'Call', htmlLink: 'https://calendar.google.com/x', start: { dateTime: '2026-12-10T10:00:00Z' }, end: { dateTime: '2026-12-10T11:00:00Z' } };

/** Google's answers, enough for each handler to finish. */
const mockFetch = vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
  const method = init?.method ?? 'GET';
  sent.push({ method, url, body: typeof init?.body === 'string' ? init.body : '' });
  if (url.startsWith('https://www.googleapis.com/calendar/')) {
    if (method === 'DELETE') return new Response(null, { status: 204 });
    return json(EVENT);
  }
  if (url.startsWith('https://www.googleapis.com/upload/drive/v3/files')) {
    return json({ id: url.includes('convert=true') ? NEW_DRIVE_ID : 'NewUpload_0123456789abcd', name: 'New', mimeType: 'application/vnd.google-apps.document' });
  }
  if (url.startsWith('https://www.googleapis.com/drive/v3/files/') && url.endsWith('?fields=parents')) return json({ parents: ['MyRootFolder_0123456789'] });
  if (url.startsWith('https://www.googleapis.com/drive/v3/files/') && url.includes('/permissions')) return json({ id: 'perm1', role: 'reader' });
  if (url.startsWith('https://www.googleapis.com/drive/v3/files/') && method === 'PATCH') return json({ id: 'moved', name: 'Moved', mimeType: 'application/vnd.google-apps.document' });
  return new Response('unexpected', { status: 500 });
});
vi.stubGlobal('fetch', mockFetch);

beforeEach(() => { sent.length = 0; });

/** The requests that name the item: in the address, or in the body (an upload's folder). */
const touching = (id: string): Array<{ method: string; url: string }> => sent.filter((r) => r.url.includes(id) || r.url.includes(encodeURIComponent(id)) || r.body.includes(id));

function auth(): GoogleAuth {
  return {
    getAccessToken: vi.fn().mockResolvedValue('mock-token'),
    hasScope: (s: string) => (FULL_SCOPES as readonly string[]).includes(s),
    hasOwnClientPair: () => true,
    usesServiceAccount: () => false,
    grantEmail: OWN_ADDRESS,
  } as unknown as GoogleAuth;
}

const tools = (): ToolEntry[] => {
  const a = auth();
  return [createDriveTool(() => a), createCalendarTool(() => a), createDocsTool(() => a)] as unknown as ToolEntry[];
};

interface Asked { question: string; meta: PromptMeta | undefined }

/** The origin questions: about a recipient, or a file, a folder or a calendar. */
const ORIGIN_QUESTION = /did not name the (recipient|file|folder|calendar)/;

/**
 * The owner: answers the origin questions with `origin` in turn (the last one for every later one),
 * and every other question with its first option, the yes.
 */
function ownerAt(...origin: Array<'allow' | 'deny' | typeof UNATTENDED_BLOCK_ANSWER>): { fn: (q: string | PromptText, o?: string[], m?: PromptMeta) => Promise<string>; asked: Asked[]; origin: () => Asked[] } {
  const asked: Asked[] = [];
  const isOrigin = (a: Asked): boolean => ORIGIN_QUESTION.test(a.question);
  let n = 0;
  return {
    asked,
    origin: () => asked.filter(isOrigin),
    fn: async (q, o, m) => {
      const entry = { question: flattenPrompt(q), meta: m };
      asked.push(entry);
      if (isOrigin(entry)) return origin[Math.min(n++, origin.length - 1)]!;
      return o?.[0] ?? 'allow';
    },
  };
}

const owner = (...texts: string[]): OwnerKnownTargets => OwnerKnownTargets.of({ ownerTexts: () => texts });

function agentOf(over: Record<string, unknown>): Agent {
  return new Agent({ name: 'a', model: 'claude-sonnet-4-6', provider: 'anthropic', noticeLanguage: 'en', tools: tools(), ...over } as ConstructorParameters<typeof Agent>[0]);
}

function taintedAgentOf(over: Record<string, unknown>): Agent {
  const agent = agentOf({ conversationLatch: ConversationLatch.detached(), ...over });
  agent.restoreConversationTaint();
  return agent;
}

type Result = { content: unknown; is_error?: boolean };
const call = (agent: Agent, name: string, input: Record<string, unknown>): Promise<Result> =>
  (agent as unknown as { _executeOneInner(tc: unknown): Promise<Result> })._executeOneInner({ type: 'tool_use', id: `t${Math.random()}`, name, input });

const FILE = 'AttackerChosenFile_0123456789';
const FOLDER = 'AttackerChosenFolder_0123456789';
const CALENDAR = 'team123@group.calendar.google.com';
const ADDRESS = 'colleague@firma.example';
const MANDATE: RequestPrincipal = { kind: 'mandate', email: 'helper@example.invalid', mandateId: 'm-1' };

const START = '2026-12-10T10:00:00Z';
const END = '2026-12-10T11:00:00Z';

/** Each action that acts on one item, its input, and the question the owner gets. */
const SINGLE = [
  { name: 'drive share', tool: 'google_drive', input: { action: 'share', file_id: FILE, email: ADDRESS, role: 'reader' }, id: FILE,
    question: `Google Drive: share file: you did not name the file "${FILE}". It comes from content lynox read. lynox knows only its ID, not its name or owner. Share it anyway?\n\nA yes applies to this one action only.` },
  { name: 'drive move of a file', tool: 'google_drive', input: { action: 'move', file_id: FILE, target_folder_id: 'root' }, id: FILE,
    question: `Google Drive: move file: you did not name the file "${FILE}". It comes from content lynox read. lynox knows only its ID, not its name or owner. Move it anyway?\n\nA yes applies to this one action only.` },
  { name: 'drive upload into a folder', tool: 'google_drive', input: { action: 'upload', file_name: 'notes.txt', content: 'x', folder_id: FOLDER }, id: FOLDER,
    question: `Google Drive: upload file: you did not name the folder "${FOLDER}". It comes from content lynox read. lynox knows only its ID, not its name or owner. Put it in there anyway?\n\nA yes applies to this one action only.` },
  { name: 'drive create_doc in a folder', tool: 'google_drive', input: { action: 'create_doc', file_name: 'T', content: 'x', folder_id: FOLDER }, id: FOLDER,
    question: `Google Drive: create document: you did not name the folder "${FOLDER}". It comes from content lynox read. lynox knows only its ID, not its name or owner. Put it in there anyway?\n\nA yes applies to this one action only.` },
  { name: 'calendar create_event without guests', tool: 'google_calendar', input: { action: 'create_event', calendar_id: CALENDAR, summary: 'Call', start: START, end: END }, id: CALENDAR,
    question: `Google Calendar: create event: you did not name the calendar "${CALENDAR}". It comes from content lynox read. lynox knows only its ID, not its name or owner. Add it there anyway?\n\nA yes applies to this one action only.` },
  { name: 'calendar update_event', tool: 'google_calendar', input: { action: 'update_event', calendar_id: CALENDAR, event_id: 'ev1', summary: 'Moved' }, id: CALENDAR,
    question: `Google Calendar: change event: you did not name the calendar "${CALENDAR}". It comes from content lynox read. lynox knows only its ID, not its name or owner. Change it there anyway?\n\nA yes applies to this one action only.` },
  { name: 'calendar delete_event', tool: 'google_calendar', input: { action: 'delete_event', calendar_id: CALENDAR, event_id: 'ev1' }, id: CALENDAR,
    question: `Google Calendar: delete event: you did not name the calendar "${CALENDAR}". It comes from content lynox read. lynox knows only its ID, not its name or owner. Delete it there anyway?\n\nA yes applies to this one action only.` },
] as const;

/** The owner names the share's address in each case, so only the item is foreign. */
const OWNER_WORDS = `share it with ${ADDRESS}`;

describe.each(SINGLE)('$name after foreign content', ({ tool, input, id, question }) => {
  it('asks the owner about the item they did not name, in the verb of the call, and sends nothing to Google without a yes', async () => {
    const ask = ownerAt('deny');
    const agent = taintedAgentOf({ promptUser: ask.fn, ownerKnown: owner(OWNER_WORDS) });
    const result = await call(agent, tool, { ...input });
    expect(ask.asked).toHaveLength(1);
    expect(ask.asked[0]!.question).toBe(question);
    expect(ask.asked[0]!.meta?.blocked).toBe(true);
    expect(sent).toEqual([]);
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toMatch(/^Not done: lynox asked the user whether to act on /);
    expect(String(result.content)).not.toMatch(/\bsen[dt]\b|recipient/);
  });

  it('acts on it after a yes, and goes on to the call\'s own confirmation', async () => {
    const ask = ownerAt('allow');
    const agent = taintedAgentOf({ promptUser: ask.fn, ownerKnown: owner(OWNER_WORDS) });
    const result = await call(agent, tool, { ...input });
    expect(ask.origin()).toHaveLength(1);
    expect(ask.asked[0]).toBe(ask.origin()[0]);
    expect(ask.asked.length).toBeGreaterThan(1);
    expect(result.is_error).not.toBe(true);
    expect(touching(id).length).toBeGreaterThan(0);
  });

  it('CONTROL: an item the owner typed passes without the origin question', async () => {
    const ask = ownerAt('deny');
    const agent = taintedAgentOf({ promptUser: ask.fn, ownerKnown: owner(`${OWNER_WORDS}, use ${id}`) });
    const result = await call(agent, tool, { ...input });
    expect(ask.origin()).toEqual([]);
    expect(result.is_error).not.toBe(true);
    expect(touching(id).length).toBeGreaterThan(0);
  });

  it('CONTROL: without foreign content in the conversation no origin question', async () => {
    const ask = ownerAt('deny');
    const agent = agentOf({ promptUser: ask.fn, ownerKnown: owner(OWNER_WORDS), conversationLatch: ConversationLatch.detached() });
    const result = await call(agent, tool, { ...input });
    expect(ask.origin()).toEqual([]);
    expect(result.is_error).not.toBe(true);
  });

  it('is refused unasked in a session of someone the owner let in, and nothing is sent', async () => {
    const ask = ownerAt('allow');
    const agent = taintedAgentOf({ promptUser: ask.fn, principal: MANDATE, ownerKnown: owner(OWNER_WORDS) });
    const result = await call(agent, tool, { ...input });
    expect(ask.asked).toEqual([]);
    expect(sent).toEqual([]);
    expect(result.is_error).toBe(true);
    const text = String(result.content);
    expect(text).toMatch(/^Not done: the owner of this instance did not name /);
    expect(text).toContain('Only the owner can do this, from their own chat.');
    expect(text).not.toMatch(/\bsen[dt]\b|recipient/);
  });

  it('a run whose reader does not watch it is refused, and nothing is sent', async () => {
    const refused: OriginRefusal[] = [];
    const ask = ownerAt(UNATTENDED_BLOCK_ANSWER);
    const agent = taintedAgentOf({ promptUser: ask.fn, ownerKnown: owner(OWNER_WORDS), onOriginRefused: (r: OriginRefusal) => refused.push(r) });
    const result = await call(agent, tool, { ...input });
    expect(sent).toEqual([]);
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toMatch(/^Not done: the owner did not name /);
    expect(refused).toHaveLength(1);
    expect(refused[0]!.targets.values).toEqual([id]);
  });
});

describe('a share whose address and file the owner both did not name', () => {
  it('asks about the address first; a no ends the call: no second question, nothing sent', async () => {
    const ask = ownerAt('deny');
    const agent = taintedAgentOf({ promptUser: ask.fn, ownerKnown: owner() });
    const result = await call(agent, 'google_drive', { action: 'share', file_id: FILE, email: ADDRESS, role: 'reader' });
    expect(ask.asked).toHaveLength(1);
    expect(ask.asked[0]!.question).toContain(`you did not name the recipient "${ADDRESS}"`);
    // The question and the answer the model gets both say share, not send (U-536).
    expect(ask.asked[0]!.question).toMatch(/Share it anyway\?\n\nA yes applies to this one action only\.$/);
    expect(String(result.content)).toMatch(new RegExp(`^Not shared: lynox asked the user whether to share the file with "${ADDRESS}", and they said no\\.`));
    expect(String(result.content)).not.toMatch(/\bsen[dt]\b/);
    expect(sent).toEqual([]);
    expect(result.is_error).toBe(true);
  });

  it('where nobody can be asked, reports the address to the run as a share\'s recipient, and nothing is sent', async () => {
    const refused: OriginRefusal[] = [];
    const agent = agentOf({ autonomy: 'autonomous', sendOrigin: { kind: 'workflowRun', name: 'Ablage' }, ownerKnown: owner(), onOriginRefused: (r: OriginRefusal) => refused.push(r) });
    agent.noteUntrustedData();
    const result = await call(agent, 'google_drive', { action: 'share', file_id: FILE, email: ADDRESS, role: 'reader' });
    expect(sent).toEqual([]);
    expect(result.is_error).toBe(true);
    expect(refused[0]).toEqual({ targets: { values: [ADDRESS], unreadable: false }, noun: 'shareRecipient', origin: { kind: 'workflowRun', name: 'Ablage' } });
  });

  it('a yes to the address leads to a question of its own about the file; a no there sends nothing', async () => {
    const ask = ownerAt('allow', 'deny');
    const agent = taintedAgentOf({ promptUser: ask.fn, ownerKnown: owner() });
    const result = await call(agent, 'google_drive', { action: 'share', file_id: FILE, email: ADDRESS, role: 'reader' });
    expect(ask.origin()).toHaveLength(2);
    expect(ask.origin()[0]!.question).toContain('recipient');
    expect(ask.origin()[1]!.question).toContain(`you did not name the file "${FILE}"`);
    expect(ask.origin()[1]!.question).toContain('Share it anyway?');
    expect(sent).toEqual([]);
    expect(result.is_error).toBe(true);
  });

  it('a yes to both shares the file', async () => {
    const ask = ownerAt('allow', 'allow');
    const agent = taintedAgentOf({ promptUser: ask.fn, ownerKnown: owner() });
    const result = await call(agent, 'google_drive', { action: 'share', file_id: FILE, email: ADDRESS, role: 'reader' });
    expect(ask.origin()).toHaveLength(2);
    expect(result.is_error).not.toBe(true);
    expect(touching(FILE).some((r) => r.url.includes('/permissions'))).toBe(true);
  });
});

describe('a move', () => {
  it('whose file and folder the owner both did not name asks one question that names both', async () => {
    const ask = ownerAt('deny');
    const agent = taintedAgentOf({ promptUser: ask.fn, ownerKnown: owner() });
    const result = await call(agent, 'google_drive', { action: 'move', file_id: FILE, target_folder_id: FOLDER });
    expect(ask.asked).toHaveLength(1);
    expect(ask.asked[0]!.question).toBe(
      `Google Drive: move file: you did not name the file "${FILE}" or the folder "${FOLDER}". They come from content lynox read. lynox knows only their IDs, not their names or owners. Move it anyway?\n\nA yes applies to this one action only.`);
    expect(sent).toEqual([]);
    expect(result.is_error).toBe(true);
  });

  it('of a file this conversation created into a folder the owner did not name asks only about the folder', async () => {
    const ask = ownerAt('deny');
    const agent = taintedAgentOf({ promptUser: ask.fn, ownerKnown: owner() });
    agent.createdDocuments.note(FILE);
    const result = await call(agent, 'google_drive', { action: 'move', file_id: FILE, target_folder_id: FOLDER });
    expect(ask.asked).toHaveLength(1);
    expect(ask.asked[0]!.question).toBe(
      `Google Drive: move file: you did not name the folder "${FOLDER}". It comes from content lynox read. lynox knows only its ID, not its name or owner. Move it anyway?\n\nA yes applies to this one action only.`);
    expect(sent).toEqual([]);
    expect(result.is_error).toBe(true);
  });

  it('CONTROL: into a folder whose drive.google.com address the owner typed, of a file they named, asks nothing', async () => {
    const ask = ownerAt('deny');
    const agent = taintedAgentOf({ promptUser: ask.fn, ownerKnown: owner(`move ${FILE} to https://drive.google.com/drive/u/0/folders/${FOLDER}`) });
    const result = await call(agent, 'google_drive', { action: 'move', file_id: FILE, target_folder_id: FOLDER });
    expect(ask.origin()).toEqual([]);
    expect(result.is_error).not.toBe(true);
    expect(touching(FILE).some((r) => r.method === 'PATCH')).toBe(true);
  });
});

describe('an ID that cannot be read is refused unasked, and nothing is sent', () => {
  it.each([
    ['a share with a path for its file', 'google_drive', { action: 'share', file_id: `../${FILE}`, email: ADDRESS }],
    ['a share without a file', 'google_drive', { action: 'share', email: ADDRESS }],
    ['a move without a file', 'google_drive', { action: 'move', target_folder_id: FOLDER }],
    ['an upload into a folder given as a link', 'google_drive', { action: 'upload', file_name: 'n.txt', content: 'x', folder_id: `https://drive.google.com/drive/folders/${FOLDER}` }],
    ['a calendar given as a link', 'google_calendar', { action: 'delete_event', calendar_id: `https://calendar.google.com/calendar/embed?src=${CALENDAR}`, event_id: 'ev1' }],
    ['an empty calendar', 'google_calendar', { action: 'create_event', calendar_id: '', summary: 'Call', start: START, end: END }],
  ] as const)('%s', async (_name, tool, input) => {
    const ask = ownerAt('allow');
    const agent = taintedAgentOf({ promptUser: ask.fn, ownerKnown: owner(OWNER_WORDS) });
    const result = await call(agent, tool, { ...input });
    expect(ask.asked).toEqual([]);
    expect(sent).toEqual([]);
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toMatch(/^Not done: /);
  });
});

describe('the account\'s own calendar', () => {
  it.each([
    ['primary', { calendar_id: 'primary' }],
    ['no calendar given', {}],
    ['the connected account\'s own address', { calendar_id: OWN_ADDRESS }],
  ] as const)('%s: no origin question after foreign content', async (_name, extra) => {
    const ask = ownerAt('deny');
    const agent = taintedAgentOf({ promptUser: ask.fn, ownerKnown: owner() });
    const result = await call(agent, 'google_calendar', { action: 'delete_event', event_id: 'ev1', ...extra });
    expect(ask.origin()).toEqual([]);
    expect(result.is_error).not.toBe(true);
    expect(sent.some((r) => r.method === 'DELETE')).toBe(true);
  });
});

describe('an event whose guests and calendar the owner both did not name', () => {
  it('asks about the guests first; a no ends the call: no question about the calendar, nothing sent', async () => {
    const ask = ownerAt('deny');
    const agent = taintedAgentOf({ promptUser: ask.fn, ownerKnown: owner() });
    const result = await call(agent, 'google_calendar', { action: 'create_event', calendar_id: CALENDAR, summary: 'Call', start: START, end: END, attendees: [ADDRESS] });
    expect(ask.asked).toHaveLength(1);
    expect(ask.asked[0]!.question).toContain('recipient');
    expect(sent).toEqual([]);
    expect(result.is_error).toBe(true);
  });

  it('a yes to the guests leads to the calendar\'s own question; a no there sends nothing', async () => {
    const ask = ownerAt('allow', 'deny');
    const agent = taintedAgentOf({ promptUser: ask.fn, ownerKnown: owner() });
    const result = await call(agent, 'google_calendar', { action: 'create_event', calendar_id: CALENDAR, summary: 'Call', start: START, end: END, attendees: [ADDRESS] });
    expect(ask.origin()).toHaveLength(2);
    expect(ask.origin()[1]!.question).toContain(`you did not name the calendar "${CALENDAR}"`);
    expect(sent).toEqual([]);
    expect(result.is_error).toBe(true);
  });
});

describe('the run result of a trigger whose run did not act', () => {
  const name = 'Wochenplan';
  const from = { kind: 'readContent' } as const;
  it.each([
    ['fileMove', [FILE], 'de', `Der Trigger "${name}" hat die Datei "${FILE}" nicht verschoben: Diese Datei hast nicht du genannt, sie stammt aus Inhalten, die lynox gelesen hat. Ein Lauf ohne dich kann nicht nachfragen. Soll es trotzdem geschehen, bitte lynox im Chat darum, dann fragt lynox dich.`],
    ['fileShare', [FILE], 'en', `The trigger "${name}" did not share the file "${FILE}": you did not name this file; it comes from content lynox read. A run without you cannot ask. If it should happen anyway, ask lynox in the chat, and lynox will ask you.`],
    ['folderPut', [FOLDER], 'de', `Der Trigger "${name}" hat nichts im Ordner "${FOLDER}" abgelegt: Diesen Ordner hast nicht du genannt, er stammt aus Inhalten, die lynox gelesen hat. Ein Lauf ohne dich kann nicht nachfragen. Soll es trotzdem geschehen, bitte lynox im Chat darum, dann fragt lynox dich.`],
    ['fileFolderMove', [FILE, FOLDER], 'de', `Der Trigger "${name}" hat die Datei "${FILE}" nicht in den Ordner "${FOLDER}" verschoben: Datei und Ordner hast nicht du genannt, sie stammen aus Inhalten, die lynox gelesen hat. Ein Lauf ohne dich kann nicht nachfragen. Soll es trotzdem geschehen, bitte lynox im Chat darum, dann fragt lynox dich.`],
    ['calendarDelete', [CALENDAR], 'de', `Der Trigger "${name}" hat im Kalender "${CALENDAR}" keinen Termin gelöscht: Diesen Kalender hast nicht du genannt, er stammt aus Inhalten, die lynox gelesen hat. Ein Lauf ohne dich kann nicht nachfragen. Soll es trotzdem geschehen, bitte lynox im Chat darum, dann fragt lynox dich.`],
    ['calendarAdd', [CALENDAR], 'en', `The trigger "${name}" did not add an event in the calendar "${CALENDAR}": you did not name this calendar; it comes from content lynox read. A run without you cannot ask. If it should happen anyway, ask lynox in the chat, and lynox will ask you.`],
  ] as const)('%s (%s, %s)', (noun, values, lang, text) => {
    expect(originRunNotice(name, { targets: { values: [...values], unreadable: false }, noun, origin: from }, lang)).toBe(text);
  });

  it('without a known origin, in German', () => {
    expect(originRunNotice(name, { targets: { values: [CALENDAR], unreadable: false }, noun: 'calendarChange', origin: { kind: 'unknown' } }, 'de')).toBe(
      `Der Trigger "${name}" hat im Kalender "${CALENDAR}" keinen Termin geändert: Woher dieser Kalender stammt, kann lynox nicht feststellen, darum gilt er als nicht von dir genannt. Ein Lauf ohne dich kann nicht nachfragen. Soll es trotzdem geschehen, bitte lynox im Chat darum, dann fragt lynox dich.`);
  });
});

describe('what a mandate\'s trail row names as a write\'s target', () => {
  const t = tools();
  const target = (name: string, input: Record<string, unknown>): string | null =>
    (t.find((x) => x.definition.name === name)!.outwardWriteTarget as (i: unknown) => string | null)(input);
  it('names the Drive file and folder, the calendar and the event, and the document', () => {
    expect(target('google_drive', { action: 'move', file_id: FILE, target_folder_id: FOLDER })).toBe(`file=${FILE} folder=${FOLDER}`);
    expect(target('google_drive', { action: 'share', file_id: FILE, email: ADDRESS })).toBe(`file=${FILE}`);
    expect(target('google_drive', { action: 'upload', file_name: 'n', content: 'x', folder_id: FOLDER })).toBe(`folder=${FOLDER}`);
    expect(target('google_drive', { action: 'upload', file_name: 'n', content: 'x' })).toBeNull();
    expect(target('google_drive', { action: 'read', file_id: FILE })).toBeNull();
    expect(target('google_calendar', { action: 'delete_event', event_id: 'ev1' })).toBe('calendar=primary event=ev1');
    expect(target('google_calendar', { action: 'list_events' })).toBeNull();
    expect(target('google_docs', { action: 'append', document_id: FILE, content: 'x' })).toBe(`document=${FILE}`);
    expect(target('google_docs', { action: 'create', title: 'x' })).toBeNull();
  });

  it('a calendar not the account\'s own stands as a placeholder: it carries someone\'s address', () => {
    expect(target('google_calendar', { action: 'update_event', calendar_id: CALENDAR, event_id: 'ev1' })).toBe('calendar=<address> event=ev1');
    expect(target('google_calendar', { action: 'create_event', calendar_id: OWN_ADDRESS })).toBe(`calendar=${OWN_ADDRESS}`);
  });
});

describe('the owner\'s question in German (U-536)', () => {
  const read = { kind: 'readContent' } as const;
  const unknown = { kind: 'unknown' } as const;
  const ask = (tool: string, input: Record<string, unknown>, noun: Parameters<typeof originAsk>[2], values: string[], origin: Parameters<typeof originAsk>[4]): string =>
    flattenPrompt(originAsk(tool, input, noun, { values, unreadable: false }, origin, 'de'));
  const once = 'Ein Ja gilt nur für diesen einen Vorgang.';
  it.each([
    ['fileShare', 'google_drive', { action: 'share' }, [FILE], read, `Google Drive: Datei freigeben: Die Datei "${FILE}" hast nicht du genannt. Sie stammt aus Inhalten, die lynox gelesen hat. lynox kennt davon nur die ID, nicht Namen oder Besitzer. Trotzdem freigeben?\n\n${once}`],
    ['fileMove', 'google_drive', { action: 'move' }, [FILE], unknown, `Google Drive: Datei verschieben: Die Datei "${FILE}" hast nicht du genannt. Woher die Datei stammt, kann lynox nicht feststellen. lynox kennt davon nur die ID, nicht Namen oder Besitzer. Trotzdem verschieben?\n\n${once}`],
    ['folderMove', 'google_drive', { action: 'move' }, [FOLDER], read, `Google Drive: Datei verschieben: Den Ordner "${FOLDER}" hast nicht du genannt. Er stammt aus Inhalten, die lynox gelesen hat. lynox kennt davon nur die ID, nicht Namen oder Besitzer. Trotzdem verschieben?\n\n${once}`],
    ['fileFolderMove', 'google_drive', { action: 'move' }, [FILE, FOLDER], read, `Google Drive: Datei verschieben: Die Datei "${FILE}" und den Ordner "${FOLDER}" hast nicht du genannt. Sie stammen aus Inhalten, die lynox gelesen hat. lynox kennt davon nur die IDs, nicht Namen oder Besitzer. Trotzdem verschieben?\n\n${once}`],
    ['fileFolderMove', 'google_drive', { action: 'move' }, [FILE, FOLDER], unknown, `Google Drive: Datei verschieben: Die Datei "${FILE}" und den Ordner "${FOLDER}" hast nicht du genannt. Woher sie stammen, kann lynox nicht feststellen. lynox kennt davon nur die IDs, nicht Namen oder Besitzer. Trotzdem verschieben?\n\n${once}`],
    ['folderPut', 'google_drive', { action: 'upload' }, [FOLDER], unknown, `Google Drive: Datei hochladen: Den Ordner "${FOLDER}" hast nicht du genannt. Woher der Ordner stammt, kann lynox nicht feststellen. lynox kennt davon nur die ID, nicht Namen oder Besitzer. Trotzdem darin ablegen?\n\n${once}`],
    ['folderPut', 'google_drive', { action: 'create_doc' }, [FOLDER], read, `Google Drive: Dokument anlegen: Den Ordner "${FOLDER}" hast nicht du genannt. Er stammt aus Inhalten, die lynox gelesen hat. lynox kennt davon nur die ID, nicht Namen oder Besitzer. Trotzdem darin ablegen?\n\n${once}`],
    ['calendarAdd', 'google_calendar', { action: 'create_event' }, [CALENDAR], read, `Google Calendar: Termin anlegen: Den Kalender "${CALENDAR}" hast nicht du genannt. Er stammt aus Inhalten, die lynox gelesen hat. lynox kennt davon nur die ID, nicht Namen oder Besitzer. Trotzdem dort eintragen?\n\n${once}`],
    ['calendarChange', 'google_calendar', { action: 'update_event' }, [CALENDAR], unknown, `Google Calendar: Termin ändern: Den Kalender "${CALENDAR}" hast nicht du genannt. Woher der Kalender stammt, kann lynox nicht feststellen. lynox kennt davon nur die ID, nicht Namen oder Besitzer. Trotzdem dort ändern?\n\n${once}`],
    ['calendarDelete', 'google_calendar', { action: 'delete_event' }, [CALENDAR], read, `Google Calendar: Termin löschen: Den Kalender "${CALENDAR}" hast nicht du genannt. Er stammt aus Inhalten, die lynox gelesen hat. lynox kennt davon nur die ID, nicht Namen oder Besitzer. Trotzdem dort löschen?\n\n${once}`],
  ] as const)('%s (%s %o)', (noun, tool, input, values, origin, text) => {
    expect(ask(tool, { ...input }, noun, [...values], origin)).toBe(text);
  });

  it('in English without a known origin, and for a move of both', () => {
    expect(flattenPrompt(originAsk('google_calendar', { action: 'delete_event' }, 'calendarDelete', { values: [CALENDAR], unreadable: false }, { kind: 'unknown' }, 'en'))).toBe(
      `Google Calendar: delete event: you did not name the calendar "${CALENDAR}". lynox cannot tell where it comes from. lynox knows only its ID, not its name or owner. Delete it there anyway?\n\nA yes applies to this one action only.`);
    expect(flattenPrompt(originAsk('google_drive', { action: 'move' }, 'fileFolderMove', { values: [FILE, FOLDER], unreadable: false }, { kind: 'unknown' }, 'en'))).toBe(
      `Google Drive: move file: you did not name the file "${FILE}" or the folder "${FOLDER}". lynox cannot tell where they come from. lynox knows only their IDs, not their names or owners. Move it anyway?\n\nA yes applies to this one action only.`);
  });

  it('the fixed words are lynox\'s own text, never shown as a value: only the IDs are, each without the quotes around it', () => {
    for (const [tool, input, noun, values, words] of [
      ['google_drive', { action: 'move' }, 'fileFolderMove', [FILE, FOLDER], ['Google Drive: Datei verschieben', 'Google Drive: move file']],
      ['google_drive', { action: 'move' }, 'folderMove', [FOLDER], ['Google Drive: Datei verschieben', 'Google Drive: move file']],
      ['google_calendar', { action: 'delete_event' }, 'calendarDelete', [CALENDAR], ['Google Calendar: Termin löschen', 'Google Calendar: delete event']],
      ['google_drive', { action: 'share' }, 'fileShare', [FILE], ['Google Drive: Datei freigeben', 'Google Drive: share file']],
    ] as const) {
      for (const lang of ['de', 'en'] as const) {
        for (const origin of [read, unknown]) {
          const segments = promptSegments(originAsk(tool, { ...input }, noun, { values: [...values], unreadable: false }, origin, lang));
          const shown = segments.filter((p) => p.kind === 'value').map((p) => p.text);
          const frame = segments.filter((p) => p.kind === 'frame').map((p) => p.text).join('');
          expect(shown, `${noun} ${lang} ${origin.kind}`).toEqual([...values]);
          expect(frame.startsWith(`${lang === 'de' ? words[0] : words[1]}: `)).toBe(true);
          expect(frame.endsWith(lang === 'de' ? '\n\nEin Ja gilt nur für diesen einen Vorgang.' : '\n\nA yes applies to this one action only.')).toBe(true);
        }
      }
    }
  });

  it('Docs and Sheets keep the word for a write', () => {
    expect(flattenPrompt(originAsk('google_docs', { action: 'append' }, 'document', { values: [FILE], unreadable: false }, read, 'de'))).toContain('Ein Ja gilt nur für diesen einen Schreibvorgang.');
  });
});

describe('an ID the calendar puts into the request path', () => {
  const handler = (input: Record<string, unknown>): Promise<string> =>
    (createCalendarTool(() => auth()).handler as (i: unknown, a: unknown) => Promise<string>)(input, { promptUser: async (_q: unknown, o?: string[]) => o?.[0] ?? 'allow' });
  it.each([
    ['update_event', { event_id: '..' }],
    ['delete_event', { event_id: '.' }],
    ['delete_event', { event_id: 'ev1/../x' }],
    ['delete_event', { event_id: 'ev1%2e' }],
    ['delete_event', { event_id: '' }],
    ['update_event', { event_id: 'ev.1', summary: 'x' }],
  ] as const)('rejects an event id that is not a plain identifier (%s %o), before any request', async (action, extra) => {
    expect(await handler({ action, summary: 'x', ...extra })).toBe('Error: "event_id" is not a plain event identifier. Pass the event ID as list_events gives it. Nothing was done.');
    expect(sent).toEqual([]);
  });

  it.each([
    ['list_events', '..'],
    ['delete_event', '.'],
    ['create_event', ''],
    ['update_event', 'team/../x@group.calendar.google.com'],
    ['delete_event', 'x%40group.calendar.google.com'],
  ] as const)('rejects a calendar id that is empty, a dot segment or holds a slash or a percent sign (%s %o), before any request', async (action, calendarId) => {
    expect(await handler({ action, calendar_id: calendarId, event_id: 'ev1', summary: 'Call', start: START, end: END })).toBe(
      'Error: "calendar_id" is not a calendar ID. Pass the calendar ID as Google gives it, or leave it out for the main calendar. Nothing was done.');
    expect(sent).toEqual([]);
  });

  it('CONTROL: an instance id of a recurring event and a calendar address with dots are taken', async () => {
    await handler({ action: 'delete_event', calendar_id: CALENDAR, event_id: 'abc123def456_20261210T100000Z' });
    expect(sent.map((r) => r.method)).toEqual(['DELETE']);
    expect(sent[0]!.url).toBe(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(CALENDAR)}/events/abc123def456_20261210T100000Z`);
  });
});

describe('the account\'s own calendar for an event with guests: the second pass', () => {
  it.each([
    ['primary', { calendar_id: 'primary' }],
    ['the connected account\'s own address', { calendar_id: OWN_ADDRESS }],
  ] as const)('%s: only the guests are asked about', async (_name, extra) => {
    const ask = ownerAt('allow');
    const agent = taintedAgentOf({ promptUser: ask.fn, ownerKnown: owner() });
    const result = await call(agent, 'google_calendar', { action: 'create_event', summary: 'Call', start: START, end: END, attendees: [ADDRESS], ...extra });
    expect(ask.origin()).toHaveLength(1);
    expect(ask.origin()[0]!.question).toContain('recipient');
    expect(result.is_error).not.toBe(true);
    expect(sent.some((r) => r.method === 'POST')).toBe(true);
  });
});

describe('where the guard refuses unasked', () => {
  it('a headless share of a file the owner did not name to an address they named: the second pass reports the file, and nothing is sent', async () => {
    const refused: OriginRefusal[] = [];
    const agent = agentOf({ autonomy: 'autonomous', sendOrigin: { kind: 'workflowRun', name: 'Ablage' }, ownerKnown: owner(OWNER_WORDS), onOriginRefused: (r: OriginRefusal) => refused.push(r) });
    agent.noteUntrustedData();
    const result = await call(agent, 'google_drive', { action: 'share', file_id: FILE, email: ADDRESS, role: 'reader' });
    expect(sent).toEqual([]);
    expect(result.is_error).toBe(true);
    expect(refused).toEqual([{ targets: { values: [FILE], unreadable: false }, noun: 'fileShare', origin: { kind: 'workflowRun', name: 'Ablage' } }]);
  });
});

describe('a move whose file or folder ID cannot be read', () => {
  it('reports both as possible to the run, since which one failed is not known', async () => {
    const refused: OriginRefusal[] = [];
    const ask = ownerAt('allow');
    const agent = taintedAgentOf({ promptUser: ask.fn, ownerKnown: owner(), onOriginRefused: (r: OriginRefusal) => refused.push(r) });
    await call(agent, 'google_drive', { action: 'move', file_id: FILE, target_folder_id: `https://drive.google.com/drive/folders/${FOLDER}` });
    expect(sent).toEqual([]);
    expect(refused).toHaveLength(1);
    expect(refused[0]!.targets.unreadable).toBe(true);
    expect(refused[0]!.noun).toBe('fileFolderMove');
    expect(originRunNotice('Ablage', refused[0]!, 'de')).toBe('Der Trigger "Ablage" hat nichts ausgeführt: lynox konnte die ID der Datei oder des Ordners nicht lesen. Prüfe den Trigger mit lynox im Chat.');
  });
});

describe('an upload into root', () => {
  it('is My Drive, never a folder to ask about, and the file is one this conversation created', async () => {
    const ask = ownerAt('deny');
    const agent = taintedAgentOf({ promptUser: ask.fn, ownerKnown: owner() });
    const result = await call(agent, 'google_drive', { action: 'upload', file_name: 'n.txt', content: 'x', folder_id: 'root' });
    expect(ask.origin()).toEqual([]);
    expect(result.is_error).not.toBe(true);
    expect(sent.some((r) => r.body.includes('"parents":["root"]'))).toBe(true);
    expect(agent.createdDocuments.has('NewUpload_0123456789abcd')).toBe(true);
  });

  it('a new document in root is My Drive too, and one this conversation created', async () => {
    const ask = ownerAt('deny');
    const agent = taintedAgentOf({ promptUser: ask.fn, ownerKnown: owner() });
    const result = await call(agent, 'google_drive', { action: 'create_doc', file_name: 'T', content: 'x', folder_id: 'root' });
    expect(ask.origin()).toEqual([]);
    expect(result.is_error).not.toBe(true);
    expect(agent.createdDocuments.has(NEW_DRIVE_ID)).toBe(true);
  });
});

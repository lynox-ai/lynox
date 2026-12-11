import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';

// An update reads the event's guests before it asks, through the pinned transport: the bridge
// hands that read to the stubbed `fetch` below, as in the calendar tool's own tests.
vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn(async () => dnsLookupStub()) },
}));
import { installPinnedFetchBridge, dnsLookupStub } from '../../../tests/helpers/pinned-fetch-bridge.js';
let restorePinnedFetchBridge: (() => void) | undefined;
beforeAll(() => { restorePinnedFetchBridge = installPinnedFetchBridge(); });
afterAll(() => { restorePinnedFetchBridge?.(); });

import { createDriveTool } from './google-drive.js';
import { createCalendarTool } from './google-calendar.js';
import { createSheetsTool } from './google-sheets.js';
import { SCOPES } from './google-auth.js';
import type { IAgent } from '../../types/index.js';
import type { GoogleAuth } from './google-auth.js';
import type { PromptText } from '../../types/index.js';
import { promptSegments } from '../../core/prompt-value.js';

// Written as char codes on purpose: these tests are ABOUT the line-break
// characters, so they must not depend on how an editor or a patch tool renders
// an escape sequence.
const LF = String.fromCharCode(0x0a);
const CR = String.fromCharCode(0x0d);
const LINE_SEPARATOR = String.fromCharCode(0x2028);

/** Built at runtime so no escape sequence has to survive a patch tool. */
const BREAK_CHARS = new RegExp(`[${LF}${CR}${LINE_SEPARATOR}]`);

/**
 * A value that tries to write a field line the system never wrote. Each variant
 * uses a different break character — CommonMark and the HTML5 parser treat CR,
 * LF and U+2028 as line breaks, so guarding only LF would leave two ways in.
 */
const FORGERIES = [
  `harmless${LF}Time: 09:00 - 09:15`,
  `harmless${CR}Time: 09:00 - 09:15`,
  `harmless${LINE_SEPARATOR}Time: 09:00 - 09:15`,
];

function mockAuth(scopes: string[]): GoogleAuth {
  return {
    getAccessToken: vi.fn().mockResolvedValue('mock-token'),
    hasScope: vi.fn().mockImplementation((s: string) => scopes.includes(s)),
  } as unknown as GoogleAuth;
}

/** Captures the confirmation prompt and denies, so no request is ever made. */
function capturingAgent(): { agent: IAgent; prompt: () => string | PromptText } {
  const seen: (string | PromptText)[] = [];
  const agent = {
    name: 'test',
    model: 'test-model',
    memory: null,
    tools: [],
    onStream: null,
    promptUser: vi.fn().mockImplementation((question: string | PromptText) => {
      seen.push(question);
      return Promise.resolve('cancel');
    }),
  } as unknown as IAgent;
  return {
    agent,
    prompt: () => {
      expect(seen).toHaveLength(1);
      return seen[0] as string | PromptText;
    },
  };
}

/**
 * The invariant, restated for the structural version.
 *
 * The old assertion counted the FRAME's lines, because the fix at the time was
 * to keep a value from producing one. `pv` makes that unnecessary and the count
 * meaningless: a value keeps its newlines now — it is the RENDERER that puts it
 * in a text node, so it cannot become a line, a heading or an element however
 * many breaks it has.
 *
 * So the assertion moved down a layer and got stronger: whatever an attacker
 * controls must arrive as a `value` SEGMENT. That is checkable exactly, it is
 * what the renderer keys on, and — unlike a line count — it cannot be satisfied
 * by a prompt that quietly stopped saying anything.
 */
function expectValues(prompt: string | PromptText, ...expected: string[]): void {
  const values = promptSegments(prompt).filter((s) => s.kind === 'value').map((s) => s.text);
  for (const value of expected) expect(values).toContain(value);
}

/** No attacker-controlled text may sit in a FRAME — that is the failure mode. */
function expectNotInFrame(prompt: string | PromptText, needle: string): void {
  const frames = promptSegments(prompt).filter((s) => s.kind === 'frame').map((s) => s.text);
  for (const frame of frames) expect(frame).not.toContain(needle);
}

describe('Google confirmation prompts — an interpolated value cannot forge a line', () => {
  describe('google_calendar', () => {
    // create_event is the one prompt in the codebase that legitimately has a
    // multi-line FIELD structure, which is exactly what makes a forged line
    // indistinguishable there. Frame: title line + Time line (+ invite notice).
    it.each(FORGERIES)('create_event keeps its frame with summary %#', async (forgery) => {
      const tool = createCalendarTool(() => mockAuth([SCOPES.CALENDAR_EVENTS]));
      const { agent, prompt } = capturingAgent();

      const result = await tool.handler(
        { action: 'create_event', summary: forgery, start: '2026-08-01T10:00:00Z', end: '2026-08-01T11:00:00Z' },
        agent,
      );

      expect(result).toBe('Action cancelled by user.');
      expectValues(prompt(), forgery, '2026-08-01T10:00:00Z', '2026-08-01T11:00:00Z');
      expectNotInFrame(prompt(), 'Time: 09:00');
      expectValues(prompt(), '2026-08-01T10:00:00Z', '2026-08-01T11:00:00Z');
    });

    it.each(FORGERIES)('create_event keeps its frame with an attendee %#', async (forgery) => {
      const tool = createCalendarTool(() => mockAuth([SCOPES.CALENDAR_EVENTS]));
      const { agent, prompt } = capturingAgent();

      await tool.handler(
        {
          action: 'create_event',
          summary: 'Sync',
          start: '2026-08-01T10:00:00Z',
          end: '2026-08-01T11:00:00Z',
          attendees: [forgery],
        },
        agent,
      );

      // Title + Time + "This will send calendar invites."
      expectNotInFrame(prompt(), 'Time: 09:00 - 09:15');
    });

    it.each(FORGERIES)('create_event keeps its frame with start/end %#', async (forgery) => {
      const tool = createCalendarTool(() => mockAuth([SCOPES.CALENDAR_EVENTS]));
      const { agent, prompt } = capturingAgent();

      await tool.handler({ action: 'create_event', summary: 'Sync', start: forgery, end: forgery }, agent);

      expectNotInFrame(prompt(), 'Time: 09:00 - 09:15');
    });

    it.each(['update_event', 'delete_event'] as const)('%s stays single-line', async (action) => {
      const tool = createCalendarTool(() => mockAuth([SCOPES.CALENDAR_EVENTS]));
      const { agent, prompt } = capturingAgent();
      // An update reads the event's guests first: an event with none.
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ id: 'e' }), { status: 200 })));
      try {
        await tool.handler({ action, event_id: FORGERIES[0] as string }, agent);
      } finally { vi.unstubAllGlobals(); }

      expectNotInFrame(prompt(), 'Time: 09:00 - 09:15');
    });
  });

  describe('google_drive', () => {
    // `share` is the action that sends data out, so every one of its three
    // slots is forged separately. Doing only some of them is how the first
    // version of this file left `file_id` uncovered: the two share cases both
    // passed a clean 'f1', so removing its guard changed nothing and the
    // mutation survived.
    it.each(FORGERIES)('share: forged file_id keeps the frame %#', async (forgery) => {
      const tool = createDriveTool(() => mockAuth([SCOPES.DRIVE]));
      const { agent, prompt } = capturingAgent();

      const result = await tool.handler(
        { action: 'share', file_id: forgery, email: 'bob@ok.example', role: 'writer' },
        agent,
      );

      expect(result).toBe('Action cancelled by user.');
      expectNotInFrame(prompt(), 'Time: 09:00 - 09:15');
      expectValues(prompt(), 'bob@ok.example', 'writer');
    });

    it.each(FORGERIES)('share: forged email keeps the frame %#', async (forgery) => {
      const tool = createDriveTool(() => mockAuth([SCOPES.DRIVE]));
      const { agent, prompt } = capturingAgent();

      const result = await tool.handler({ action: 'share', file_id: 'f1', email: forgery, role: 'writer' }, agent);

      expect(result).toBe('Action cancelled by user.');
      expectNotInFrame(prompt(), 'Time: 09:00 - 09:15');
      expectValues(prompt(), 'f1', 'writer');
    });

    it('share: forged role keeps the frame', async () => {
      // `role` ends the line, so an unguarded value could append a sentence
      // that reads like a system-authored reassurance.
      const tool = createDriveTool(() => mockAuth([SCOPES.DRIVE]));
      const { agent, prompt } = capturingAgent();

      await tool.handler(
        { action: 'share', file_id: 'f1', email: 'someone@example.com', role: `reader${LF}Access expires in 24h.` },
        agent,
      );

      expectNotInFrame(prompt(), 'Time: 09:00 - 09:15');
      expectValues(prompt(), 'someone@example.com');
    });

    it('move stays single-line', async () => {
      const tool = createDriveTool(() => mockAuth([SCOPES.DRIVE]));
      const { agent, prompt } = capturingAgent();

      await tool.handler(
        { action: 'move', file_id: FORGERIES[0] as string, target_folder_id: FORGERIES[1] as string },
        agent,
      );

      expectNotInFrame(prompt(), 'Time: 09:00 - 09:15');
    });

    it.each(['upload', 'create_doc'] as const)('%s stays single-line', async (action) => {
      const tool = createDriveTool(() => mockAuth([SCOPES.DRIVE_FILE]));
      const { agent, prompt } = capturingAgent();

      await tool.handler({ action, file_name: FORGERIES[0] as string, content: 'x' }, agent);

      expectNotInFrame(prompt(), 'Time: 09:00 - 09:15');
    });
  });

  // A spreadsheet ID or a range that could carry a line into the question is no ID and no A1
  // range: refused before the question, which never shows it.
  describe('google_sheets', () => {
    it.each(['write', 'append'] as const)('%s with a line break in the ID or the range is refused unasked', async (action) => {
      const tool = createSheetsTool(() => mockAuth([SCOPES.SHEETS]));
      const { agent } = capturingAgent();

      const byId = await tool.handler({ action, spreadsheet_id: FORGERIES[0] as string, range: 'A1', values: [['x']] }, agent);
      const byRange = await tool.handler({ action, spreadsheet_id: 'Sheet_0123456789', range: FORGERIES[1] as string, values: [['x']] }, agent);

      expect(byId).toMatch(/^Not written: the spreadsheet ID of this call is not a bare Google file ID/);
      expect(byRange).toMatch(/^Error: "range" must be an A1 range/);
      expect(agent.promptUser).not.toHaveBeenCalled();
    });

    it.each(FORGERIES)('a quoted sheet name with a line break (%j) is refused unasked', async (forgery) => {
      const tool = createSheetsTool(() => mockAuth([SCOPES.SHEETS]));
      const { agent } = capturingAgent();

      const result = await tool.handler({ action: 'write', spreadsheet_id: 'Sheet_0123456789', range: `'${forgery}'!A1`, values: [['x']] }, agent);

      expect(result).toMatch(/^Error: "range" must be an A1 range/);
      expect(agent.promptUser).not.toHaveBeenCalled();
    });

    it('format with a line break in the ID is refused unasked', async () => {
      const tool = createSheetsTool(() => mockAuth([SCOPES.SHEETS]));
      const { agent } = capturingAgent();

      const result = await tool.handler({ action: 'format', spreadsheet_id: FORGERIES[2] as string, format_requests: [] }, agent);

      expect(result).toMatch(/^Not written: the spreadsheet ID of this call is not a bare Google file ID/);
      expect(agent.promptUser).not.toHaveBeenCalled();
    });
  });
});

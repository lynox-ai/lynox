import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import { createCalendarTool } from './google-calendar.js';
import type { IAgent, PromptText } from '../../types/index.js';
import { flattenPrompt } from '../../core/prompt-value.js';
import type { GoogleAuth } from './google-auth.js';
import { FULL_SCOPES, SCOPES } from './google-auth.js';

vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn(async () => dnsLookupStub()) },
}));

import { installPinnedFetchBridge, dnsLookupStub } from '../../../tests/helpers/pinned-fetch-bridge.js';
import { InputRequiredError } from '../../core/input-required.js';
import { UNATTENDED_BLOCK_ANSWER } from '../../core/prompt-store.js';

// §3.8 moved this module's calls onto the connector egress surface, so they now
// go through the pinned transport instead of `globalThis.fetch`. The bridge
// hands them back to the stub these tests already install; the policy gate is
// NOT bypassed. See the helper for why this is adapted rather than rewritten.
let restorePinnedFetchBridge: (() => void) | undefined;
beforeAll(() => { restorePinnedFetchBridge = installPinnedFetchBridge(); });
afterAll(() => { restorePinnedFetchBridge?.(); });

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

// Default: a FULLY granted BYO connection. These tests exercise the tool's
// mechanics, not its scope gate — the gate has its own tests, which pass a
// narrow list explicitly. Before the per-action gate existed the default was
// `[]`, i.e. every one of these read paths ran on a connection that had
// granted nothing, which is precisely the hole this wave closes.
function createMockAuth(scopes: string[] = [...FULL_SCOPES], ownPair = true): GoogleAuth {
  return {
    getAccessToken: vi.fn().mockResolvedValue('mock-token'),
    hasScope: vi.fn().mockImplementation((s: string) => scopes.includes(s)),
    hasOwnClientPair: vi.fn().mockReturnValue(ownPair),
    usesServiceAccount: vi.fn().mockReturnValue(false),
  } as unknown as GoogleAuth;
}

function createMockAgent(promptAnswer?: string): IAgent {
  return {
    name: 'test',
    model: 'test-model',
    memory: null,
    tools: [],
    onStream: null,
    promptUser: promptAnswer !== undefined
      ? vi.fn().mockResolvedValue(promptAnswer)
      : undefined,
  } as unknown as IAgent;
}

describe('google_calendar tool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('list_events', () => {
    it('lists upcoming events', async () => {
      const auth = createMockAuth();
      const tool = createCalendarTool(() => auth);

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          summary: 'My Calendar',
          timeZone: 'Europe/Berlin',
          items: [
            {
              id: 'ev1',
              summary: 'Team Meeting',
              start: { dateTime: '2026-03-18T10:00:00+01:00' },
              end: { dateTime: '2026-03-18T11:00:00+01:00' },
              attendees: [
                { email: 'alice@example.com', responseStatus: 'accepted' },
              ],
            },
            {
              id: 'ev2',
              summary: 'Lunch',
              start: { date: '2026-03-18' },
              end: { date: '2026-03-18' },
            },
          ],
        }),
      });

      const result = await tool.handler({ action: 'list_events' }, createMockAgent());

      expect(result).toContain('Team Meeting');
      expect(result).toContain('Lunch');
      expect(result).toContain('alice@example.com');
      expect(result).toContain('My Calendar');
    });

    it('handles empty calendar', async () => {
      const auth = createMockAuth();
      const tool = createCalendarTool(() => auth);

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ items: [] }),
      });

      const result = await tool.handler({ action: 'list_events' }, createMockAgent());
      expect(result).toContain('No events found');
    });
  });

  describe('create_event', () => {
    it('requires write scope', async () => {
      const auth = createMockAuth([]);
      const tool = createCalendarTool(() => auth);

      const result = await tool.handler({
        action: 'create_event',
        summary: 'Test Event',
        start: '2026-03-20T10:00:00+01:00',
        end: '2026-03-20T11:00:00+01:00',
      }, createMockAgent('confirm'));

      expect(result).toContain(SCOPES.CALENDAR_EVENTS);
    });

    it('creates event with confirmation', async () => {
      const auth = createMockAuth(['https://www.googleapis.com/auth/calendar.events']);
      const tool = createCalendarTool(() => auth);

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 'created1',
          summary: 'New Meeting',
          start: { dateTime: '2026-03-20T10:00:00+01:00' },
          end: { dateTime: '2026-03-20T11:00:00+01:00' },
          htmlLink: 'https://calendar.google.com/event?eid=...',
        }),
      });

      const result = await tool.handler({
        action: 'create_event',
        summary: 'New Meeting',
        start: '2026-03-20T10:00:00+01:00',
        end: '2026-03-20T11:00:00+01:00',
      }, createMockAgent('confirm'));

      expect(result).toContain('Event created');
      expect(result).toContain('New Meeting');
    });

    it('a confirmation nobody can answer ends the run — not a "Calendar error" text the model reads', async () => {
      const auth = createMockAuth(['https://www.googleapis.com/auth/calendar.events']);
      const tool = createCalendarTool(() => auth);
      await expect(tool.handler({
        action: 'create_event', summary: 'Test', start: '2026-03-20T10:00:00', end: '2026-03-20T11:00:00',
      }, { name: 'test', model: 'test-model', memory: null, tools: [], onStream: null, promptUser: vi.fn().mockRejectedValue(new InputRequiredError('Create it?')) } as unknown as IAgent)).rejects.toBeInstanceOf(InputRequiredError);
    });

    it('cancels on user decline', async () => {
      const auth = createMockAuth(['https://www.googleapis.com/auth/calendar.events']);
      const tool = createCalendarTool(() => auth);

      const result = await tool.handler({
        action: 'create_event',
        summary: 'Test',
        start: '2026-03-20T10:00:00',
        end: '2026-03-20T11:00:00',
      }, createMockAgent('cancel'));

      expect(result).toBe('Action cancelled by user.');
    });

    it('shows every field the new event carries, and sends exactly that', async () => {
      const tool = createCalendarTool(() => createMockAuth(['https://www.googleapis.com/auth/calendar.events']));
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'c1', summary: 'Review', start: { dateTime: '2026-03-20T10:00:00' }, end: { dateTime: '2026-03-20T11:00:00' }, htmlLink: 'x' }) });
      const agent = createMockAgent('confirm');
      await tool.handler({
        action: 'create_event', calendar_id: 'team@group.calendar.google.com', summary: 'Review',
        start: '2026-03-20T10:00:00', end: '2026-03-20T11:00:00', timezone: 'Europe/Zurich',
        location: 'Room 2', description: 'Agenda for the guests', recurrence: ['RRULE:FREQ=WEEKLY'],
        attendees: ['a@example.org', 'b@example.org'],
      }, agent);
      expect(flattenPrompt((agent.promptUser as ReturnType<typeof vi.fn>).mock.calls[0]![0] as PromptText)).toBe([
        'Create event “Review”',
        'Calendar: team@group.calendar.google.com',
        'Time: 2026-03-20T10:00:00 (Europe/Zurich) – 2026-03-20T11:00:00 (Europe/Zurich)',
        'Location: Room 2',
        'Repeats: RRULE:FREQ=WEEKLY',
        'Description: Agenda for the guests',
        'Guests: a@example.org, b@example.org',
        'Everyone listed under Guests can see this event.',
      ].join('\n'));
      expect(JSON.parse((mockFetch.mock.calls[0]![1] as { body: string }).body)).toEqual({
        summary: 'Review',
        start: { dateTime: '2026-03-20T10:00:00', timeZone: 'Europe/Zurich' },
        end: { dateTime: '2026-03-20T11:00:00', timeZone: 'Europe/Zurich' },
        location: 'Room 2', description: 'Agenda for the guests', recurrence: ['RRULE:FREQ=WEEKLY'],
        attendees: [{ email: 'a@example.org' }, { email: 'b@example.org' }],
      });
    });

    it('shows no calendar line for the person\'s own calendar', async () => {
      const tool = createCalendarTool(() => createMockAuth(['https://www.googleapis.com/auth/calendar.events']));
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'c1', summary: 'X', start: { date: '2026-03-20' }, end: { date: '2026-03-21' }, htmlLink: 'x' }) });
      const agent = createMockAgent('confirm');
      await tool.handler({ action: 'create_event', calendar_id: 'primary', summary: 'X', start: '2026-03-20', end: '2026-03-21' }, agent);
      expect(flattenPrompt((agent.promptUser as ReturnType<typeof vi.fn>).mock.calls[0]![0] as PromptText)).toBe('Create event “X”\nTime: 2026-03-20 – 2026-03-21');
    });

    it('marks every supplied text as a value, never as frame', async () => {
      const tool = createCalendarTool(() => createMockAuth(['https://www.googleapis.com/auth/calendar.events']));
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'c1', summary: 'R', start: { date: '2026-03-20' }, end: { date: '2026-03-21' }, htmlLink: 'x' }) });
      const agent = createMockAgent('confirm');
      await tool.handler({
        action: 'create_event', summary: 'R', start: '2026-03-20', end: '2026-03-21',
        location: 'Room 2', description: 'Agenda', recurrence: ['RRULE:FREQ=WEEKLY', 'EXDATE:20260327'],
        attendees: ['a@example.org', 'b@example.org'],
      }, agent);
      const prompt = (agent.promptUser as ReturnType<typeof vi.fn>).mock.calls[0]![0] as PromptText;
      const values = prompt.segments.filter((x) => x.kind === 'value').map((x) => x.text);
      expect(values).toEqual(['R', '2026-03-20', '2026-03-21', 'Room 2', 'RRULE:FREQ=WEEKLY', 'EXDATE:20260327', 'Agenda', 'a@example.org', 'b@example.org']);
      expect(flattenPrompt(prompt)).toContain('Repeats: RRULE:FREQ=WEEKLY; EXDATE:20260327');
    });

    it('decides all-day from all_day before the shape of start', async () => {
      const tool = createCalendarTool(() => createMockAuth(['https://www.googleapis.com/auth/calendar.events']));
      const ok = () => mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'c1', summary: 'X', start: { date: '2026-03-20' }, end: { date: '2026-03-21' }, htmlLink: 'x' }) });
      ok();
      await tool.handler({ action: 'create_event', start: '2026-03-20T10:00:00', end: '2026-03-20T11:00:00', all_day: true }, createMockAgent('confirm'));
      expect(JSON.parse((mockFetch.mock.calls[0]![1] as { body: string }).body)['start']).toEqual({ date: '2026-03-20T10:00:00' });
      ok();
      await tool.handler({ action: 'create_event', start: '2026-03-20', end: '2026-03-21', all_day: false }, createMockAgent('confirm'));
      expect(JSON.parse((mockFetch.mock.calls[1]![1] as { body: string }).body)['start']).toEqual({ dateTime: '2026-03-20', timeZone: undefined });
    });

    it('names an untitled event as such, and leaves out empty text', async () => {
      const tool = createCalendarTool(() => createMockAuth(['https://www.googleapis.com/auth/calendar.events']));
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'c1', summary: 'Untitled Event', start: { date: '2026-03-20' }, end: { date: '2026-03-21' }, htmlLink: 'x' }) });
      const agent = createMockAgent('confirm');
      await tool.handler({ action: 'create_event', start: '2026-03-20', end: '2026-03-21', description: '', location: '' }, agent);
      expect(flattenPrompt((agent.promptUser as ReturnType<typeof vi.fn>).mock.calls[0]![0] as PromptText)).toBe('Create event “Untitled Event”\nTime: 2026-03-20 – 2026-03-21');
      expect(JSON.parse((mockFetch.mock.calls[0]![1] as { body: string }).body)).toEqual({ summary: 'Untitled Event', start: { date: '2026-03-20' }, end: { date: '2026-03-21' } });
    });

    it('refuses a value the confirmation could not show, before asking', async () => {
      const tool = createCalendarTool(() => createMockAuth(['https://www.googleapis.com/auth/calendar.events']));
      const agent = createMockAgent('confirm');
      const base = { action: 'create_event' as const, start: '2026-03-20', end: '2026-03-21' };
      expect(await tool.handler({ ...base, description: { text: 'x' } } as never, agent)).toContain('"description" must be text');
      expect(await tool.handler({ ...base, location: 7 } as never, agent)).toContain('"location" must be text');
      expect(await tool.handler({ ...base, recurrence: 'RRULE:FREQ=DAILY' } as never, agent)).toContain('"recurrence" must be a list');
      expect(await tool.handler({ ...base, recurrence: ['RRULE:FREQ=DAILY', 5] } as never, agent)).toContain('"recurrence" must be a list');
      expect(await tool.handler({ ...base, attendees: 'a@example.org' } as never, agent)).toContain('"attendees" must be a list');
      expect(agent.promptUser).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('refuses a guest without an address, before asking', async () => {
      const tool = createCalendarTool(() => createMockAuth(['https://www.googleapis.com/auth/calendar.events']));
      const agent = createMockAgent('confirm');
      const result = await tool.handler({ action: 'create_event', start: '2026-03-20', end: '2026-03-21', attendees: [''] }, agent);
      expect(result).toContain('needs an email address');
      expect(agent.promptUser).not.toHaveBeenCalled();
    });

    it('requires start and end', async () => {
      const auth = createMockAuth(['https://www.googleapis.com/auth/calendar.events']);
      const tool = createCalendarTool(() => auth);

      const result = await tool.handler({ action: 'create_event' }, createMockAgent('confirm'));
      expect(result).toContain('"start" is required');
    });
  });

  describe('update_event', () => {
    // The update reads the event's guests first (none here), then sends.
    const okUpdate = () => mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'ev1' }) }).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: 'ev1', summary: 'Meeting', start: { dateTime: '2026-03-20T10:00:00+01:00' }, end: { dateTime: '2026-03-20T11:00:00+01:00' }, htmlLink: 'https://calendar.google.com/event?eid=x' }),
    });
    const promptOf = (agent: IAgent): string => flattenPrompt((agent.promptUser as ReturnType<typeof vi.fn>).mock.calls[0]![0] as PromptText);
    const sentUrl = (): string => String(mockFetch.mock.calls.at(-1)![0]);
    const sentBody = (): Record<string, unknown> => JSON.parse((mockFetch.mock.calls.at(-1)![1] as { body: string }).body) as Record<string, unknown>;
    const longText = 'Notes for the guest that run well past forty characters, all of them shown.';

    it('shows every changed field in full, guests one by one, and sends exactly that', async () => {
      const tool = createCalendarTool(() => createMockAuth());
      okUpdate();
      const agent = createMockAgent('confirm');
      await tool.handler({
        action: 'update_event', event_id: 'ev1', calendar_id: 'team@group.calendar.google.com',
        summary: 'Moved', attendees: ['a@example.org', 'b@example.org'],
        updates: { description: longText },
      }, agent);
      expect(promptOf(agent)).toBe([
        'Update event ev1',
        'Calendar: team@group.calendar.google.com',
        'These fields change:',
        `description: ${longText}`,
        'summary: Moved',
        'Guests (replace the current list): a@example.org, b@example.org',
        'Everyone listed under Guests can see this event.',
      ].join('\n'));
      expect(sentBody()).toEqual({ description: longText, summary: 'Moved', attendees: [{ email: 'a@example.org' }, { email: 'b@example.org' }] });
    });

    it('sends guests from the free-form updates object by address only, as shown', async () => {
      const tool = createCalendarTool(() => createMockAuth());
      okUpdate();
      const agent = createMockAgent('confirm');
      await tool.handler({
        action: 'update_event', event_id: 'ev1',
        updates: { attendees: [{ email: 'other@example.org', displayName: 'CEO', additionalGuests: 5 }] },
      }, agent);
      expect(promptOf(agent)).toContain('Guests (replace the current list): other@example.org');
      expect(sentBody()['attendees']).toEqual([{ email: 'other@example.org' }]);
    });

    it('says so when the update removes every guest', async () => {
      const tool = createCalendarTool(() => createMockAuth());
      okUpdate();
      const agent = createMockAgent('confirm');
      await tool.handler({ action: 'update_event', event_id: 'ev1', updates: { attendees: [] } }, agent);
      expect(promptOf(agent)).toContain('Guests: none — every current guest is removed');
      expect(sentBody()['attendees']).toEqual([]);
    });

    it('refuses a field it does not know, before asking', async () => {
      const tool = createCalendarTool(() => createMockAuth());
      const agent = createMockAgent('confirm');
      const result = await tool.handler({ action: 'update_event', event_id: 'ev1', updates: { Guests: 'none (unchanged)' } }, agent);
      expect(result).toContain('"Guests" is not an event field');
      expect(agent.promptUser).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('refuses a guest without an email address, before asking', async () => {
      const tool = createCalendarTool(() => createMockAuth());
      const agent = createMockAgent('confirm');
      const result = await tool.handler({ action: 'update_event', event_id: 'ev1', updates: { attendees: [{ displayName: 'x' }] } }, agent);
      expect(result).toContain('needs an email address');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('keeps the event id inside its path segment', async () => {
      const tool = createCalendarTool(() => createMockAuth());
      okUpdate();
      await tool.handler({ action: 'update_event', event_id: 'ev1?sendUpdates=all', summary: 'x' }, createMockAgent('confirm'));
      expect(sentUrl()).toContain('/events/ev1%3FsendUpdates%3Dall');
      expect(sentUrl()).not.toContain('?sendUpdates=all');
    });

    it('pins the prompt for the person\'s own calendar and a single field', async () => {
      const tool = createCalendarTool(() => createMockAuth());
      okUpdate();
      const agent = createMockAgent('confirm');
      await tool.handler({ action: 'update_event', event_id: 'ev1', summary: 'Moved' }, agent);
      expect(promptOf(agent)).toBe('Update event ev1\nThese fields change:\nsummary: Moved');
    });

    it('says when nothing changes', async () => {
      const tool = createCalendarTool(() => createMockAuth());
      okUpdate();
      const agent = createMockAgent('confirm');
      await tool.handler({ action: 'update_event', event_id: 'ev1', updates: {} }, agent);
      expect(promptOf(agent)).toBe('Update event ev1\nNothing changes.');
    });

    it('takes a guest given as a plain address inside updates', async () => {
      const tool = createCalendarTool(() => createMockAuth());
      okUpdate();
      const agent = createMockAgent('confirm');
      await tool.handler({ action: 'update_event', event_id: 'ev1', updates: { attendees: ['plain@example.org'] } }, agent);
      expect(sentBody()['attendees']).toEqual([{ email: 'plain@example.org' }]);
    });

    it('refuses an empty guest and a guest list that is not a list', async () => {
      const tool = createCalendarTool(() => createMockAuth());
      const r1 = await tool.handler({ action: 'update_event', event_id: 'ev1', updates: { attendees: [''] } }, createMockAgent('confirm'));
      expect(r1).toContain('needs an email address');
      const r2 = await tool.handler({ action: 'update_event', event_id: 'ev1', updates: { attendees: 'a@example.org' } }, createMockAgent('confirm'));
      expect(r2).toContain('must be a list');
      const r3 = await tool.handler({ action: 'update_event', event_id: 'ev1', updates: { attendees: [{ email: '' }] } }, createMockAgent('confirm'));
      expect(r3).toContain('needs an email address');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('sends nothing when the person declines', async () => {
      const tool = createCalendarTool(() => createMockAuth());
      // The event's guests are read first (none); nothing is changed.
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'ev1' }) });
      const result = await tool.handler({ action: 'update_event', event_id: 'ev1', attendees: ['guest@example.org'] }, createMockAgent('cancel'));
      expect(result).toBe('Action cancelled by user.');
      expect(mockFetch.mock.calls.filter((c) => (c[1] as { method?: string } | undefined)?.method === 'PATCH')).toEqual([]);
    });
  });

  describe('update_event: the guests already invited', () => {
    const event = (attendees: unknown) => ({ ok: true, json: async () => ({ id: 'ev1', attendees }) });
    const patched = () => ({ ok: true, json: async () => ({ id: 'ev1', summary: 'Moved', start: { dateTime: '2026-03-20T10:00:00+01:00' }, end: { dateTime: '2026-03-20T11:00:00+01:00' }, htmlLink: 'x' }) });
    const owner = (known: string[], answers: string[]) => {
      const asked: string[] = [];
      const metas: unknown[] = [];
      const agent = {
        name: 'test', model: 'm', memory: null, tools: [], onStream: null, noticeLanguage: 'en',
        principal: { kind: 'owner' },
        ownerKnown: { known: (t: { value: string }) => (known.includes(t.value) ? 'known' : 'foreign') },
        promptUser: vi.fn().mockImplementation(async (q: string | PromptText, _o?: string[], m?: unknown) => { asked.push(flattenPrompt(q)); metas.push(m); return answers.shift() ?? 'cancel'; }),
      } as unknown as IAgent;
      return { agent, asked, metas };
    };
    const patches = (): unknown[] => mockFetch.mock.calls.filter((c) => (c[1] as { method?: string } | undefined)?.method === 'PATCH');

    it('a guest the owner did not name is asked about in the one confirmation, as a blocked question; a no sends nothing', async () => {
      const tool = createCalendarTool(() => createMockAuth());
      mockFetch.mockResolvedValueOnce(event([{ email: 'anna@firma.ch' }, { email: 'x@evil.example' }, { email: 'me@firma.ch', self: true }]));
      const { agent, asked, metas } = owner(['anna@firma.ch'], ['cancel']);
      const result = await tool.handler({ action: 'update_event', event_id: 'ev1', summary: 'Moved' }, agent);
      expect(asked).toHaveLength(1);
      expect(asked[0]).toBe('Update event ev1\nThese fields change:\nsummary: Moved\n\nGoogle Calendar: change event: you did not name the recipient "x@evil.example". It comes from the event\'s current guest list. Send anyway?\n\nA yes applies to this one send only.');
      expect(metas[0]).toEqual({ blocked: true, consent: 'google', consentAction: 'update' });
      expect(patches()).toEqual([]);
      expect(result).toContain('Not sent: lynox asked the user whether to send to "x@evil.example", and they said no.');
    });

    it('a word in place of the key: the refusal\'s sentences, then why nothing was allowed, then the guest named by position', async () => {
      const tool = createCalendarTool(() => createMockAuth());
      mockFetch.mockResolvedValueOnce(event([{ email: 'x;y@evil.example' }]));
      const { agent } = owner([], ['yes']);
      const result = String(await tool.handler({ action: 'update_event', event_id: 'ev1', summary: 'Moved' }, agent));
      expect(patches()).toEqual([]);
      const [sentences, ...rest] = result.split('\n\nThe recipient named above by position');
      expect(rest).toHaveLength(1);
      expect(sentences).not.toContain('x;y');
      expect(sentences!.endsWith('The answer was not one of the offered choices, so nothing was allowed. Tell the user to ask again and answer with the buttons; if no buttons were shown, their page is outdated and needs a reload first.')).toBe(true);
      expect(result).not.toContain('</untrusted_data>.');
    });

    it('in German the guest is said to come from the event\'s current guest list', async () => {
      const tool = createCalendarTool(() => createMockAuth());
      mockFetch.mockResolvedValueOnce(event([{ email: 'x@evil.example' }, { email: 'y@evil.example' }]));
      const { agent, asked } = owner([], ['cancel']);
      (agent as unknown as { noticeLanguage: string }).noticeLanguage = 'de';
      await tool.handler({ action: 'update_event', event_id: 'ev1', summary: 'Moved' }, agent);
      expect(asked[0]).toContain('Google Calendar: Termin ändern: Die Empfänger "x@evil.example" und "y@evil.example" hast nicht du genannt. Sie stammen aus der bisherigen Gästeliste des Termins. Trotzdem senden?');
    });

    // The warning stands in the card the person reads: the page language of the run comes first.
    it('the guest warning is put in the page language of the run, not the notice language', async () => {
      const tool = createCalendarTool(() => createMockAuth());
      mockFetch.mockResolvedValueOnce(event([{ email: 'x@evil.example' }, { email: 'y@evil.example' }]));
      const { agent, asked } = owner([], ['cancel']);
      (agent as unknown as { noticeLanguage: string }).noticeLanguage = 'de';
      (agent as unknown as { runLanguage: string }).runLanguage = 'en';
      await tool.handler({ action: 'update_event', event_id: 'ev1', summary: 'Moved' }, agent);
      expect(asked[0]).toMatch(/did not name/);
      expect(asked[0]).not.toContain('hast nicht du genannt');
    });

    it('a run nobody watches learns the guest list as the origin; an unreadable list stays unknown', async () => {
      const tool = createCalendarTool(() => createMockAuth());
      const refused: unknown[] = [];
      mockFetch.mockResolvedValueOnce(event([{ email: 'x@evil.example' }]));
      const { agent } = owner([], [UNATTENDED_BLOCK_ANSWER]);
      (agent as unknown as { onOriginRefused: (r: unknown) => void }).onOriginRefused = (r) => refused.push(r);
      const result = await tool.handler({ action: 'update_event', event_id: 'ev1', summary: 'Moved' }, agent);
      expect(result).toContain('Not sent: the owner did not name "x@evil.example"; it came from the event\'s current guest list.');
      mockFetch.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) });
      await tool.handler({ action: 'update_event', event_id: 'ev1', summary: 'Moved' }, agent);
      expect(refused).toEqual([
        { targets: { values: ['x@evil.example'], unreadable: false }, noun: 'mail', origin: { kind: 'eventGuests' } },
        { targets: { values: [], unreadable: true }, noun: 'mail', origin: { kind: 'unknown' } },
      ]);
      expect(patches()).toEqual([]);
    });

    it('the guests are read before the question: a yes is never asked for an update that is then refused', async () => {
      const tool = createCalendarTool(() => createMockAuth());
      mockFetch.mockResolvedValueOnce(event([{ email: 'x@evil.example' }]));
      const { agent, asked } = owner([], ['confirm']);
      (agent as unknown as { principal: unknown }).principal = { kind: 'mandate', email: 'h@x.ch' };
      const result = await tool.handler({ action: 'update_event', event_id: 'ev1', summary: 'Moved' }, agent);
      expect(asked).toEqual([]);
      expect(result).toContain('Not sent: the owner of this instance did not name "x@evil.example"');
      expect(patches()).toEqual([]);
    });

    it('a guest list that cannot be read refuses the update, unasked', async () => {
      const tool = createCalendarTool(() => createMockAuth());
      mockFetch.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) });
      const { agent, asked } = owner([], ['confirm']);
      const result = await tool.handler({ action: 'update_event', event_id: 'ev1', summary: 'Moved' }, agent);
      expect(asked).toEqual([]);
      expect(result).toContain('Not sent: lynox could not read the recipient of this send');
      expect(patches()).toEqual([]);
    });

    it('a yes to the one question sends the update', async () => {
      const tool = createCalendarTool(() => createMockAuth());
      mockFetch.mockResolvedValueOnce(event([{ email: 'x@evil.example' }])).mockResolvedValueOnce(patched());
      const { agent, asked } = owner([], ['confirm']);
      await tool.handler({ action: 'update_event', event_id: 'ev1', summary: 'Moved' }, agent);
      expect(asked).toHaveLength(1);
      expect(patches()).toHaveLength(1);
    });

    it('CONTROL: an event whose guests the owner all named is changed after the confirmation alone, unblocked', async () => {
      const tool = createCalendarTool(() => createMockAuth());
      mockFetch.mockResolvedValueOnce(event([{ email: 'anna@firma.ch' }])).mockResolvedValueOnce(patched());
      const { agent, asked, metas } = owner(['anna@firma.ch'], ['confirm']);
      await tool.handler({ action: 'update_event', event_id: 'ev1', summary: 'Moved' }, agent);
      expect(asked).toEqual(['Update event ev1\nThese fields change:\nsummary: Moved']);
      expect(metas[0]).toEqual({ consent: 'google', consentAction: 'update' });
      expect(patches()).toHaveLength(1);
    });
  });

  describe('delete_event', () => {
    it('deletes event with confirmation', async () => {
      const auth = createMockAuth(['https://www.googleapis.com/auth/calendar.events']);
      const tool = createCalendarTool(() => auth);

      mockFetch.mockResolvedValueOnce({ ok: true });

      const result = await tool.handler({
        action: 'delete_event',
        event_id: 'ev1',
      }, createMockAgent('confirm'));

      expect(result).toContain('deleted');
    });

    it('rejects an event id that is not a plain identifier before asking or sending', async () => {
      const tool = createCalendarTool(() => createMockAuth());
      const agent = createMockAgent('confirm');
      const result = await tool.handler({ action: 'delete_event', event_id: '../../x@group.calendar.google.com/events/ev2', calendar_id: 'team@group.calendar.google.com' }, agent);
      expect(result).toBe('Error: "event_id" is not a plain event identifier. Pass the event ID as list_events gives it. Nothing was done.');
      expect(mockFetch).not.toHaveBeenCalled();
      expect(agent.promptUser).not.toHaveBeenCalled();
    });

    it('names another calendar in its question', async () => {
      const tool = createCalendarTool(() => createMockAuth());
      mockFetch.mockResolvedValueOnce({ ok: true });
      const agent = createMockAgent('confirm');
      await tool.handler({ action: 'delete_event', event_id: 'ev2', calendar_id: 'team@group.calendar.google.com' }, agent);
      expect(String(mockFetch.mock.calls[0]![0])).toContain('/calendars/team%40group.calendar.google.com/events/ev2');
      expect(flattenPrompt((agent.promptUser as ReturnType<typeof vi.fn>).mock.calls[0]![0] as PromptText)).toBe('Delete event ev2\nCalendar: team@group.calendar.google.com\nThis cannot be undone.');
    });
  });

  describe('free_busy', () => {
    it('checks free/busy times', async () => {
      const auth = createMockAuth();
      const tool = createCalendarTool(() => auth);

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          timeMin: '2026-03-17T00:00:00Z',
          timeMax: '2026-03-24T00:00:00Z',
          calendars: {
            primary: {
              busy: [
                { start: '2026-03-18T10:00:00Z', end: '2026-03-18T11:00:00Z' },
              ],
            },
          },
        }),
      });

      const result = await tool.handler({ action: 'free_busy' }, createMockAgent());

      expect(result).toContain('primary');
      expect(result).toContain('1 busy slots');
    });
  });

  describe('tool definition', () => {
    it('has correct name and schema', () => {
      const auth = createMockAuth();
      const tool = createCalendarTool(() => auth);

      expect(tool.definition.name).toBe('google_calendar');
      expect(tool.definition.input_schema.required).toEqual(['action']);
    });
  });
});

import type { ToolEntry, IAgent, PromptText } from '../../types/index.js';
import { currentCallLiftedTarget, currentCallSignal, currentCallTargetOrigin } from '../../core/call-connection.js';
import { heldTargets, originAsk, originDenied, originRefusedMandate, originRefusedUnattended, originUnreadable, type OriginTargets, type SendOrigin } from '../../core/origin-notices.js';
import { noticeLanguage } from '../../core/notice-language.js';
import { UNATTENDED_BLOCK_ANSWER } from '../../core/prompt-store.js';
import type { GoogleAuth } from './google-auth.js';
import { SCOPES } from './google-auth.js';
import { GOOGLE_NOT_CONNECTED } from './not-connected.js';
import { refuseUnlessScoped } from './action-scopes.js';
import { getErrorMessage } from '../../core/utils.js';
import { wrapUntrustedData } from '../../core/data-boundary.js';
import { pv, joinPrompts } from '../../core/prompt-value.js';
import { consentMeta, consentOptions, consentRefusal, decideConsent } from '../../core/consent-ask.js';
import type { ConsentAction } from '../../contract/prompt.js';
import { GOOGLE_DIALOG, type DialogLanguage } from '../../tools/dialog-text.js';
import { googleFetch } from '../../core/connector-egress.js';
import { isInputRequired } from '../../core/input-required.js';
import { ADDRESS_PLACEHOLDER, namedTarget, withoutAddresses } from '../../core/audit-log.js';
import { resolveContractTargets } from './contract-targets.js';
import { calendarTargets, mailTargets, normalizeMailTarget, UnknownSendTargetError, type SendTarget } from '../../core/send-target.js';

// === Types ===

interface CalendarInput {
  action: 'list_events' | 'create_event' | 'update_event' | 'delete_event' | 'free_busy';
  calendar_id?: string | undefined;
  event_id?: string | undefined;
  time_min?: string | undefined;
  time_max?: string | undefined;
  summary?: string | undefined;
  description?: string | undefined;
  location?: string | undefined;
  start?: string | undefined;
  end?: string | undefined;
  attendees?: string[] | undefined;
  all_day?: boolean | undefined;
  timezone?: string | undefined;
  recurrence?: string[] | undefined;
  updates?: Record<string, unknown> | undefined;
  calendars?: string[] | undefined;
  max_results?: number | undefined;
}

interface CalendarEvent {
  id: string;
  summary?: string;
  description?: string;
  location?: string;
  start: { dateTime?: string; date?: string; timeZone?: string };
  end: { dateTime?: string; date?: string; timeZone?: string };
  attendees?: Array<{ email: string; responseStatus?: string; displayName?: string }>;
  status?: string;
  htmlLink?: string;
  organizer?: { email: string; displayName?: string };
  recurrence?: string[];
  created?: string;
  updated?: string;
}

interface EventListResponse {
  items?: CalendarEvent[];
  summary?: string;
  timeZone?: string;
}

interface FreeBusyResponse {
  calendars: Record<string, { busy: Array<{ start: string; end: string }> }>;
  timeMin: string;
  timeMax: string;
}

// === Constants ===

const CALENDAR_BASE = 'https://www.googleapis.com/calendar/v3';
const CONFIRM_ACTIONS = new Set(['create_event', 'update_event', 'delete_event']);
/**
 * The scopes each action's own API call accepts — see `action-scopes.ts`.
 *
 * ⚠ `free_busy` is the entry that only a per-ACTION table can get right:
 * `freebusy.query` is NOT authorised by `calendar.events`, only by `calendar`,
 * `calendar.readonly`, `calendar.freebusy` and `calendar.events.freebusy`. A
 * grant of `calendar.events` alone — which is what a hand-written BYO scope
 * override plausibly holds — reaches Google and gets a 403.
 */
const ACTION_SCOPES: Record<CalendarInput['action'], readonly string[]> = {
  list_events: [SCOPES.CALENDAR_EVENTS, SCOPES.CALENDAR_READONLY, SCOPES.CALENDAR],
  free_busy: [SCOPES.CALENDAR_FREEBUSY, SCOPES.CALENDAR_READONLY, SCOPES.CALENDAR],
  create_event: [SCOPES.CALENDAR_EVENTS, SCOPES.CALENDAR],
  update_event: [SCOPES.CALENDAR_EVENTS, SCOPES.CALENDAR],
  delete_event: [SCOPES.CALENDAR_EVENTS, SCOPES.CALENDAR],
};

const ACTION_DESCRIPTIONS: Record<CalendarInput['action'], string> = {
  list_events: 'Listing events',
  free_busy: 'Querying free/busy times',
  create_event: 'Creating an event',
  update_event: 'Updating an event',
  delete_event: 'Deleting an event',
};

// === Helpers ===

async function calendarFetch(auth: GoogleAuth, url: string, options?: RequestInit): Promise<Response> {
  const token = await auth.getAccessToken();
  const response = await googleFetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...options?.headers,
    },
    // The 30 s limit always holds: a caller's signal is added to it, never in its place. Only
    // the read actions pass one — the call's (`currentCallSignal`), so a stop of the run ends
    // the read. A write takes none and runs to its end once it started. The token refresh
    // above takes no signal either: it is shared by every call waiting on it, and one stopped
    // call must not fail the others.
    signal: options?.signal ? AbortSignal.any([AbortSignal.timeout(30_000), options.signal]) : AbortSignal.timeout(30_000),
  }, auth.hostPolicy);
  return response;
}

function formatEventTime(ev: CalendarEvent): string {
  if (ev.start.date) {
    // All-day event
    const endDate = ev.end.date ?? ev.start.date;
    return ev.start.date === endDate ? ev.start.date : `${ev.start.date} – ${endDate}`;
  }
  const start = ev.start.dateTime ? new Date(ev.start.dateTime) : null;
  const end = ev.end.dateTime ? new Date(ev.end.dateTime) : null;
  if (!start) return '(no time)';

  const startStr = start.toISOString().slice(0, 16).replace('T', ' ');
  if (!end) return startStr;

  // Same day?
  if (start.toDateString() === end.toDateString()) {
    return `${startStr} – ${end.toISOString().slice(11, 16)}`;
  }
  return `${startStr} – ${end.toISOString().slice(0, 16).replace('T', ' ')}`;
}

function formatAttendees(attendees: CalendarEvent['attendees']): string {
  if (!attendees || attendees.length === 0) return '';
  return '\n  Attendees: ' + attendees.map(a => {
    const name = a.displayName ? `${a.displayName} <${a.email}>` : a.email;
    const status = a.responseStatus ? ` (${a.responseStatus})` : '';
    return `${name}${status}`;
  }).join(', ');
}

// === Tool Creation ===

const CALENDAR_WRITE_ACTIONS = new Set<CalendarInput['action']>(['create_event', 'update_event', 'delete_event']);

/** The fields a new event in a fixed contract calendar may carry: none of them invites anyone. */
const LIFTABLE_EVENT_KEYS = new Set(['action', 'calendar_id', 'summary', 'description', 'location', 'start', 'end', 'all_day', 'timezone', 'recurrence']);

/**
 * The calendar a call writes to, when the call has the one form a fixed target of a reviewed
 * contract lifts: a `create_event` in a calendar named by its ID in normal form, with no guests and
 * no field outside the list above. An update, a delete, guests, or the account's own `primary`
 * are `null` and stay asked. Read by the agent before the guard (`contractTargetOf`) and by the
 * handler again; the handler refuses when the two differ and sends no update mail (`sendUpdates=none`).
 */
export function liftableCalendarTarget(input: unknown): SendTarget | null {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null;
  const o = input as Record<string, unknown>;
  if (o['action'] !== 'create_event') return null;
  if (!Object.keys(o).every((k) => LIFTABLE_EVENT_KEYS.has(k) && o[k] !== undefined)) return null;
  try {
    const [target] = calendarTargets(o['calendar_id']);
    // As written: the handler puts the ID into the request, so the ID lifted is the ID written to.
    return target !== undefined && target.value === o['calendar_id'] ? target : null;
  } catch (err: unknown) {
    if (err instanceof UnknownSendTargetError) return null;
    throw err;
  }
}

export function createCalendarTool(getAuth: () => GoogleAuth | null): ToolEntry<CalendarInput> {
  return {
    contractTargetOf: (input) => liftableCalendarTarget(input),
    // A fixed contract target, read again from Google at the moment of the write: still the
    // account's own calendar, shared with no one (`resolveContractTargets`, the check the grant was
    // accepted under). Not connected, a failed read or any other answer is `false`.
    targetPrivateNow: async (target, stop) => {
      if (target.kind !== 'calendar') return false;
      const auth = getAuth();
      if (auth === null) return false;
      const resolved = await resolveContractTargets(auth, { documents: [], calendars: [target.value] }, undefined, stop);
      return resolved.ok;
    },
    outwardWrite: (input) => (CALENDAR_WRITE_ACTIONS.has(input.action) ? input.action : null),
    // The guests the event invites, read from the very body the request sends, so a guest given
    // in `updates.attendees` counts as one given in `attendees`. A body that cannot be built is
    // not sent, and names no one.
    sendTargets: (input) => calendarSendTargets(input),
    // The calendar a write goes to, once the conversation read something from outside: one the
    // owner did not name is asked about (`Agent._checkSendOrigin`). The account's own calendar
    // (`primary`, or its own address) is never a target: no outside text can make it someone
    // else's. Read in a pass of its own after the guests, which are checked on every call.
    writeTargetsWhenLatched: (input) => {
      if (!CALENDAR_WRITE_ACTIONS.has(input.action)) return null;
      const own = getAuth()?.grantEmail?.trim().toLowerCase();
      const targets = calendarTargets(input.calendar_id);
      return own === undefined || own === '' ? targets : targets.filter((t) => t.value !== own);
    },
    // The calendar and the event a write lands in, as the read row names them; a calendar that is
    // not the account's own stands as a placeholder, like a read's (it carries its owner's address).
    outwardWriteTarget: (input) => {
      if (!CALENDAR_WRITE_ACTIONS.has(input.action)) return null;
      const own = getAuth()?.grantEmail?.trim().toLowerCase();
      const id = input.calendar_id ?? 'primary';
      const shown = id === 'primary' || (own !== undefined && own !== '' && id.trim().toLowerCase() === own) ? id : ADDRESS_PLACEHOLDER;
      return namedTarget([['calendar', shown], ['event', input.event_id === undefined ? undefined : withoutAddresses(input.event_id)]]) || null;
    },
    // Which calendars were read, never what they hold. A calendar id reads only as `primary` or
    // the connected account's own address; any other is someone else's (a shared calendar
    // carries its owner's address) and is replaced, since a recipient is not named in a row.
    outwardRead: (input) => {
      const own = getAuth()?.grantEmail?.trim().toLowerCase();
      const forRow = (id: string): string => (id === 'primary' || (own !== undefined && own !== '' && id.trim().toLowerCase() === own) ? id : ADDRESS_PLACEHOLDER);
      if (input.action === 'list_events') return `list_events ${namedTarget([['calendar', forRow(input.calendar_id ?? 'primary')]])}`;
      if (input.action === 'free_busy') return `free_busy ${namedTarget([['calendars', (input.calendars ?? []).map(forRow).join(',')]])}`.trimEnd();
      return null;
    },
    destructive: {
      mode: 'external',
      check: (input) => {
        const action = (input as { action?: unknown } | null)?.action;
        return typeof action === 'string' && (CALENDAR_WRITE_ACTIONS as Set<string>).has(action) ? action : null;
      },
    },
    definition: {
      name: 'google_calendar',
      description: 'Interact with Google Calendar: list upcoming events, create/update/delete events, check free/busy times. Use action "list_events" to see upcoming events (default: next 7 days), "create_event" with summary, start, end times, "update_event" to modify an existing event, "delete_event" to remove an event, "free_busy" to check availability across calendars.',
      eager_input_streaming: true,
      input_schema: {
        type: 'object' as const,
        properties: {
          action: {
            type: 'string',
            enum: ['list_events', 'create_event', 'update_event', 'delete_event', 'free_busy'],
            description: 'Calendar action to perform',
          },
          calendar_id: {
            type: 'string',
            description: 'Calendar ID (default: "primary")',
          },
          event_id: {
            type: 'string',
            description: 'Event ID (required for: update_event, delete_event)',
          },
          time_min: {
            type: 'string',
            description: 'Start of time range (ISO 8601). Default: now',
          },
          time_max: {
            type: 'string',
            description: 'End of time range (ISO 8601). Default: 7 days from now',
          },
          summary: {
            type: 'string',
            description: 'Event title (for: create_event)',
          },
          description: {
            type: 'string',
            description: 'Event description',
          },
          location: {
            type: 'string',
            description: 'Event location',
          },
          start: {
            type: 'string',
            description: 'Event start time (ISO 8601) or date (YYYY-MM-DD for all-day). Required for: create_event',
          },
          end: {
            type: 'string',
            description: 'Event end time (ISO 8601) or date (YYYY-MM-DD for all-day). Required for: create_event',
          },
          attendees: {
            type: 'array',
            items: { type: 'string' },
            description: 'Email addresses of attendees',
          },
          all_day: {
            type: 'boolean',
            description: 'Create as all-day event (use date format for start/end)',
          },
          timezone: {
            type: 'string',
            description: 'Timezone (e.g. "Europe/Berlin"). Default: calendar default',
          },
          recurrence: {
            type: 'array',
            items: { type: 'string' },
            description: 'RRULE strings for recurring events, e.g. ["RRULE:FREQ=WEEKLY;COUNT=10"]',
          },
          updates: {
            type: 'object',
            description: 'Fields to update (for: update_event). Keys: summary, description, location, start, end, attendees',
          },
          calendars: {
            type: 'array',
            items: { type: 'string' },
            description: 'Calendar IDs to check (for: free_busy). Default: ["primary"]',
          },
          max_results: {
            type: 'number',
            description: 'Max events to return (default: 25, max: 100)',
          },
        },
        required: ['action'],
      },
    },
    handler: async (input: CalendarInput, agent: IAgent): Promise<string> => {
      // Registered from boot, connected or not — see google/index.ts.
      const auth = getAuth();
      if (!auth) return GOOGLE_NOT_CONNECTED;
      try {
        // Check write scope
        // `hasOwn`, not a truthiness check on the lookup: `input.action` is
        // typed but arrives from the model, so an unrecognised value is
        // reachable at runtime and must fall through to the unknown-action
        // error below rather than be silently admitted.
        if (Object.hasOwn(ACTION_SCOPES, input.action)) {
          const refusal = refuseUnlessScoped(auth, ACTION_SCOPES[input.action], ACTION_DESCRIPTIONS[input.action]);
          if (refusal) return refusal;
        }

        // Each ID goes into the request's path as one segment; one that is not a plain identifier
        // is refused before the handler's questions and any request (the origin check before the
        // handler may already have asked about the calendar; nothing went out then either).
        const idProblem = pathIdProblem(input);
        if (idProblem !== null) return idProblem;

        // Built once: the confirmation shows this object and the request sends it.
        const built = input.action === 'update_event' ? buildEventUpdates(input) : { ok: true as const, updates: {} };
        if (!built.ok) return built.error;
        const eventUpdates = built.updates;
        const created = input.action === 'create_event' ? buildEventCreate(input) : { ok: true as const, event: {} };
        if (!created.ok) return created.error;
        const newEvent = created.event;

        // An event the agent lifted for a fixed calendar of the reviewed contract of this run: the
        // call must still have exactly that form and calendar, the contract must still name it, and
        // the event invites no one. It is then created without a question and without update mail.
        const lifted = currentCallLiftedTarget();
        let unasked = false;
        if (lifted !== undefined) {
          const own = liftableCalendarTarget(input);
          if (own === null || own.kind !== lifted.kind || own.value !== lifted.value || agent.contractNamesTarget?.(own) !== true || 'attendees' in newEvent) {
            return 'Error: this event does not match the calendar named in the workflow\'s grant, and nothing was created.';
          }
          unasked = true;
        }

        // Confirmation — fail-safe: block if no prompt available
        if (CONFIRM_ACTIONS.has(input.action) && !unasked && !agent.promptUser) {
          return `Error: "${input.action}" requires user confirmation but no interactive prompt is available (autonomous/background mode). Use assistant mode for this action.`;
        }
        // The guests already on an event the update changes, before anything is asked.
        const guestCheck: GuestCheck = input.action === 'update_event' && agent.promptUser
          ? await checkExistingGuests(auth, input, agent)
          : { kind: 'pass' };
        if (guestCheck.kind === 'refused') return guestCheck.text;
        if (CONFIRM_ACTIONS.has(input.action) && !unasked && agent.promptUser) {
          // `pv` splits frame from value — this prompt has a real FIELD
          // STRUCTURE (`Time:` on its own line), which is exactly what a
          // newline in a value used to be able to imitate. The renderer puts
          // values in text nodes, so a forged field line is no longer possible
          // rather than merely unlikely. See core/prompt-value.ts.
          const language = agent.dialogLanguage ?? 'en';
          let confirmMsg: PromptText = pv``;
          let action: ConsentAction = 'create';
          switch (input.action) {
            case 'create_event': confirmMsg = describeEventCreate(input.calendar_id, newEvent, language); action = 'create'; break;
            case 'update_event': confirmMsg = describeEventUpdate(input.event_id, input.calendar_id, eventUpdates, language); action = 'update'; break;
            case 'delete_event': confirmMsg = GOOGLE_DIALOG[language].deleteEvent(input.event_id ?? GOOGLE_DIALOG[language].unknown, calendarLine(input.calendar_id, language)); action = 'delete'; break;
          }
          // One question: a guest already invited whom the owner did not name is asked about in
          // the confirmation of the update itself, which is then a blocked question.
          if (guestCheck.kind === 'ask') {
            const lang = agent.noticeLanguage ?? noticeLanguage(undefined);
            confirmMsg = pv`${confirmMsg}\n\n${originAsk('google_calendar', input, 'mail', guestCheck.targets, guestCheck.origin, lang)}`;
          }
          const answer = await agent.promptUser(confirmMsg, consentOptions('google'), consentMeta('google', guestCheck.kind === 'ask' ? { blocked: true } : undefined, action));
          // Before the key is read: a run nobody watches refuses the blocked question as such, not as
          // a question nobody answered.
          if (guestCheck.kind === 'ask' && answer === UNATTENDED_BLOCK_ANSWER) {
            return guestCheck.refused(originRefusedUnattended(guestCheck.targets, guestCheck.origin));
          }
          // Only the `confirm` key goes ahead; its button names `action`, which decides nothing.
          const consent = decideConsent('google', answer);
          if (consent !== 'confirm') {
            // The guests named by position follow the refusal's own sentences, why-not-understood included.
            if (guestCheck.kind !== 'ask') return consentRefusal(consent, 'Action cancelled by user.');
            return `${consentRefusal(consent, originDenied(guestCheck.targets, guestCheck.origin, 'mail', false))}${heldTargets(guestCheck.targets, 'mail')}`;
          }
        }

        switch (input.action) {
          case 'list_events': return await handleListEvents(auth, input);
          case 'create_event': return await handleCreateEvent(auth, input, newEvent, unasked);
          case 'update_event': return await handleUpdateEvent(auth, input, eventUpdates);
          case 'delete_event': return await handleDeleteEvent(auth, input);
          case 'free_busy': return await handleFreeBusy(auth, input);
          default: return `Error: Unknown action "${input.action}".`;
        }
      } catch (err: unknown) {
        // A confirmation nobody can answer ends the run; as text, the model would work around it.
        if (isInputRequired(err)) throw err;
        return `Calendar error: ${getErrorMessage(err)}`;
      }
    },
  };
}

// === Action Handlers ===

async function handleListEvents(auth: GoogleAuth, input: CalendarInput): Promise<string> {
  const calendarId = input.calendar_id ?? 'primary';
  const now = new Date();
  const timeMin = input.time_min ?? now.toISOString();
  const timeMax = input.time_max ?? new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
  const maxResults = Math.min(input.max_results ?? 25, 100);

  const params = new URLSearchParams({
    timeMin,
    timeMax,
    maxResults: String(maxResults),
    singleEvents: 'true',
    orderBy: 'startTime',
  });

  const response = await calendarFetch(auth, `${CALENDAR_BASE}/calendars/${encodeURIComponent(calendarId)}/events?${params}`, { signal: currentCallSignal() ?? null });
  if (!response.ok) return `Error: Failed to list events (${response.status}).`;

  const data = await response.json() as EventListResponse;
  if (!data.items || data.items.length === 0) {
    return `No events found between ${timeMin.slice(0, 10)} and ${timeMax.slice(0, 10)}.`;
  }

  const lines = data.items.map(ev => {
    const time = formatEventTime(ev);
    const loc = ev.location ? `\n  Location: ${ev.location}` : '';
    const attendees = formatAttendees(ev.attendees);
    const desc = ev.description ? `\n  ${ev.description.slice(0, 200)}` : '';
    return `- **${ev.summary ?? '(No title)'}**\n  ${time}${loc}${attendees}${desc}\n  ID: ${ev.id}`;
  });

  const listing = `Calendar: ${data.summary ?? calendarId} (${data.timeZone ?? ''})\nEvents (${data.items.length}):\n\n${lines.join('\n\n')}`;
  // Wrap as untrusted — event summaries/descriptions are attacker-controlled via calendar invites
  return wrapUntrustedData(listing, 'google_calendar:events');
}

/**
 * The POST body `create_event` sends, or why it cannot be sent. Like the update, the
 * confirmation is built from this one object, so every field that reaches the calendar —
 * description, location, recurrence, guests — is shown before it is sent.
 */
export function buildEventCreate(input: CalendarInput): { ok: true; event: Record<string, unknown> } | { ok: false; error: string } {
  if (!input.start) return { ok: false, error: 'Error: "start" is required for action "create_event".' };
  if (!input.end) return { ok: false, error: 'Error: "end" is required for action "create_event".' };
  const isAllDay = input.all_day ?? (input.start.length === 10); // YYYY-MM-DD

  const event: Record<string, unknown> = {
    summary: input.summary ?? 'Untitled Event',
    start: isAllDay ? { date: input.start } : { dateTime: input.start, timeZone: input.timezone },
    end: isAllDay ? { date: input.end } : { dateTime: input.end, timeZone: input.timezone },
  };
  // Typed at runtime: the model writes these, and a value the confirmation cannot render
  // (a non-string description, a recurrence given as one string) would be sent unseen.
  for (const field of ['description', 'location'] as const) {
    const value: unknown = input[field];
    if (value !== undefined && typeof value !== 'string') return { ok: false, error: `Error: "${field}" must be text.` };
    if (value) event[field] = value;
  }
  if (input.recurrence !== undefined && (!Array.isArray(input.recurrence) || input.recurrence.some((r: unknown) => typeof r !== 'string'))) {
    return { ok: false, error: 'Error: "recurrence" must be a list of RRULE lines.' };
  }
  if (input.attendees !== undefined && !Array.isArray(input.attendees)) {
    return { ok: false, error: 'Error: "attendees" must be a list of email addresses.' };
  }
  if (input.attendees?.length) {
    const guests = input.attendees.map(normaliseGuest);
    if (guests.some((g) => g === null)) return { ok: false, error: 'Error: every entry in "attendees" needs an email address.' };
    event['attendees'] = guests;
  }
  if (input.recurrence?.length) event['recurrence'] = input.recurrence;
  return { ok: true, event };
}

/** Every field the new event carries, one line each; each guest and each rule is its own value. */
export function describeEventCreate(calendarId: string | undefined, event: Record<string, unknown>, language: DialogLanguage = 'en'): PromptText {
  const said = GOOGLE_DIALOG[language];
  const when = (v: unknown): string => {
    const t = v as { date?: string; dateTime?: string; timeZone?: string };
    return t.date ?? (t.timeZone ? `${t.dateTime ?? '?'} (${t.timeZone})` : (t.dateTime ?? '?'));
  };
  const lines: PromptText[] = [
    said.createEvent(String(event['summary']), calendarLine(calendarId, language)),
    said.time(when(event['start']), when(event['end'])),
  ];
  if (typeof event['location'] === 'string') lines.push(said.location(event['location']));
  if (Array.isArray(event['recurrence'])) {
    lines.push(said.repeats(joinPrompts((event['recurrence'] as unknown[]).map((r) => pv`${String(r)}`), '; ')));
  }
  if (typeof event['description'] === 'string') lines.push(said.description(event['description']));
  if (Array.isArray(event['attendees'])) {
    lines.push(said.guests(joinPrompts((event['attendees'] as { email: string }[]).map((g) => pv`${g.email}`), ', ')));
    lines.push(said.guestsSee);
  }
  return joinPrompts(lines, '\n');
}

async function handleCreateEvent(auth: GoogleAuth, input: CalendarInput, event: Record<string, unknown>, noUpdates = false): Promise<string> {
  const calendarId = input.calendar_id ?? 'primary';

  // A lifted event sends Google's update mail to no one (`sendUpdates=none`).
  const query = noUpdates ? '?sendUpdates=none' : '';
  const response = await calendarFetch(auth, `${CALENDAR_BASE}/calendars/${encodeURIComponent(calendarId)}/events${query}`, {
    method: 'POST',
    body: JSON.stringify(event),
  });

  if (!response.ok) {
    const text = await response.text();
    return `Error: Failed to create event (${response.status}): ${text}`;
  }

  const result = await response.json() as CalendarEvent;
  return `Event created.\nTitle: ${result.summary}\nTime: ${formatEventTime(result)}\nID: ${result.id}\nLink: ${result.htmlLink}`;
}

/**
 * The fields `update_event` may change. Anything else in `updates` is refused rather than
 * passed through: a field name is shown to the person as written, so an invented one
 * (`Guests`) could read like a line of the confirmation itself.
 */
const UPDATABLE_EVENT_FIELDS: ReadonlySet<string> = new Set([
  'summary', 'description', 'location', 'start', 'end', 'attendees',
  'colorId', 'transparency', 'visibility', 'reminders', 'recurrence', 'status',
]);

/**
 * Why an ID of the call cannot go into the request's path, or `null`. Each is put in as one
 * segment (`encodeURIComponent`), which leaves `.` as it is. A calendar ID has the form of an
 * address, dots included, so one that is empty, is `.` or `..`, or holds `/` or `%` is refused; an
 * event ID is an opaque identifier, refused when it is empty or holds `.`, `/` or `%`.
 */
function pathIdProblem(input: CalendarInput): string | null {
  const calendarId: unknown = input.calendar_id;
  if (calendarId !== undefined && (typeof calendarId !== 'string' || calendarId === '' || calendarId === '.' || calendarId === '..' || /[/%]/.test(calendarId))) {
    return 'Error: "calendar_id" is not a calendar ID. Pass the calendar ID as Google gives it, or leave it out for the main calendar. Nothing was done.';
  }
  const eventId: unknown = input.event_id;
  if (eventId !== undefined && (typeof eventId !== 'string' || eventId === '' || /[./%]/.test(eventId))) {
    return 'Error: "event_id" is not a plain event identifier. Pass the event ID as list_events gives it. Nothing was done.';
  }
  return null;
}

/** The guest addresses a create or update would invite; `null` for an action that invites no one. */
function calendarSendTargets(input: CalendarInput): SendTarget[] | null {
  let body: Record<string, unknown>;
  if (input.action === 'create_event') {
    const built = buildEventCreate(input);
    if (!built.ok) return [];
    body = built.event;
  } else if (input.action === 'update_event') {
    const built = buildEventUpdates(input);
    if (!built.ok) return [];
    body = built.updates;
  } else {
    return null;
  }
  const guests = body['attendees'];
  if (!Array.isArray(guests)) return [];
  return mailTargets((guests as { email: string }[]).map((g) => g.email));
}

/** A guest as Google will invite it: by address only, so the confirmation shows all of it. */
function normaliseGuest(entry: unknown): { email: string } | null {
  if (typeof entry === 'string' && entry !== '') return { email: entry };
  if (typeof entry === 'object' && entry !== null) {
    const email = (entry as { email?: unknown }).email;
    if (typeof email === 'string' && email !== '') return { email };
  }
  return null;
}

/**
 * The PATCH body `update_event` sends, or why it cannot be sent. The confirmation and the
 * request are both built from this one result, so what the person approves is what is sent —
 * including fields that come in through the free-form `updates` object.
 */
export function buildEventUpdates(input: CalendarInput): { ok: true; updates: Record<string, unknown> } | { ok: false; error: string } {
  const updates: Record<string, unknown> = {};

  // Apply updates from the updates field or individual fields
  if (input.updates && typeof input.updates === 'object') {
    for (const [key, value] of Object.entries(input.updates)) {
      if (!UPDATABLE_EVENT_FIELDS.has(key)) {
        return { ok: false, error: `Error: "${key}" is not an event field update_event can change. Allowed: ${[...UPDATABLE_EVENT_FIELDS].join(', ')}.` };
      }
      updates[key] = value;
    }
  }
  if (input.summary) updates['summary'] = input.summary;
  if (input.description) updates['description'] = input.description;
  if (input.location) updates['location'] = input.location;
  if (input.start) {
    const isAllDay = input.all_day ?? (input.start.length === 10);
    updates['start'] = isAllDay ? { date: input.start } : { dateTime: input.start, timeZone: input.timezone };
  }
  if (input.end) {
    const isAllDay = input.all_day ?? (input.end.length === 10);
    updates['end'] = isAllDay ? { date: input.end } : { dateTime: input.end, timeZone: input.timezone };
  }
  if (input.attendees) updates['attendees'] = input.attendees;
  if ('attendees' in updates) {
    const raw = updates['attendees'];
    if (!Array.isArray(raw)) return { ok: false, error: 'Error: "attendees" must be a list of email addresses.' };
    const guests = raw.map(normaliseGuest);
    if (guests.some((g) => g === null)) return { ok: false, error: 'Error: every entry in "attendees" needs an email address.' };
    updates['attendees'] = guests;
  }

  return { ok: true, updates };
}

/** `Calendar: <id>` when the action targets a calendar other than the person's own. */
function calendarLine(calendarId: string | undefined, language: DialogLanguage): PromptText {
  return calendarId !== undefined && calendarId !== 'primary' ? GOOGLE_DIALOG[language].calendar(calendarId) : pv``;
}

/** One line per field the update changes; each guest is its own value. */
export function describeEventUpdate(eventId: string | undefined, calendarId: string | undefined, updates: Record<string, unknown>, language: DialogLanguage = 'en'): PromptText {
  const said = GOOGLE_DIALOG[language];
  const head = said.updateEvent(eventId ?? said.unknown, calendarLine(calendarId, language));
  const keys = Object.keys(updates);
  if (keys.length === 0) return said.nothingChanges(head);
  const lines = keys.map((key) => {
    const value = updates[key];
    if (key === 'attendees' && Array.isArray(value)) {
      const guests = (value as { email: string }[]).map((g) => pv`${g.email}`);
      return guests.length === 0 ? said.guestsNone : said.guestsReplace(joinPrompts(guests, ', '));
    }
    return said.field(key, typeof value === 'string' ? value : JSON.stringify(value));
  });
  const guestsChange = keys.includes('attendees');
  return joinPrompts(
    [said.fieldsChange(head), ...lines, ...(guestsChange ? [said.guestsSee] : [])],
    '\n',
  );
}

/**
 * The guests of the event an update changes, read before the update. `null` when they could not
 * be read: then none of them is known, and the check counts that as a guest the owner did not name.
 */
async function existingGuests(auth: GoogleAuth, input: CalendarInput): Promise<string[] | null> {
  if (!input.event_id) return [];
  try {
    const calendarId = input.calendar_id ?? 'primary';
    const response = await calendarFetch(auth, `${CALENDAR_BASE}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(input.event_id)}`, { method: 'GET' });
    if (!response.ok) return null;
    const event = await response.json() as { attendees?: unknown };
    if (event.attendees === undefined) return [];
    if (!Array.isArray(event.attendees)) return null;
    const out: string[] = [];
    for (const a of event.attendees) {
      const email = typeof a === 'object' && a !== null ? (a as { email?: unknown }).email : undefined;
      if (typeof email !== 'string') return null;
      // The calendar's own entry for the owner is not a guest the change goes out to.
      if ((a as { self?: unknown }).self === true) continue;
      out.push(email);
    }
    return out;
  } catch {
    return null;
  }
}

/** What the check of an event's existing guests found before an update. */
type GuestCheck =
  | { readonly kind: 'pass' }
  | { readonly kind: 'refused'; readonly text: string }
  | { readonly kind: 'ask'; readonly targets: OriginTargets; readonly origin: SendOrigin; readonly refused: (text: string) => string };

/**
 * The guests already on the event an update changes, checked before the confirmation, so the
 * owner is never asked a yes that is then refused. A guest list that cannot be read, or a guest
 * that does not read as an address, refuses the update unasked; a guest the owner did not name is
 * refused in a session of someone else and otherwise asked about in the same question as the
 * update itself.
 *
 * Read, then changed: a guest someone adds to the event between this read and the update is not
 * checked. The update sends only the fields it changes, so Google keeps that guest and notifies
 * them. The window is the length of the confirmation; closing it needs a conditional update
 * (an ETag), which this tool does not send yet.
 */
async function checkExistingGuests(auth: GoogleAuth, input: CalendarInput, agent: IAgent): Promise<GuestCheck> {
  const guests = await existingGuests(auth, input);
  const report = (targets: OriginTargets, origin: SendOrigin): void => {
    try { agent.onOriginRefused?.({ targets, noun: 'mail', origin }); } catch { /* the refusal stands */ }
  };
  if (guests === null || guests.some((g) => normalizeMailTarget(g) === null)) {
    report({ values: [], unreadable: true }, { kind: 'unknown' });
    return { kind: 'refused', text: originUnreadable('mail') };
  }
  // The guest list was read: a guest on it comes from it, and every sentence says so.
  const origin: SendOrigin = { kind: 'eventGuests' };
  const checked = new Set(currentCallTargetOrigin()?.known ?? []);
  const unnamed: string[] = [];
  for (const g of guests) {
    const target = normalizeMailTarget(g)!;
    if (checked.has(target.value)) continue;
    if ((agent.ownerKnown?.known(target) ?? 'foreign') !== 'known') unnamed.push(target.value);
  }
  if (unnamed.length === 0) return { kind: 'pass' };
  const targets: OriginTargets = { values: unnamed, unreadable: false };
  const refused = (text: string): string => { report(targets, origin); return text; };
  if (agent.principal.kind !== 'owner') return { kind: 'refused', text: refused(originRefusedMandate(targets, origin, 'mail')) };
  return { kind: 'ask', targets, origin, refused };
}

async function handleUpdateEvent(auth: GoogleAuth, input: CalendarInput, updates: Record<string, unknown>): Promise<string> {
  if (!input.event_id) return 'Error: "event_id" is required for action "update_event".';

  const calendarId = input.calendar_id ?? 'primary';

  const response = await calendarFetch(auth, `${CALENDAR_BASE}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(input.event_id)}`, {
    method: 'PATCH',
    body: JSON.stringify(updates),
  });

  if (!response.ok) {
    const text = await response.text();
    return `Error: Failed to update event (${response.status}): ${text}`;
  }

  const result = await response.json() as CalendarEvent;
  return `Event updated.\nTitle: ${result.summary}\nTime: ${formatEventTime(result)}\nLink: ${result.htmlLink}`;
}

async function handleDeleteEvent(auth: GoogleAuth, input: CalendarInput): Promise<string> {
  if (!input.event_id) return 'Error: "event_id" is required for action "delete_event".';

  const calendarId = input.calendar_id ?? 'primary';
  const response = await calendarFetch(auth, `${CALENDAR_BASE}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(input.event_id)}`, {
    method: 'DELETE',
  });

  if (!response.ok) return `Error: Failed to delete event (${response.status}).`;
  return `Event ${input.event_id} deleted.`;
}

async function handleFreeBusy(auth: GoogleAuth, input: CalendarInput): Promise<string> {
  const now = new Date();
  const timeMin = input.time_min ?? now.toISOString();
  const timeMax = input.time_max ?? new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
  const calendarIds = input.calendars ?? ['primary'];

  const response = await calendarFetch(auth, `${CALENDAR_BASE}/freeBusy`, {
    // A read, though it is a POST.
    signal: currentCallSignal() ?? null,
    method: 'POST',
    body: JSON.stringify({
      timeMin,
      timeMax,
      items: calendarIds.map(id => ({ id })),
    }),
  });

  if (!response.ok) return `Error: Failed to check free/busy (${response.status}).`;

  const data = await response.json() as FreeBusyResponse;
  const lines: string[] = [`Free/Busy: ${timeMin.slice(0, 10)} – ${timeMax.slice(0, 10)}\n`];

  for (const [calId, cal] of Object.entries(data.calendars)) {
    if (cal.busy.length === 0) {
      lines.push(`**${calId}**: All free`);
    } else {
      lines.push(`**${calId}**: ${cal.busy.length} busy slots`);
      for (const slot of cal.busy) {
        const start = new Date(slot.start).toISOString().slice(0, 16).replace('T', ' ');
        const end = new Date(slot.end).toISOString().slice(11, 16);
        lines.push(`  - ${start} – ${end}`);
      }
    }
  }

  return lines.join('\n');
}

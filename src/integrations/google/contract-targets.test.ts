import { describe, it, expect } from 'vitest';
import { resolveContractTargets, type TargetFetch } from './contract-targets.js';
import type { GoogleAuth } from './google-auth.js';

/**
 * The grant dialog's read of each fixed target: its name and owner as Google says them now, and
 * only a file or a calendar the connected account owns. The network is a stub keyed by URL.
 */

const SHEET = 'NamedSheet_0123456789abc';
const CAL = 'team-plan@group.calendar.google.com';
const auth = {} as GoogleAuth;

function answering(map: Record<string, { status?: number; body: unknown }>): { fetch: TargetFetch; urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    fetch: async (url) => {
      urls.push(url);
      const hit = Object.entries(map).find(([k]) => url.includes(k));
      if (hit === undefined) return new Response('not found', { status: 404 });
      return new Response(JSON.stringify(hit[1].body), { status: hit[1].status ?? 200 });
    },
  };
}

describe('resolving fixed targets for the grant dialog', () => {
  it('names an owned file and an owned calendar', async () => {
    const { fetch } = answering({
      [`/files/${SHEET}`]: { body: { id: SHEET, name: 'Monthly\u0000 numbers', mimeType: 'application/vnd.google-apps.spreadsheet', ownedByMe: true, owners: [{ emailAddress: 'owner@example.invalid' }] } },
      [`/calendarList/${encodeURIComponent(CAL)}`]: { body: { id: CAL, summary: 'Team plan', accessRole: 'owner' } },
    });
    expect(await resolveContractTargets(auth, { documents: [SHEET], calendars: [CAL] }, fetch)).toEqual({
      ok: true,
      rows: [
        { kind: 'document', id: SHEET, name: 'Monthly numbers', owner: 'owner@example.invalid' },
        { kind: 'calendar', id: CAL, name: 'Team plan', owner: '' },
      ],
    });
  });

  it('refuses a file shared with the account but not owned by it', async () => {
    const { fetch } = answering({ [`/files/${SHEET}`]: { body: { id: SHEET, name: 'x', mimeType: 'application/vnd.google-apps.spreadsheet', ownedByMe: false, owners: [{ emailAddress: 'other@example.invalid' }] } } });
    expect(await resolveContractTargets(auth, { documents: [SHEET], calendars: [] }, fetch)).toEqual({ ok: false, error: 'File #1 is not owned by the connected Google account. Only your own files can be named.' });
  });

  it('refuses a file that is not a spreadsheet', async () => {
    const { fetch } = answering({ [`/files/${SHEET}`]: { body: { id: SHEET, name: 'x', mimeType: 'application/vnd.google-apps.document', ownedByMe: true } } });
    expect(await resolveContractTargets(auth, { documents: [SHEET], calendars: [] }, fetch)).toEqual({ ok: false, error: 'File #1 is not a Google spreadsheet. Only spreadsheets can be named.' });
  });

  it('refuses a calendar the account may only write to', async () => {
    const { fetch } = answering({ [`/calendarList/${encodeURIComponent(CAL)}`]: { body: { id: CAL, summary: 'x', accessRole: 'writer' } } });
    expect(await resolveContractTargets(auth, { documents: [], calendars: [CAL] }, fetch)).toEqual({ ok: false, error: 'Calendar #1 is not owned by the connected Google account. Only your own calendars can be named.' });
  });

  it('refuses a file Google cannot find, and an answer for another ID', async () => {
    expect(await resolveContractTargets(auth, { documents: [SHEET], calendars: [] }, answering({}).fetch)).toEqual({ ok: false, error: 'File #1 cannot be read in the connected Google account (404).' });
    const other = answering({ [`/files/${SHEET}`]: { body: { id: 'Other_0123456789abc', ownedByMe: true } } });
    expect(await resolveContractTargets(auth, { documents: [SHEET], calendars: [] }, other.fetch)).toEqual({ ok: false, error: 'File #1 cannot be read in the connected Google account.' });
  });

  it('reads each ID escaped into its own path', async () => {
    const { fetch, urls } = answering({});
    await resolveContractTargets(auth, { documents: [], calendars: [CAL] }, fetch);
    expect(urls).toEqual([`https://www.googleapis.com/calendar/v3/users/me/calendarList/${encodeURIComponent(CAL)}?fields=id,summary,accessRole`]);
  });
});

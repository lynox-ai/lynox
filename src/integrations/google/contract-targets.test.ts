import { describe, it, expect } from 'vitest';
import { readSheetList, resolveContractTargets, type TargetFetch } from './contract-targets.js';
import type { GoogleAuth } from './google-auth.js';

/**
 * The grant dialog's read of each fixed target: its name and owner as Google says them now, and
 * only a file or a calendar the connected account owns and shares with no one. The network is a
 * stub keyed by URL.
 */

const SHEET = 'NamedSheet_0123456789abc';
const CAL = 'team-plan@group.calendar.google.com';
const auth = { grantEmail: 'owner@example.invalid' } as unknown as GoogleAuth;

function answering(map: Record<string, { status?: number; body: unknown }>): { fetch: TargetFetch; urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    fetch: async (url) => {
      urls.push(url);
      // The longest key the URL contains: a file's revisions are read under the file's own path.
      const hit = Object.entries(map).filter(([k]) => url.includes(k)).sort(([a], [b]) => b.length - a.length)[0];
      if (hit === undefined) return new Response('not found', { status: 404 });
      return new Response(JSON.stringify(hit[1].body), { status: hit[1].status ?? 200 });
    },
  };
}

const SPREADSHEET = 'application/vnd.google-apps.spreadsheet';
const ME = 'owner@example.invalid';
const LIST = `/calendarList/${encodeURIComponent(CAL)}`;
const ACL = `/calendars/${encodeURIComponent(CAL)}/acl`;
const ownAcl = { items: [{ role: 'owner', scope: { type: 'user', value: ME } }, { role: 'freeBusyReader', scope: { type: 'domain', value: 'example.invalid' } }] };
const ownFile = { id: SHEET, name: 'Monthly\u0000 numbers', mimeType: SPREADSHEET, ownedByMe: true, shared: false, owners: [{ emailAddress: ME }] };
const ownCal = { id: CAL, summary: 'Team plan', accessRole: 'owner', dataOwner: ME };
const REVISIONS = `/files/${SHEET}/revisions`;
const unpublished = { revisions: [{ id: '1', published: false }, { id: '2', published: false }] };

describe('resolving fixed targets for the grant dialog', () => {
  it('names an owned, unshared file and an owned, unshared calendar, each with its owner', async () => {
    const { fetch } = answering({ [`/files/${SHEET}`]: { body: ownFile }, [REVISIONS]: { body: unpublished }, [LIST]: { body: ownCal }, [ACL]: { body: ownAcl } });
    expect(await resolveContractTargets(auth, { documents: [SHEET], calendars: [CAL] }, fetch)).toEqual({
      ok: true,
      rows: [
        { kind: 'document', id: SHEET, name: 'Monthly numbers', owner: ME },
        { kind: 'calendar', id: CAL, name: 'Team plan', owner: ME },
      ],
    });
  });

  it('refuses a file shared with the account but not owned by it', async () => {
    const { fetch } = answering({ [`/files/${SHEET}`]: { body: { ...ownFile, ownedByMe: false, owners: [{ emailAddress: 'other@example.invalid' }] } } });
    expect(await resolveContractTargets(auth, { documents: [SHEET], calendars: [] }, fetch)).toEqual({ ok: false, error: 'File #1 is not owned by the connected Google account. Only your own files can be named.' });
  });

  it('refuses an owned file shared with anyone, and one whose sharing Google does not say', async () => {
    for (const shared of [true, undefined]) {
      const { fetch } = answering({ [`/files/${SHEET}`]: { body: { ...ownFile, shared } } });
      expect(await resolveContractTargets(auth, { documents: [SHEET], calendars: [] }, fetch), String(shared)).toEqual({ ok: false, error: 'File #1 is shared with others. Only a spreadsheet no one else can open can be named.' });
    }
  });

  it('refuses an owned, unshared file published to the web, on any of its revisions', async () => {
    const { fetch } = answering({ [`/files/${SHEET}`]: { body: ownFile }, [REVISIONS]: { body: { revisions: [{ id: '1', published: true }, { id: '2', published: false }] } } });
    expect(await resolveContractTargets(auth, { documents: [SHEET], calendars: [] }, fetch)).toEqual({ ok: false, error: 'File #1 is published to the web, or Google does not say whether it is. Only a spreadsheet no one else can open can be named.' });
  });

  it('refuses a file whose revisions cannot be read in full: an error, no list, a revision without the flag, an answer that is not JSON, an endless list', async () => {
    const answers: Array<[string, Record<string, { status?: number; body: unknown }>]> = [
      ['403', { [REVISIONS]: { status: 403, body: {} } }],
      ['no list', { [REVISIONS]: { body: {} } }],
      ['no flag', { [REVISIONS]: { body: { revisions: [{ id: '1' }] } } }],
      ['flag not a boolean', { [REVISIONS]: { body: { revisions: [{ id: '1', published: 'false' }] } } }],
      ['empty page token', { [REVISIONS]: { body: { ...unpublished, nextPageToken: '' } } }],
      ['page token not a string', { [REVISIONS]: { body: { ...unpublished, nextPageToken: 5 } } }],
      ['a revision that is null', { [REVISIONS]: { body: { revisions: [null, { id: '2', published: false }] } } }],
      ['endless', { [REVISIONS]: { body: { ...unpublished, nextPageToken: 'again' } } }],
    ];
    for (const [what, revisions] of answers) {
      const { fetch } = answering({ [`/files/${SHEET}`]: { body: ownFile }, ...revisions });
      expect((await resolveContractTargets(auth, { documents: [SHEET], calendars: [] }, fetch)).ok, what).toBe(false);
    }
    // An endless list is read for twenty pages, then refused.
    const endless = answering({ [`/files/${SHEET}`]: { body: ownFile }, [REVISIONS]: { body: { ...unpublished, nextPageToken: 'again' } } });
    expect((await resolveContractTargets(auth, { documents: [SHEET], calendars: [] }, endless.fetch)).ok).toBe(false);
    expect(endless.urls.filter((u) => u.includes('/revisions?'))).toHaveLength(20);
    const notJson: TargetFetch = async (url) => new Response(url.includes('/revisions') ? 'not json' : JSON.stringify(ownFile), { status: 200 });
    expect((await resolveContractTargets(auth, { documents: [SHEET], calendars: [] }, notJson)).ok).toBe(false);
  });

  it('reads every page of revisions, and takes a file none of whose revisions is published', async () => {
    const { fetch, urls } = answering({
      [`/files/${SHEET}`]: { body: ownFile },
      [REVISIONS]: { body: { ...unpublished, nextPageToken: 'p2' } },
      [`${REVISIONS}?fields=${encodeURIComponent('nextPageToken,revisions(id,published)')}&pageSize=1000&pageToken=p2`]: { body: { revisions: [{ id: '3', published: false }] } },
    });
    expect((await resolveContractTargets(auth, { documents: [SHEET], calendars: [] }, fetch)).ok).toBe(true);
    expect(urls.filter((u) => u.includes('/revisions'))).toEqual([
      `https://www.googleapis.com/drive/v3/files/${SHEET}/revisions?fields=${encodeURIComponent('nextPageToken,revisions(id,published)')}&pageSize=1000`,
      `https://www.googleapis.com/drive/v3/files/${SHEET}/revisions?fields=${encodeURIComponent('nextPageToken,revisions(id,published)')}&pageSize=1000&pageToken=p2`,
    ]);
  });

  it('refuses a file published on a later page, and names the second of two files when it is the one published', async () => {
    const TOKEN = 'p/2 &x';
    const later = answering({
      [`/files/${SHEET}`]: { body: ownFile },
      [REVISIONS]: { body: { ...unpublished, nextPageToken: TOKEN } },
      [`pageToken=${encodeURIComponent(TOKEN)}`]: { body: { revisions: [{ id: '3', published: true }] } },
    });
    // The page-2 key is longer than the revisions path only through the escaped token: it is read under it.
    expect((await resolveContractTargets(auth, { documents: [SHEET], calendars: [] }, later.fetch)).ok).toBe(false);
    expect(later.urls.at(-1)).toContain(`&pageToken=${encodeURIComponent(TOKEN)}`);
    const SECOND = 'SecondSheet_0123456789abc';
    const two = answering({
      [`/files/${SHEET}`]: { body: ownFile }, [REVISIONS]: { body: unpublished },
      [`/files/${SECOND}`]: { body: { ...ownFile, id: SECOND } }, [`/files/${SECOND}/revisions`]: { body: { revisions: [{ id: '1', published: true }] } },
    });
    expect(await resolveContractTargets(auth, { documents: [SHEET, SECOND], calendars: [] }, two.fetch)).toEqual({ ok: false, error: 'File #2 is published to the web, or Google does not say whether it is. Only a spreadsheet no one else can open can be named.' });
  });

  it('a stopped run reads nothing more: before the first request, and after one in flight', async () => {
    const before = answering({ [`/files/${SHEET}`]: { body: ownFile }, [REVISIONS]: { body: unpublished } });
    await expect(resolveContractTargets(auth, { documents: [SHEET], calendars: [] }, before.fetch, AbortSignal.abort())).rejects.toThrow('stopped');
    expect(before.urls).toEqual([]);
    const stop = new AbortController();
    const during = answering({ [`/files/${SHEET}`]: { body: ownFile }, [REVISIONS]: { body: unpublished } });
    const stopping: TargetFetch = async (url, init) => { const res = await during.fetch(url, init); stop.abort(); return res; };
    await expect(resolveContractTargets(auth, { documents: [SHEET], calendars: [] }, stopping, stop.signal)).rejects.toThrow('stopped');
    expect(during.urls).toHaveLength(1);
  });

  it('refuses a file that is not a spreadsheet', async () => {
    const { fetch } = answering({ [`/files/${SHEET}`]: { body: { ...ownFile, mimeType: 'application/vnd.google-apps.document' } } });
    expect(await resolveContractTargets(auth, { documents: [SHEET], calendars: [] }, fetch)).toEqual({ ok: false, error: 'File #1 is not a Google spreadsheet. Only spreadsheets can be named.' });
  });

  it('refuses a calendar the account may only write to', async () => {
    const { fetch } = answering({ [LIST]: { body: { ...ownCal, accessRole: 'writer' } } });
    expect(await resolveContractTargets(auth, { documents: [], calendars: [CAL] }, fetch)).toEqual({ ok: false, error: 'Calendar #1 is not owned by the connected Google account. Only your own calendars can be named.' });
  });

  it('refuses a foreign calendar whose owner gave the account the owner role', async () => {
    const { fetch } = answering({ [LIST]: { body: { ...ownCal, dataOwner: 'other@example.invalid' } }, [ACL]: { body: ownAcl } });
    expect(await resolveContractTargets(auth, { documents: [], calendars: [CAL] }, fetch)).toEqual({ ok: false, error: 'Calendar #1 is not owned by the connected Google account. Only your own calendars can be named.' });
  });

  it('refuses an owner-role calendar without a data owner, and one whose account address is unknown', async () => {
    const noOwner = answering({ [LIST]: { body: { ...ownCal, dataOwner: undefined } }, [ACL]: { body: ownAcl } });
    expect((await resolveContractTargets(auth, { documents: [], calendars: [CAL] }, noOwner.fetch)).ok).toBe(false);
    const unknown = answering({ [LIST]: { body: ownCal }, [ACL]: { body: ownAcl } });
    expect((await resolveContractTargets({} as GoogleAuth, { documents: [], calendars: [CAL] }, unknown.fetch)).ok).toBe(false);
  });

  it("takes the account's own main calendar by its address, without a data owner", async () => {
    const MAIN = ME;
    const { fetch } = answering({
      [`/calendarList/${encodeURIComponent(MAIN)}`]: { body: { id: MAIN, summary: 'Me', accessRole: 'owner', primary: true } },
      [`/calendars/${encodeURIComponent(MAIN)}/acl`]: { body: ownAcl },
    });
    expect(await resolveContractTargets({} as GoogleAuth, { documents: [], calendars: [MAIN] }, fetch)).toEqual({ ok: true, rows: [{ kind: 'calendar', id: MAIN, name: 'Me', owner: ME }] });
  });

  it('refuses an owned calendar shared so that someone else reads its events, and one whose sharing cannot be read', async () => {
    for (const rule of [{ role: 'reader', scope: { type: 'user', value: 'other@example.invalid' } }, { role: 'writer', scope: { type: 'group', value: 'team@example.invalid' } }, { role: 'reader', scope: { type: 'default' } }, { role: 'owner', scope: { type: 'domain', value: 'example.invalid' } }, { role: 'commenter', scope: { type: 'user', value: 'other@example.invalid' } }, { role: 7, scope: { type: 'user', value: 'other@example.invalid' } }, { scope: { type: 'default' } }]) {
      const { fetch } = answering({ [LIST]: { body: ownCal }, [ACL]: { body: { items: [...ownAcl.items, rule] } } });
      expect(await resolveContractTargets(auth, { documents: [], calendars: [CAL] }, fetch), JSON.stringify(rule)).toEqual({ ok: false, error: 'Calendar #1 is shared with others. Only a calendar no one else can read can be named.' });
    }
    const unread = answering({ [LIST]: { body: ownCal }, [ACL]: { status: 403, body: {} } });
    expect((await resolveContractTargets(auth, { documents: [], calendars: [CAL] }, unread.fetch)).ok).toBe(false);
    const paged = answering({ [LIST]: { body: ownCal }, [ACL]: { body: { ...ownAcl, nextPageToken: 'p2' } } });
    expect((await resolveContractTargets(auth, { documents: [], calendars: [CAL] }, paged.fetch)).ok).toBe(false);
  });

  it('refuses a file Google cannot find, and an answer for another ID', async () => {
    expect(await resolveContractTargets(auth, { documents: [SHEET], calendars: [] }, answering({}).fetch)).toEqual({ ok: false, error: 'File #1 cannot be read in the connected Google account (404).' });
    const other = answering({ [`/files/${SHEET}`]: { body: { ...ownFile, id: 'Other_0123456789abc' } } });
    expect(await resolveContractTargets(auth, { documents: [SHEET], calendars: [] }, other.fetch)).toEqual({ ok: false, error: 'File #1 cannot be read in the connected Google account.' });
  });

  it('reads each ID escaped into its own path', async () => {
    const { fetch, urls } = answering({ [LIST]: { body: ownCal }, [ACL]: { body: ownAcl } });
    await resolveContractTargets(auth, { documents: [], calendars: [CAL] }, fetch);
    expect(urls).toEqual([
      `https://www.googleapis.com/calendar/v3/users/me/calendarList/${encodeURIComponent(CAL)}?fields=id,summary,accessRole,dataOwner,primary`,
      `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(CAL)}/acl?fields=items(role,scope(type,value)),nextPageToken`,
    ]);
  });
});

describe('the sheet a grant binds in a spreadsheet', () => {
  const SHEETS = `/spreadsheets/${SHEET}?fields`;
  const list = (...sheets: Array<[number | undefined, string]>) => ({ sheets: sheets.map(([sheetId, title]) => ({ properties: { ...(sheetId === undefined ? {} : { sheetId }), title } })) });
  const file = { [`/files/${SHEET}`]: { body: ownFile }, [REVISIONS]: { body: unpublished } };

  it('names the bound sheet by its current title, cleaned for display, read through the Sheets API', async () => {
    const { fetch, urls } = answering({ ...file, [SHEETS]: { body: list([0, 'Sheet1'], [7, 'Data\u0000 2026']) } });
    expect(await resolveContractTargets(auth, { documents: [SHEET], calendars: [], sheets: { [SHEET]: 7 } }, fetch)).toEqual({
      ok: true,
      rows: [{ kind: 'document', id: SHEET, name: 'Monthly numbers', owner: ME, sheet: 'Data 2026' }],
    });
    expect(urls).toContain(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET}?fields=${encodeURIComponent('sheets.properties(sheetId,title)')}`);
  });

  it('takes the first sheet, whose ID Google may leave out, as sheet 0', async () => {
    const { fetch } = answering({ ...file, [SHEETS]: { body: list([undefined, 'Sheet1'], [7, 'Data']) } });
    expect(await resolveContractTargets(auth, { documents: [SHEET], calendars: [], sheets: { [SHEET]: 0 } }, fetch)).toMatchObject({ ok: true, rows: [{ sheet: 'Sheet1' }] });
  });

  it('refuses a sheet ID the spreadsheet does not have, by the file\'s place and without quoting an ID', async () => {
    const { fetch } = answering({ ...file, [SHEETS]: { body: list([0, 'Sheet1']) } });
    const result = await resolveContractTargets(auth, { documents: [SHEET], calendars: [], sheets: { [SHEET]: 7 } }, fetch);
    expect(result).toEqual({ ok: false, error: 'File #1 has no sheet with the ID in its link. Copy the link again from the sheet\'s tab.' });
  });

  it('refuses a file the contract names without a sheet when the contract binds sheets', async () => {
    const { fetch, urls } = answering({ ...file, [SHEETS]: { body: list([7, 'Data']) } });
    expect(await resolveContractTargets(auth, { documents: [SHEET], calendars: [], sheets: {} }, fetch)).toEqual({ ok: false, error: "File #1 names no sheet. Paste the link of the sheet a run may write to, as the browser shows it on that sheet's tab (it ends in #gid= and a number)." });
    expect(urls.some((u) => u.includes('sheets.googleapis.com'))).toBe(false);
  });

  it.each([
    ['an error answer', { status: 403, body: {} }],
    ['no list', { body: {} }],
    ['a sheet without a title', { body: { sheets: [{ properties: { sheetId: 7 } }] } }],
    ['a sheet ID that is not a whole number', { body: { sheets: [{ properties: { sheetId: '7', title: 'Data' } }] } }],
    ['two sheets under one ID', { body: list([7, 'Data'], [7, 'Other']) }],
  ])('refuses the grant when the sheets come back as %s', async (_what, answer) => {
    const { fetch } = answering({ ...file, [SHEETS]: answer });
    expect(await resolveContractTargets(auth, { documents: [SHEET], calendars: [], sheets: { [SHEET]: 7 } }, fetch)).toEqual({ ok: false, error: 'File #1: its sheets cannot be read in the connected Google account. Check that the spreadsheet still exists and that the connected account can open it.' });
  });

  it('CONTROL: a contract without sheets reads no sheet list', async () => {
    const { fetch, urls } = answering(file);
    expect(await resolveContractTargets(auth, { documents: [SHEET], calendars: [] }, fetch)).toMatchObject({ ok: true });
    expect(urls.some((u) => u.includes('sheets.googleapis.com'))).toBe(false);
  });

  it('readSheetList gives the exact titles, and nothing for a run already stopped', async () => {
    const { fetch, urls } = answering({ [SHEETS]: { body: list([0, 'Sheet1'], [7, "Bob's"]) } });
    expect(await readSheetList(auth, SHEET, undefined, fetch)).toEqual([{ sheetId: 0, title: 'Sheet1' }, { sheetId: 7, title: "Bob's" }]);
    expect(await readSheetList(auth, SHEET, AbortSignal.abort(), fetch)).toBeNull();
    expect(urls).toHaveLength(1);
  });
});

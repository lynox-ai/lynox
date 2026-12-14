// === Fixed targets of a reviewed contract: what each ID names ===
//
// The grant dialog shows every fixed target by name and owner before a person accepts it, and
// the acceptance reads them again: what is accepted is what Google says now, not what the
// preview said a moment ago. Only a file or a calendar the connected account owns, and shares
// with no one, is taken (a file also not published to the web): a target the owner names must be
// the owner's alone.

import type { ContractTargets } from '../../types/capability-contract.js';
import { boundSheetId } from '../../types/capability-contract.js';
import type { GoogleAuth } from './google-auth.js';
import { googleFetch } from '../../core/connector-egress.js';

const DRIVE_BASE = 'https://www.googleapis.com/drive/v3';
const CALENDAR_BASE = 'https://www.googleapis.com/calendar/v3';
const SHEETS_BASE = 'https://sheets.googleapis.com/v4/spreadsheets';
const SPREADSHEET_TYPE = 'application/vnd.google-apps.spreadsheet';

/**
 * One target as the dialog shows it. `name` and `owner` are Google's, cleaned for display. `sheet`
 * is the current title of the sheet the grant binds in a spreadsheet, cleaned the same way; it is
 * only shown, the grant binds the sheet's ID.
 */
export interface ResolvedTarget {
  kind: 'document' | 'calendar';
  id: string;
  name: string;
  owner: string;
  sheet?: string | undefined;
}

/** A sheet of a spreadsheet as the Sheets API lists it: its stable ID and its current title, exactly as Google holds it. */
export interface SheetEntry {
  sheetId: number;
  title: string;
}

export type TargetResolution = { ok: true; rows: ResolvedTarget[] } | { ok: false; error: string };

/** What the resolver reads with; a test passes its own. */
export type TargetFetch = (url: string, init: RequestInit) => Promise<Response>;

/** Control and format characters become nothing, runs of space one space; capped for the dialog. */
function shown(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.normalize('NFC').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim();
  return [...cleaned].slice(0, 120).join('');
}

async function authorised(auth: GoogleAuth, stop?: AbortSignal): Promise<TargetFetch> {
  const token = await auth.getAccessToken();
  return (url, init) => googleFetch(url, {
    ...init,
    headers: { Authorization: `Bearer ${token}` },
    signal: stop === undefined ? AbortSignal.timeout(30_000) : AbortSignal.any([AbortSignal.timeout(30_000), stop]),
  }, auth.hostPolicy);
}

/** At most this many pages of revisions are read; a file with more counts as published. */
const REVISION_PAGES = 20;

/**
 * Whether no revision of a file is published to the web, as Drive lists them. Every page is read;
 * a failed read, an answer that is not a list, a revision without a `published` flag, or more
 * pages than `REVISION_PAGES` is `false`.
 */
async function unpublished(get: TargetFetch, id: string): Promise<boolean> {
  let pageToken: string | undefined;
  for (let page = 0; page < REVISION_PAGES; page++) {
    const query = `fields=${encodeURIComponent('nextPageToken,revisions(id,published)')}&pageSize=1000${pageToken === undefined ? '' : `&pageToken=${encodeURIComponent(pageToken)}`}`;
    const res = await get(`${DRIVE_BASE}/files/${encodeURIComponent(id)}/revisions?${query}`, { method: 'GET' });
    if (!res.ok) return false;
    let body: { revisions?: unknown; nextPageToken?: unknown };
    try { body = await res.json() as { revisions?: unknown; nextPageToken?: unknown }; } catch { return false; }
    if (!Array.isArray(body.revisions)) return false;
    if (!(body.revisions as Array<{ published?: unknown }>).every((r) => r !== null && typeof r === 'object' && r.published === false)) return false;
    if (body.nextPageToken === undefined) return true;
    if (typeof body.nextPageToken !== 'string' || body.nextPageToken === '') return false;
    pageToken = body.nextPageToken;
  }
  return false;
}

/**
 * The sheets of a spreadsheet, as the Sheets API lists them now; `null` when the list cannot be
 * read, is not a list, or holds an entry without a whole-number ID and a text title (a list Google
 * does not answer in full is not taken as a shorter one).
 */
async function sheetList(get: TargetFetch, id: string): Promise<SheetEntry[] | null> {
  const res = await get(`${SHEETS_BASE}/${encodeURIComponent(id)}?fields=${encodeURIComponent('sheets.properties(sheetId,title)')}`, { method: 'GET' });
  if (!res.ok) return null;
  let body: { sheets?: unknown };
  try { body = await res.json() as { sheets?: unknown }; } catch { return null; }
  if (!Array.isArray(body.sheets)) return null;
  const entries: SheetEntry[] = [];
  for (const sheet of body.sheets as Array<{ properties?: { sheetId?: unknown; title?: unknown } } | null>) {
    const props = sheet?.properties;
    // A listed sheet without an ID reads as 0: a JSON answer may leave a zero value out, and the
    // first sheet of a spreadsheet has ID 0. Two sheets under one ID refuse the list below.
    const sheetId = props?.sheetId === undefined ? 0 : props.sheetId;
    if (typeof sheetId !== 'number' || !Number.isSafeInteger(sheetId) || sheetId < 0 || typeof props?.title !== 'string') return null;
    // Two sheets under one ID is not an answer that says which sheet that ID is.
    if (entries.some((e) => e.sheetId === sheetId)) return null;
    entries.push({ sheetId, title: props.title });
  }
  return entries;
}

/**
 * The sheets of the spreadsheet `id`, read now with the connected account through the same
 * egress as every other read here; `null` when they cannot be read. `stop` is the run's own stop.
 */
export async function readSheetList(auth: GoogleAuth, id: string, stop?: AbortSignal, fetchImpl?: TargetFetch): Promise<SheetEntry[] | null> {
  if (stop?.aborted === true) return null;
  const read = fetchImpl ?? await authorised(auth, stop);
  try { return await sheetList(read, id); } catch { return null; }
}

/** A calendar ACL rule as Google lists it. */
interface AclRule { role?: unknown; scope?: { type?: unknown; value?: unknown } }

/**
 * Read each target from Google. Files through Drive: owned by the account (`ownedByMe`) and shared
 * with no one (`shared`). Calendars through the account's calendar list: the account's own
 * calendar (`primary`), or one whose data owner (`dataOwner`) is the connected account; an
 * `owner` role alone is a sharing right someone else can give, not ownership. A calendar shared
 * with anyone but the account is refused too, since a run writes text into it after reading
 * external content. Any target that cannot be read, or that fails, refuses the whole grant,
 * named by its place in the list.
 */
export async function resolveContractTargets(auth: GoogleAuth, targets: ContractTargets, fetchImpl?: TargetFetch, stop?: AbortSignal): Promise<TargetResolution> {
  // A run already stopped reads nothing, not even a token refresh.
  if (stop?.aborted === true) throw new Error('stopped');
  const read = fetchImpl ?? await authorised(auth, stop);
  // A stopped run reads nothing more: the next request throws, and so does one in flight.
  const get: TargetFetch = (url, init) => (stop?.aborted === true ? Promise.reject(new Error('stopped')) : read(url, init));
  // The connected account's address, as the grant recorded it: never from the request.
  const account = typeof auth.grantEmail === 'string' && auth.grantEmail !== '' ? auth.grantEmail.toLowerCase() : undefined;
  const rows: ResolvedTarget[] = [];
  for (const [at, id] of targets.documents.entries()) {
    const place = `File #${String(at + 1)}`;
    const res = await get(`${DRIVE_BASE}/files/${encodeURIComponent(id)}?fields=id,name,mimeType,ownedByMe,shared,owners(emailAddress)`, { method: 'GET' });
    if (!res.ok) return { ok: false, error: `${place} cannot be read in the connected Google account (${String(res.status)}).` };
    const file = await res.json() as { id?: unknown; name?: unknown; mimeType?: unknown; ownedByMe?: unknown; shared?: unknown; owners?: Array<{ emailAddress?: unknown }> };
    if (file.id !== id) return { ok: false, error: `${place} cannot be read in the connected Google account.` };
    // A spreadsheet only: a write to it is the one file write a fixed target lifts (Sheets write/append).
    if (file.mimeType !== SPREADSHEET_TYPE) return { ok: false, error: `${place} is not a Google spreadsheet. Only spreadsheets can be named.` };
    if (file.ownedByMe !== true) return { ok: false, error: `${place} is not owned by the connected Google account. Only your own files can be named.` };
    // Shared with anyone (a person, a group, the domain, or everyone with the link): whoever it is
    // shared with reads what a run writes. Absent counts as shared.
    if (file.shared !== false) return { ok: false, error: `${place} is shared with others. Only a spreadsheet no one else can open can be named.` };
    // Published to the web: anyone with the link reads it, and Google records that on the file's
    // revisions, not in `shared`. Any revision published, or revisions that cannot be read in full,
    // counts as published.
    if (!await unpublished(get, id)) return { ok: false, error: `${place} is published to the web, or Google does not say whether it is. Only a spreadsheet no one else can open can be named.` };
    // The sheet the grant binds, by its ID: it must exist in the file now. Its title is shown, not bound.
    const sheetId = targets.sheets === undefined ? undefined : boundSheetId(targets, id);
    if (targets.sheets !== undefined && sheetId === undefined) return { ok: false, error: `${place} names no sheet. Paste the link of the sheet a run may write to, as the browser shows it on that sheet's tab (it ends in #gid= and a number).` };
    let sheet: string | undefined;
    if (sheetId !== undefined) {
      const sheets = await sheetList(get, id);
      if (sheets === null) return { ok: false, error: `${place}: its sheets cannot be read in the connected Google account. Check that the spreadsheet still exists and that the connected account can open it.` };
      const bound = sheets.find((s) => s.sheetId === sheetId);
      if (bound === undefined) return { ok: false, error: `${place} has no sheet with the ID in its link. Copy the link again from the sheet's tab.` };
      sheet = shown(bound.title);
    }
    rows.push({ kind: 'document', id, name: shown(file.name), owner: shown(file.owners?.[0]?.emailAddress), ...(sheet === undefined ? {} : { sheet }) });
  }
  for (const [at, id] of targets.calendars.entries()) {
    const place = `Calendar #${String(at + 1)}`;
    const res = await get(`${CALENDAR_BASE}/users/me/calendarList/${encodeURIComponent(id)}?fields=id,summary,accessRole,dataOwner,primary`, { method: 'GET' });
    if (!res.ok) return { ok: false, error: `${place} is not in the calendar list of the connected Google account (${String(res.status)}).` };
    const cal = await res.json() as { id?: unknown; summary?: unknown; accessRole?: unknown; dataOwner?: unknown; primary?: unknown };
    if (typeof cal.id !== 'string' || cal.id.toLowerCase() !== id) return { ok: false, error: `${place} is not in the calendar list of the connected Google account.` };
    const notOwn = { ok: false as const, error: `${place} is not owned by the connected Google account. Only your own calendars can be named.` };
    if (cal.accessRole !== 'owner') return notOwn;
    // Ownership: the account's own calendar, or one whose data owner is the account. Without a
    // known account address only the account's own calendar can be shown to be its.
    const ownerAddress = cal.primary === true ? id
      : typeof cal.dataOwner === 'string' && account !== undefined && cal.dataOwner.toLowerCase() === account ? account
      : undefined;
    if (ownerAddress === undefined) return notOwn;
    const acl = await get(`${CALENDAR_BASE}/calendars/${encodeURIComponent(id)}/acl?fields=items(role,scope(type,value)),nextPageToken`, { method: 'GET' });
    if (!acl.ok) return { ok: false, error: `${place}: who it is shared with cannot be read (${String(acl.status)}).` };
    const rules = await acl.json() as { items?: unknown; nextPageToken?: unknown };
    if (!Array.isArray(rules.items) || rules.nextPageToken !== undefined) return { ok: false, error: `${place}: who it is shared with cannot be read.` };
    // Anyone but the account may hold only a role that shows no event text (`freeBusyReader`,
    // `none`); any other role, one Google adds later or one that is not a string, counts as shared.
    const self = new Set([ownerAddress, id, ...(account !== undefined ? [account] : [])]);
    const sharedWith = (rules.items as AclRule[]).some((r) => r.role !== 'freeBusyReader' && r.role !== 'none'
      && !(r.scope?.type === 'user' && typeof r.scope.value === 'string' && self.has(r.scope.value.toLowerCase())));
    if (sharedWith) return { ok: false, error: `${place} is shared with others. Only a calendar no one else can read can be named.` };
    rows.push({ kind: 'calendar', id, name: shown(cal.summary), owner: shown(ownerAddress) });
  }
  return { ok: true, rows };
}

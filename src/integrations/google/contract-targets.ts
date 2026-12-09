// === Fixed targets of a reviewed contract: what each ID names ===
//
// The grant dialog shows every fixed target by name and owner before a person accepts it, and
// the acceptance reads them again: what is accepted is what Google says now, not what the
// preview said a moment ago. Only a file or a calendar the connected account owns is taken. A
// file someone shared with the account, or a calendar it may only write to, is refused: a
// target the owner names must be the owner's.

import type { ContractTargets } from '../../types/capability-contract.js';
import type { GoogleAuth } from './google-auth.js';
import { googleFetch } from '../../core/connector-egress.js';

const DRIVE_BASE = 'https://www.googleapis.com/drive/v3';
const CALENDAR_BASE = 'https://www.googleapis.com/calendar/v3';
const SPREADSHEET_TYPE = 'application/vnd.google-apps.spreadsheet';

/** One target as the dialog shows it. `name` and `owner` are Google's, cleaned for display; a calendar's `owner` is empty (the account's own). */
export interface ResolvedTarget {
  kind: 'document' | 'calendar';
  id: string;
  name: string;
  owner: string;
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

async function authorised(auth: GoogleAuth): Promise<TargetFetch> {
  const token = await auth.getAccessToken();
  return (url, init) => googleFetch(url, {
    ...init,
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30_000),
  }, auth.hostPolicy);
}

/**
 * Read each target from Google. Files through Drive (`ownedByMe`), calendars through the
 * account's calendar list (`accessRole` `owner`). Any target that cannot be read, or that the
 * account does not own, refuses the whole grant, named by its place in the list.
 */
export async function resolveContractTargets(auth: GoogleAuth, targets: ContractTargets, fetchImpl?: TargetFetch): Promise<TargetResolution> {
  const get = fetchImpl ?? await authorised(auth);
  const rows: ResolvedTarget[] = [];
  for (const [at, id] of targets.documents.entries()) {
    const place = `File #${String(at + 1)}`;
    const res = await get(`${DRIVE_BASE}/files/${encodeURIComponent(id)}?fields=id,name,mimeType,ownedByMe,owners(emailAddress)`, { method: 'GET' });
    if (!res.ok) return { ok: false, error: `${place} cannot be read in the connected Google account (${String(res.status)}).` };
    const file = await res.json() as { id?: unknown; name?: unknown; mimeType?: unknown; ownedByMe?: unknown; owners?: Array<{ emailAddress?: unknown }> };
    if (file.id !== id) return { ok: false, error: `${place} cannot be read in the connected Google account.` };
    // A spreadsheet only: a write to it is the one file write a fixed target lifts (Sheets write/append).
    if (file.mimeType !== SPREADSHEET_TYPE) return { ok: false, error: `${place} is not a Google spreadsheet. Only spreadsheets can be named.` };
    if (file.ownedByMe !== true) return { ok: false, error: `${place} is not owned by the connected Google account. Only your own files can be named.` };
    rows.push({ kind: 'document', id, name: shown(file.name), owner: shown(file.owners?.[0]?.emailAddress) });
  }
  for (const [at, id] of targets.calendars.entries()) {
    const place = `Calendar #${String(at + 1)}`;
    const res = await get(`${CALENDAR_BASE}/users/me/calendarList/${encodeURIComponent(id)}?fields=id,summary,accessRole`, { method: 'GET' });
    if (!res.ok) return { ok: false, error: `${place} is not in the calendar list of the connected Google account (${String(res.status)}).` };
    const cal = await res.json() as { id?: unknown; summary?: unknown; accessRole?: unknown };
    if (typeof cal.id !== 'string' || cal.id.toLowerCase() !== id) return { ok: false, error: `${place} is not in the calendar list of the connected Google account.` };
    if (cal.accessRole !== 'owner') return { ok: false, error: `${place} is not owned by the connected Google account. Only your own calendars can be named.` };
    // The calendar list names no owner address; `accessRole: owner` is the account itself.
    rows.push({ kind: 'calendar', id, name: shown(cal.summary), owner: '' });
  }
  return { ok: true, rows };
}

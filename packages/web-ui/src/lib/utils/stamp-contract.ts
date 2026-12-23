import { tf, t } from '../i18n.svelte.js';
import { setApart } from './plan-takeover.js';
import { visible, type StampAllowed } from './workflow-stamp.js';

/**
 * A value of the contract between the marks the view draws as a box, written exactly: a value is
 * matched as written, so whitespace other than a single space between two characters (a run of
 * spaces, a leading or trailing one, a tab, a line break) is printed as its code point instead of
 * being folded away, as are the characters `visible` prints.
 */
export function exactApart(text: string): string {
	const shown = visible(text).replace(/\s/gu, (c: string, i: number, s: string) =>
		c === ' ' && i > 0 && i < s.length - 1 && s[i - 1] !== ' ' && s[i + 1] !== ' '
			? c
			: `<U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}>`);
	return setApart(shown);
}

/** The lines the view prints under a parameter for what its contract allows, one per facet. */
export function allowedLines(a: StampAllowed | null): string[] {
	if (a === null) return [];
	const lines: string[] = [];
	if (a.enum !== null) {
		lines.push(a.enum.length === 0
			? t('workflow_library.stamp.allowed_none')
			: tf('workflow_library.stamp.allowed_list', { values: a.enum.map((v) => exactApart(String(v))).join(', ') }));
	}
	if (a.regex !== null) lines.push(tf('workflow_library.stamp.allowed_pattern', { pattern: exactApart(a.regex) }));
	if (a.min !== null && a.max !== null) {
		lines.push(tf('workflow_library.stamp.allowed_range', { min: exactApart(String(a.min)), max: exactApart(String(a.max)) }));
	} else if (a.min !== null) {
		lines.push(tf('workflow_library.stamp.allowed_min', { min: exactApart(String(a.min)) }));
	} else if (a.max !== null) {
		lines.push(tf('workflow_library.stamp.allowed_max', { max: exactApart(String(a.max)) }));
	}
	return lines;
}

/**
 * The writes a stored contract lets a run make without asking, one line per method and URL, read
 * the way the engine grants them (`contractGrants`): only `http_request`, only a contract whose
 * four lists (tools, methods, hosts, paths) are each a list of names, and only for a method, host
 * and path it names (no path is no grant, not the whole host), in the order the stamp preview
 * lists them. Null without a contract; an empty list for a contract that grants nothing, which the
 * view says in a sentence. No other tool is listed: the engine grants none.
 */
export function contractLines(contract: unknown): string[] | null {
	if (contract === undefined || contract === null) return null;
	if (typeof contract !== 'object' || Array.isArray(contract)) return [];
	const c = contract as Record<string, unknown>;
	const names = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
	const [tools, methods, hosts, paths] = [c['grantedTools'], c['httpMethods'], c['hostPatterns'], c['pathPatterns']];
	if (!names(tools) || !names(methods) || !names(hosts) || !names(paths) || !tools.includes('http_request')) return [];
	return hosts.flatMap((h) => paths.flatMap((p) => methods.map((m) => `${m} https://${h}${p}`)));
}

/**
 * The fixed files and calendars a stored contract names (`CapabilityContract.targets`), by ID, in
 * the order the grant dialog took them. Null when it names none, or when the field is not two lists
 * of IDs (the engine refuses such a contract at the save, and a run lifts nothing for it). Only IDs:
 * names and owners are read from Google in the dialog, and not stored. `withoutSheet` lists the
 * spreadsheets the contract binds no sheet in (`targets.sheets`, an own entry that is a sheet ID, as
 * the engine reads it): a run asks before writing to them.
 */
export function contractTargets(contract: unknown): { documents: string[]; calendars: string[]; withoutSheet: string[] } | null {
	if (contract === undefined || contract === null || typeof contract !== 'object' || Array.isArray(contract)) return null;
	const raw = (contract as Record<string, unknown>)['targets'];
	if (raw === undefined || raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const t = raw as Record<string, unknown>;
	const names = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
	const documents = t['documents'];
	const calendars = t['calendars'];
	if (!names(documents) || !names(calendars) || documents.length + calendars.length === 0) return null;
	const sheets = t['sheets'];
	const bound = (id: string): boolean => {
		if (sheets === null || typeof sheets !== 'object' || Array.isArray(sheets) || !Object.hasOwn(sheets, id)) return false;
		const v: unknown = (sheets as Record<string, unknown>)[id];
		return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
	};
	return { documents: [...documents], calendars: [...calendars], withoutSheet: documents.filter((id) => !bound(id)) };
}

/** One line of the grant dialog's spreadsheet list: the file ID, and the sheet ID when the line names one. */
export interface SheetLine { id: string; sheetId: number | undefined }

/**
 * A Google Sheets link: the file ID after `/spreadsheets/d/`. The scheme may be left out, a domain
 * segment `/a/<domain>/` may come before `/spreadsheets/` (an older Workspace link), and an account
 * segment `/u/<n>/` before `d/`.
 */
const SHEET_LINK = /^(?:https:\/\/)?docs\.google\.com\/(?:a\/[A-Za-z0-9.-]+\/)?spreadsheets\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]+)(?:[/?#]|$)/;
/** The sheet ID a link carries, as `#gid=`, `?gid=` or `&gid=`. */
const GID_PARAM = /[?#&]gid=(\d+)(?=[&#]|$)/g;
/** An ID followed by `#gid=` and the sheet ID. */
const ID_WITH_GID = /^([A-Za-z0-9_-]+)#gid=(\d+)$/;

/**
 * A line of the grant dialog's spreadsheet list, as the dialog sends it: the link of a sheet's tab
 * (`https://docs.google.com/spreadsheets/d/<ID>/edit#gid=<N>`, with or without the scheme, the
 * sheet ID also as `?gid=` or `&gid=`; two different ones name none), or `<ID>#gid=<N>`, gives the
 * file ID and the sheet ID. Anything else is sent as typed, without a sheet, and the engine refuses
 * it as a file that names no sheet. Surrounding space is dropped.
 */
export function parseSheetLine(line: string): SheetLine {
	const text = line.trim();
	const withGid = ID_WITH_GID.exec(text);
	if (withGid !== null) return { id: withGid[1]!, sheetId: Number(withGid[2]) };
	const link = SHEET_LINK.exec(text);
	if (link === null) return { id: text, sheetId: undefined };
	// A link that carries two different sheet IDs names no one sheet.
	const gids = new Set([...text.matchAll(GID_PARAM)].map((m) => Number(m[1])));
	return { id: link[1]!, sheetId: gids.size === 1 ? [...gids][0] : undefined };
}

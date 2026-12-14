import type { ToolEntry, IAgent, PromptText } from '../../types/index.js';
import { isFileId } from '../../core/created-documents.js';
import { currentCallSignal } from '../../core/call-connection.js';
import type { GoogleAuth } from './google-auth.js';
import { SCOPES } from './google-auth.js';
import { GOOGLE_NOT_CONNECTED } from './not-connected.js';
import { refuseUnlessScoped } from './action-scopes.js';
import { getErrorMessage } from '../../core/utils.js';
import { wrapUntrustedData } from '../../core/data-boundary.js';
import { pv, joinPrompts, singleLine } from '../../core/prompt-value.js';
import { deriveTurnUntrusted } from '../../core/untrusted-signals.js';
import { formulaCells, formulasAsText, valuesShapeProblem, type FormulaCell } from './sheets-formula.js';
import { consentMeta, consentOptions, consentRefusal, decideConsent } from '../../core/consent-ask.js';
import type { ConsentAction } from '../../contract/prompt.js';
import { GOOGLE_DIALOG, SHEETS_NOTE_DIALOG, type DialogLanguage, type SheetsNoteDialog } from '../../tools/dialog-text.js';
import { googleFetch } from '../../core/connector-egress.js';
import { isInputRequired } from '../../core/input-required.js';
import { namedTarget, withoutAddresses } from '../../core/audit-log.js';
import { documentTargets, UnknownSendTargetError, type SendTarget } from '../../core/send-target.js';
import { currentCallLiftedTarget } from '../../core/call-connection.js';
import { readSheetList, resolveContractTargets, type SheetEntry } from './contract-targets.js';
import { isOwnerPrincipal } from '../../core/request-principal.js';
import { extractSecretRefNames } from '../../core/secret-store.js';
import { originUnreadable } from '../../core/origin-notices.js';

// === Types ===

interface SheetsInput {
  action: 'read' | 'write' | 'append' | 'create' | 'list' | 'format';
  spreadsheet_id?: string | undefined;
  range?: string | undefined;
  values?: unknown[][] | undefined;
  title?: string | undefined;
  sheet_names?: string[] | undefined;
  format_requests?: unknown[] | undefined;
}

interface SheetValuesResponse {
  range: string;
  majorDimension: string;
  values?: string[][];
}

interface SpreadsheetResponse {
  spreadsheetId: string;
  spreadsheetUrl: string;
  properties: { title: string };
  sheets?: Array<{ properties: { title: string; sheetId: number } }>;
}

interface DriveFileListResponse {
  files?: Array<{ id: string; name: string; modifiedTime: string; webViewLink: string }>;
}

// === Constants ===

const SHEETS_BASE = 'https://sheets.googleapis.com/v4/spreadsheets';
const DRIVE_FILES_BASE = 'https://www.googleapis.com/drive/v3/files';

// `format` is included: handleFormat forwards `format_requests` verbatim to the
// Sheets :batchUpdate endpoint, which supports destructive request types
// (deleteSheet / deleteRange / deleteDimension / updateCells) — i.e. arbitrary
// spreadsheet mutation, not cosmetics. It must be confirmed + flagged destructive
// like write/append. (`create` only makes a NEW spreadsheet → left unconfirmed.)
const CONFIRM_ACTIONS = new Set(['write', 'append', 'format']);

/**
 * The scopes each action's own API call accepts — see `action-scopes.ts` for
 * why this is one table per tool rather than a read gate beside a write gate.
 *
 * `list` is the odd one: it queries Drive (`files.list`) rather than Sheets,
 * so it is authorised by Drive scopes and by no Sheets scope at all.
 */
const ACTION_SCOPES: Record<SheetsInput['action'], readonly string[]> = {
  read: [SCOPES.SHEETS_READONLY, SCOPES.SHEETS],
  list: [SCOPES.DRIVE_FILE, SCOPES.DRIVE_READONLY, SCOPES.DRIVE, SCOPES.DRIVE_METADATA_READONLY],
  write: [SCOPES.SHEETS],
  append: [SCOPES.SHEETS],
  create: [SCOPES.SHEETS],
  format: [SCOPES.SHEETS],
};

const ACTION_DESCRIPTIONS: Record<SheetsInput['action'], string> = {
  read: 'Reading a spreadsheet',
  list: 'Listing spreadsheets',
  write: 'Overwriting a range',
  append: 'Appending rows',
  create: 'Creating a spreadsheet',
  format: 'Applying batch changes',
};

// === Helpers ===

async function sheetsFetch(auth: GoogleAuth, url: string, options?: RequestInit): Promise<Response> {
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

function valuesToMarkdownTable(values: string[][]): string {
  if (values.length === 0) return '(Empty range)';

  // First row as header
  const header = values[0]!;
  const rows = values.slice(1);

  // Calculate column widths
  const widths = header.map((h, i) => {
    const colValues = [h, ...rows.map(r => r[i] ?? '')];
    return Math.max(...colValues.map(v => v.length), 3);
  });

  const headerLine = '| ' + header.map((h, i) => h.padEnd(widths[i]!)).join(' | ') + ' |';
  const separatorLine = '| ' + widths.map(w => '-'.repeat(w)).join(' | ') + ' |';
  const dataLines = rows.map(row =>
    '| ' + header.map((_, i) => (row[i] ?? '').padEnd(widths[i]!)).join(' | ') + ' |'
  );

  return [headerLine, separatorLine, ...dataLines].join('\n');
}

// === Formulas after content from outside ===

/** Formula lines shown before the rest is counted. */
export const FORMULAS_SHOWN = 5;

/** The cells of a write or an append that may be read as a formula, in call order. */
function formulasToShow(input: SheetsInput, language: DialogLanguage): FormulaCell[] {
  if (input.action === 'write') return formulaCells(input.values, input.range, 'write', language);
  if (input.action === 'append') return formulaCells(input.values, input.range, 'append', language);
  return [];
}

/**
 * Which question the formulas get: with every one shown, `formula` (as text, as formulas, or not
 * at all); with some only counted, `formula-text`, which has no key that writes formulas, since a
 * harmless five could stand in front of the one that fetches. Anyone but the owner always gets
 * `formula-text`: they answer the question themselves, so a key that writes formulas would protect
 * nothing. Decided when asking, and stored with the question, so the answer is read against the
 * question as it was shown.
 */
export function formulaConsentKind(formulas: number, byOwner: boolean): 'formula' | 'formula-text' {
  return !byOwner || formulas > FORMULAS_SHOWN ? 'formula-text' : 'formula';
}

/**
 * What the question adds: why it asks, then each cell and its whole formula as a value. A
 * formula is never shortened, since the address in it is what the owner decides on; a line
 * break in it is not kept, so it cannot draw another cell's line.
 */
function formulaNote(formulas: readonly FormulaCell[], said: SheetsNoteDialog, byOwner: boolean): PromptText {
  const n = formulas.length;
  const head = joinPrompts([said.formulaHead(n), said.formulaFetches], ' ');
  const lines = formulas.slice(0, FORMULAS_SHOWN).map(({ cell, formula }) => pv`${cell}: ${singleLine(formula)}`);
  // With some only counted, the question offers no key that writes formulas and says why, and how
  // to get it: each call is asked about on its own, so a call with at most FORMULAS_SHOWN shows
  // every formula. The sentence writes that number out, so it stays the question's own words;
  // tests hold the sentence to a copy of it and the copy's number to the constant.
  // Someone the owner let in answers this question themselves, so a key that writes formulas would
  // protect nothing: they get the text-only question and the sentence that says why.
  const more = [
    ...(n > FORMULAS_SHOWN ? [said.formulaMore(n - FORMULAS_SHOWN)] : []),
    ...(!byOwner ? [said.formulaOnlyOwner] : n > FORMULAS_SHOWN ? [said.formulaOnlyShown] : []),
  ];
  return joinPrompts([head, ...lines, ...more], '\n');
}

/**
 * Request types that only change how cells look or how rows and columns are sized: none of them
 * carries cell content or a rule, so none can hold a formula. A list of what may pass, never of
 * what may not: a type missing here, or one Google adds later, is shown in full.
 * `updateDimensionProperties` is checked further, since it can also hide rows (see below).
 */
const PURE_FORMAT_TYPES = new Set([
  'updateBorders', 'mergeCells', 'unmergeCells', 'autoResizeDimensions',
  'addBanding', 'updateBanding', 'deleteBanding',
]);

/**
 * The parts of a cell format that show no text and no address of their own: colours, borders,
 * spacing, alignment and text style. They can still make data hard to see (white on white, a tiny
 * size), which the plain question covers as it covers merges. Left out on purpose, so shown:
 * `numberFormat` (its pattern shows literal text in place of the value), `textFormat.link` (a
 * link to any address), `hyperlinkDisplayType` and `textDirection` (both change how existing text
 * reads). A part missing here is shown in full.
 */
const FORMAT_FIELDS = new Set(['backgroundColor', 'backgroundColorStyle', 'borders', 'padding', 'horizontalAlignment', 'verticalAlignment', 'wrapStrategy', 'textRotation']);
const TEXT_FORMAT_FIELDS = new Set(['bold', 'italic', 'underline', 'strikethrough', 'fontFamily', 'fontSize', 'foregroundColor', 'foregroundColorStyle']);

/** Deeper groups than this are not read as a mask; such a request is shown. */
const MASK_DEPTH = 8;

/**
 * The full paths a field mask names, or null when it is not a mask in Google's grammar: paths of
 * names joined by `.`, separated by `,`, where `a(b,c)` stands for `a.b,a.c`. Read whole, so a
 * path that only starts with an allowed name cannot carry another one behind it.
 */
function maskPaths(fields: string): string[] | null {
  let i = 0;
  const spaces = (): void => { while (fields[i] === ' ') i++; };
  const name = (): string | null => {
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(fields.slice(i));
    if (m === null) return null;
    i += m[0].length;
    return m[0];
  };
  const list = (depth: number): string[] | null => {
    if (depth > MASK_DEPTH) return null;
    const out: string[] = [];
    // run-group-starter: a synchronous parse of one mask string; it ends before the call returns.
    for (;;) {
      spaces();
      let path = name();
      if (path === null) return null;
      while (fields[i] === '.') {
        i++;
        const next = name();
        if (next === null) return null;
        path += `.${next}`;
      }
      spaces();
      if (fields[i] === '(') {
        i++;
        const inner = list(depth + 1);
        if (inner === null || fields[i] !== ')') return null;
        i++;
        const prefix = path;
        out.push(...inner.map((p) => `${prefix}.${p}`));
        spaces();
      } else {
        out.push(path);
      }
      if (fields[i] !== ',') return out;
      i++;
    }
  };
  const paths = list(0);
  return paths !== null && i === fields.length ? paths : null;
}

/**
 * Paths that name a whole format, or its whole text format. Such a mask writes exactly what the
 * cell holds under it and clears the rest of the range, so it is pure when the cell holds
 * looks-only parts alone. Clearing returns a value to automatic display (a date may read as its
 * serial number, a link is gone), but it writes no text and no address of its own, which is what
 * is held back for the owner to see; the plain question still says cells can be overwritten.
 */
const WHOLE_FORMAT_PATHS = new Set(['userEnteredFormat', 'userEnteredFormat.textFormat']);

/** Whether a full mask path lies inside one of the looks-only parts, or names a whole format. */
function looksOnlyPath(path: string): boolean {
  if (WHOLE_FORMAT_PATHS.has(path)) return true;
  const [root, field, sub] = path.split('.');
  if (root !== 'userEnteredFormat' || field === undefined) return false;
  if (FORMAT_FIELDS.has(field)) return true;
  return field === 'textFormat' && sub !== undefined && TEXT_FORMAT_FIELDS.has(sub);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function keysWithin(value: unknown, allowed: ReadonlySet<string>): boolean {
  return value === undefined || (isPlainObject(value) && Object.keys(value).every((k) => allowed.has(k)));
}

const CELL_KEYS = new Set(['userEnteredFormat']);
const CELL_FORMAT_KEYS = new Set([...FORMAT_FIELDS, 'textFormat']);
const PIXEL_SIZE = new Set(['pixelSize']);

/**
 * Whether one :batchUpdate request can write no cell content, no rule, and nothing that changes
 * what a cell reads as. A request names its type as its only key; anything else is not taken as
 * pure. `repeatCell` is pure only when every path of its mask, and every part of its cell, is one
 * of the looks-only parts above; `updateDimensionProperties` only when it sets sizes, since it
 * can also hide rows.
 */
function isPureFormatRequest(request: unknown): boolean {
  if (!isPlainObject(request)) return false;
  const keys = Object.keys(request);
  if (keys.length !== 1) return false;
  const type = keys[0]!;
  if (PURE_FORMAT_TYPES.has(type)) return true;
  const body = request[type];
  if (!isPlainObject(body) || typeof body['fields'] !== 'string') return false;
  const paths = maskPaths(body['fields']);
  if (paths === null) return false;
  if (type === 'updateDimensionProperties') {
    return paths.every((p) => p === 'pixelSize') && keysWithin(body['properties'], PIXEL_SIZE);
  }
  if (type !== 'repeatCell' || !paths.every(looksOnlyPath)) return false;
  const cell = body['cell'];
  if (!keysWithin(cell, CELL_KEYS)) return false;
  const format = isPlainObject(cell) ? cell['userEnteredFormat'] : undefined;
  if (!keysWithin(format, CELL_FORMAT_KEYS)) return false;
  return keysWithin(isPlainObject(format) ? format['textFormat'] : undefined, TEXT_FORMAT_FIELDS);
}

/** Requests that can write cells shown with one question, and the length of each line. */
export const FORMAT_REQUESTS_SHOWN = 5;
export const FORMAT_LINE_MAX = 1000;

/**
 * A character a reader cannot see, or that changes how the text around it reads, written as its
 * escape, so nothing in a request can hide in a short line: the hidden class of
 * `core/hidden-chars.ts` (default-ignorables, controls, format characters, separators, the
 * braille blank, noncharacters), plus unassigned code points, combining marks and every space but
 * the plain one. Unlike there, nothing is let through in place: a request is no text to read.
 */
const UNSEEN = /[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Noncharacter_Code_Point}\p{Cn}\p{Mn}\p{Me}\u2800]|[^\S ]/gu;
function seen(text: string): string {
  return text.replace(UNSEEN, (c) => {
    const cp = c.codePointAt(0)!;
    return cp > 0xffff ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, '0')}`;
  });
}

/** The line a request is shown on: its type and its body as JSON, each character visible. */
function requestLine(request: unknown): { type: string | null; body: string; length: number } {
  const type = isPlainObject(request) && Object.keys(request).length === 1 ? Object.keys(request)[0]! : null;
  const body = seen(JSON.stringify(type === null ? request : (request as Record<string, unknown>)[type]) ?? 'null');
  const shownType = type === null ? 'request' : seen(type);
  return { type: type === null ? null : shownType, body, length: [...`${shownType}: ${body}`].length };
}

/**
 * What a format question adds after content from outside, when some requests can write cell
 * content or a rule: why it asks, then each of those requests in full, on one line each, so the
 * range and the content the owner decides on are in front of them. Null when every request is
 * pure formatting. A request is never shortened, since the part a line would lose is the part
 * that fetches; when more requests, or a longer one, than a question can show come in one call,
 * the call is refused instead, and the refusal says how to split it.
 */
function formatRequestsNote(requests: readonly unknown[], said: SheetsNoteDialog): { note: PromptText } | { refusal: string } | null {
  const shown = requests.filter((r) => !isPureFormatRequest(r));
  if (shown.length === 0) return null;
  const n = shown.length;
  const lines = shown.map(requestLine);
  if (n > FORMAT_REQUESTS_SHOWN || lines.some((l) => l.length > FORMAT_LINE_MAX)) {
    return { refusal: `Error: this chat has read content from outside lynox, so a "format" call must show the owner, in full, every request that can write cell content or a rule. This call has ${n} such request(s); one question shows at most ${FORMAT_REQUESTS_SHOWN}, each at most ${FORMAT_LINE_MAX} characters. Split it: send pure formatting (borders, merges, sizes, bands, colours, bold) in one call, and at most ${FORMAT_REQUESTS_SHOWN} of the other requests per call, each small enough to show in full (fewer cells or rows per request). A repeatCell is pure formatting when its mask names only those parts or the whole format, and its cell sets only colours, borders, padding, alignment, wrapping, rotation and text style (bold, italic, underline, strikethrough, font, size, text colour); number formats, links and text direction count as the other requests. Nothing was sent.` };
  }
  const head = joinPrompts([said.formatHead(n), said.formulaFetches, said.formatShown(n)], ' ');
  const shownLines = lines.map((l) => (l.type === null ? said.formatUntyped(l.body) : pv`${l.type}: ${l.body}`));
  const rest = requests.length - n;
  const more = rest === 0 ? [] : [said.formatMore(rest)];
  return { note: joinPrompts([head, ...shownLines, ...more], '\n') };
}

/** Said to the model when a format call of someone the owner let in carries a request that can
 *  write cell content or a rule after content from outside: they would answer its question
 *  themselves, so it is not asked. */
export const MANDATE_FORMAT_REFUSAL = 'Error: this chat has read content from outside lynox, and in this chat a "format" call may carry only pure formatting (borders, merges, sizes, bands, colours, bold): a request that can write cell content or a rule is not sent. Write cell content with "write" or "append", where a formula is written as text. Nothing was sent.';

// === Tool Creation ===

// Actions flagged destructive to the permission guard. `format` is included
// because handleFormat forwards raw :batchUpdate requests that can delete/
// overwrite cells + sheets (see CONFIRM_ACTIONS). `create` only makes a new
// spreadsheet (no existing data at risk) → left out. Do not silently expand
// this set: changing it changes user-visible permission prompts.
const SHEETS_WRITE_ACTIONS = new Set<SheetsInput['action']>(['write', 'append', 'format']);
// What a call writes at Google, which is wider than what the guard asks about: `create`
// makes a new spreadsheet in the account. Read by the actor trail, not the guard.
const SHEETS_OUTWARD_ACTIONS = new Set<string>([...SHEETS_WRITE_ACTIONS, 'create']);

/** The fields a call to a fixed contract target may carry: what a write or an append of values needs. */
const LIFTABLE_SHEETS_KEYS = new Set(['action', 'spreadsheet_id', 'range', 'values']);

/**
 * The spreadsheet a call writes to, when the call has the one form a fixed target of a reviewed
 * contract lifts: a `write` or an `append` of values to an A1 range that names its sheet (`Sheet1!A1`,
 * `'Q1 plan'!A:C`), with no other field. Anything else (`format`, any extra field, an ID in another
 * shape, no range, a range without a sheet, which Google writes to the first sheet) is `null` and
 * stays asked. Which sheet is checked against the grant later (`targetPrivateNow`, and the handler).
 * Read by the agent before the guard (`contractTargetOf`) and by the handler again, from the
 * same input; the handler refuses when the two differ.
 */
export function liftableSheetsTarget(input: unknown): SendTarget | null {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null;
  const o = input as Record<string, unknown>;
  if (o['action'] !== 'write' && o['action'] !== 'append') return null;
  if (!Object.keys(o).every((k) => LIFTABLE_SHEETS_KEYS.has(k) && o[k] !== undefined)) return null;
  if (typeof o['range'] !== 'string' || o['range'] === '' || !Array.isArray(o['values'])) return null;
  if (rangeSheet(o['range']) === null) return null;
  try {
    const [target] = documentTargets(o['spreadsheet_id']);
    return target ?? null;
  } catch (err: unknown) {
    if (err instanceof UnknownSendTargetError) return null;
    throw err;
  }
}

/** The actions that put `spreadsheet_id` into the request's path, and those that put `range` there too. */
const SHEETS_ID_ACTIONS = new Set<string>(['read', 'write', 'append', 'format']);
const SHEETS_RANGE_ACTIONS = new Set<string>(['read', 'write', 'append']);

/** One cell or a whole column or row of A1 notation, `$` for an absolute one: `A1`, `$A$1`, `A`, `1`. */
const A1_REF = '(?:\\$?[A-Za-z]{1,3}\\$?[0-9]*|\\$?[0-9]+)';
/** A sheet named without quotes: letters, digits, `_`, `-`, `.` and inner spaces. */
const SHEET_BARE = "[\\p{L}\\p{N}_.-](?:[\\p{L}\\p{N}_. -]*[\\p{L}\\p{N}_.-])?";
/**
 * A sheet named in quotes, a quote inside doubled: `'Q1 ''24'`. No control, format or surrogate
 * character and no line or paragraph separator: the range is shown in the question as one line,
 * and a lone surrogate cannot be put into an address.
 */
const SHEET_QUOTED = "'(?:[^'\\p{Cc}\\p{Cf}\\p{Cs}\\p{Zl}\\p{Zp}]|'')+'";
const A1_CELLS = `${A1_REF}(?::${A1_REF})?`;
const A1_RANGE = new RegExp(`^(?:(?:${SHEET_QUOTED}|${SHEET_BARE})(?:!${A1_CELLS})?|${A1_CELLS})$`, 'u');
/** A range that names its sheet and its cells, the sheet captured quoted or bare, then the cells. */
const SHEET_AND_CELLS = new RegExp(`^(?:(${SHEET_QUOTED})|(${SHEET_BARE}))!(${A1_CELLS})$`, 'u');

/**
 * The sheet a range names and the cells in it, when the range is an A1 range that names its sheet
 * explicitly with `!`; `null` otherwise (cells alone, a sheet alone, anything not A1). A quoted
 * name is taken without its quotes and with each doubled quote as one, as Google reads it.
 */
export function rangeSheet(range: unknown): { name: string; cells: string } | null {
  if (!isA1Range(range)) return null;
  const m = SHEET_AND_CELLS.exec(range);
  if (m === null) return null;
  const name = m[1] !== undefined ? m[1].slice(1, -1).replace(/''/g, "'") : m[2];
  if (name === undefined || m[3] === undefined) return null;
  return { name, cells: m[3] };
}

/** The combining dot above that JavaScript's lower-casing leaves after `İ` (U+0130 becomes `i` plus it). */
const COMBINING_DOT_ABOVE = /\u0307/gu;

/**
 * The forms a sheet title takes under the case rules Google might apply, which is not known here:
 * NFC, then lower-cased, upper-cased, upper-cased after lower-casing and lower-cased after
 * upper-casing, each also with the combining dot above removed. Composing the mappings takes in the
 * pairs a per-letter rule or Unicode case folding joins and a single JavaScript mapping does not:
 * `ẞ` and `SS` (upper-cased after lower-casing), `ϴ` and `ϑ` (lower-cased after upper-casing),
 * `ı` and `İ` (the dot removed), besides `ß` and `SS`.
 */
function sheetNameForms(title: string): Set<string> {
  const s = title.normalize('NFC');
  const lower = s.toLowerCase();
  const upper = s.toUpperCase();
  const forms = [lower, upper, lower.toUpperCase(), upper.toLowerCase()];
  return new Set([...forms, ...forms.map((f) => f.replace(COMBINING_DOT_ABOVE, ''))]);
}

/**
 * Whether two sheet titles may name the same sheet: one form of each agrees (`sheetNameForms`). A
 * range's sheet name is matched without regard to case, and wider is the safe side here: a name
 * more than one title answers to refuses the write (`boundSheetTitle`).
 */
function sameSheetName(a: string, b: string): boolean {
  const theirs = sheetNameForms(b);
  for (const form of sheetNameForms(a)) if (theirs.has(form)) return true;
  return false;
}

/**
 * The exact current title of the bound sheet, when `name` names that sheet and no other: exactly one
 * sheet of the list has a title equal to `name` the way Google compares them (`sameSheetName`), and
 * its ID is `sheetId`. Otherwise `null`: no sheet, another sheet, or a name more than one title
 * could answer to. A name that is the bound sheet's exact title still refuses when another title
 * answers to it under a case rule: which of the two Google would take is not known here, and the
 * write is rewritten to a title, not sent by the sheet's ID.
 */
export function boundSheetTitle(name: string, sheets: readonly SheetEntry[], sheetId: number): string | null {
  const candidates = sheets.filter((s) => sameSheetName(s.title, name));
  return candidates.length === 1 && candidates[0]!.sheetId === sheetId ? candidates[0]!.title : null;
}

/** A sheet title as the sheet part of an A1 range: in single quotes, each quote in it doubled. */
export function quotedSheet(title: string): string {
  return `'${title.replace(/'/g, "''")}'`;
}

/**
 * Whether `range` is an A1 range: cells (`A1:D10`, `A:Z`, `1:3`), a sheet (`Sheet1`, `'Q1 ''24'`)
 * or both (`Sheet1!A1:D10`). It goes into the request's path as one encoded segment, and
 * `encodeURIComponent` leaves `.` as it is: a range that is only dots would be a dot segment and
 * address the spreadsheet itself, so a bare sheet name needs a character that is not a dot.
 */
export function isA1Range(range: unknown): range is string {
  return typeof range === 'string' && A1_RANGE.test(range) && !/^\.+(?:!|$)/.test(range);
}

/**
 * The refusal a Sheets call gets before any question and any request when the spreadsheet ID or
 * the range it would put into the request's path is not of its form; `null` when both are, or
 * the action puts neither there. A `secret:` reference in either is refused too: no Google file
 * ID or range needs one, and one that is never resolved (an infrastructure name, a run with no
 * secret store) would reach the path as written.
 */
export function sheetsPathProblem(input: SheetsInput): string | null {
  if (!SHEETS_ID_ACTIONS.has(input.action)) return null;
  const nothing = input.action === 'read' ? 'Nothing was read.' : 'Nothing was written.';
  const id: unknown = input.spreadsheet_id;
  if (id !== undefined && !isFileId(id)) {
    // A write is told what the origin check would tell it: which part of a link is the ID.
    return input.action === 'read'
      ? 'Error: "spreadsheet_id" must be a bare Google file ID (letters, digits, _ and -). Nothing was read.'
      : originUnreadable('spreadsheet');
  }
  const range: unknown = input.range;
  if (SHEETS_RANGE_ACTIONS.has(input.action) && range !== undefined && (!isA1Range(range) || extractSecretRefNames(range).length > 0)) {
    return `Error: "range" must be an A1 range, e.g. "Sheet1!A1:D10", "'Q1 plan'!A:Z" or "A1:Z" (a sheet name with other characters in single quotes). ${nothing}`;
  }
  return null;
}

export function createSheetsTool(getAuth: () => GoogleAuth | null): ToolEntry<SheetsInput> {
  return {
    contractTargetOf: (input) => liftableSheetsTarget(input),
    // An ID or a range not of its form is refused before any question (`sheetsPathProblem`).
    refusesUnasked: (input) => sheetsPathProblem(input),
    outwardWrite: (input) => (SHEETS_OUTWARD_ACTIONS.has(input.action) ? input.action : null),
    // The spreadsheet a write, an append or a format call writes to: checked once foreign content
    // is in the conversation, before the handler's own question (an ID the owner did not name, or
    // that this conversation did not create, is asked about first). Read from `spreadsheet_id` as
    // the handler writes to it; an ID in any other shape is unknown.
    writeTargetsWhenLatched: (input) => ((SHEETS_WRITE_ACTIONS as Set<string>).has(input.action) ? documentTargets(input.spreadsheet_id) : null),
    // The spreadsheet a read takes in: a later write to it after foreign content is asked about.
    documentRead: (input) => (input.action === 'read' && typeof input.spreadsheet_id === 'string' ? input.spreadsheet_id : null),
    // A fixed contract target, read again from Drive at the moment of the write: still the account's
    // own, shared with no one and not published (`resolveContractTargets`, the check the grant was
    // accepted under). The call must write to the sheet the grant binds: the sheet its range names is
    // that sheet and no other in the list read now (`boundSheetTitle`). No bound sheet (a grant from
    // before sheets were bound), not connected, a failed read or any other answer is `false`.
    targetPrivateNow: async (target, stop, call) => {
      if (target.kind !== 'document' || call?.sheetId === undefined) return false;
      const own = liftableSheetsTarget(call.input);
      const named = own === null ? null : rangeSheet((call.input as { range?: unknown }).range);
      if (own === null || own.value !== target.value || named === null) return false;
      const auth = getAuth();
      if (auth === null) return false;
      const resolved = await resolveContractTargets(auth, { documents: [target.value], calendars: [] }, undefined, stop);
      if (!resolved.ok) return false;
      const sheets = await readSheetList(auth, target.value, stop);
      return sheets !== null && boundSheetTitle(named.name, sheets, call.sheetId) !== null;
    },
    // The spreadsheet and the range a write lands in, as the read row names them; never a value.
    outwardWriteTarget: (input) => (SHEETS_WRITE_ACTIONS.has(input.action)
      ? namedTarget([['spreadsheet', input.spreadsheet_id === undefined ? undefined : withoutAddresses(input.spreadsheet_id)], ['range', input.action === 'format' || input.range === undefined ? undefined : withoutAddresses(input.range)]]) || null
      : null),
    outwardRead: (input) => {
      if (input.action === 'read') return `read ${namedTarget([['spreadsheet', input.spreadsheet_id === undefined ? undefined : withoutAddresses(input.spreadsheet_id)], ['range', input.range === undefined ? undefined : withoutAddresses(input.range)]])}`.trimEnd();
      if (input.action === 'list') return 'list';
      return null;
    },
    destructive: {
      mode: 'external',
      check: (input) => {
        const action = (input as { action?: unknown } | null)?.action;
        return typeof action === 'string' && (SHEETS_WRITE_ACTIONS as Set<string>).has(action) ? action : null;
      },
    },
    definition: {
      name: 'google_sheets',
      description: 'Interact with Google Sheets: read data as markdown table, write/overwrite ranges (requires confirmation), append rows, create new spreadsheets, list spreadsheets, apply formatting. Use action "read" with spreadsheet_id and range (A1 notation), "write" to overwrite a range with values, "append" to add rows after existing data, "create" with title and optional sheet_names, "list" to find spreadsheets, "format" with batchUpdate requests. To fill many cells, write the whole range in one "write" call, not one call per cell or row.',
      eager_input_streaming: true,
      input_schema: {
        type: 'object' as const,
        properties: {
          action: {
            type: 'string',
            enum: ['read', 'write', 'append', 'create', 'list', 'format'],
            description: 'Sheets action to perform',
          },
          spreadsheet_id: {
            type: 'string',
            description: 'Spreadsheet ID (from URL). Required for: read, write, append, format',
          },
          range: {
            type: 'string',
            description: 'Cell range in A1 notation, e.g. "Sheet1!A1:D10" or "A1:Z". Required for: read, write, append',
          },
          values: {
            type: 'array',
            items: { type: 'array', items: {} },
            description: 'Array of row arrays. Required for: write, append. Example: [["Name","Age"],["Alice",30]]',
          },
          title: {
            type: 'string',
            description: 'Spreadsheet title (for action: create)',
          },
          sheet_names: {
            type: 'array',
            items: { type: 'string' },
            description: 'Sheet tab names (for action: create). Default: ["Sheet1"]',
          },
          format_requests: {
            type: 'array',
            items: { type: 'object' },
            description: 'BatchUpdate requests for formatting (action: format). See Google Sheets API batchUpdate docs.',
          },
        },
        required: ['action'],
      },
    },
    handler: async (input: SheetsInput, agent: IAgent): Promise<string> => {
      // Registered from boot, connected or not — see google/index.ts.
      const auth = getAuth();
      if (!auth) return GOOGLE_NOT_CONNECTED;
      // The call as it is carried out: the owner may choose to write formula cells as text.
      let call = input;
      try {
        // `hasOwn`, not a truthiness check on the lookup: `input.action` is
        // typed but arrives from the model, so an unrecognised value is
        // reachable at runtime and must fall through to the unknown-action
        // error below rather than be silently admitted.
        if (Object.hasOwn(ACTION_SCOPES, input.action)) {
          const refusal = refuseUnlessScoped(auth, ACTION_SCOPES[input.action], ACTION_DESCRIPTIONS[input.action]);
          if (refusal) return refusal;
        }

        // The spreadsheet ID and the range go into the request's path: one not of its form is
        // refused before the question and any request, on a clean conversation too.
        const pathProblem = sheetsPathProblem(input);
        if (pathProblem !== null) return pathProblem;

        // Read as a list before anything is asked: the question shows the requests it covers.
        if (input.action === 'format' && input.format_requests !== undefined && !Array.isArray(input.format_requests)) {
          return 'Error: "format_requests" must be an array of batchUpdate requests.';
        }
        // Rows of cells, or nothing is asked or sent: the formula question below reads two levels,
        // and a cell nested deeper would reach Google past it.
        if ((input.action === 'write' || input.action === 'append') && input.values !== undefined) {
          const problem = valuesShapeProblem(input.values);
          if (problem !== undefined) return `Error: ${problem}`;
        }

        // A write the agent lifted for a fixed target of the reviewed contract of this run: the
        // call must still have exactly that form and target, and the contract must still name it
        // (its switch is read again here). The sheet its range names must be the sheet the grant
        // binds, read from Google again now, and the range is rewritten to that sheet's current
        // title, so the write lands in the bound sheet whatever else the name could match. It is
        // then written without a question, as plain text (`RAW`): no cell is read as a formula.
        // Any difference refuses; nothing is asked.
        const lifted = currentCallLiftedTarget();
        let asPlainText = false;
        if (lifted !== undefined) {
          const own = liftableSheetsTarget(input);
          if (own === null || own.kind !== lifted.kind || own.value !== lifted.value || agent.contractNamesTarget?.(own) !== true) {
            return 'Error: this write does not match the file named in the workflow\'s grant, and nothing was written.';
          }
          const sheetId = agent.contractSheetOf?.(own);
          if (sheetId === undefined) {
            return 'Error: the workflow\'s grant names no sheet of this spreadsheet, and nothing was written.';
          }
          // Never null after `liftableSheetsTarget` took the call; kept so the rewrite below has its parts.
          const named = rangeSheet(input.range);
          if (named === null) {
            return 'Error: this write names no sheet in its range, and nothing was written.';
          }
          const sheets = await readSheetList(auth, own.value, currentCallSignal());
          if (sheets === null) return 'Error: the sheets of this spreadsheet could not be read from Google, and nothing was written.';
          const title = boundSheetTitle(named.name, sheets, sheetId);
          if (title === null) {
            return 'Error: this write names a sheet other than the one in the workflow\'s grant, and nothing was written.';
          }
          // The trail (`outwardWriteTarget`) keeps the range as the call wrote it; it names this same sheet.
          call = { ...input, range: `${quotedSheet(title)}!${named.cells}` };
          asPlainText = true;
        }

        // Confirmation for destructive actions — fail-safe: block if no prompt available
        if (CONFIRM_ACTIONS.has(input.action) && !asPlainText && !agent.promptUser) {
          return `Error: "${input.action}" requires user confirmation but no interactive prompt is available (autonomous/background mode). Use assistant mode for this action.`;
        }
        if (CONFIRM_ACTIONS.has(input.action) && !asPlainText && agent.promptUser) {
          // The dialog table builds the question with `pv`, which splits frame from value, so the renderer can put the id and
          // the range in text nodes — see core/prompt-value.ts. They are no
          // longer collapsed on the way in, which means the prompt now shows
          // the value that is actually about to be used.
          const language = agent.dialogLanguage ?? 'en';
          const said = GOOGLE_DIALOG[language];
          const sheet = input.spreadsheet_id ?? said.unknown;
          const range = input.range ?? said.unspecified;
          // An append inserts its rows (`insertDataOption=INSERT_ROWS`), so it overwrites nothing
          // and is not asked about as if it did.
          const action: ConsentAction = input.action === 'format' ? 'format' : input.action === 'append' ? 'append' : 'overwrite';
          const confirmMsg: PromptText = action === 'format' ? said.format(sheet)
            : action === 'append' ? said.append(range, sheet)
            : said.overwrite(range, sheet);
          // After content from outside the chat, a cell that starts like a formula is shown with
          // the question: Google runs it on its side, where no check on the engine's requests
          // sees the address it may fetch. Before that, the question is the plain one above.
          const tainted = deriveTurnUntrusted(agent);
          // Read where it is used, and fail-closed: an agent that names no principal is not the owner.
          const byOwner = agent.principal !== undefined && isOwnerPrincipal(agent.principal);
          const formulas = tainted ? formulasToShow(input, language) : [];
          // A format call is asked about as one batch: a request that can write cell content or a
          // rule is shown in full beside the question, and the answer covers every request in it.
          const requests = tainted && input.action === 'format' ? formatRequestsNote(input.format_requests ?? [], SHEETS_NOTE_DIALOG[language]) : null;
          // Someone the owner let in would answer the question about these requests themselves.
          // Before the advice to split, which would not help them.
          if (requests !== null && !byOwner) return MANDATE_FORMAT_REFUSAL;
          if (requests !== null && 'refusal' in requests) return requests.refusal;
          if (formulas.length === 0) {
            // Only the `confirm` key goes ahead; its button names `action`, which decides nothing.
            const consent = decideConsent('google', await agent.promptUser(requests === null ? confirmMsg : joinPrompts([confirmMsg, requests.note], '\n\n'), consentOptions('google'), consentMeta('google', undefined, action)));
            if (consent !== 'confirm') return consentRefusal(consent, 'Action cancelled by user.');
          } else {
            // Only a key of the question's own kind counts: `as-formulas` to the question that does
            // not offer it, a label, another language's word or a number writes nothing.
            const kind = formulaConsentKind(formulas.length, byOwner);
            const consent = decideConsent(kind, await agent.promptUser(joinPrompts([confirmMsg, formulaNote(formulas, SHEETS_NOTE_DIALOG[language], byOwner)], '\n\n'), consentOptions(kind), consentMeta(kind)));
            if (consent === 'as-text') {
              call = { ...input, values: formulasAsText(input.values ?? []) };
            } else if (consent !== 'as-formulas') {
              return consentRefusal(consent, 'Action cancelled by user.');
            }
          }
        }

        switch (call.action) {
          case 'read': return await handleRead(auth, call);
          case 'write': return await handleWrite(auth, call, asPlainText ? 'RAW' : 'USER_ENTERED');
          case 'append': return await handleAppend(auth, call, asPlainText ? 'RAW' : 'USER_ENTERED');
          case 'create': return await handleCreate(auth, call, agent);
          case 'list': return await handleList(auth);
          case 'format': return await handleFormat(auth, call);
          default: return `Error: Unknown action "${input.action}". Valid: read, write, append, create, list, format.`;
        }
      } catch (err: unknown) {
        // A confirmation nobody can answer ends the run; as text, the model would work around it.
        if (isInputRequired(err)) throw err;
        return `Sheets error: ${getErrorMessage(err)}`;
      }
    },
  };
}

// === Action Handlers ===

async function handleRead(auth: GoogleAuth, input: SheetsInput): Promise<string> {
  if (!input.spreadsheet_id) return 'Error: "spreadsheet_id" is required for action "read".';
  // Put into the address as given: a path, a dot segment, a query or a fragment in it would reach
  // the file under an ID the conversation does not note as read.
  if (!isFileId(input.spreadsheet_id)) return 'Error: "spreadsheet_id" must be a bare Google file ID (letters, digits, _ and -). Nothing was read.';
  if (!input.range) return 'Error: "range" is required for action "read".';

  const url = `${SHEETS_BASE}/${input.spreadsheet_id}/values/${encodeURIComponent(input.range)}`;
  const response = await sheetsFetch(auth, url, { signal: currentCallSignal() ?? null });

  if (!response.ok) {
    const text = await response.text();
    return `Error: Failed to read range (${response.status}): ${text}`;
  }

  const data = await response.json() as SheetValuesResponse;
  if (!data.values || data.values.length === 0) {
    return `Range "${data.range}" is empty.`;
  }

  const table = valuesToMarkdownTable(data.values);
  const rowCount = data.values.length - 1; // Subtract header
  const result = `**${data.range}** (${rowCount} data rows)\n\n${table}`;
  // Wrap as untrusted — cell values are attacker-controlled if spreadsheet is shared
  return wrapUntrustedData(result, 'google_sheets:read');
}

/** How Google reads the values: `USER_ENTERED` as if typed (a leading `=` is a formula), `RAW` as text. */
type ValueInput = 'USER_ENTERED' | 'RAW';

async function handleWrite(auth: GoogleAuth, input: SheetsInput, valueInput: ValueInput): Promise<string> {
  if (!input.spreadsheet_id) return 'Error: "spreadsheet_id" is required for action "write".';
  if (!input.range) return 'Error: "range" is required for action "write".';
  if (!input.values || input.values.length === 0) return 'Error: "values" is required for action "write".';

  const url = `${SHEETS_BASE}/${input.spreadsheet_id}/values/${encodeURIComponent(input.range)}?valueInputOption=${valueInput}`;
  const response = await sheetsFetch(auth, url, {
    method: 'PUT',
    body: JSON.stringify({
      range: input.range,
      majorDimension: 'ROWS',
      values: input.values,
    }),
  });

  if (!response.ok) {
    const text = await response.text();
    return `Error: Failed to write data (${response.status}): ${text}`;
  }

  const result = await response.json() as { updatedRange: string; updatedRows: number; updatedColumns: number; updatedCells: number };
  return `Data written successfully.\nRange: ${result.updatedRange}\nRows: ${result.updatedRows}, Columns: ${result.updatedColumns}, Cells: ${result.updatedCells}`;
}

async function handleAppend(auth: GoogleAuth, input: SheetsInput, valueInput: ValueInput): Promise<string> {
  if (!input.spreadsheet_id) return 'Error: "spreadsheet_id" is required for action "append".';
  if (!input.range) return 'Error: "range" is required for action "append".';
  if (!input.values || input.values.length === 0) return 'Error: "values" is required for action "append".';

  const url = `${SHEETS_BASE}/${input.spreadsheet_id}/values/${encodeURIComponent(input.range)}:append?valueInputOption=${valueInput}&insertDataOption=INSERT_ROWS`;
  const response = await sheetsFetch(auth, url, {
    method: 'POST',
    body: JSON.stringify({
      range: input.range,
      majorDimension: 'ROWS',
      values: input.values,
    }),
  });

  if (!response.ok) {
    const text = await response.text();
    return `Error: Failed to append data (${response.status}): ${text}`;
  }

  const result = await response.json() as { updates: { updatedRange: string; updatedRows: number; updatedCells: number } };
  return `Data appended successfully.\nRange: ${result.updates.updatedRange}\nRows added: ${result.updates.updatedRows}`;
}

async function handleCreate(auth: GoogleAuth, input: SheetsInput, agent: IAgent): Promise<string> {
  const title = input.title ?? 'New Spreadsheet';
  const sheetNames = input.sheet_names ?? ['Sheet1'];

  const response = await sheetsFetch(auth, SHEETS_BASE, {
    method: 'POST',
    body: JSON.stringify({
      properties: { title },
      sheets: sheetNames.map(name => ({
        properties: { title: name },
      })),
    }),
  });

  if (!response.ok) {
    const text = await response.text();
    return `Error: Failed to create spreadsheet (${response.status}): ${text}`;
  }

  const result = await response.json() as SpreadsheetResponse;
  // A write to this spreadsheet later in the conversation is to a file lynox made here.
  agent.createdDocuments?.note(result.spreadsheetId);
  return `Spreadsheet created.\nTitle: ${result.properties.title}\nID: ${result.spreadsheetId}\nURL: ${result.spreadsheetUrl}`;
}

async function handleList(auth: GoogleAuth): Promise<string> {
  const params = new URLSearchParams({
    q: "mimeType='application/vnd.google-apps.spreadsheet'",
    fields: 'files(id,name,modifiedTime,webViewLink)',
    orderBy: 'modifiedTime desc',
    pageSize: '20',
  });

  const response = await sheetsFetch(auth, `${DRIVE_FILES_BASE}?${params}`, { signal: currentCallSignal() ?? null });
  if (!response.ok) {
    return `Error: Failed to list spreadsheets (${response.status}).`;
  }

  const data = await response.json() as DriveFileListResponse;
  if (!data.files || data.files.length === 0) {
    return 'No spreadsheets found.';
  }

  const lines = data.files.map(f =>
    `- **${f.name}**\n  ID: ${f.id}\n  Modified: ${f.modifiedTime.slice(0, 10)}\n  URL: ${f.webViewLink}`
  );

  return `Spreadsheets (${data.files.length}):\n\n${lines.join('\n\n')}`;
}

async function handleFormat(auth: GoogleAuth, input: SheetsInput): Promise<string> {
  if (!input.spreadsheet_id) return 'Error: "spreadsheet_id" is required for action "format".';
  if (!input.format_requests || input.format_requests.length === 0) return 'Error: "format_requests" is required for action "format".';

  const url = `${SHEETS_BASE}/${input.spreadsheet_id}:batchUpdate`;
  const response = await sheetsFetch(auth, url, {
    method: 'POST',
    body: JSON.stringify({ requests: input.format_requests }),
  });

  if (!response.ok) {
    const text = await response.text();
    return `Error: Failed to apply formatting (${response.status}): ${text}`;
  }

  const result = await response.json() as { replies: unknown[] };
  return `Formatting applied. ${result.replies.length} operations completed.`;
}

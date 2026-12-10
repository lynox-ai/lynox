/**
 * Titles for the owner's view of a mandate's writes: a write to a Google document or spreadsheet
 * the owner had not named shows the file's title next to its ID, so the owner can tell which file
 * it was.
 *
 * The title is outside text: anyone who can edit the file chose it. It is read from Google for one
 * answer of the trail route and then dropped. It is never stored, never logged and never reaches the
 * model. Before it is shown it is cleaned (`cleanOutsideTitle`): format and direction characters
 * and control characters removed, whitespace collapsed, cut to a fixed length. The page renders it
 * as plain text. Whenever it cannot be read (no connection, no access, a timeout, an answer that is
 * not a title) the step has no title and shows its ID.
 */
import { targetPairs, type TrailEntry, type TrailStep } from './audit-trail-view.js';
import { googleFetch } from './connector-egress.js';
import type { HostPolicyContext } from './network-guard.js';

/** The longest title shown, in code points, before the cut mark. */
export const TITLE_MAX = 80;
/** At most this many titles are read for one page; later steps show their ID. */
export const TITLES_PER_PAGE = 20;
/** How long one title may take to read. */
export const TITLE_TIMEOUT_MS = 3_000;

/** A Google document or spreadsheet ID as Google writes one. Anything else is not looked up. */
const GOOGLE_FILE_ID = /^[A-Za-z0-9_-]{10,200}$/;

/** Control characters (Cc) and line and paragraph separators: each stands for a break, so each
 *  becomes a space, and whitespace then folds to one line. */
const BREAKS = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
/** Format (Cf: bidi controls, zero-width space, the BOM), private use and unassigned code points:
 *  none of them belongs in a title, and none stands for a space. The two joiners (U+200C, U+200D)
 *  stay: Persian, Indic scripts and emoji sequences need them, and they cannot move text. */
const UNSHOWN = /[\p{Co}\p{Cn}]|(?![\u200C\u200D])\p{Cf}/gu;
/** Letters that draw nothing, so a title of them would show as an empty pair of quotes. */
const BLANK = /[\u115F\u1160\u2800\u3164\uFFA0]/gu;
/** Double quotes and their look-alikes: one inside the title could seem to close the page's quotes
 *  early and make the text after it read as the page's own. Single quotes stay (apostrophes). */
const QUOTE_LIKE = /["\u00AB\u00BB\u02EE\u201C-\u201F\u2033\u2036\u275D\u275E\u2E42\u301D-\u301F\uFF02\u{1F676}-\u{1F678}]/gu;
/** A combining mark (variation selectors included). */
const MARK = /^\p{M}$/u;
/** At most this many combining marks on one letter: stacked, more would draw over the rows around it. */
const MARKS_PER_LETTER = 2;
const LETTERS = new Intl.Segmenter('en', { granularity: 'grapheme' });

/** The two joiners: inside a grapheme they draw nothing and keep the marks around them together. */
const JOINER = /^[\u200C\u200D]$/u;

/** Keeps at most {@link MARKS_PER_LETTER} marks on each letter. A joiner between two marks does not
 *  start a new count, since both marks still sit on the same letter; a letter does, since a
 *  grapheme may hold several (an Indic conjunct is one grapheme with a virama on each consonant
 *  and a vowel sign at its end). */
function capMarks(text: string): string {
  let out = '';
  for (const { segment } of LETTERS.segment(text)) {
    let marks = 0;
    for (const c of segment) {
      if (MARK.test(c)) {
        if (++marks > MARKS_PER_LETTER) continue;
      } else if (!JOINER.test(c)) {
        marks = 0;
      }
      out += c;
    }
  }
  return out;
}
/** A title shows something only if it holds a letter, digit, symbol or punctuation mark. */
const DRAWN = /[\p{L}\p{N}\p{S}\p{P}]/u;

/**
 * The title as the owner's view shows it, or undefined when nothing readable is left. Not a
 * sanitiser for HTML: the page renders the result as text.
 */
export function cleanOutsideTitle(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const text = capMarks(raw.replace(BREAKS, ' ').replace(UNSHOWN, '').replace(BLANK, '').replace(QUOTE_LIKE, ''))
    .replace(/\s+/gu, ' ').trim();
  if (!DRAWN.test(text)) return undefined;
  const points = [...text];
  return points.length <= TITLE_MAX ? text : `${points.slice(0, TITLE_MAX).join('').trimEnd()}\u2026`;
}

/** Which kind of Google file a step wrote to, and its ID, when it is one whose title can be read. */
export type TitledFile = { readonly kind: 'document' | 'spreadsheet'; readonly id: string };

/** The file of a step the owner had not named, when it is a Google document or spreadsheet. */
export function titledFileOf(step: TrailStep): TitledFile | null {
  if (step.unnamed !== true) return null;
  const tool = step.action.split(':')[0];
  const pairs = targetPairs(step.target);
  const kind = tool === 'google_docs' ? 'document' : tool === 'google_sheets' ? 'spreadsheet' : null;
  if (kind === null) return null;
  const id = pairs.get(kind);
  return id !== undefined && GOOGLE_FILE_ID.test(id) ? { kind, id } : null;
}

/** Reads one title; resolves to the raw title, or undefined. Must honour the signal. */
export type TitleReader = (file: TitledFile, signal: AbortSignal) => Promise<unknown>;

/**
 * The entries with a title on each step that wrote to a Google document or spreadsheet the owner
 * had not named, for at most {@link TITLES_PER_PAGE} files. Each read is bounded by
 * {@link TITLE_TIMEOUT_MS}; a read that fails, times out or returns no readable title leaves the
 * step without one. Never throws.
 */
export async function withTitles(entries: readonly TrailEntry[], read: TitleReader | null, timeoutMs: number = TITLE_TIMEOUT_MS): Promise<TrailEntry[]> {
  if (read === null) return [...entries];
  const wanted = new Map<string, TitledFile>();
  const visit = (e: TrailEntry): void => {
    if (e.kind === 'step') {
      const f = titledFileOf(e);
      // A file several steps name is one key, so it is read once and counts once against the cap.
      if (f !== null && wanted.size < TITLES_PER_PAGE) wanted.set(`${f.kind}:${f.id}`, f);
    } else if (e.kind === 'plan') {
      for (const inner of e.entries) visit(inner);
    }
  };
  for (const e of entries) visit(e);
  if (wanted.size === 0) return [...entries];
  const titles = new Map<string, string>();
  await Promise.all([...wanted].map(async ([key, file]) => {
    try {
      // The limit holds even for a reader that ignores the signal: the wait ends with it.
      // run-group-starter: a timeout of one owner request (the trail page), never inside a run; it ends within seconds and reports no spend.
      const signal = AbortSignal.timeout(timeoutMs);
      const ended = new Promise<undefined>((resolve) => { signal.addEventListener('abort', () => resolve(undefined), { once: true }); });
      const title = cleanOutsideTitle(await Promise.race([read(file, signal), ended]));
      if (title !== undefined) titles.set(key, title);
    } catch { /* no title: the step shows its ID */ }
  }));
  const titled = (s: TrailStep): TrailStep => {
    const f = titledFileOf(s);
    const title = f === null ? undefined : titles.get(`${f.kind}:${f.id}`);
    return title === undefined ? s : { ...s, title };
  };
  return entries.map((e) => (e.kind === 'step' ? titled(e)
    : e.kind === 'plan' ? { ...e, entries: e.entries.map((inner) => (inner.kind === 'step' ? titled(inner) : inner)) } : e));
}

/** The smallest view of a Google connection the title read needs. */
export interface TitleAuth {
  getAccessToken(): Promise<string>;
  readonly hostPolicy?: HostPolicyContext | undefined;
}

/**
 * Reads a title from Google with the owner's connection: only the `title` field of a document, only
 * `properties.title` of a spreadsheet. Null without a connection: then no title is read at all.
 */
export function googleTitleReader(auth: TitleAuth | null): TitleReader | null {
  if (auth === null) return null;
  return async (file, signal) => {
    const url = file.kind === 'document'
      ? `https://docs.googleapis.com/v1/documents/${file.id}?fields=title`
      : `https://sheets.googleapis.com/v4/spreadsheets/${file.id}?fields=properties.title`;
    const token = await auth.getAccessToken();
    const res = await googleFetch(url, { headers: { Authorization: `Bearer ${token}` }, signal }, auth.hostPolicy);
    if (!res.ok) return undefined;
    const body = await res.json() as { title?: unknown; properties?: { title?: unknown } };
    return file.kind === 'document' ? body.title : body.properties?.title;
  };
}

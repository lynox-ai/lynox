// The owner's stamp of a schedule, as the view asks for it (641 4b (ii-a), ii-c-min).
//
// `GET /api/tasks/:id/stamp-preview` answers with the schedule the stamp would be held to
// (`subject`, field for field what its `expect` digests), whom the plan acts for, the workflow it
// runs and whether that is confirmed, and the connections the mandate made with its own login.
// The view shows the schedule from the preview, never from the list it polls, and confirms with the
// preview's `expect`: what the owner reads is what is stamped, or the engine answers 409 `changed`.

import { t } from '../i18n.svelte.js';
import { fillTemplate } from '../i18n-fill.js';
import { drawsNothing, markHidden, marksHidden, watchOf } from './trigger-consent.js';
import { setApartAsWritten } from './plan-takeover.js';
import { printCodePoint } from '../visible-text.js';

/** `GET /api/tasks/:id/stamp-preview` (owner only). */
export interface StampPreview {
	expect: string;
	subject: {
		id: string;
		effect: string | null;
		/** `watch`: the run fetches a page and never receives the text. */
		source: string | null;
		title: string;
		description: string | null;
		schedule_cron: string | null;
		/** The watch's config without its baseline, as a JSON string. */
		watch: string | null;
		pipeline_id: string | null;
		pipeline_params: string | null;
		model_tier: string | null;
		wf: string | null;
	};
	/** The address of the mandate the plan acts for; null when it acts for none. */
	by: string | null;
	/**
	 * Who wrote the title and description (`lynox`, `owner` or `mandate:<address>`), for the heading
	 * above them (`planTextHeading`). Not part of `expect`. Null when nothing names a writer.
	 */
	text_by?: string | null | undefined;
	/**
	 * For a workflow schedule: its name, whether it is confirmed, and whether the person it runs for
	 * lost access (absent from an older engine: not ended). Null for any other.
	 */
	workflow: { name: string | null; confirmed: boolean; ended?: boolean } | null;
	/**
	 * The address of the person besides the owner whom the plan's questions reach once it is
	 * stamped (a plan that runs an interactive workflow); null or absent when no one else.
	 */
	asks?: string | null;
	connections: { id: string; profile: string; provider: string; account: string | null }[];
	/**
	 * The hosts the plan's words name, which its runs may read from without asking once stamped;
	 * `afterTaint` when the plan came from a chat that had read outside content. Absent from an
	 * older engine: none.
	 */
	hosts?: { host: string; afterTaint: boolean }[];
}

const MANDATE_TAG = 'mandate:';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const strOrNull = (v: unknown): boolean => v === null || typeof v === 'string';

/**
 * The stamp preview as the engine sends it, or null when the answer has another shape (an older
 * engine, a proxy's page). The block renders every field it reads, so a missing `subject` would
 * throw in the middle of the schedules page instead of saying the preview could not be read.
 */
export function readPreview(raw: unknown): StampPreview | null {
	if (!isObj(raw) || typeof raw['expect'] !== 'string' || raw['expect'] === '' || !strOrNull(raw['by'])) return null;
	const s = raw['subject'];
	if (!isObj(s) || typeof s['id'] !== 'string' || typeof s['title'] !== 'string') return null;
	for (const k of ['effect', 'source', 'description', 'schedule_cron', 'watch', 'pipeline_id', 'pipeline_params', 'model_tier', 'wf']) {
		if (!strOrNull(s[k])) return null;
	}
	const w = raw['workflow'];
	if (w !== null && !(isObj(w) && strOrNull(w['name']) && typeof w['confirmed'] === 'boolean' && (w['ended'] === undefined || typeof w['ended'] === 'boolean'))) return null;
	const c = raw['connections'];
	if (!Array.isArray(c) || !c.every((e) => isObj(e) && typeof e['id'] === 'string' && typeof e['profile'] === 'string' && typeof e['provider'] === 'string' && strOrNull(e['account']))) return null;
	// Who else answers is part of what the owner consents to: absent or null (an older engine, a plan
	// that asks only the owner) is no line; any other shape refuses the preview, so a fault never
	// reads as "only you". The preview is taken as sent, like every other field. An empty name is
	// a person a person erasure took the address of: the view names them "deleted person".
	const a = raw['asks'];
	if (a !== undefined && a !== null && typeof a !== 'string') return null;
	// The hosts are part of what the owner consents to as well: absent is none, any other shape
	// refuses the preview.
	const h = raw['hosts'];
	if (h !== undefined && !(Array.isArray(h) && h.every((e) => isObj(e) && typeof e['host'] === 'string' && typeof e['afterTaint'] === 'boolean'))) return null;
	// `text_by` is not checked here: it only picks the heading (`planTextHeading`), which reads an
	// absent value or one of another shape (an older engine) as no known writer, not as a fault.
	return raw as unknown as StampPreview;
}

/** The fields of a trigger row the stamp predicates read (`GET /api/triggers`). */
export interface StampRow {
	effect?: string | undefined;
	confirmed_at?: string | null | undefined;
	created_by?: string | undefined;
	edited_by?: string | undefined;
	paused?: boolean | undefined;
}

/**
 * Whether the engine holds this schedule until the owner stamps it because a mandate set it up or
 * last changed it: `mandateNeedsOwnerStamp` (engine `request-principal.ts`), the same three
 * fields. An unconfirmed agent run waits too, for its own reason (`awaitsConfirmation`).
 */
export function awaitsOwnerStamp(row: StampRow): boolean {
	return !row.confirmed_at && (row.edited_by ?? row.created_by ?? '').startsWith(MANDATE_TAG);
}

/**
 * Whether the view offers the owner a stamp of this row at all. Not at a paused plan (the confirm
 * route refuses it as paused; the takeover is its way), not at a bulk effect (it locks its
 * confirmation), and not at the backup plan (only the Backups page's save stamps it; the confirm
 * route refuses it).
 */
export function stampable(row: StampRow): boolean {
	return row.paused !== true && !(row.effect ?? '').startsWith('bulk_') && row.effect !== 'backup';
}

/**
 * Effects whose run can use a connection: the ones "Check connections" is offered at, once a
 * schedule is confirmed. A run of any other effect never reads one, so a list would mean nothing.
 */
export function usesConnections(row: StampRow): boolean {
	return row.effect === 'run_agent' || row.effect === 'run_workflow';
}

/**
 * A value someone else wrote (a person's name, a provider read from a host, an account's label) as
 * the stamp's sentences show it: marked by `markHidden` and by nothing else, the set {@link hiddenIn}
 * checks, so every mark has its "marked above" note and a name with an emoji or a joiner reads as
 * written ({@link askedValue} is the one exception); then set apart (`setApartAsWritten`), so a
 * label cannot read as lynox's words. A mark of the box inside the value prints in the same form,
 * without a note: it hides nothing, the box is drawn by it. Its whitespace is not folded: what the
 * owner reads is what they confirm (a soft hyphen and a CR, which `markHidden` drops, stay unseen).
 * An empty value is named as empty by lynox's own word behind its box, outside it. Not cut: a host
 * is read from its end. The view draws it with `MarkedLine`.
 */
export function foreignValue(text: string): string {
	return boxed(text, setApartAsWritten(markHidden(text)));
}

/**
 * Every character that draws nothing or turns how text reads: format characters, default-ignorables
 * (joiners, variation selectors, the Hangul fillers), noncharacters, line and paragraph separators,
 * controls but tab and line break, U+2800, the CR `markHidden` drops, and a surrogate standing alone
 * (half of a character, drawn as a replacement sign that hides which half it was).
 */
const DRAWS_NOTHING_OR_TURNS = /^[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Noncharacter_Code_Point}\p{Zl}\p{Zp}\u0000-\u0008\u000B-\u001F\u007F-\u009F\u2800\uD800-\uDFFF]$/u;

/** A mark that draws on the character before it: non-spacing or enclosing. */
const DRAWS_ON_BASE = /^[\p{Mn}\p{Me}]$/u;

/**
 * The most marks that stay as written on one character in the asks line, as `reasonText` keeps them
 * in a refused migration's reason: a longer run draws over the lines around the name. Vietnamese
 * needs two.
 */
const MARKS_ON_BASE_MAX = 4;

/**
 * Characters printed by their code point although they hide nothing: the opening bracket `⟨` of
 * the `⟨U+XXXX⟩` form `printCodePoint` writes, and the box's own marks (`setApartAsWritten`). A mark
 * after one would draw on the closing bracket of that form, so they are no base either.
 */
const PRINTED_AS_CODE_POINT = /^[\u27E8\uE000-\uE003]$/u;

/**
 * The person a plan's questions reach besides the owner, in the form of {@link foreignValue}'s marks
 * but with every character of {@link DRAWS_NOTHING_OR_TURNS} marked: whoever answers first steers
 * the run, so two addresses that differ by a joiner must read apart. Not in {@link hiddenIn} and
 * without its note: it is the person's own account name, and it never runs as text. An emoji with
 * its joiner shows the joiner's mark. A name of which no character draws anything (`drawsNothing`
 * or {@link DRAWS_NOTHING_OR_TURNS}: combining marks without a base, even with a control among them)
 * shows every character but a plain space, tab or line break by its code point, so two such names
 * read apart; a soft hyphen and a CR are marked too, where `markHidden` drops them. Tabs, line
 * breaks and spaces at the ends or in a run are then printed by `setApartAsWritten`.
 * In a name with a visible character, a mark that has no character to draw on (at the start, after
 * a space or after a character shown by its code point) shows by its code point too, and so does
 * every mark past {@link MARKS_ON_BASE_MAX} on one character: either would otherwise sit on the
 * box's edge or over the lines around it.
 */
export function askedValue(text: string): string {
	const chars = Array.from(text);
	const blank = /\S/u.test(text) && chars.every((c) => /\s/u.test(c) || drawsNothing(c) || DRAWS_NOTHING_OR_TURNS.test(c));
	if (blank) return boxed(text, setApartAsWritten(chars.map((c) => printCodePoint(c, !/[ \t\n]/u.test(c))).join('')));
	// How many marks the character before carries; -1 when there is none to draw on.
	let onBase = -1;
	const shown = chars.map((c) => {
		if (DRAWS_ON_BASE.test(c) && !DRAWS_NOTHING_OR_TURNS.test(c)) {
			const hidden = onBase < 0 || onBase >= MARKS_ON_BASE_MAX;
			if (!hidden) onBase += 1;
			return printCodePoint(c, hidden);
		}
		const hidden = DRAWS_NOTHING_OR_TURNS.test(c);
		onBase = hidden || /\s/u.test(c) || PRINTED_AS_CODE_POINT.test(c) ? -1 : 0;
		return printCodePoint(c, hidden);
	});
	return boxed(text, setApartAsWritten(shown.join('')));
}

function boxed(text: string, box: string): string {
	return text === '' ? `${box} ${t('stamp.value_empty')}` : box;
}

/**
 * Whether a value says anything as the sentence shows it: spaces alone say nothing, but a character
 * `markHidden` prints is something (its mark is what "marked above" points at), so the test runs on
 * the marked text. `trim()` alone would take U+FEFF and U+2028 for space.
 */
function says(text: string | null): text is string {
	return text !== null && markHidden(text).trim() !== '';
}

/** A provider with the account, or "account unknown" (legal POS-069: the line never stays empty). */
function connectionText(c: StampPreview['connections'][number]): string {
	return `${foreignValue(c.provider)} (${says(c.account) ? foreignValue(c.account) : t('stamp.account_unknown')})`;
}

/**
 * The sentence the owner confirms beside (legal POS-069, a binding text): whose own logins the plan
 * would use, and which, as the view lays it out — its words up to the list (`lead`), then one
 * connection per line, each with the comma or the closing words that follow it in the sentence.
 * Read in order, the parts are the sentence word for word ({@link connectionsSentence}). Null when
 * the list is empty. Every value in it is someone else's ({@link foreignValue}); lynox's own
 * fallback for an unnamed person is not.
 */
export function connectionsParts(p: StampPreview): { lead: string; items: string[] } | null {
	if (p.connections.length === 0) return null;
	// `''`: a person an erasure took the address of, named by lynox's description in the same box (U-574).
	const vars = { person: says(p.by) ? foreignValue(p.by) : p.by === '' ? foreignValue(t('mandate.deleted')) : t('takeover.connection_someone') };
	const template = t('stamp.connections');
	const at = template.indexOf('{connections}');
	const texts = p.connections.map(connectionText);
	// A wording without the list's place: the whole sentence, the list joined into it.
	if (at < 0) return { lead: fillTemplate(template, { ...vars, connections: texts.join(', ') }), items: [] };
	const tail = fillTemplate(template.slice(at + '{connections}'.length), vars);
	return { lead: fillTemplate(template.slice(0, at), vars), items: texts.map((x, i) => (i < texts.length - 1 ? `${x},` : `${x}${tail}`)) };
}

/** {@link connectionsParts} as one line of text. */
export function connectionsSentence(p: StampPreview): string | null {
	const parts = connectionsParts(p);
	return parts === null ? null : [parts.lead.trimEnd(), ...parts.items].filter((x) => x !== '').join(' ');
}

/** What the preview's workflow parameters say, one `name: value` per entry; none when unreadable. */
export function paramsOf(raw: string | null): string[] {
	if (raw === null || raw === '') return [];
	try {
		const parsed: unknown = JSON.parse(raw);
		if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return [markHidden(raw)];
		return Object.entries(parsed as Record<string, unknown>).map(([k, v]) => `${markHidden(k)}: ${markHidden(typeof v === 'string' ? v : JSON.stringify(v) ?? '')}`);
	} catch {
		return [markHidden(raw)];
	}
}

/**
 * What the stamp holds, as the view shows it, decided the way the run decides it: the engine's
 * dispatch switches on the effect first, so a workflow by its workflow, a reminder (`notify`) by the
 * title it sends to the owner's devices, a backup by what a backup does; then a watch (`source`) by
 * the page it fetches, anything else by its text. A reminder or a backup never hands its text to a
 * model, so showing it as an instruction would ask the owner to agree to something that does not
 * run. A watch whose page cannot be read shows nothing, and is offered no confirm
 * (`offersConfirmation`'s rule): there would be nothing to agree to.
 */
export function shownAs(p: StampPreview): 'workflow' | 'reminder' | 'backup' | 'watch' | 'unreadable_watch' | 'instruction' {
	if (p.subject.effect === 'run_workflow') return 'workflow';
	if (p.subject.effect === 'notify') return 'reminder';
	if (p.subject.effect === 'backup') return 'backup';
	if (p.subject.source === 'watch') return watchOf({ watch_config: p.subject.watch ?? undefined }) ? 'watch' : 'unreadable_watch';
	return 'instruction';
}

/**
 * The sentence that says what a backup does. A backup on an instance a person runs themselves can
 * also go to Google Drive when the owner turned that on; on a managed instance it cannot
 * (`driveBackupAllowed`). The managed sentence, which leaves Drive out, is shown only when the
 * engine said the instance is managed. Until it answers, or when it could not, the self-host
 * sentence shows: it names Drive as a setting, so it is true on both.
 */
export function backupDoesKey(way: 'loading' | 'failed' | 'managed' | 'self'): 'stamp.backup_does_managed' | 'stamp.backup_does_selfhost' {
	return way === 'managed' ? 'stamp.backup_does_managed' : 'stamp.backup_does_selfhost';
}

/** B3: what the owner's stamp of a confirmed plan lists (`GET /api/triggers`, owner only). */
export interface StampListed {
	lapsed: boolean;
	ended: boolean;
	/** Where the member whose access ended sits: its workflow side needs a copy of the workflow too. */
	ended_on?: 'plan' | 'workflow' | 'workflow_other' | null;
	entries: { provider: string | null; account: string | null; state: 'listed' | 'changed' | 'waits' | 'new' }[];
}

/** One entry of {@link StampListed} as the row says it: provider, account, and how it stands. */
export function listedLine(e: StampListed['entries'][number]): string {
	const provider = e.provider !== null ? foreignValue(e.provider) : t('stamp.state_removed');
	const account = says(e.account) ? foreignValue(e.account) : t('stamp.account_unknown');
	return `${provider} (${account}): ${t(`stamp.state_${e.state}`)}`;
}

/**
 * The note below the list, or none: an ended access first (nothing runs, and a new stamp would not
 * change that), then a list that no longer holds, then an entry the plan may not use. The ended
 * note names "Take over" only at a paused plan: an end the engine cannot prove does not pause it,
 * and then there is no such button (`plan-pause.ts`).
 */
const ENDED_NOTE = { plan: 'stamp.ended_unpaused', workflow: 'stamp.ended_unpaused_workflow', workflow_other: 'stamp.ended_unpaused_workflow_other' } as const;

export function listedNote(l: StampListed, paused: boolean): string | null {
	if (l.ended) return t(paused ? 'stamp.ended' : ENDED_NOTE[l.ended_on ?? 'plan']);
	if (l.lapsed) return t('stamp.lapsed');
	if (l.entries.some((e) => e.state === 'changed' || e.state === 'new')) return t('stamp.not_listed');
	return null;
}

const hides = (x: string | null | undefined): boolean => typeof x === 'string' && marksHidden(x);

/** The parameters as `paramsOf` shows them: each key and value, a non-string value as its JSON. */
function paramsHide(raw: string | null): boolean {
	if (raw === null || raw === '') return false;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return hides(raw);
		return Object.entries(parsed as Record<string, unknown>).some(([k, v]) => hides(k) || hides(typeof v === 'string' ? v : JSON.stringify(v) ?? ''));
	} catch {
		return hides(raw);
	}
}

/**
 * The watch's selector, which the block shows, and its URL as stored: the block shows the URL
 * parsed (percent-encoded, clamped), but the run writes the stored one into the model's prompt.
 */
function watchTexts(watch: string | null): string[] {
	if (watch === null) return [];
	try {
		const c = JSON.parse(watch) as { selector?: unknown; url?: unknown };
		return [c.selector, c.url].filter((x): x is string => typeof x === 'string');
	} catch {
		return [];
	}
}

/**
 * Where text the block SHOWS hid characters (`markHidden` marks them there), or null — exactly the
 * fields the block renders for this kind of plan, so "marked above" always points at a mark. The
 * run hands the stored text to the model, so a clause hidden in invisible characters would run
 * although the owner never read it: such a plan is not offered a confirm. `workflow` when the
 * workflow's name hides them: the model reads a workflow raw, so the workflow has to go too.
 */
export function hiddenIn(p: StampPreview): 'plan' | 'workflow' | null {
	const s = p.subject;
	const as = shownAs(p);
	if (as === 'workflow' && hides(p.workflow?.name ?? s.pipeline_id)) return 'workflow';
	const ofKind = as === 'workflow' ? paramsHide(s.pipeline_params)
		: as === 'watch' ? watchTexts(s.watch).some(hides)
		: as === 'instruction' ? hides(s.title) || hides(s.description)
		// A reminder sends its title; a backup's title is its name, which a failure or an ended plan
		// pushes to the owner. Both blocks show it.
		: as === 'reminder' || as === 'backup' ? hides(s.title)
		: false;
	// No model runs for a reminder or a backup, so the block shows no tier there and checks none.
	const tier = as === 'reminder' || as === 'backup' ? null : s.model_tier;
	const always = [s.schedule_cron, tier, p.by, ...p.connections.flatMap((c) => [c.provider, c.account])];
	return ofKind || always.some(hides) ? 'plan' : null;
}

/**
 * The note under a block that hid characters. In the check, the plan was confirmed before and
 * still runs, so the note says that rather than leave the owner thinking refusing stops it.
 */
export function hiddenNote(onWorkflow: boolean, check: boolean): string {
	if (onWorkflow) return t(check ? 'stamp.hidden_text_workflow_check' : 'stamp.hidden_text_workflow');
	return t(check ? 'stamp.hidden_text_check' : 'stamp.hidden_text');
}

export function hidesText(p: StampPreview): boolean {
	return hiddenIn(p) !== null;
}

/**
 * Whether a confirm may be offered on this preview: not on a watch whose page cannot be shown, not
 * when shown text had invisible characters (`hidesText`), and a workflow schedule only on a
 * confirmed workflow (an unconfirmed one switches it off at its run).
 */
export function confirmable(p: StampPreview): boolean {
	if (shownAs(p) === 'unreadable_watch' || hidesText(p)) return false;
	return p.workflow === null || p.workflow.confirmed;
}

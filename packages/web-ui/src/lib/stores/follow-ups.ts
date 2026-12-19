/**
 * Follow-up suggestion parsing — a PURE module (no runes), so it is unit-testable
 * like ./chat-usage.ts. The engine appends "what next" suggestions to the end of
 * an assistant reply; the UI renders them as clickable pills and strips them from
 * the displayed text.
 */

export interface FollowUpSuggestion {
	label: string;
	task: string;
	/** A chip lynox adds itself, always with the same text: shown in the UI's language
	 *  ({@link withFixedText}), not in the words it arrived with. */
	fixed?: FixedFollowUp;
}

/** The chips lynox adds itself. `bulk_model_switch`: under the chat model's lock on bulk runs, the
 *  one way out (the engine's `BULK_LOCKED_SWITCH_CHIP`). */
export type FixedFollowUp = 'bulk_model_switch';
const FIXED_TEXT: Record<FixedFollowUp, { label: string; task: string }> = {
	bulk_model_switch: { label: 'follow_up.bulk_model_switch_label', task: 'follow_up.bulk_model_switch_task' },
};

/** The chips as they are shown and sent: a fixed one in the UI's language, any other as it came,
 *  then one chip per label. Where a label repeats, the fixed chip stands, so a chip that only
 *  looks like it cannot send something else under its name. */
export function shownFollowUps(fus: readonly FollowUpSuggestion[], t: (key: string) => string): FollowUpSuggestion[] {
	const shown = fus.map((fu) => withFixedText(fu, t));
	const fixedLabels = new Set(shown.filter((fu) => fu.fixed !== undefined).map((fu) => fu.label));
	const seen = new Set<string>();
	return shown.filter((fu) => {
		if (fu.fixed === undefined && fixedLabels.has(fu.label)) return false;
		if (seen.has(fu.label)) return false;
		seen.add(fu.label);
		return true;
	});
}

/** A chip as it is shown and sent: a fixed one in the UI's language, any other as it came. */
export function withFixedText(fu: FollowUpSuggestion, t: (key: string) => string): FollowUpSuggestion {
	if (fu.fixed === undefined) return fu;
	const keys = FIXED_TEXT[fu.fixed];
	return { label: t(keys.label), task: t(keys.task), fixed: fu.fixed };
}

const FOLLOW_UP_RE = /<follow_ups>\s*([\s\S]*?)\s*<\/follow_ups>/;
// Fallback for when the agent emits the suggestions as a BARE trailing JSON array
// without the <follow_ups> wrapper (an observed format drift on longer replies) —
// otherwise the raw `[{"label":…,"task":…}]` leaks into the rendered message.
// Anchored to the end and guarded by requiring both "label" and "task" keys so it
// never consumes ordinary trailing JSON the agent might legitimately show.
const FOLLOW_UP_BARE_RE = /(\[\s*\{[\s\S]*?"label"[\s\S]*?"task"[\s\S]*?\])\s*$/;
// Looser fallback for a bare array followed by TRAILING PROSE ("… [array]\n\nSoll ich …?"):
// the $-anchored form above misses it and the raw JSON leaks. Global (no end-anchor) so we can
// take the LAST occurrence; JSON.parse below is the real guard — an array that doesn't parse to
// {label,task} objects is left untouched, so ordinary mid-text JSON is never stripped.
const FOLLOW_UP_LOOSE_RE = /\[\s*\{[\s\S]*?"label"[\s\S]*?"task"[\s\S]*?\}\s*\]/g;
const MAX_FOLLOW_UPS = 4;
const MAX_LABEL_LENGTH = 40;

/**
 * Remove characters that render as nothing.
 *
 * A chip's `task` is executed on one click, so text in it that a reader cannot
 * see is a smuggling channel with no legitimate use: Unicode tag characters
 * (U+E0000 block) carry a full ASCII payload invisibly, and zero-width joiners
 * and bidi overrides can reorder what is displayed away from what is sent.
 * Stripped at parse, before anything compares or renders them — a guard that
 * runs later is guarding a string it has already shown.
 */
function stripInvisible(s: string): string {
	return s.replace(/[\p{Cf}\p{Cc}]/gu, '').trim();
}

export function parseFollowUps(text: string): { suggestions: FollowUpSuggestion[]; cleanText: string } {
	// Locate the follow-up block: preferred wrapped <follow_ups>…</follow_ups>, else a bare array
	// anchored at the end, else the LAST label+task array anywhere (so trailing prose after the
	// array doesn't cause a leak). We capture the exact span so only the block is stripped.
	let jsonText: string | null = null;
	let spanStart = -1;
	let spanEnd = -1;
	const wrapped = FOLLOW_UP_RE.exec(text);
	if (wrapped) {
		jsonText = wrapped[1]!;
		spanStart = wrapped.index;
		spanEnd = wrapped.index + wrapped[0].length;
	} else {
		const anchored = FOLLOW_UP_BARE_RE.exec(text);
		if (anchored) {
			jsonText = anchored[1]!;
			spanStart = anchored.index;
			spanEnd = anchored.index + anchored[0].length;
		} else {
			// Trailing-prose case: accept the LAST label+task array ONLY as a trailer — there must be
			// reply content BEFORE it (never an array that opens the message) and only a short
			// sentence AFTER it (a follow-up is the tail of a reply, not mid-content JSON). This keeps
			// the $-anchor's false-positive protection while tolerating a short "Soll ich …?" after.
			const all = [...text.matchAll(FOLLOW_UP_LOOSE_RE)];
			const last = all[all.length - 1];
			if (last) {
				const start = last.index!;
				const end = start + last[0].length;
				const before = text.slice(0, start).trim();
				const after = text.slice(end).trim();
				if (before.length > 0 && after.length <= 200) {
					jsonText = last[0];
					spanStart = start;
					spanEnd = end;
				}
			}
		}
	}
	if (jsonText === null) return { suggestions: [], cleanText: text };

	let parsed: unknown;
	try {
		parsed = JSON.parse(jsonText);
	} catch {
		return { suggestions: [], cleanText: text };
	}
	// Not a follow-up block → leave the text completely untouched (never strip mid-text JSON).
	if (!Array.isArray(parsed)) return { suggestions: [], cleanText: text };

	const suggestions = normalizeSuggestions(parsed);
	if (suggestions.length === 0) return { suggestions: [], cleanText: text };

	// Strip ONLY the follow-up span; keep any surrounding text (incl. trailing prose). Collapse a
	// gap left in the middle so removing an inline block doesn't leave a triple newline.
	const cleanText = (text.slice(0, spanStart) + text.slice(spanEnd)).replace(/\n{3,}/g, '\n\n').trim();

	return { suggestions, cleanText };
}

/**
 * Validate + normalize a raw array of suggestion candidates into the rendered
 * shape: skip malformed items (missing/blank label or task), trim + cap the
 * label length, deduplicate by label, and cap the count. Shared by the text
 * parser and the `suggest_follow_ups` tool-input path so both apply identical
 * rules. Returns `[]` for anything that isn't a conforming array.
 */
function normalizeSuggestions(parsed: unknown, keepMark = false): FollowUpSuggestion[] {
	if (!Array.isArray(parsed)) return [];
	const out: FollowUpSuggestion[] = [];
	const seen = new Set<string>();
	for (const item of parsed) {
		if (typeof item !== 'object' || item === null) continue;
		const obj = item as Record<string, unknown>;
		if (typeof obj['label'] !== 'string' || typeof obj['task'] !== 'string') continue;
		const label = stripInvisible(obj['label']).slice(0, MAX_LABEL_LENGTH);
		const task = stripInvisible(obj['task']);
		if (!label || !task) continue;
		if (seen.has(label)) continue;
		seen.add(label);
		out.push(keepMark && obj['fixed'] === 'bulk_model_switch' ? { label, task, fixed: 'bulk_model_switch' } : { label, task });
		if (out.length >= MAX_FOLLOW_UPS) break;
	}
	return out;
}

/**
 * Build follow-up suggestions from the `suggest_follow_ups` tool-call input
 * (`{ suggestions: [{label, task}] }`) — the structured replacement for the
 * text `<follow_ups>` block. Same validation as the text parser (dedup, cap,
 * label length), but there is no visible text to strip: the tool call carries
 * only its input. Returns `[]` for any non-conforming input.
 */
export function followUpsFromToolInput(input: unknown): FollowUpSuggestion[] {
	if (typeof input !== 'object' || input === null) return [];
	// The mark comes only with the tool's input, which the engine writes after removing any mark
	// the model set; a text trailer is the model's own words and never carries one.
	return normalizeSuggestions((input as Record<string, unknown>)['suggestions'], true);
}

/**
 * The chips of a stored turn: the input of its LAST `suggest_follow_ups` call. A turn can hold
 * two (the model is asked once more for a reply it left out and may suggest again), and the live
 * view shows the later set, since each call replaces the chips; a reload must show the same.
 */
export function followUpsFromToolCalls(
	toolCalls: ReadonlyArray<{ name: string; input?: unknown }> | undefined,
): FollowUpSuggestion[] {
	const call = toolCalls?.findLast((t) => t.name === 'suggest_follow_ups');
	return call ? followUpsFromToolInput(call.input) : [];
}

/**
 * What the chip must SHOW beneath its label, or null when the label already says
 * it.
 *
 * A chip displays `label` and, on click, sends `task` as a full agent turn with
 * the whole tool set and no second confirmation. `task` used to be rendered
 * nowhere at all, so the click — the only consent gate there is — was given
 * against text the user had never read. That is a defect on its own, and it got
 * sharper when the engine began MINTING chips from an excerpt of the reply,
 * which can quote a web page, a mail, or a tool result.
 *
 * Returning null when the task adds nothing is not cosmetic: a second line that
 * merely restates the label trains people to stop reading the second line, which
 * is the one case where it matters.
 *
 * The comparison suppresses ONLY on whitespace, case and trailing sentence
 * punctuation. It was briefly looser — it flattened every non-letter/digit — and
 * that hid exactly the payloads this exists to reveal, because the difference
 * between a label and a dangerous task is usually made of punctuation:
 *
 *   "Datei .env lesen"        vs "Datei ../../../.env lesen"   → was hidden
 *   "Mail an anna beispiel de" vs "Mail an anna@beispiel.de"    → was hidden
 *   "Bericht senden"           vs "Bericht senden <tag chars>"  → was hidden
 *
 * The last is the worst: Unicode tag characters are invisible AND were being
 * normalised away, so a whole smuggled instruction compared equal to the label.
 * That is the same mistake as suppressing on `startsWith`, wearing a different
 * hat — an innocuous opening with the payload behind it. When in doubt, show.
 */
export function taskPreview(fu: FollowUpSuggestion): string | null {
	const task = fu.task.trim();
	if (!task) return null;
	const tidy = (s: string): string =>
		s.replace(/\s+/g, ' ').trim().replace(/[.!]+$/, '').toLowerCase();
	return tidy(task) === tidy(fu.label) ? null : task;
}

/** Minimal message shape the history strip operates on (a subset of ChatMessage). */
export interface FollowUpHistoryMessage {
	role: 'user' | 'assistant';
	content: string;
	blocks?: Array<{ type: string; text?: string }>;
	followUps?: FollowUpSuggestion[];
}

/**
 * Re-apply follow-up stripping to a REHYDRATED transcript (thread resume / local snapshot).
 * The live stream-completion handler strips follow-ups client-side, but the server persists the
 * agent's RAW output — the `<follow_ups>` / bare-JSON trailer is still in each assistant turn's
 * `content`. Rendering the server transcript verbatim leaks that raw JSON into the bubble and the
 * pills never reappear (the engine re-entry bug). This mutates in place: strips the trailer from
 * EVERY assistant turn, and keeps the parsed suggestions only on the LAST assistant message (pills
 * are the current "what next", matching the live handler — stale turns get their text cleaned but
 * no pills).
 */
export function stripFollowUpsFromHistory(messages: FollowUpHistoryMessage[]): void {
	let lastAssistantIdx = -1;
	for (let i = 0; i < messages.length; i += 1) {
		if (messages[i]!.role === 'assistant') lastAssistantIdx = i;
	}
	messages.forEach((m, i) => {
		if (m.role !== 'assistant' || !m.content) return;
		const parsed = parseFollowUps(m.content);
		if (parsed.suggestions.length === 0) return;
		m.content = parsed.cleanText;
		if (m.blocks?.length) {
			const lastBlock = m.blocks[m.blocks.length - 1];
			if (lastBlock && lastBlock.type === 'text' && typeof lastBlock.text === 'string') {
				lastBlock.text = parseFollowUps(lastBlock.text).cleanText;
			}
		}
		// Pills only on the last assistant message; earlier turns keep the cleaned text, no pills.
		if (i === lastAssistantIdx) m.followUps = parsed.suggestions;
	});
}

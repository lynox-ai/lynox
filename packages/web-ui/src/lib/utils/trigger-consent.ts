import { printCodePoint } from '../visible-text.js';

/**
 * Whether a trigger is held back until a person confirms it: an agent run
 * (`effect: 'run_agent'`) with no `confirmed_at`. The engine's scheduler skips
 * such a trigger and otherwise leaves it as it is — still enabled, its
 * `next_run_at` kept — so that confirming makes it due in place. Nothing else in
 * the payload tells it apart from a trigger that runs, which is why the view
 * asks this instead of reading `enabled` or `next_run_at`.
 *
 * Not every consent in the product is this one: a workflow trigger carries its
 * confirmation on the workflow, which `executePipeline` checks when the run
 * starts. That one is not visible in this payload and is not what this answers.
 *
 * `trigger-consent.test.ts` holds this against the scheduler's own query, so a
 * change to which triggers wait for consent fails there instead of leaving the
 * view showing the old rule.
 */
export function awaitsConfirmation(trigger: {
	effect?: string | undefined;
	confirmed_at?: string | null | undefined;
}): boolean {
	// An agent run nobody confirmed, or a backup plan no save of the Backups page stamped
	// (`ACCEPTS_SQL` in the engine's trigger-store.ts).
	return (trigger.effect === 'run_agent' || trigger.effect === 'backup') && !trigger.confirmed_at;
}

/**
 * A waiting trigger whose run really carries out the text this view can show.
 *
 * The dispatch switches on the EFFECT first, and inside `run_agent` it picks the
 * executor by SOURCE — `worker-loop.ts`, an `if (task.source === 'watch')` that
 * calls `executeWatch`, else `executeStandard`. A watch runs on the page it
 * fetches, so the instruction below never reaches it. So the consent surface offers the instruction and the button only where
 * the instruction is the truth; a watch shows its waiting state and nothing it
 * would not do. Showing it the same block would be a consent to a text the run
 * ignores, which is worse than showing nothing.
 */
export function showsInstruction(trigger: {
	effect?: string | undefined;
	source?: string | undefined;
	confirmed_at?: string | null | undefined;
}): boolean {
	// A backup run carries out no text either: it waits for the Backups page's save, not for a
	// consent to an instruction.
	return awaitsConfirmation(trigger) && trigger.source !== 'watch' && trigger.effect !== 'backup';
}

/**
 * The address a waiting watch would fetch, when the view can actually show it.
 *
 * A watch is confirmed on its TARGET, not on an instruction it never receives,
 * so the consent needs the address — and if the stored config cannot be read,
 * there is nothing to consent to and the block falls back to the waiting state
 * alone. Saying "confirm this" over an address the view could not produce would
 * be the same mistake as showing a watch the instruction text.
 */
export function showsWatchTarget(trigger: {
	effect?: string | undefined;
	source?: string | undefined;
	confirmed_at?: string | null | undefined;
	watch_config?: string | undefined;
}): boolean {
	return awaitsConfirmation(trigger) && trigger.source === 'watch' && watchOf(trigger) !== undefined;
}

/**
 * The address a CONFIRMED watch fetches, shown on its row (PRD customer-granted-operator-access
 * B6): the escalation of a watch someone the owner let in set up leaves the address out
 * and points to this page, so the page must name it. A waiting watch shows it in its consent
 * block instead (`showsWatchTarget`), never twice; an unreadable config shows nothing.
 */
export function showsWatchAddress(trigger: {
	effect?: string | undefined;
	source?: string | undefined;
	confirmed_at?: string | null | undefined;
	watch_config?: string | undefined;
}): boolean {
	return trigger.source === 'watch' && !awaitsConfirmation(trigger) && watchOf(trigger) !== undefined;
}

/**
 * Whether the block may offer the button at all — ONE gate, so the button
 * cannot outlive the thing it consents to. Each side has its own display and
 * its own test; this is where they meet.
 */
export function offersConfirmation(trigger: {
	effect?: string | undefined;
	source?: string | undefined;
	confirmed_at?: string | null | undefined;
	watch_config?: string | undefined;
}): boolean {
	return showsInstruction(trigger) || showsWatchTarget(trigger);
}

/**
 * Characters that put text where a reader sees none, or render a run in an order
 * it is not written in: the bidi embeddings, overrides and isolates, the
 * zero-width and invisible-format characters, and the TAG block, which encodes a
 * whole second sentence in characters no font draws.
 *
 * The tag block matters most here and was missed once: the run reads
 * `description` raw, so a tagged clause reaches the model while the box shows a
 * short, harmless-looking instruction — the same gap as an instruction the run
 * never receives, only inverted.
 *
 * What is deliberately NOT here, and the omission is the considered half:
 * · LRM/RLM (U+200E/200F) — legitimate in right-to-left text, where they order
 *   digits and punctuation around a word. `chat-framing.ts` leaves them for the
 *   same reason and states the trade: the overrides buy an attacker the actual
 *   reversal, the marks only nudge neutrals.
 * · ZWJ/ZWNJ (U+200D/200C) — these belong to the words, not to the framing.
 *   Stripping ZWJ splits an emoji family into three people; stripping ZWNJ turns
 *   the Persian `\u0645\u06CC\u200C\u0631\u0648\u062F` into a different word.
 *   `prompt-origin.ts` does strip them, because its field is a short workflow
 *   label and never prose; this one is prose someone has to read and act on.
 * · Variation selectors and combining marks — they change how a visible
 *   character is drawn, and removing them damages emoji and half the alphabets
 *   that are not Latin.
 *
 * Not a complete answer to "reads as its opposite": natural right-to-left prose
 * reorders neutral characters with no control character at all, and nothing in
 * this package sets `dir`. That is a wider gap than this block.
 */
const FORGING_CHARS = /[\u00AD\u061C\u180E\u200B\u202A-\u202E\u2060-\u2064\u2066-\u2069\u3164\uFEFF\uFFF9-\uFFFB\u{E0000}-\u{E007F}]/gu;
/**
 * The C0/C1 ranges and the Unicode separators, but NOT tab and newline: the text
 * this cleans is an instruction written over several lines, and its line breaks
 * are content.
 */
// eslint-disable-next-line no-control-regex -- removing them is the point
const CONTROL_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u2028\u2029]/g;

const MARKED = new RegExp(`${FORGING_CHARS.source}|${CONTROL_CHARS.source}`, 'gu');

/** Pasted text carries these often and they cannot hold a clause: a soft hyphen, and the CR of CRLF. */
const DROPPED_SILENTLY = /[\u00AD\r]/gu;

/**
 * `displaySafe`, but each character it would take out is printed as its code point (`⟨U+202E⟩`)
 * instead, so a reader sees WHERE text was hidden. `DROPPED_SILENTLY` still goes without a mark.
 */
export function markHidden(text: string): string {
	// A value that draws nothing at all reads as an empty box: Hangul fillers, joiners, variation
	// selectors, non-spacing marks without a base, U+2800. Then each of its characters but a plain
	// space, tab or line break is shown by its code point (U+FEFF and the line separators count as
	// space for `\s`, and are marked all the same). Inside text with something visible they stay as
	// written: Korean spells decomposed syllables with the fillers, an emoji needs its joiner. A soft
	// hyphen and a CR go without a mark here too (`DROPPED_SILENTLY`).
	// `printCodePoint` prints every `⟨` as well, so typed text that spells a mark with it never
	// reads as one. Brackets of other scripts that look alike are not covered.
	const kept = text.replace(DROPPED_SILENTLY, '');
	if (drawsNothing(text)) return Array.from(kept, (c) => printCodePoint(c, !/[ \t\n]/u.test(c))).join('');
	return Array.from(kept, (c) => printCodePoint(c, MARKED_CHAR.test(c))).join('');
}

const MARKED_CHAR = new RegExp(`^(?:${MARKED.source})$`, 'u');

/**
 * Only characters that draw nothing: space, the Hangul fillers, U+2800, default-ignorables,
 * non-spacing marks and format characters. Spacing and enclosing marks (Mc, Me) draw something and
 * are not here. A few format characters draw a sign (the Arabic number and end-of-ayah marks,
 * U+0600-0605, U+06DD): a value of them alone is marked too, the side that refuses.
 */
const DRAWS_NOTHING = /^[\s\u115F\u1160\u3164\uFFA0\u2800\p{Default_Ignorable_Code_Point}\p{Mn}\p{Cf}]*$/u;

/**
 * Whether a value draws nothing at all ({@link DRAWS_NOTHING}) but is more than plain space: the
 * value {@link markHidden} shows character by character.
 */
export function drawsNothing(text: string): boolean {
	return DRAWS_NOTHING.test(text) && /\S/u.test(text);
}

/**
 * The instruction as the block shows it ({@link instructionOf}), each field marked on its own
 * first: a field that draws nothing is shown by its code points also next to a field that does,
 * as `stamp-confirm.ts` `hiddenIn` reads each field on its own.
 */
export function markedInstruction(trigger: { title: string; description?: string | undefined }): string {
	return instructionOf({ title: markHidden(trigger.title), description: trigger.description === undefined ? undefined : markHidden(trigger.description) });
}

/**
 * Whether `markHidden` marks a hidden character in this text. A `⟨` it prints is no hidden
 * character: someone may have pasted text the block showed, and it does not refuse a plan.
 */
export function marksHidden(text: string): boolean {
	return markHidden(text) !== Array.from(text.replace(DROPPED_SILENTLY, ''), (c) => printCodePoint(c, false)).join('');
}

/**
 * What a person reads before they allow a run: strip what forges rather than
 * fills, keep everything that carries meaning.
 *
 * Narrower than the chat's own two framing defences and for a stated reason (see
 * `FORGING_CHARS`): this text is prose in whatever language it was written in,
 * and it is shown next to a button that grants an unattended run. A
 * right-to-left override can make an instruction read as its own opposite, and
 * an invisible space can hide a clause inside a sentence that looks complete —
 * those go. The characters a language needs to spell its own words stay.
 *
 * Deliberately NOT `sanitizeFramingField`: that one collapses every whitespace
 * run to a single space and clamps, which is right for a one-line seed message
 * and wrong here — it would turn the instruction into a wall of text and cut it
 * off, and what is cut off is exactly what someone hides at the end.
 *
 * Escaping is Svelte's job and this does not replace it; the template renders
 * text, never `{@html}`.
 */
export function displaySafe(text: string): string {
	return text.replace(FORGING_CHARS, '').replace(CONTROL_CHARS, '');
}

/**
 * What an agent run is told to do, as the engine composes it.
 *
 * `executeStandard` builds `Task: <title>\n\n<description>` and drops the
 * description when it only repeats the title — so a trigger without one runs on
 * its title alone, and then the title IS the instruction. The list shows titles
 * clipped to two lines, which is why this returns the whole thing for the
 * consent block rather than the description by itself.
 */
export function instructionOf(trigger: { title: string; description?: string | undefined }): string {
	const description = trigger.description?.trim() ?? '';
	if (description === '' || description === trigger.title.trim()) return trigger.title;
	return `${trigger.title}\n\n${description}`;
}

/**
 * The page a watch trigger reads — as the HOST it would be fetched from, plus
 * the rest, because the host is the thing being agreed to.
 *
 * A watch does not run the text above: `executeWatch` builds its prompt from
 * this URL and from what it fetched there, and the description reaches it
 * nowhere. Confirming one without seeing the address would be consent to a
 * repeated fetch of a page the view never showed.
 *
 * The host is parsed out with `URL` rather than shown inside the string, and the
 * reason is a measured deception: `https://lynox.ai@evil.example/prices` READS
 * as the product's own domain and is fetched from `evil.example` — the `@` makes
 * everything before it a username. What is shown is `parsed.host`, which is what
 * the fetch sends as its `Host` header, INCLUDING a non-default port: a watch on
 * `:8443` is a different target than one on 443, and hiding that would be the
 * same class of omission one line up.
 *
 * Only `http:`/`https:` yield anything. `ftp://…` parses and has a host, so it
 * would have been offered for consent while the fetch rejects the protocol — a
 * consent for something that cannot happen is as wrong as one for something the
 * reader cannot see.
 *
 * Both parts are bounded, and that is deliberate after a correction that bounded
 * only the second: `https://<5000 chars>.example/x` put the whole wall in the
 * HOST. What buries the button is length, not which half it sits in.
 *
 * `watch_config` is JSON that reaches here as a string from the wire; anything
 * that is not an object with a usable `url` yields nothing, and the block that
 * shows it disappears rather than rendering an empty label.
 */
export function watchOf(trigger: { watch_config?: string | undefined }):
	{ host: string; rest: string; intervalMinutes?: number | undefined } | undefined {
	if (!trigger.watch_config) return undefined;
	try {
		const config = JSON.parse(trigger.watch_config) as { url?: unknown; interval_minutes?: unknown };
		if (typeof config.url !== 'string' || config.url === '') return undefined;
		const parsed = new URL(config.url);
		if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
		if (parsed.hostname === '') return undefined;
		const interval = typeof config.interval_minutes === 'number' && Number.isFinite(config.interval_minutes)
			? { intervalMinutes: config.interval_minutes }
			: {};
		return {
			host: clampForDisplay(`${parsed.protocol}//${parsed.host}`),
			rest: clampForDisplay(`${parsed.pathname}${parsed.search}${parsed.hash}`),
			...interval,
		};
	} catch {
		return undefined;
	}
}

/**
 * Bound a piece of the shown address.
 *
 * `URL` percent-encodes the characters `displaySafe` removes, and IDNA rejects
 * or strips them in a host, so what reaches the view is already ASCII — which is
 * why the address does not go through `displaySafe` and why this cut is by code
 * point only as a matter of form.
 */
function clampForDisplay(part: string): string {
	const chars = [...part];
	return chars.length > URL_DISPLAY_MAX ? `${chars.slice(0, URL_DISPLAY_MAX - 1).join('')}\u2026` : part;
}

/** Long enough for a real URL with a path, short enough to leave the button on screen. */
const URL_DISPLAY_MAX = 160;

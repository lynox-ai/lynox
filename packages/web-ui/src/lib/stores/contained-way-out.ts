/**
 * The way out of a chat that only reads: "Plan in a new chat".
 *
 * A chat that read data through a store connection is contained: it reads and explains, and the
 * engine refuses every write and every bulk plan in it. The way out is a new chat that does not read
 * the store: where this instance runs bulk runs that read a Shopify store, it plans the change as
 * one, which reads the store itself; where it does not, it says what is missing and drafts texts the
 * user copies into the store. A request to another service runs there. That chat starts with the user's own words
 * from the old one in its input, unsent, so the user sees what goes across before it does.
 *
 * Only what the user typed (or dictated) goes across: never an answer, a tool result, a loaded
 * context or a text the app composed, even when it sits in a message with the role `user`. The
 * mark is `typed`, set where the composer sends, so a message without it is not taken: a chat
 * loaded from the server carries no mark and starts the new chat empty rather than guess.
 */
import { hiddenCharIndexes } from '../hidden-chars.js';
import { stripVoicePrefix } from '../utils/voice-prefix.js';

/** The reasons the engine gives a refusal in a contained chat. Mirrors `ContainedRefusalReason`. */
export type ContainedRefusalReason = 'contained_call' | 'contained_write' | 'contained_plan';

const REASONS: ReadonlySet<string> = new Set<ContainedRefusalReason>(['contained_call', 'contained_write', 'contained_plan']);

/** The reason on a `tool_result` event, or undefined when it carries none the UI knows. */
export function containedReason(value: unknown): ContainedRefusalReason | undefined {
	return typeof value === 'string' && REASONS.has(value) ? (value as ContainedRefusalReason) : undefined;
}

/** Whether a refusal gets the button under its answer: every refusal that carries a reason, unless
 *  the engine said a new chat would refuse it the same (`wayOut: false`). A
 *  store write or a bulk plan is planned in the new chat; a request to another service or a tool
 *  this chat may not call runs there. The engine's text for each names the new chat
 *  (`containment.ts`); a refusal without a reason gets no button, and the bar above the input
 *  still has one. */
export function refusalOffersNewChat(call: { contained?: ContainedRefusalReason | undefined; wayOut?: false | undefined }): boolean {
	return call.contained !== undefined && REASONS.has(call.contained) && call.wayOut !== false;
}

/** The most messages of the user's that go across. Older ones are marked with an ellipsis. */
export const PREFILL_MAX_MESSAGES = 5;

/** A message as far as the prefill reads it. */
export interface PrefillSource {
	role: string;
	content: string;
	typed?: boolean | undefined;
}

export interface ContainedPrefill {
	/** The input text for the new chat; empty when the old chat holds no typed message. */
	text: string;
	/** Whether a character the reader does not see was taken out. */
	removedHidden: boolean;
}

/** Take out every character `hiddenCharIndexes` names. Those it keeps in place stay: a joiner
 *  inside an emoji, a mark inside a word. */
export function withoutHidden(text: string): { text: string; removed: boolean } {
	const at = hiddenCharIndexes(text);
	if (at.length === 0) return { text, removed: false };
	const drop = new Set(at);
	return { text: Array.from(text).filter((_, i) => !drop.has(i)).join(''), removed: true };
}

/** What the app adds to a typed message for its bubble: the 🎤 in front of a dictated one and the
 *  📎 line naming the attached files (`chat.svelte.ts`, `ChatView.svelte`). Neither was typed, and
 *  the files do not go across, so the new chat gets the words without them. */
const ATTACHMENT_LINE = /\n📎 [^\n]*$/u;

function withoutAppMarks(text: string): string {
	return stripVoicePrefix(text.replace(ATTACHMENT_LINE, ''));
}

/** The input text for the new chat: the user's typed messages, oldest first, at most the last
 *  `PREFILL_MAX_MESSAGES`, each without what the app added and without hidden characters. */
export function containedPrefill(messages: readonly PrefillSource[]): ContainedPrefill {
	const typed = messages.filter((m) => m.role === 'user' && m.typed === true);
	const kept = typed.slice(-PREFILL_MAX_MESSAGES);
	let removedHidden = false;
	const parts: string[] = [];
	for (const m of kept) {
		const clean = withoutHidden(withoutAppMarks(m.content));
		if (clean.removed) removedHidden = true;
		const text = clean.text.trim();
		if (text) parts.push(text);
	}
	if (parts.length > 0 && typed.length > kept.length) parts.unshift('…');
	return { text: parts.join('\n\n'), removedHidden };
}

/** The run options of a send from the composer. Only text the user typed into an empty composer
 *  is marked `typed`: the bubble's mark, which the prefill above takes, and the engine's
 *  (`composedFromEmpty`). Text the app put into the composer (a new chat's prefill, the sentence of
 *  the way back, an answer drafted from a question's options) stays unmarked, also once the user
 *  adds to it; so does a files-only send, whose text is the app's stand-in. */
export function composerSendOptions(task: string, fromEmpty: boolean): { typed: true; composedFromEmpty: true } | undefined {
	return task !== '' && fromEmpty ? { typed: true, composedFromEmpty: true } : undefined;
}

/**
 * The sentences above the input of a chat opened with "Plan in a new chat", as i18n keys, from
 * `GET /api/config`. A bulk run is promised only where bulk runs are on and may read a Shopify
 * store (`bulk_runs.on` and `bulk_runs.shopify`), as the engine's text for that chat does
 * (`chat-context.ts › containedOriginContext`), and in the same order: what is missing for the
 * Shopify read, then for bulk runs, support once. Bulk runs the owner can turn on (`source` is
 * `'config'`, or `allowed`: a pool tier the control plane has opened them on) get the place of the
 * switch; the others go to support, as the engine reads it (`bulk-switch.ts › bulkRunsTurnedOnBy`).
 * Where the engine database did not open (`db` false) the switch is locked, so no place is named.
 * A mandate's session (`viewer`) does not see the owner's switch or configuration: its sentences
 * say the owner turns them on. A config that could not be read gives no line:
 * the engine reads the state when the message is sent, and a line saying either way could
 * contradict its answer.
 */
export function originLineKeys(ok: boolean, data: unknown): string[] {
	const cfg = ok && typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : null;
	const bulk = cfg !== null && typeof cfg['bulk_runs'] === 'object' && cfg['bulk_runs'] !== null
		? (cfg['bulk_runs'] as Record<string, unknown>) : null;
	if (bulk === null) return [];
	const bulkRuns = bulk['on'] === true;
	const shopify = bulk['shopify'] === true;
	if (bulkRuns && shopify) {
		// The chat model may not plan a bulk run: no promise of one, but the switch that lifts it.
		return bulk['plan_locked'] === true ? ['contained.origin_line_locked', 'contained.origin_line_draft'] : ['contained.origin_line'];
	}
	const managed = !!cfg!['managed'];
	const mandate = bulk['viewer'] === 'mandate';
	const keys = ['contained.origin_line_off'];
	if (!shopify) keys.push(managed ? 'contained.way_support' : mandate ? 'contained.way_flag_mandate' : 'contained.way_flag');
	if (!bulkRuns) {
		if (bulk['source'] === 'config' || bulk['allowed'] === true) {
			if (bulk['db'] !== false) keys.push(mandate ? 'contained.way_setting_mandate' : 'contained.way_setting');
		} else if (!keys.includes('contained.way_support')) keys.push('contained.way_support');
	}
	keys.push('contained.origin_line_draft');
	return keys;
}

/** A chat as far as the way back reads it: an entry of the thread list. */
export interface WayBackThread {
	id: string;
	is_archived?: number | undefined;
	contained?: boolean | undefined;
	contained_unknown?: string | undefined;
}

/**
 * The way back from a chat opened with "Plan in a new chat": the chat it came from, while the thread
 * list still holds it, not archived, as a chat that only reads, on a record the engine could read.
 * Otherwise none: a chat that was deleted, archived or is no longer known gets no button.
 */
export function wayBackTarget(origin: string | null, threads: readonly WayBackThread[]): string | null {
	if (origin === null) return null;
	const thread = threads.find((th) => th.id === origin);
	if (!thread || (thread.is_archived ?? 0) !== 0 || thread.contained !== true || thread.contained_unknown !== undefined) return null;
	return origin;
}

/**
 * Whether the bar of a read-only chat adds the line that the chat model may not plan a bulk run,
 * from `GET /api/config`: only where bulk runs are on, the Shopify read is on, and the engine
 * locks their planning on this model (`bulk_runs.plan_locked`) — the same three the opened chat's
 * line reads ({@link originLineKeys}), so the two never disagree. "Plan in a new chat" stays offered either way: the new chat
 * still works for everything else, and after the switch for a bulk run too. A config that could
 * not be read gives no line.
 */
export function planLockLineShown(ok: boolean, data: unknown): boolean {
	const cfg = ok && typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : null;
	const bulk = cfg !== null && typeof cfg['bulk_runs'] === 'object' && cfg['bulk_runs'] !== null
		? (cfg['bulk_runs'] as Record<string, unknown>) : null;
	return bulk !== null && bulk['on'] === true && bulk['shopify'] === true && bulk['plan_locked'] === true;
}

/** The keys whose sentence names where the chat model is switched, filled in from these labels so
 *  the path reads as the settings pages name it. */
const PLAN_LOCK_KEYS: ReadonlySet<string> = new Set(['contained.plan_lock_line', 'contained.origin_line_locked']);
export const MODEL_SWITCH_PATH_KEYS: readonly string[] = ['settings.title', 'settings.config', 'llm.main_model.heading'];

/** A contained line's text: the plan-lock sentences get the path to the model switch. */
export function containedLineText(key: string, t: (key: string) => string, tf: (key: string, vars: Record<string, string>) => string): string {
	return PLAN_LOCK_KEYS.has(key) ? tf(key, { path: MODEL_SWITCH_PATH_KEYS.map((k) => t(k)).join(' → ') }) : t(key);
}

/**
 * What the page says about a chat that only reads (`contained`), as i18n keys.
 *
 * Enforcement does not change here: the engine counts a chat as contained also when it cannot
 * read whether the chat read store data (engine.db unreadable, or a provisioned instance without
 * the record). Then it adds `contained_unknown`, and the page must not say the chat read store
 * data: it says the check failed, that this holds for every chat, and where to look — support on
 * an instance the control plane set up, the instance's logs on a self-hosted one.
 */

/** Why a chat counts as contained although its record could not be read, and so where to look. */
export type ContainedUnknown = 'provisioned' | 'self-hosted';

/** `contained_unknown` from the engine, or null for a value it does not send. */
export function readContainedUnknown(value: unknown): ContainedUnknown | null {
	return value === 'provisioned' || value === 'self-hosted' ? value : null;
}

/** The places that name the read-only state. */
export type ContainedSlot = 'locked' | 'badge' | 'bar' | 'error';

const KNOWN: Record<ContainedSlot, string> = {
	locked: 'threads.contained_locked',
	badge: 'threads.contained_badge',
	bar: 'contained.bar',
	error: 'threads.error_contained',
};

const UNKNOWN: Record<ContainedSlot, string> = {
	locked: 'threads.contained_locked_unknown',
	badge: 'threads.contained_badge_unknown',
	bar: 'contained.bar_unknown',
	error: 'threads.error_contained_unknown',
};

/** The keys for `slot`, joined with a space when shown. A failed check names where to look, except
 *  in the badge, which is too short for it. With `keeps`, the bar says what the chat no longer does
 *  instead of that it only reads, since it can still create tables and reports. */
export function containedTextKeys(slot: ContainedSlot, unknown: ContainedUnknown | null, keeps = false): string[] {
	const bar = slot === 'bar' && keeps;
	if (unknown === null) return [bar ? 'contained.bar_kept' : KNOWN[slot]];
	if (slot === 'badge') return [UNKNOWN.badge];
	return [bar ? 'contained.bar_unknown_kept' : UNKNOWN[slot], unknown === 'provisioned' ? 'contained.unknown_way_support' : 'contained.unknown_way_logs'];
}

/**
 * The engine's `contained` answer in `GET /api/config` (`core/contained-config.ts`), with whose
 * session asks. A config that could not be read, or a value the engine did not send, reads as off:
 * the page then keeps its read-only texts, which promise less.
 */
export interface ContainedView {
	readonly keeps: boolean;
	readonly keywordWay: boolean;
	readonly erasure: boolean;
	readonly mistralStore: boolean;
	/** A mandate's session: the texts name the owner of this instance and its store. */
	readonly mandate: boolean;
}

export const CONTAINED_VIEW_OFF: ContainedView = Object.freeze({ keeps: false, keywordWay: false, erasure: false, mistralStore: false, mandate: false });

export function readContainedView(ok: boolean, data: unknown): ContainedView {
	const cfg = ok && typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : null;
	const c = cfg !== null && typeof cfg['contained'] === 'object' && cfg['contained'] !== null
		? (cfg['contained'] as Record<string, unknown>) : null;
	if (c === null) return CONTAINED_VIEW_OFF;
	return {
		keeps: c['keeps'] === true,
		keywordWay: c['keyword_way'] === true,
		erasure: c['erasure'] === true,
		mistralStore: c['mistral_store'] === true,
		mandate: cfg !== null && cfg['viewer'] === 'mandate',
	};
}

/**
 * The notice a run adds when it made the chat contained: its title key and its body keys, joined
 * with a space when shown. Without `keeps` the texts of a chat that only reads. With it:
 * DataForSEO only where the way is open, the owner of this instance for a mandate, and
 * the sentence that tables and reports are deleted only where removing a store connection erases
 * them.
 */
export function containedNoticeKeys(view: ContainedView): { title: string; body: string[] } {
	if (!view.keeps) return { title: 'contained.notice_title', body: ['contained.notice_body'] };
	const who = view.mandate ? '_mandate' : '';
	const body = [`contained.notice_body_kept${view.keywordWay ? '_keywords' : ''}${who}`, 'contained.notice_kept_tables'];
	if (view.erasure) body.push('contained.notice_kept_erased');
	return { title: `contained.notice_title_kept${who}`, body };
}

/** The line under the composer of a chat whose model the provider list refuses, or null. */
export function mistralStoreLineKey(view: ContainedView): string | null {
	if (!view.mistralStore) return null;
	return view.mandate ? 'contained.mistral_store_line_mandate' : 'contained.mistral_store_line';
}

import { t } from '../i18n.svelte.js';

/** The most of a block's reason a toast carries; a longer reason is cut at the last whole word. */
export const BLOCKED_TOAST_MAX_CHARS = 200;

/** A reason longer than the toast holds, cut after its last whole word and marked with "…". A
 *  single word longer than the limit is cut at the limit. */
export function cutAtWord(text: string, max: number = BLOCKED_TOAST_MAX_CHARS): string {
	const trimmed = text.trim();
	if (trimmed.length <= max) return trimmed;
	const head = trimmed.slice(0, max);
	// The limit falls right after a whole word: keep it. Otherwise drop the word it falls inside.
	const lastSpace = /\s/.test(trimmed.charAt(max)) ? max : head.search(/\s\S*$/);
	// A cut inside one long word may split a surrogate pair: its lone first half goes too.
	const cut = (lastSpace > 0 ? head.slice(0, lastSpace) : head).replace(/[\uD800-\uDBFF]$/, '');
	return `${cut.replace(/[\s,;:.–-]+$/, '')}…`;
}

/** The toast of a run the engine blocked before the model. When the chat's note already says why
 *  (`reasonInNote`), the toast only points there: the same sentence twice on one screen says
 *  nothing new. Otherwise the toast carries the reason itself, cut at a whole word. */
export function blockedToastText(detail: string, reasonInNote: boolean): string {
	if (reasonInNote) return t('chat.run_blocked_see_note');
	const reason = cutAtWord(detail);
	return reason ? `${t('chat.run_blocked')}: ${reason}` : t('chat.run_blocked');
}

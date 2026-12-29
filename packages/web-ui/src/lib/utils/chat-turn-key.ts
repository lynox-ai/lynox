import { isChatRunClientKey } from '../contract/http.js';

/**
 * The key a user message is given once, when its bubble is made, and sent as `client_key` with
 * every send of that message (`ChatRunIdempotency`). A UUID where the browser has one;
 * `crypto.randomUUID` exists only in a secure context, so a self-hosted instance reached over
 * plain http gets 16 random bytes as hex instead. Both have the form the engine accepts.
 */
export function newTurnKey(): string {
	const c: Crypto | undefined = typeof crypto !== 'undefined' ? crypto : undefined;
	if (c && typeof c.randomUUID === 'function') return c.randomUUID();
	const bytes = new Uint8Array(16);
	if (c && typeof c.getRandomValues === 'function') c.getRandomValues(bytes);
	else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
	return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The key of a server row (`client_key` of a rendered user message), when it has a valid one. */
export function rowKey(row: unknown): string | undefined {
	if (typeof row !== 'object' || row === null) return undefined;
	const { role, client_key: key } = row as { role?: unknown; client_key?: unknown };
	return role === 'user' && isChatRunClientKey(key) ? key : undefined;
}

function isUserText(row: unknown): boolean {
	if (typeof row !== 'object' || row === null) return false;
	const { role, content } = row as { role?: unknown; content?: unknown };
	return role === 'user' && typeof content === 'string' && content.trim().length > 0;
}

/** An answer row that holds nothing the reader could have read: a failure note, or empty. */
function isEmptyAnswer(row: unknown): boolean {
	if (typeof row !== 'object' || row === null) return false;
	const { role, content, blocks, toolCalls } = row as { role?: unknown; content?: unknown; blocks?: unknown; toolCalls?: unknown };
	if (role !== 'assistant') return false;
	if (typeof content === 'string' && content.trim().length > 0) return false;
	if (Array.isArray(blocks) && blocks.length > 0) return false;
	if (Array.isArray(toolCalls) && toolCalls.length > 0) return false;
	return true;
}

/**
 * Whether the user row at `i` was answered by nothing but a failure note, or by nothing: the rows
 * after it, up to the next user row with words, hold nothing the reader could have read. The one
 * notion of "this send did not run" both the fold below and {@link answeredKeys} read.
 */
export function unansweredAt(rows: readonly unknown[], i: number): boolean {
	for (let j = i + 1; j < rows.length && !isUserText(rows[j]); j++) {
		const r = rows[j];
		if (typeof r === 'object' && r !== null && (r as { role?: unknown }).role === 'user') continue;
		if (!isEmptyAnswer(r)) return false;
	}
	return true;
}

/**
 * A server transcript with each failed send of a message folded into its later send: a user row
 * whose key comes again further on, and that nothing but a failure note (or nothing) answered, is
 * left out. Its note stays where it is. A message a stop left standing with part of an answer
 * after it is kept, as is every row without a key. Rows are the `/threads/:id/messages` rows as
 * they come; anything that is not such a row is kept as it is.
 */
export function collapseKeyedRetries<T>(rows: readonly T[]): T[] {
	const later = new Set<string>();
	const drop = new Set<number>();
	for (let i = rows.length - 1; i >= 0; i--) {
		const key = rowKey(rows[i]);
		if (key === undefined) continue;
		if (later.has(key) && unansweredAt(rows, i)) drop.add(i);
		later.add(key);
	}
	return drop.size === 0 ? [...rows] : rows.filter((_, i) => !drop.has(i));
}

/**
 * Notes that say nothing about the message they stand behind: the outcome of an approved mail
 * (sent, failed or unknown), written into the thread when its send ends, and the marker that the
 * history was compacted. Every other note, and one whose code is not known here, counts here as
 * saying that the message before it ended without an answer.
 */
const OTHER_MATTER_NOTES: ReadonlySet<string> = new Set(['approval_sent', 'approval_failed', 'approval_unknown', 'context_compacted']);

/** Whether a row's note is one of {@link OTHER_MATTER_NOTES}. Anything that is not such a note is not. */
export function speaksOfAnotherMatter(note: unknown): boolean {
	if (typeof note !== 'object' || note === null) return false;
	const code = (note as { code?: unknown }).code;
	return typeof code === 'string' && OTHER_MATTER_NOTES.has(code);
}

/**
 * Whether a run of the thread is live, as {@link answeredKeys} reads it: `false` (none), `true`
 * (live, its message not named), or `{ key }` (live, started for the message with that key).
 */
export type LiveRun = boolean | { key: string };

/**
 * The keys of the messages a transcript shows as arrived: the last user row with the key was
 * answered by more than a failure note or nothing ({@link unansweredAt}). A message whose only
 * row failed is not among them: it was not run, and a local copy waiting to send it again stays.
 * While a run of the thread is live (`runLive`), a last user message with nothing after it is
 * the one that run works on and has no answer yet: it has arrived too. Nothing after it means no
 * row at all, or only empty answer rows without a note (a reply made only of non-text blocks
 * projects to an empty row) or with a note about another matter (an approved mail's outcome, a
 * compaction). A failure note after it never counts: that message failed, and the
 * live run may be another message's whose row is not written yet. When the live run names the
 * key of the message it was started for (`{ key }`), only a last message with that key is
 * counted so: a last message with another key, or none, is not the one that run works on.
 * `keyOf` reads a row's key (a server row's `client_key`, a bubble's `turnKey`).
 */
export function answeredKeys<T>(rows: readonly T[], keyOf: (row: T) => string | undefined, runLive: LiveRun = false): Set<string> {
	const seen = new Set<string>();
	const answered = new Set<string>();
	let lastUser = -1;
	for (let i = rows.length - 1; i >= 0 && lastUser < 0; i--) if (isUserText(rows[i])) lastUser = i;
	// The live run's message: the last user row, followed by nothing but empty answers without a
	// failure note.
	let liveRow = -1;
	const liveKey = typeof runLive === 'object' ? runLive.key : undefined;
	if (runLive !== false && lastUser >= 0 && (liveKey === undefined || keyOf(rows[lastUser]!) === liveKey)) {
		liveRow = lastUser;
		for (let j = lastUser + 1; j < rows.length; j++) {
			const r = rows[j];
			const note = typeof r === 'object' && r !== null ? (r as { note?: unknown }).note : undefined;
			if (!isEmptyAnswer(r) || (note !== undefined && !speaksOfAnotherMatter(note))) { liveRow = -1; break; }
		}
	}
	for (let i = rows.length - 1; i >= 0; i--) {
		const r = rows[i]!;
		if (typeof r !== 'object' || r === null || (r as { role?: unknown }).role !== 'user') continue;
		const key = keyOf(r);
		if (key === undefined || seen.has(key)) continue;
		seen.add(key);
		if (!unansweredAt(rows, i) || i === liveRow) answered.add(key);
	}
	return answered;
}

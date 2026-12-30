/**
 * What a question's card says about the time it has left, or null for nothing. A day-long
 * countdown ticking by the second makes pressure there is none of, so with an hour or more left
 * the card shows no number. Under an hour it names whole minutes, rounded down so it never
 * promises time the question does not have; under a minute, seconds.
 */
export function promptExpiry(secondsLeft: number): { key: 'chat.prompt_expires_min' | 'chat.prompt_expires_s'; n: number } | null {
	const safe = Math.max(0, Math.floor(secondsLeft));
	if (safe >= 3600) return null;
	if (safe >= 60) return { key: 'chat.prompt_expires_min', n: Math.floor(safe / 60) };
	return { key: 'chat.prompt_expires_s', n: safe };
}

/**
 * A stored time as a Date. The engine stores times in UTC, often without a zone mark
 * (SQLite's 'YYYY-MM-DD HH:MM:SS'), and `new Date` reads such a string as local time, an
 * hour or two off in most zones. A string without a zone is therefore read as UTC; one with
 * 'Z' or an offset keeps it.
 */
export function parseStoredTime(dateStr: string): Date {
	if (dateStr.endsWith('Z') || /[+-]\d{2}:?\d{2}$/.test(dateStr)) return new Date(dateStr);
	return new Date(`${dateStr.replace(' ', 'T')}Z`);
}

/**
 * Returns a compact relative-time string for a given ISO date
 * (e.g. "now", "3m", "2h", "5d").
 *
 * Handles timezone-naive strings by treating them as UTC.
 */
export function timeAgo(dateStr: string, nowLabel = 'now'): string {
	const parsed = parseStoredTime(dateStr);
	const diff = Date.now() - parsed.getTime();
	if (Number.isNaN(diff)) return '';
	const mins = Math.floor(diff / 60_000);
	if (mins < 1) return nowLabel;
	if (mins < 60) return `${mins}m`;
	const hours = Math.floor(mins / 60);
	if (hours < 24) return `${hours}h`;
	const days = Math.floor(hours / 24);
	return `${days}d`;
}

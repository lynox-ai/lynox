import { describe, it, expect, vi, afterEach } from 'vitest';
import { parseStoredTime, promptExpiry, timeAgo } from './time.js';

// A question's card names the time it has left only when it matters: nothing with an hour or more,
// whole minutes under an hour (rounded down: never more time than there is), seconds under a minute.
describe('promptExpiry', () => {
	it('an hour or more left: no number', () => {
		expect(promptExpiry(86_400)).toBeNull();
		expect(promptExpiry(86_399)).toBeNull();
		expect(promptExpiry(3600)).toBeNull();
	});

	it('under an hour: whole minutes, rounded down', () => {
		expect(promptExpiry(3599)).toEqual({ key: 'chat.prompt_expires_min', n: 59 });
		expect(promptExpiry(125)).toEqual({ key: 'chat.prompt_expires_min', n: 2 });
		expect(promptExpiry(119.9)).toEqual({ key: 'chat.prompt_expires_min', n: 1 });
		expect(promptExpiry(60)).toEqual({ key: 'chat.prompt_expires_min', n: 1 });
	});

	it('under a minute: seconds', () => {
		expect(promptExpiry(59)).toEqual({ key: 'chat.prompt_expires_s', n: 59 });
		expect(promptExpiry(7.9)).toEqual({ key: 'chat.prompt_expires_s', n: 7 });
		expect(promptExpiry(0)).toEqual({ key: 'chat.prompt_expires_s', n: 0 });
		expect(promptExpiry(-5)).toEqual({ key: 'chat.prompt_expires_s', n: 0 });
	});
});

describe('parseStoredTime', () => {
	it('reads a stored time without a zone as UTC, with a space or a T', () => {
		expect(parseStoredTime('2026-12-29 13:04:00').toISOString()).toBe('2026-12-29T13:04:00.000Z');
		expect(parseStoredTime('2026-12-29T13:04:00').toISOString()).toBe('2026-12-29T13:04:00.000Z');
	});

	describe('what it hands to Date', () => {
		afterEach(() => { vi.unstubAllGlobals(); });

		it('puts a T before the time: WebKit reads "2026-12-29 13:04:00Z" as an invalid date, though node reads it', () => {
			const handed: unknown[] = [];
			const RealDate = Date;
			vi.stubGlobal('Date', class extends RealDate {
				constructor(value: string | number | Date) {
					super(value);
					handed.push(value);
				}
			});
			parseStoredTime('2026-12-29 13:04:00');
			expect(handed).toEqual(['2026-12-29T13:04:00Z']);
		});
	});

	it('keeps a zone mark or an offset the string carries', () => {
		expect(parseStoredTime('2026-12-29T13:04:00.000Z').toISOString()).toBe('2026-12-29T13:04:00.000Z');
		expect(parseStoredTime('2026-12-29T14:04:00+01:00').toISOString()).toBe('2026-12-29T13:04:00.000Z');
		expect(parseStoredTime('2026-12-29T08:04:00-05:00').toISOString()).toBe('2026-12-29T13:04:00.000Z');
	});

	it('gives timeAgo the same reading, so a time just stored is "now" in any zone', () => {
		const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
		expect(timeAgo(now, 'now')).toBe('now');
	});
});

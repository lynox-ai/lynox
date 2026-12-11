import { describe, it, expect } from 'vitest';
import {
	splitAtLink, budgetNoteLines, budgetResetAt, formatCapUSD, formatResetWhen, formatSpentUSD, parseBudgetNoteRef,
	LIMITS_PAGE, SUPPORT_MAILTO,
} from './budget-note.js';

describe('when a cap opens again', () => {
	it('the daily cap at the next midnight UTC, the monthly one on the first of the next month', () => {
		const now = new Date('2026-11-20T23:30:00Z');
		expect(budgetResetAt('daily', now).toISOString()).toBe('2026-11-21T00:00:00.000Z');
		expect(budgetResetAt('monthly', now).toISOString()).toBe('2026-12-01T00:00:00.000Z');
		expect(budgetResetAt('monthly', new Date('2026-12-31T12:00:00Z')).toISOString()).toBe('2027-01-01T00:00:00.000Z');
		expect(budgetResetAt('daily', new Date('2026-11-30T00:00:00Z')).toISOString()).toBe('2026-12-01T00:00:00.000Z');
	});

	it('in the reader\'s time with its day: today, tomorrow, or the date', () => {
		const zurich = 'Europe/Zurich';
		// 20 Nov, 14:00 in Zurich: the daily reset (midnight UTC) is 01:00 there the next day.
		const afternoon = new Date('2026-11-20T13:00:00Z');
		// German opens the sentence with it, so it starts with a capital; English follows "starts".
		expect(formatResetWhen(budgetResetAt('daily', afternoon), afternoon, 'de', zurich)).toBe('Morgen um 01:00');
		expect(formatResetWhen(budgetResetAt('daily', afternoon), afternoon, 'en', zurich)).toBe('tomorrow at 01:00 AM');
		// 00:30 in Zurich is still the day before in UTC: the reset is today at 01:00.
		const night = new Date('2026-11-20T23:30:00Z');
		expect(formatResetWhen(budgetResetAt('daily', night), night, 'de', zurich)).toBe('Heute um 01:00');
		expect(formatResetWhen(budgetResetAt('monthly', afternoon), afternoon, 'de', zurich)).toBe('Am 1. Dezember um 01:00');
		// US date order: month first.
		expect(formatResetWhen(budgetResetAt('monthly', afternoon), afternoon, 'en', zurich)).toBe('on December 1 at 01:00 AM');
		// West of UTC the daily reset falls in the reader's evening of the same day.
		const ny = 'America/New_York';
		expect(formatResetWhen(budgetResetAt('daily', afternoon), afternoon, 'en', ny)).toBe('today at 07:00 PM');
		expect(formatResetWhen(budgetResetAt('daily', afternoon), afternoon, 'de', ny)).toBe('Heute um 19:00');
	});

	it('the night before a clock change, the next midnight is still "tomorrow"', () => {
		// London, 28 March 2026, 23:30 GMT: the clocks go forward that night, so the next day is
		// 23 hours long and now + 24 h would land on the day after.
		const london = 'Europe/London';
		const now = new Date('2026-03-28T23:30:00Z');
		expect(formatResetWhen(budgetResetAt('daily', now), now, 'en', london)).toBe('tomorrow at 12:00 AM');
		expect(formatResetWhen(budgetResetAt('daily', now), now, 'de', london)).toBe('Morgen um 00:00');
	});
});

describe('amounts as the engine names them', () => {
	it('cap and spend both with cents', () => {
		expect(formatCapUSD(5)).toBe('$5.00');
		expect(formatCapUSD(1)).toBe('$1.00');
		expect(formatCapUSD(150)).toBe('$150.00');
		expect(formatCapUSD(7.5)).toBe('$7.50');
		expect(formatSpentUSD(5.12)).toBe('$5.12');
		expect(formatSpentUSD(150)).toBe('$150.00');
	});
});

describe('the note\'s lines', () => {
	const now = new Date('2026-11-20T13:00:00Z');
	const daily = { cap: 'daily', limitUSD: 5, spentUSD: 5.12 } as const;

	it('the reason with its amounts, and the step by who can change the cap', () => {
		const self = budgetNoteLines(daily, 'self', true, now, 'de');
		expect(self.reasonKey).toBe('chat.note.budget.daily');
		expect(self.reasonVars['limit']).toBe('$5.00');
		expect(self.reasonVars['spent']).toBe('$5.12');
		expect(self.reasonVars['when']).toBe(formatResetWhen(budgetResetAt('daily', now), now, 'de'));
		expect(self).toMatchObject({ nextKey: 'chat.note.budget.next_self', href: LIMITS_PAGE, linkKey: 'chat.note.budget.link_limits' });
		// A managed plan: the cap comes with the plan, the note gives the reason alone.
		const plan = budgetNoteLines(daily, 'plan', false, now, 'de');
		expect(plan.reasonKey).toBe('chat.note.budget.daily');
		expect(plan.nextKey).toBeUndefined();
		expect(plan.href).toBeUndefined();
		expect(plan.linkKey).toBeUndefined();
		const owner = budgetNoteLines(daily, 'owner', false, now, 'de');
		expect(owner.nextKey).toBe('chat.note.budget.next_owner');
		expect(owner.href).toBeUndefined();
		expect(owner.linkKey).toBeUndefined();
		expect(budgetNoteLines({ cap: 'monthly', limitUSD: 150, spentUSD: 150.4 }, 'self', true, now, 'en').reasonKey).toBe('chat.note.budget.monthly');
	});

	it('a hosted owner gets no limits page: the control plane\'s cap wins over it', () => {
		const hosted = budgetNoteLines(daily, 'self', false, now, 'de');
		expect(hosted.reasonKey).toBe('chat.note.budget.daily');
		expect(hosted.nextKey).toBeUndefined();
		expect(hosted.href).toBeUndefined();
		expect(hosted.linkKey).toBeUndefined();
	});

	it('while the page does not know who can change it, no step rather than a wrong one', () => {
		const lines = budgetNoteLines(daily, null, null, now, 'de');
		expect(lines.nextKey).toBeUndefined();
		expect(lines.href).toBeUndefined();
		// The owner, but whether the instance is self-hosted is not known yet: no limits page.
		expect(budgetNoteLines(daily, 'self', null, now, 'de').nextKey).toBeUndefined();
	});


	it('spend that cannot be checked: no amounts; restart on self-host, support elsewhere', () => {
		const unknown = { cap: 'unknown' } as const;
		expect(budgetNoteLines(unknown, 'self', true, now, 'de')).toEqual({ reasonKey: 'chat.note.budget.unverifiable', reasonVars: {}, nextKey: 'chat.note.budget.restart' });
		expect(budgetNoteLines(unknown, 'plan', false, now, 'de')).toEqual({ reasonKey: 'chat.note.budget.unverifiable', reasonVars: {}, nextKey: 'chat.note.budget.support_if_stays', href: SUPPORT_MAILTO, linkKey: 'chat.note.budget.link_support' });
		expect(budgetNoteLines(unknown, 'owner', null, now, 'de')).toEqual({ reasonKey: 'chat.note.budget.unverifiable', reasonVars: {} });
		// A cap reached without its amounts says no numbers either.
		expect(budgetNoteLines({ cap: 'daily', limitUSD: 5 }, 'self', true, now, 'de').reasonKey).toBe('chat.note.budget.unverifiable');
	});

	it('an own daily or monthly cap is named as the owner\'s own, with its amounts', () => {
		const own = budgetNoteLines({ ...daily, own: true }, 'self', true, now, 'de');
		expect(own.reasonKey).toBe('chat.note.budget.own_daily');
		expect(own.reasonVars).toEqual({ limit: '$5.00', spent: '$5.12', when: formatResetWhen(budgetResetAt('daily', now), now, 'de') });
		expect(budgetNoteLines({ cap: 'monthly', limitUSD: 150, spentUSD: 150.4, own: true }, 'self', true, now, 'en').reasonKey).toBe('chat.note.budget.own_monthly');
	});

	it('an own cap leads the owner to the limits page on every tier, also a hosted one', () => {
		for (const selfHosted of [true, false, null] as const) {
			expect(budgetNoteLines({ ...daily, own: true }, 'self', selfHosted, now, 'de')).toMatchObject({
				nextKey: 'chat.note.budget.own_next_self', href: LIMITS_PAGE, linkKey: 'chat.note.budget.link_limits',
			});
		}
	});

	it('an own cap reads neutral while the reader is not known yet, with no step', () => {
		const unknown = budgetNoteLines({ ...daily, own: true }, null, null, now, 'de');
		expect(unknown.reasonKey).toBe('chat.note.budget.owner_set_daily');
		expect(unknown.nextKey).toBeUndefined();
	});

	it('an own cap tells a mandate that the owner can change it, without a link', () => {
		const owner = budgetNoteLines({ ...daily, own: true }, 'owner', false, now, 'de');
		// "your own" only to the owner: a mandate reads the budget the owner set.
		expect(owner.reasonKey).toBe('chat.note.budget.owner_set_daily');
		expect(budgetNoteLines({ ...daily, cap: 'monthly', own: true }, 'owner', false, now, 'de').reasonKey).toBe('chat.note.budget.owner_set_monthly');
		expect(owner.nextKey).toBe('chat.note.budget.own_next_owner');
		expect(owner.href).toBeUndefined();
		expect(owner.linkKey).toBeUndefined();
	});

	it('an own cap on a managed plan names the limits page, like on any tier', () => {
		const plan = budgetNoteLines({ ...daily, own: true }, 'plan', false, now, 'de');
		expect(plan.reasonKey).toBe('chat.note.budget.own_daily');
		expect(plan).toMatchObject({ nextKey: 'chat.note.budget.own_next_self', href: LIMITS_PAGE, linkKey: 'chat.note.budget.link_limits' });
	});

	it('the plan\'s own cap on a managed plan still names no step', () => {
		for (const cap of ['daily', 'monthly'] as const) {
			const plan = budgetNoteLines({ ...daily, cap }, 'plan', false, now, 'en');
			expect(plan.reasonKey).toBe(`chat.note.budget.${cap}`);
			expect(plan.nextKey).toBeUndefined();
			expect(plan.href).toBeUndefined();
			expect(plan.linkKey).toBeUndefined();
		}
	});
});

describe('reading a budget from the wire', () => {
	it('keeps the engine\'s shape and drops anything else, field by field', () => {
		expect(parseBudgetNoteRef({ cap: 'daily', limitUSD: 5, spentUSD: 5.12 })).toEqual({ cap: 'daily', limitUSD: 5, spentUSD: 5.12 });
		expect(parseBudgetNoteRef({ cap: 'unknown' })).toEqual({ cap: 'unknown' });
		expect(parseBudgetNoteRef({ cap: 'weekly' })).toBeUndefined();
		expect(parseBudgetNoteRef(null)).toBeUndefined();
		expect(parseBudgetNoteRef({ cap: 'daily', limitUSD: -1, spentUSD: Number.NaN })).toEqual({ cap: 'daily' });
		expect(parseBudgetNoteRef({ cap: 'daily', limitUSD: '5', spentUSD: Infinity })).toEqual({ cap: 'daily' });
	});

	it('keeps the own mark only when it is true', () => {
		expect(parseBudgetNoteRef({ cap: 'daily', limitUSD: 5, spentUSD: 5.12, own: true })).toEqual({ cap: 'daily', limitUSD: 5, spentUSD: 5.12, own: true });
		expect(parseBudgetNoteRef({ cap: 'daily', limitUSD: 5, spentUSD: 5.12, own: 'true' })).toEqual({ cap: 'daily', limitUSD: 5, spentUSD: 5.12 });
		expect(parseBudgetNoteRef({ cap: 'daily', limitUSD: 5, spentUSD: 5.12, own: false })).toEqual({ cap: 'daily', limitUSD: 5, spentUSD: 5.12 });
	});
});

describe('a step with a link', () => {
	it('splits around its link slot, and a step without one is not split', () => {
		expect(splitAtLink('Du kannst das Limit unter {link} ändern.')).toEqual({ before: 'Du kannst das Limit unter ', after: ' ändern.' });
		expect(splitAtLink('Bleibt das, schreib an {link}.')).toEqual({ before: 'Bleibt das, schreib an ', after: '.' });
		expect(splitAtLink('Starte lynox neu.')).toBeNull();
	});
});

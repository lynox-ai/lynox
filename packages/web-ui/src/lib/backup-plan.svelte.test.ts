import { describe, it, expect } from 'vitest';
import { readBackupPlan, planLabelKey, planConfirmKey, BACKUP_PLANS, nextPlanRun, planConfirmVars, planOfBackupCron } from './backup-plan.js';
import { t, tf, setLocale } from './i18n.svelte.js';

describe('readBackupPlan', () => {
	it('reads a plan, a hosted instance, and nothing else', () => {
		expect(readBackupPlan({ managed: false, plan: 'daily', confirmed: true, nextRunAt: '2026-12-26T03:00:00.000Z' }))
			.toEqual({ kind: 'plan', plan: 'daily', nextRunAt: '2026-12-26T03:00:00.000Z', confirmed: true });
		expect(readBackupPlan({ managed: false, plan: 'off', confirmed: true, nextRunAt: null })).toEqual({ kind: 'plan', plan: 'off', nextRunAt: null, confirmed: true });
		expect(readBackupPlan({ managed: false, plan: 'off', confirmed: false, nextRunAt: null })).toEqual({ kind: 'plan', plan: 'off', nextRunAt: null, confirmed: false });
		expect(readBackupPlan({ managed: true })).toEqual({ kind: 'managed' });
		expect(readBackupPlan({ managed: true, plan: 'daily' })).toEqual({ kind: 'managed' });
		for (const body of [null, undefined, 'daily', {}, { plan: 'daily' }, { managed: false }, { managed: false, plan: 'hourly' }, { managed: 'false', plan: 'daily' }]) {
			expect(readBackupPlan(body)).toEqual({ kind: 'none' });
		}
	});
});

describe('the plan texts', () => {
	it('every plan has a label and a question in both languages', () => {
		for (const plan of BACKUP_PLANS) {
			for (const key of [planLabelKey(plan), planConfirmKey(plan)]) expect(t(key)).not.toBe(key);
		}
	});
});

describe('when the plan runs, where the owner is', () => {
	// Friday 25 Dec 2026, 10:00 UTC.
	const NOW = new Date('2026-12-25T10:00:00.000Z');

	it('takes the next 03:00 UTC, and for a weekly plan the next Sunday', () => {
		expect(nextPlanRun('daily', NOW).toISOString()).toBe('2026-12-26T03:00:00.000Z');
		expect(nextPlanRun('weekly', NOW).toISOString()).toBe('2026-12-27T03:00:00.000Z');
		// At 03:00 sharp the run of today is past; on a Sunday before 03:00 it is today.
		expect(nextPlanRun('daily', new Date('2026-12-26T03:00:00.000Z')).toISOString()).toBe('2026-12-27T03:00:00.000Z');
		expect(nextPlanRun('weekly', new Date('2026-12-27T02:59:00.000Z')).toISOString()).toBe('2026-12-27T03:00:00.000Z');
		expect(nextPlanRun('weekly', new Date('2026-12-27T03:00:00.000Z')).toISOString()).toBe('2027-01-03T03:00:00.000Z');
	});

	it('names the local time and day: Sunday 04:00 in Zurich, Saturday 10:00 PM in New York', () => {
		expect(planConfirmVars('weekly', NOW, 'de-CH', 'Europe/Zurich')).toEqual({ time: '04:00', weekday: 'Sonntag' });
		expect(planConfirmVars('weekly', NOW, 'en-US', 'America/New_York')).toEqual({ time: '10:00 PM', weekday: 'Saturday' });
	});

	it('without a zone given, names the time where the browser is, not UTC', () => {
		const before = process.env['TZ'];
		process.env['TZ'] = 'America/New_York';
		try {
			expect(planConfirmVars('weekly', NOW, 'en-US')).toEqual({ time: '10:00 PM', weekday: 'Saturday' });
		} finally {
			if (before === undefined) delete process.env['TZ'];
			else process.env['TZ'] = before;
		}
	});

	it('fills the question in both languages', () => {
		setLocale('de');
		expect(tf('backups.plan_confirm_weekly', planConfirmVars('weekly', NOW, 'de-CH', 'Europe/Zurich'))).toBe('lynox erstellt dann jeden Sonntag um 04:00 ein Backup.');
		expect(tf('backups.plan_confirm_daily', planConfirmVars('daily', NOW, 'de-CH', 'Europe/Zurich'))).toBe('lynox erstellt dann jeden Tag um 04:00 ein Backup.');
		setLocale('en');
		expect(tf('backups.plan_confirm_weekly', planConfirmVars('weekly', NOW, 'en-US', 'America/New_York'))).toBe('lynox then makes a backup every Saturday at 10:00 PM.');
	});

	it('reads only the two plan schedules back', () => {
		expect(planOfBackupCron('0 3 * * *')).toBe('daily');
		expect(planOfBackupCron('0 3 * * 0')).toBe('weekly');
		for (const cron of [null, undefined, '', '0 4 * * *', '0 3 * * 1']) expect(planOfBackupCron(cron)).toBeUndefined();
	});
});

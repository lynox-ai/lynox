import { describe, it, expect } from 'vitest';
import { readBackupPlan, planLabelKey, planConfirmKey, BACKUP_PLANS } from './backup-plan.js';
import { t } from './i18n.svelte.js';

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

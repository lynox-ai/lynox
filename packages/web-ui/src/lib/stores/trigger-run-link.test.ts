import { describe, it, expect } from 'vitest';
import { failedRunLink } from './trigger-run-link.js';

// A failed plan run without a cause lynox knows points to the run, where its error is shown.
describe('the link from a failed plan run to the run', () => {
	it('opens the workflow run list on that run', () => {
		expect(failedRunLink({ last_run_status: 'failed', last_run_link: 'run-1' })).toBe('/app/activity?tab=workflows&run=run-1');
	});

	it('carries the id as one query value', () => {
		expect(failedRunLink({ last_run_status: 'failed', last_run_link: 'a&b=c#d' })).toBe('/app/activity?tab=workflows&run=a%26b%3Dc%23d');
	});

	it('is none for a run that did not fail, one whose cause lynox says itself, and a plan the engine named no run for', () => {
		for (const status of ['success', 'not_run', 'timeout', undefined]) {
			expect(failedRunLink({ last_run_status: status, last_run_link: 'run-1' }), String(status)).toBeNull();
		}
		expect(failedRunLink({ last_run_status: 'failed', last_run_link: 'run-1', blocked_reason: { kind: 'watch_dns_private' } })).toBeNull();
		expect(failedRunLink({ last_run_status: 'failed' })).toBeNull();
		expect(failedRunLink({ last_run_status: 'failed', last_run_link: '' })).toBeNull();
	});
});

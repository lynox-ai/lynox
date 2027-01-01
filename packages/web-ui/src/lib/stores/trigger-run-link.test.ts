import { describe, it, expect } from 'vitest';
import { failedRunLink } from './trigger-run-link.js';

// A failed plan run points to the run, where its error is shown.
describe('the link from a failed plan run to the run', () => {
	it('opens the workflow run list on a workflow plan\'s run', () => {
		expect(failedRunLink({ effect: 'run_workflow', last_run_status: 'failed', last_run_link: 'run-1' })).toBe('/app/activity?tab=workflows&run=run-1');
	});

	it('opens the run history on an agent\'s or a watch\'s run, and on a plan that names no effect', () => {
		expect(failedRunLink({ effect: 'run_agent', last_run_status: 'failed', last_run_link: 'run-2' })).toBe('/app/activity?tab=history&run=run-2');
		expect(failedRunLink({ last_run_status: 'failed', last_run_link: 'run-2' })).toBe('/app/activity?tab=history&run=run-2');
	});

	it('carries the id as one query value', () => {
		expect(failedRunLink({ effect: 'run_workflow', last_run_status: 'failed', last_run_link: 'a&b=c#d' })).toBe('/app/activity?tab=workflows&run=a%26b%3Dc%23d');
		expect(failedRunLink({ effect: 'run_agent', last_run_status: 'failed', last_run_link: 'a&b=c#d' })).toBe('/app/activity?tab=history&run=a%26b%3Dc%23d');
	});

	it('is none for a run that did not fail, and a plan the engine named no run for', () => {
		for (const effect of ['run_workflow', 'run_agent']) {
			for (const status of ['success', 'not_run', 'timeout', undefined]) {
				expect(failedRunLink({ effect, last_run_status: status, last_run_link: 'run-1' }), `${effect} ${String(status)}`).toBeNull();
			}
			expect(failedRunLink({ effect, last_run_status: 'failed' })).toBeNull();
			expect(failedRunLink({ effect, last_run_status: 'failed', last_run_link: '' })).toBeNull();
		}
	});
});

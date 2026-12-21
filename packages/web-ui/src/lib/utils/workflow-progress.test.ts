import { describe, it, expect } from 'vitest';
import type { ChatMessage, PipelineInfo, PipelineStepInfo } from '../stores/chat.svelte.js';
import { formatStepTime, waitingStep, workflowProgress, workflowRunsOnScreen } from './workflow-progress.js';

const steps = (...status: PipelineStepInfo['status'][]): PipelineStepInfo[] => status.map((s, i) => ({ id: `s${i}`, task: '', status: s }));
const run = (pipelineId: string, ...status: PipelineStepInfo['status'][]): PipelineInfo => ({ pipelineId, name: pipelineId, steps: steps(...status) });
const answer = (...pipelines: PipelineInfo[]): ChatMessage => ({ role: 'assistant', content: '', pipelines });
const user = (more: Partial<ChatMessage> = {}): ChatMessage => ({ role: 'user', content: 'go', ...more });
const ids = (messages: ChatMessage[]): string[] => workflowRunsOnScreen(messages).map((r) => r.pipelineId);

describe('workflowRunsOnScreen', () => {
	it('gives every run of the turn in progress, not one an earlier turn left unfinished', () => {
		expect(ids([user(), answer(run('old', 'running')), user(), answer(run('a', 'completed'), run('b', 'running'))])).toEqual(['a', 'b']);
		expect(ids([user(), answer(run('old', 'running')), user(), { role: 'assistant', content: '' }])).toEqual([]);
	});

	it('keeps the runs on screen while a message waits in the queue or is being dictated', () => {
		expect(ids([user(), answer(run('a', 'running')), user({ placeholder: true })])).toEqual(['a']);
		expect(ids([user(), answer(run('a', 'running')), user({ queued: true })])).toEqual(['a']);
	});

	it('leaves out a saved shape that is no run, and does not throw on it', () => {
		const saved = (pipelines: unknown): ChatMessage => ({ role: 'assistant', content: '', pipelines } as ChatMessage);
		for (const bad of [undefined, null, 'x', {}, [null], [{}], [{ steps: 'x' }], [{ steps: [] }], [{ steps: [null] }]]) {
			expect(ids([user(), saved(bad)]), JSON.stringify(bad)).toEqual([]);
		}
		expect(ids([user(), saved([null, run('a', 'running')])])).toEqual(['a']);
	});
});

describe('workflowProgress', () => {
	it('counts the step it is on from the steps that ended', () => {
		expect(workflowProgress(steps('pending', 'pending'))).toEqual({ state: 'running', at: 1, total: 2 });
		expect(workflowProgress(steps('completed', 'running', 'pending'))).toEqual({ state: 'running', at: 2, total: 3 });
		expect(workflowProgress(steps('completed', 'completed'))).toEqual({ state: 'done', skipped: 0 });
	});

	it('counts a skipped step as over, not as done', () => {
		expect(workflowProgress(steps('completed', 'skipped', 'running'))).toEqual({ state: 'running', at: 3, total: 3 });
		expect(workflowProgress(steps('completed', 'skipped'))).toEqual({ state: 'done', skipped: 1 });
		expect(workflowProgress(steps('completed', 'failed', 'skipped'))).toEqual({ state: 'failed', done: 1, failed: 1, skipped: 1, total: 3 });
	});

	it('is over after a failure only once nothing runs', () => {
		expect(workflowProgress(steps('failed', 'running', 'pending'))).toEqual({ state: 'running', at: 2, total: 3 });
		expect(workflowProgress(steps('failed', 'pending', 'pending'))).toEqual({ state: 'failed', done: 0, failed: 1, skipped: 0, total: 3 });
		expect(workflowProgress(steps('completed', 'failed'))).toEqual({ state: 'failed', done: 1, failed: 1, skipped: 0, total: 2 });
	});
});

describe('waitingStep', () => {
	it('is the running step the origin names, with names cleaned as the origin\'s were', () => {
		const p: PipelineInfo = { ...run('r', 'running', 'pending'), name: 'n'.repeat(100) };
		const origin = { workflowName: `${'n'.repeat(79)}…`, stepId: 's0' };
		expect(waitingStep([run('other', 'running'), p], origin)).toEqual({ pipelineId: 'r', stepId: 's0' });
		expect(waitingStep([p], { ...origin, stepId: 's1' }), 'a step that does not run').toBeNull();
		expect(waitingStep([p], undefined)).toBeNull();
	});

	it('names none when two runs of one workflow are at the step that asks', () => {
		const twice = (id: string, ...status: PipelineStepInfo['status'][]): PipelineInfo => ({ ...run(id, ...status), name: 'same' });
		const origin = { workflowName: 'same', stepId: 's0' };
		expect(waitingStep([twice('a', 'running'), twice('b', 'running')], origin)).toBeNull();
		expect(waitingStep([twice('a', 'completed'), twice('b', 'running')], origin), 'only one of them is at it').toEqual({ pipelineId: 'b', stepId: 's0' });
	});
});

describe('formatStepTime', () => {
	it('shows seconds, then minutes and hours', () => {
		expect([0, 8_600, 59_400, 60_000, 84_000, 3_723_000].map(formatStepTime)).toEqual(['0s', '9s', '59s', '1:00', '1:24', '1:02:03']);
	});
});

/**
 * What the workflow cards show: which runs of the chat are on screen, how far each one is, and
 * which step waits for the user. Plain TS, so it is tested without a Svelte runtime.
 */

import type { ChatMessage, PipelineInfo, PipelineStepInfo } from '../stores/chat.svelte.js';
import { toPromptOrigin, type PromptOrigin } from './prompt-origin.js';

/**
 * The workflow runs of the turn in progress, in the order they started: those of the last answer
 * that has any, not looking past the user's last sent message (a run of an earlier turn has ended,
 * however its steps were left). A message still waiting in the queue is not that turn's end, nor is
 * the bubble a dictation shows while it is transcribed.
 *
 * Reads what a browser saved, so a shape that is not a run is left out instead of taking the chat
 * down with it.
 */
export function workflowRunsOnScreen(messages: readonly ChatMessage[]): PipelineInfo[] {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (!m) continue;
		if (m.role === 'user') {
			if (m.queued || m.placeholder) continue;
			return [];
		}
		if (!Array.isArray(m.pipelines)) continue;
		const runs = m.pipelines.filter((p) => Array.isArray(p?.steps) && p.steps.length > 0 && p.steps.every((s) => typeof s?.id === 'string'));
		if (runs.length > 0) return runs;
	}
	return [];
}

/** How far a run is. `at` is the step it is on, counted from 1. */
export type WorkflowProgress =
	| { state: 'running'; at: number; total: number }
	| { state: 'done'; skipped: number }
	| { state: 'failed'; done: number; failed: number; skipped: number; total: number };

/**
 * A run whose step failed is over once nothing of it runs: the steps behind the failed one never
 * start. Under "continue on failure" the next step starts at once, and the card counts on. A step
 * that was skipped is over, but not counted as done.
 */
export function workflowProgress(steps: readonly PipelineStepInfo[]): WorkflowProgress {
	const count = (status: PipelineStepInfo['status']): number => steps.filter((s) => s.status === status).length;
	const total = steps.length;
	const failed = count('failed');
	const done = count('completed');
	const skipped = count('skipped');
	if (failed > 0 && count('running') === 0) return { state: 'failed', done, failed, skipped, total };
	if (done + skipped === total) return { state: 'done', skipped };
	return { state: 'running', at: Math.min(done + failed + skipped + 1, total), total };
}

/** The run's name as the card and an approval show it, cleaned alike; empty when nothing is left. */
export function workflowLabel(name: string): string {
	return toPromptOrigin({ workflowName: name })?.workflowName ?? '';
}

/**
 * The running step the open question comes from. Its origin names the workflow and the step, not the
 * run: with two runs of one workflow at the same step it cannot be told which of them asks, and
 * then none is named.
 */
export function waitingStep(runs: readonly PipelineInfo[], origin: PromptOrigin | undefined): { pipelineId: string; stepId: string } | null {
	if (origin?.stepId === undefined) return null;
	const hits = runs.flatMap((run) => run.steps
		.filter((step) => {
			if (step.status !== 'running') return false;
			const own = toPromptOrigin({ workflowName: run.name, stepId: step.id });
			return own?.stepId === origin.stepId && own?.workflowName === origin.workflowName;
		})
		.map((step) => ({ pipelineId: run.pipelineId, stepId: step.id })));
	return hits.length === 1 ? hits[0]! : null;
}

/** `42s`, `1:24`, `1:02:03`. */
export function formatStepTime(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s}s`;
	const two = (n: number): string => String(n).padStart(2, '0');
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	return h > 0 ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
}

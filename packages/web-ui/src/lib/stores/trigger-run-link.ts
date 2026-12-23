/**
 * Where a plan's failed run shows its error: the workflow run list with that run open
 * (`WorkflowsView`, `?run=`). Only for a failed run the engine named (`last_run_link`,
 * `GET /api/triggers`: a workflow plan's failed last run the reader may read). A workflow run that
 * fails stores no cause of its own, so its error is the run's text; a line about the plan's watch
 * (`blocked_reason`, the network policy now) does not replace it. Null otherwise: a plan whose run
 * shows its error nowhere, an agent's included, gets no link.
 */
export const WORKFLOW_RUNS_HREF = '/app/activity?tab=workflows';

export interface FailedRunLinkInput {
	last_run_status?: string | undefined;
	last_run_link?: string | undefined;
}

export function failedRunLink(trigger: FailedRunLinkInput): string | null {
	if (trigger.last_run_status !== 'failed') return null;
	const id = trigger.last_run_link;
	return typeof id === 'string' && id !== '' ? `${WORKFLOW_RUNS_HREF}&run=${encodeURIComponent(id)}` : null;
}

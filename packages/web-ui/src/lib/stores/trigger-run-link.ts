/**
 * Where a plan's failed run shows its error. A workflow plan's: the workflow run list with that run
 * open (`WorkflowsView`, `?run=`). An agent's or a watch's: the run history with the model run it
 * made open (`HistoryView`, `?run=`). Only for a failed run the engine named (`last_run_link`,
 * `GET /api/triggers`: a failed last run the reader may read). A workflow run that fails stores no
 * cause of its own, so its error is the run's text; a line about the plan's watch (`blocked_reason`,
 * the network policy now) does not replace it. Null otherwise: a plan whose run shows its error
 * nowhere gets no link.
 */
export const WORKFLOW_RUNS_HREF = '/app/activity?tab=workflows';
export const RUN_HISTORY_HREF = '/app/activity?tab=history';

export interface FailedRunLinkInput {
	effect?: string | undefined;
	last_run_status?: string | undefined;
	last_run_link?: string | undefined;
}

export function failedRunLink(trigger: FailedRunLinkInput): string | null {
	if (trigger.last_run_status !== 'failed') return null;
	const id = trigger.last_run_link;
	if (typeof id !== 'string' || id === '') return null;
	return `${trigger.effect === 'run_workflow' ? WORKFLOW_RUNS_HREF : RUN_HISTORY_HREF}&run=${encodeURIComponent(id)}`;
}

/**
 * Where a plan's failed run shows its error: the workflow run list with that run open
 * (`WorkflowsView`, `?run=`). Only for a failed run without a cause lynox knows — a known cause has
 * its own line (`blocked_reason`) — and only where the engine named the run (`last_run_link`,
 * `GET /api/triggers`: a workflow plan's last run the reader may read). Null otherwise: a plan
 * whose run shows its error nowhere gets no link.
 */
export const WORKFLOW_RUNS_HREF = '/app/activity?tab=workflows';

export interface FailedRunLinkInput {
	last_run_status?: string | undefined;
	blocked_reason?: unknown;
	last_run_link?: string | undefined;
}

export function failedRunLink(trigger: FailedRunLinkInput): string | null {
	if (trigger.last_run_status !== 'failed' || trigger.blocked_reason !== undefined) return null;
	const id = trigger.last_run_link;
	return typeof id === 'string' && id !== '' ? `${WORKFLOW_RUNS_HREF}&run=${encodeURIComponent(id)}` : null;
}

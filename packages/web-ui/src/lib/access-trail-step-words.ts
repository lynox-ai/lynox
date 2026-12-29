/**
 * The word of a step in the owner's access log: what was done, then where,
 * as "<object> <participle> · <area>", like the tool labels in the chat. The raw identifier stays
 * beside it, dimmed, so the owner can still report it. An identifier without a word of its own
 * gets its group's fallback, never the raw identifier alone.
 *
 * Groups, by the identifier's shape:
 *  A. a write outside the instance, `<tool>:<action>` (the outward trail, agent.ts);
 *  B. an approved mail being sent, `mail_send:send` / `mail_reply:reply` with an `approval …`
 *     target (approval-executor.ts);
 *  C. a change in the instance, `instance:<site>:<verb>` (instance-trail.ts, `INSTANCE_WRITE_SITES`);
 *  D. fixed values: `store:token_refresh`, `plan:answer`;
 *  E. a change through a route, `<METHOD> <route>`. These have no central list, so the fallback
 *     carries every route without a word.
 */

export interface StepWord {
	/** An i18n key under `access_trail.step.`. */
	readonly key: string;
	/** The count of recipients, for an approved mail. */
	readonly n?: string;
	/** Who approved an approved mail, by kind: the owner, a person with access, or not recorded. */
	readonly by?: 'owner' | 'mandate' | 'unknown';
}

/** A: writes outside the instance, by `<tool>:<action>`. */
const OUTWARD: Readonly<Record<string, string>> = {
	'google_calendar:create_event': 'calendar_event_created',
	'google_calendar:update_event': 'calendar_event_changed',
	'google_calendar:delete_event': 'calendar_event_deleted',
	'google_docs:create': 'docs_created',
	'google_docs:append': 'docs_appended',
	'google_docs:replace': 'docs_replaced',
	'google_drive:upload': 'drive_uploaded',
	'google_drive:create_doc': 'drive_doc_created',
	'google_drive:move': 'drive_moved',
	'google_drive:share': 'drive_shared',
	'google_sheets:write': 'sheets_written',
	'google_sheets:append': 'sheets_appended',
	'google_sheets:format': 'sheets_formatted',
	'google_sheets:create': 'sheets_created',
	'mail_send:send': 'mail_sent_or_held',
	'mail_reply:reply': 'reply_sent_or_held',
	'api_setup:fetch_token': 'api_token_fetched',
};

/** C: changes in the instance, by `<site>` or, where the verb decides, `<site>:<verb>`. */
const INSTANCE: Readonly<Record<string, string>> = {
	'remember#create': 'knowledge_remembered',
	'memory_store#create': 'knowledge_stored',
	'memory_block_edit#change': 'knowledge_changed',
	'memory_update#exact': 'knowledge_changed',
	'memory_update#fallback': 'knowledge_changed',
	'memory_retire#change': 'knowledge_retired',
	'memory_delete#delete': 'knowledge_deleted',
	'memory_promote#move': 'knowledge_promoted',
	'capture#durable': 'knowledge_captured',
	'capture#extract': 'knowledge_extracted',
	'derived#memory': 'knowledge_derived',
	'derived#memory_update': 'knowledge_connections',
	'subjects_merge#change': 'subjects_merged',
	'data_store_create#create': 'table_created',
	'data_store_insert#save': 'rows_saved',
	'data_store_delete#delete': 'rows_deleted',
	'data_store_drop#delete': 'table_deleted',
	'contacts_save#save': 'contact_saved',
	'artifact_save#save:save': 'artifact_saved',
	'artifact_save#save:create': 'artifact_created',
	'artifact_delete#delete': 'artifact_deleted',
	'artifact_restore#change': 'artifact_restored',
	'media_process#anchored': 'media_created',
	'media_process#unanchored': 'media_created',
	// The app calls what set_thread_context sets the chat's project (tool-call-label.ts).
	'set_thread_context#set': 'project_set',
	'set_thread_context#clear': 'project_cleared',
	'task_create#todo': 'task_created',
	'task_create#scheduled': 'task_scheduled_created',
	'task_create#one-shot': 'task_one_shot_created',
	'task_create#watch': 'task_watch_created',
	'task_create#workflow': 'task_workflow_created',
	'task_update#change': 'task_changed',
	'plan_task#create': 'plan_created',
	'save_workflow#copy': 'workflow_copied',
	'save_workflow#session': 'workflow_from_chat',
	'update_workflow_steps#change': 'workflow_steps_changed',
	'import_workflow#create': 'workflow_imported',
	'api_setup#save:create': 'api_created',
	'api_setup#save:change': 'api_changed',
	'api_setup#refine': 'api_changed',
	'api_setup#delete': 'api_deleted',
};

/** D: fixed values. */
const FIXED: Readonly<Record<string, string>> = {
	'store:token_refresh': 'store_token_renewed',
	'plan:answer': 'question_answered',
	// The owner's yes at a door question, and its take-back when the question could not be answered then.
	'plugin-door:allow': 'plugin_door_allowed',
	'plugin-door:take-back': 'plugin_door_taken_back',
};

/** E: changes through a route, by `<METHOD> <route>`. */
const ROUTES: Readonly<Record<string, string>> = {
	'POST /api/sessions': 'chat_started',
	// Ends the chat's live session and its run; the chat itself stays.
	'DELETE /api/sessions/:id': 'chat_closed',
	'POST /api/sessions/:id/run': 'message_sent',
	'DELETE /api/runs/:runId': 'run_cancelled',
	'POST /api/sessions/:id/reply': 'question_answered',
	'POST /api/sessions/:id/reply-tabs': 'question_answered',
	'POST /api/sessions/:id/tab-progress': 'question_progress_saved',
	'POST /api/sessions/:id/secret-saved': 'key_saved_reported',
	'POST /api/sessions/:id/mail-connected': 'mailbox_connected_reported',
	'POST /api/sessions/:id/abort': 'answer_stopped',
	'POST /api/sessions/:id/changeset/review': 'file_changes_reviewed',
	'POST /api/sessions/:id/compact': 'chat_compacted',
	'PATCH /api/sessions/:id/model': 'model_changed',
	'PATCH /api/threads/:id': 'chat_changed',
	'DELETE /api/threads/:id': 'chat_deleted',
	'POST /api/onboarding/knowledge/start': 'knowledge_capture_started',
	'POST /api/onboarding/derive-domain': 'domain_looked_up',
	'POST /api/secrets/validate-key': 'provider_key_checked',
	'POST /api/workflows/:id/grant-preview': 'workflow_grant_preview',
	'POST /api/tasks': 'task_created_route',
	'PATCH /api/tasks/:id': 'task_changed_route',
	'DELETE /api/tasks/:id': 'task_deleted',
	'POST /api/tasks/:id/complete': 'task_completed',
	'POST /api/tasks/:id/stop': 'task_stopped',
	'POST /api/triggers/:id/run': 'plan_started_by_hand',
	'POST /api/push/subscribe': 'push_on',
	'POST /api/push/unsubscribe': 'push_off',
	'POST /api/push/test': 'push_test',
	// Starts the sign-in at the provider (connectStart, http-api.ts).
	'POST /api/oauth/connect/:id': 'oauth_connect_started',
	'GET /api/oauth/callback': 'oauth_callback',
	'POST /api/mail/autodiscover': 'mail_server_looked_up',
	'POST /api/mail/accounts/test': 'mail_sign_in_tested',
	'DELETE /api/plugin-door-allows/:host/:door/:name': 'plugin_door_removed',
};

/** The participle of an instance verb, for the fallback of group C. */
const VERBS: ReadonlySet<string> = new Set(['create', 'change', 'delete', 'save', 'move']);

/** `approval <id>: <kind>, <n> recipient(s), approved by <owner|mandate>` (approval-executor.ts). */
const APPROVED_SEND = /^approval [^:]+: [a-z_]+, (\d+) recipients?, approved by (owner|mandate|unknown)$/;

/**
 * The notes only a step that filed its mail for approval carries (`filedStepStatus`,
 * audit-trail-view.ts): the row knows the mail was held, whatever came of it.
 */
const FILED_NOTES: ReadonlySet<string> = new Set(['awaits-approval', 'approval-expired', 'approval-rejected', 'send-unknown']);

const ROUTE = /^(GET|HEAD|POST|PUT|PATCH|DELETE) \//;

/** Every identifier with a word of its own, by group, for the test that counts them. */
export const STEP_WORD_TABLES = { outward: OUTWARD, instance: INSTANCE, fixed: FIXED, routes: ROUTES } as const;

/**
 * The word of a step. `note` is the step's note from the engine: a note only a filed step carries
 * says that the mail was held for approval, so the word names that alone.
 */
export function stepWord(action: string, target: string | null, note?: string): StepWord {
	if (action === 'mail_send:send' || action === 'mail_reply:reply') {
		const approved = target === null ? null : APPROVED_SEND.exec(target);
		if (approved !== null) {
			const reply = action === 'mail_reply:reply';
			const n = approved[1]!;
			return { key: `${reply ? 'approved_reply_sent' : 'approved_mail_sent'}_${n === '1' ? 'one' : 'many'}`, n, by: approved[2] as 'owner' | 'mandate' | 'unknown' };
		}
		if (note !== undefined && FILED_NOTES.has(note)) return { key: action === 'mail_reply:reply' ? 'reply_held' : 'mail_held' };
	}
	const outward = OUTWARD[action];
	if (outward !== undefined) return { key: outward };
	if (action.startsWith('http_request:')) return { key: 'http_write' };
	const fixed = FIXED[action];
	if (fixed !== undefined) return { key: fixed };
	const instance = /^instance:([^:]+):([a-z]+)$/.exec(action);
	if (instance !== null) {
		const [, site, verb] = instance as unknown as [string, string, string];
		const own = INSTANCE[`${site}:${verb}`] ?? INSTANCE[site];
		if (own !== undefined) return { key: own };
		return VERBS.has(verb) ? { key: `fallback_instance_${verb}` } : { key: 'fallback' };
	}
	if (ROUTE.test(action)) return { key: ROUTES[action] ?? 'fallback_route' };
	// `<tool>:<action>`: a write outside whose tool or action has no word yet.
	if (/^[a-z][a-z0-9_]*:[A-Za-z_+-]+$/.test(action)) return { key: 'fallback_outward' };
	return { key: 'fallback' };
}

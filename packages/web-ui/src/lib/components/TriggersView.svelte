<script lang="ts">
	import BulkHost from './BulkHost.svelte';
	import { goto } from '$app/navigation';
	import { getApiBase } from '../config.svelte.js';
	import { t, tf, getLocale } from '../i18n.svelte.js';
	import { ensureOk, loadFailedText } from '../load-failed.js';
	import Icon from '../primitives/Icon.svelte';
	import { newChat, sendMessage } from '../stores/chat.svelte.js';
	import { addToast } from '../stores/toast.svelte.js';
	import { sanitizeFramingField } from '../utils/chat-framing.js';
	import { escalationNotice, escalationChatLink } from '../utils/trigger-escalation.js';
	import WatchAddress from './WatchAddress.svelte';
	import HyphenGlue from './HyphenGlue.svelte';
	import { planOfBackupCron } from '../backup-plan.js';
	import { awaitsConfirmation, displaySafe, instructionOf, markHidden, showsInstruction, showsWatchAddress, showsWatchTarget, watchOf } from '../utils/trigger-consent.js';
	import { endedNotices, pausedTitleLine, planTitle, refusalText, shownWhole, takeoverLines, writtenByMember, type PausedEnded, type TakeoverPreview } from '../utils/plan-takeover.js';
	import { runNowRefusalText } from '../utils/run-now-refusal.js';
	import { refreshPausedPlans } from '../stores/paused-plans.svelte.js';
	import { failedRunLink } from '../stores/trigger-run-link.js';
	import { blockedReasonParts, holdsNextRun, hostLabels, withShownRetry, type BlockedReason } from '../utils/blocked-reason.js';
	import { awaitsOwnerStamp, listedLine, listedNote, stampable, usesConnections, type StampListed } from '../utils/stamp-confirm.js';
	import StampConfirm from './StampConfirm.svelte';
	import MarkedLine from './MarkedLine.svelte';
	import { FoldGroup } from '../utils/fold-group.svelte.js';
	import RecipientConfirm from './RecipientConfirm.svelte';
	import { isOwnerSession, loadSettingsViewer } from '../stores/settings-viewer.svelte.js';
	import { approvalSetupKind, approvalSetupName, type ApprovalSetupLine } from './approvals.js';
	import { visibleText } from '../visible-text.js';
	import { clockTime, isCustomSchedule, localSchedule, monthDay } from '../utils/cron-human.js';
	import { planTextHeading } from '../utils/text-heading.js';
	import { stateBadgeKey, webhookRefusalText, webhookTypeLabel, type WebhookView } from '../utils/webhook-trigger.js';
	import WebhookTriggerPanel from './WebhookTriggerPanel.svelte';
	import WebhookTriggerDetails from './WebhookTriggerDetails.svelte';

	// Why a new plan on a completed, paused plan's workflow would be refused (`GET /api/triggers`).
	const PAUSED_DONE_REFUSED = ['foreign', 'unreadable', 'chat_unreadable', 'not_saved', 'asks_more', 'awaits_stamp'] as const;
	type PausedDoneRefused = (typeof PAUSED_DONE_REFUSED)[number];

	// An agent-trigger (cron/watch/pipeline/reminder/backup) — the `triggers`
	// table split out of `tasks` in v42. This is the editable *home* for them:
	// glanceable status + the controls a trigger needs (confirm/pause/run-now/
	// delete), while creating + editing schedule/params happens by talking to the
	// agent (the chat is the editor — it can express a schedule a form never could).
	interface Trigger {
		id: string;
		title: string;
		// What an agent run is told to do, beside the title. Shown while the
		// trigger waits for confirmation, because that is what is being confirmed.
		description?: string;
		status: string;
		schedule_cron?: string;
		next_run_at?: string;
		last_run_at?: string;
		last_run_status?: string;
		source?: string;
		effect?: string;
		watch_config?: string;
		pipeline_id?: string;
		// SQLite kill-switch: 1/undefined = enabled, 0 = paused (schedule skipped).
		enabled?: number;
		// Set when a person confirmed the trigger; absent = not confirmed. An agent
		// run without it is skipped by the scheduler — see `awaitsConfirmation`.
		confirmed_at?: string;
		// Who set the trigger up and who last changed it (tags: `owner`, `mandate:<address>`). A
		// schedule a mandate set up or last changed waits for the owner's stamp (`awaitsOwnerStamp`).
		created_by?: string;
		edited_by?: string;
		/** Who wrote the title and description (`lynox`, `owner` or a mandate's tag), for the heading over them. */
		text_by?: string;
		// The same, as the lines shown under the title: a helper that set it up or changed it
		// last, named as the session may read it — by name, or to a helper another helper's mark
		// as "another person with delegated access" (`GET /api/triggers`). Only the marks on the trigger itself, not on the workflow it
		// runs. Empty for the owner's own.
		setup?: ApprovalSetupLine[];
		// The last mandate that changed the trigger, kept after the owner changes it again.
		mandate_editor?: string;
		// The owner's takeover of a mandate's mark: a copy of the mark it covers (`planMandate` in the engine).
		covered_created_by?: string;
		covered_edited_by?: string;
		// What the owner's stamp of a confirmed plan lists, entry by entry (owner only; B3).
		stamp_listed?: StampListed | null;
		// Whether the last escalation of this trigger (a failed scheduled run, a watch
		// finding) reached anyone — see `escalationNotice`.
		last_escalation_at?: string;
		last_escalation_outcome?: string;
		// Why a `not_delivered` one reached nobody, and the chat its question or alert stands in
		// (owner only; absent once that chat is deleted) — see `escalationChatLink`.
		last_escalation_case?: string;
		last_escalation_chat?: { threadId: string; kind: string };
		// Whether that escalation was a run's question or an alert, kept when its chat is gone.
		last_escalation_kind?: string;
		// The question this trigger's run is parked on: its chat when the reader may read it, and,
		// for a question only a person's test run by hand may answer, whose answer it waits for
		// (`who` for the owner only; null when the address is not shown).
		open_question?: { thread_id?: string; hand_test?: { who: string | null } };
		// Whether a run of this trigger is in flight right now, and whether a stop can end it
		// (`GET /api/triggers`; a mandate is told only about its own runs). Snapshots from
		// the last load: the stop route still answers a run that ended since.
		running?: boolean;
		stoppable?: boolean;
		// Paused because the access of someone who set up or changed it ended: it does not run
		// until it is taken over (`GET /api/triggers`, engine `plan-pause.ts`).
		paused?: boolean;
		// A completed plan that keeps its pause: the workflow whose takeover comes before a new plan,
		// or null when none does (U-275 N6). Absent when the engine could not read it, or is older:
		// the line then gives the condition.
		paused_done_workflow?: { name: string | null; refused?: PausedDoneRefused } | null;
		// Whose ended access paused it, for the owner only (a helper is not told about another's).
		paused_who?: string[];
		// How and when each of those accesses ended, for the owner only: the notices above the list.
		paused_ended?: PausedEnded[];
		// A bulk run's trigger: the host its run works on, or null where it has none (`GET /api/triggers`).
		bulk_host?: string | null;
		// The workflow's name, where the plan's title is that name as the engine wrote it
		// (`GET /api/triggers`): the list puts lynox's words before it (`planTitle`).
		title_workflow?: string;
		// Why its run does not do its work, as a cause the view says in its own language
		// (`GET /api/triggers`; a watch the instance's network_policy keeps from its page, U-392).
		blocked_reason?: BlockedReason;
		// The last run of a workflow plan, or the model run of an agent's or a watch's, where the reader
		// may read it (`GET /api/triggers`): a failed run without a known cause links there, where it
		// shows its error (`failedRunLink`).
		last_run_link?: string;
		// From before its creator was recorded, nobody else's hand in it: it sends to none of the
		// recipients it names until the owner confirms them (`GET /api/triggers`, owner only).
		recipients_unconfirmed?: boolean;
		// Someone else's plan, read by a person with access: they may pause it, and only the owner
		// resumes it (`GET /api/triggers`, sent only where it holds).
		owner_switches_on?: boolean;
		// Its workflow ran from a chat this person may not read: no title, no name, no instruction
		// (`GET /api/triggers`); the list says so in place of the title.
		chat_unreadable?: boolean;
		// A confirmed plan whose words name hosts its stamp does not carry, so its runs ask before
		// reading from them (`GET /api/triggers`, the owner's only, sent only where it holds).
		hosts_unconfirmed?: boolean;
		// A webhook trigger's subscription as its page shows it: topic, state, connection, counts and the
		// failure alarm (`GET /api/triggers`, the owner's only). No address, token or subscription id.
		webhook?: WebhookView;
	}

	// A bulk run's trigger is titled with its run id, which the model reads; the list names it by
	// its stage and host instead (U-324). Every other trigger by its title, a workflow's name
	// after lynox's words where the engine titled the plan with it (`planTitle`).
	const BULK_STAGE_KEYS: Readonly<Record<string, string>> = {
		bulk_preview: 'triggers.bulk.preview', bulk_judge: 'triggers.bulk.judge', bulk_apply: 'triggers.bulk.apply', bulk_undo: 'triggers.bulk.undo',
	};
	// The host is the planner's, so it stands boxed as code on its own line under the stage, never as
	// part of the title.
	function shownTitle(trigger: Trigger): string {
		// The backup plan by its kind, in the viewer's language, not by the title it was stored under;
		// a backup trigger with any other schedule keeps its stored title.
		const plan = trigger.effect === 'backup' ? planOfBackupCron(trigger.schedule_cron) : undefined;
		if (plan !== undefined) return t(plan === 'daily' ? 'triggers.backup_title_daily' : 'triggers.backup_title_weekly');
		const key = trigger.effect === undefined ? undefined : BULK_STAGE_KEYS[trigger.effect];
		return key === undefined ? planTitle(trigger) : t(key);
	}
	function shownHost(trigger: Trigger): string | null {
		if (trigger.effect === undefined || BULK_STAGE_KEYS[trigger.effect] === undefined) return null;
		const host = trigger.bulk_host ?? null;
		return host === null || host === '' ? null : host;
	}

	// How often the list is reloaded while the tab is visible, so a run that started on its
	// own shows as running and offers its stop.
	const LIVE_REFRESH_MS = 15_000;

	let triggers = $state<Trigger[]>([]);
	// Who reads the list (`GET /api/triggers`). Only the owner takes a plan over; the route says
	// so too (ownerOnly), the button only follows it.
	let viewer = $state<'owner' | 'mandate' | 'none'>('none');
	// Confirming a plan is the owner's (`POST /api/tasks/:id/confirm`). Whose session it is comes
	// from the list's own `viewer` or from the shared store, which this page loads itself. The button
	// waits for a known owner, so a mandate never sees it, not even while neither has answered;
	// without it the line says the owner confirms, which is true whoever reads it.
	const ownerActs = $derived(viewer === 'owner' || isOwnerSession());
	// The reader's own tag from the list (`viewer_tag`), for the heading over a plan's text: a text
	// the reader wrote reads "entered by you". Until the list says, the owner's session counts as the
	// owner, as `ownerActs` does; anyone else is not known yet, and no text reads as theirs.
	let listedViewerTag = $state<string | null>(null);
	const viewerTag = $derived(listedViewerTag ?? (isOwnerSession() ? 'owner' : null));
	let loading = $state(true);
	let error = $state('');
	// Per-trigger in-flight guard so a double-click can't fire two run-now /
	// pause requests for the same row.
	let busy = $state<Record<string, boolean>>({});

	// `quiet`: refresh in place after a stop or a start, without swapping the list for the
	// loading line — that would drop keyboard focus from the row the owner just acted on.
	//
	// Loads overlap since the list refreshes on its own. An answer is dropped only when a NEWER
	// answer is already shown — otherwise a refresh that started before a delete or a stop lands
	// after the action's own reload and brings the old row back. Being overtaken by a newer load
	// that then FAILED is no reason to drop it: that would leave the first load's list unshown and
	// the view saying there are no triggers. A quiet load that fails leaves the list and says
	// nothing — the owner did nothing, and the next refresh tries again. A loud load that fails
	// (the first one, and the reload after a pause, a confirm or a delete) does show its error,
	// also above a list an earlier load put on screen, as it did before; the next success clears it.
	let nextLoad = 0;
	let shownLoad = 0;
	async function loadTriggers(quiet = false) {
		const load = ++nextLoad;
		if (!quiet) { loading = true; error = ''; }
		try {
			const res = await fetch(`${getApiBase()}/triggers`);
			ensureOk(res);
			const data = (await res.json()) as { triggers: Trigger[]; viewer?: 'owner' | 'mandate' | 'none'; viewer_tag?: unknown };
			if (load < shownLoad) return;
			shownLoad = load;
			viewer = data.viewer ?? 'none';
			listedViewerTag = typeof data.viewer_tag === 'string' && data.viewer_tag !== '' ? data.viewer_tag : null;
			// A check left open closes once its row stops offering it (the access ended, the plan waits
			// again, the row left the list): otherwise it would reopen by itself, without a click, when the
			// row offers it again.
			for (const id of Object.keys(checking)) {
				const row = data.triggers.find((x) => x.id === id);
				if (row === undefined || !offersCheck(row)) delete checking[id];
			}
			triggers = data.triggers;
			error = '';
			loading = false;
		} catch (e) {
			if (quiet) return;
			if (load > shownLoad) error = loadFailedText(e);
			loading = false;
		}
	}

	// Triggers are created + edited by talking to the agent (the chat can
	// express cron, watch URLs, workflow params — a form can't). "New trigger"
	// opens a fresh chat to create one; per-row "Manage in chat" seeds it with
	// the trigger id so the agent can reschedule / re-target / edit it. The
	// title is user/agent-authored, so it passes through the sanitiser first.
	function createInChat(): void {
		newChat();
		void sendMessage(t('triggers.create_in_chat_prompt'));
		void goto('/app');
	}

	function manageInChat(trigger: Trigger): void {
		newChat();
		const title = sanitizeFramingField(trigger.title);
		const id = sanitizeFramingField(trigger.id, 80);
		void sendMessage(`${t('triggers.manage_in_chat_prompt')} "${title}" (id: ${id}).`);
		void goto('/app');
	}

	// Pause/resume = the cron kill-switch. Goes through the unified
	// `PATCH /api/tasks/:id {enabled}` route, which resolves the row's kind by
	// id and toggles the `triggers` table (the schedule stops/starts firing;
	// the trigger itself is kept).
	async function togglePause(trigger: Trigger): Promise<void> {
		if (busy[trigger.id]) return;
		busy[trigger.id] = true;
		const nextEnabled = trigger.enabled === 0 ? true : false;
		try {
			const res = await fetch(`${getApiBase()}/tasks/${trigger.id}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ enabled: nextEnabled }),
			});
			ensureOk(res);
			await loadTriggers();
		} catch {
			addToast(t('common.save_failed'), 'error');
		} finally {
			busy[trigger.id] = false;
		}
	}

	// Confirm = the owner allows this trigger to run unattended. `StampConfirm` shows the schedule
	// from the stamp preview and confirms with its `expect` (641 4b (ii-a)): the owner stamps what
	// they read, and the connections listed beside it. The message says what confirming did and
	// nothing about when the run comes — that is the scheduler's answer, on its own surface.
	//
	// Waiting for a stamp: an unconfirmed agent run, or anything a mandate set up or last changed.
	function held(trigger: Trigger): boolean {
		return awaitsConfirmation(trigger) || awaitsOwnerStamp(trigger);
	}
	// Whether the card shows a next run: the worker would start the trigger at its next_run_at (the
	// cases it would not are listed where the line is drawn).
	function showsNextRun(trigger: Trigger): trigger is Trigger & { next_run_at: string } {
		return !!trigger.next_run_at && trigger.enabled !== 0 && !held(trigger) && trigger.running !== true && trigger.status !== 'waiting' && trigger.status !== 'completed' && trigger.status !== 'stopped' && !(trigger.status === 'failed' && !trigger.schedule_cron) && trigger.paused !== true;
	}
	// The stamp is the owner's (the route is ownerOnly); a helper sees what waits, not a button.
	function ownerStamps(trigger: Trigger): boolean {
		return ownerActs && stampable(trigger);
	}
	// The line above a waiting row names the way this row offers (U-276): the confirm block where the
	// owner can stamp it, the takeover at a paused plan, the run's preview at a bulk run's trigger
	// (its approval is there; the view never stamps one). Anyone else is told who confirms.
	function awaitingHintKey(trigger: Trigger): string {
		if (!ownerActs) return 'triggers.confirm_owner_only_notice';
		if (stampable(trigger)) return 'triggers.awaiting_hint';
		if ((trigger.effect ?? '').startsWith('bulk_')) return 'triggers.awaiting_hint_bulk';
		if (managedOnBackupsPage(trigger)) return 'triggers.awaiting_hint_backup';
		return 'triggers.awaiting_hint_paused';
	}
	// A helper at an open paused plan is told who lets it run again by the paused line above
	// (`paused_owner_takes_over`); "the owner confirms" would name a second way, and confirming is
	// refused there.
	function showsAwaitingHint(trigger: Trigger): boolean {
		return ownerActs || !pausedOpen(trigger) || (trigger.effect ?? '').startsWith('bulk_');
	}
	// The person with access a run of this plan is for, by the plan's own marks as the worker reads
	// them (`planMandate`): the last mandate that changed it unless the owner took that mark over, else
	// the mandate that set it up unless taken over too. None: the run is the owner's alone. A
	// workflow's run also weighs the workflow's own mark (`planMembers`), which this list does not carry.
	function runsFor(trigger: Trigger): string | null {
		const editor = trigger.mandate_editor;
		if (editor?.startsWith('mandate:') && trigger.covered_edited_by !== editor) return editor;
		const creator = trigger.created_by;
		if (creator?.startsWith('mandate:') && trigger.covered_created_by !== creator) return creator;
		return null;
	}
	// What the person a plan runs for gets when it runs, in lynox's fixed words per kind (U-837, U-853):
	// told here, not by the model, which shortened it into a promise. Only to that person; after the
	// owner's takeover or another mandate's change the push goes elsewhere, so this reader reads none,
	// and the owner never does. A workflow says how it ended, except one an event starts, whose
	// success pushes nothing; a watch says it changed. An agent run whose words this reader cannot read
	// (its chat is gone, and with it the watch address) cannot be told from a watch: it says only who
	// gets the result.
	function grantEndKey(trigger: Trigger): string | null {
		if (ownerActs || viewerTag === null || runsFor(trigger) !== viewerTag) return null;
		if (trigger.effect === 'run_workflow') return trigger.source === 'webhook' || trigger.source === 'inbox_event' ? null : 'triggers.grant_end.workflow';
		if (trigger.effect !== 'run_agent') return null;
		if (trigger.watch_config) return 'triggers.grant_end.watch';
		return trigger.chat_unreadable === true ? 'triggers.grant_end.unknown' : 'triggers.grant_end.run';
	}
	// "Check connections": a confirmed schedule whose run can use a connection, opened on demand,
	// so the preview is not asked for on every refresh (ux U-058, ii-c-min).
	let checking = $state<Record<string, boolean>>({});
	// "Confirm recipients" opened per row.
	let confirmingRecipients = $state<Record<string, boolean>>({});
	function offersCheck(trigger: Trigger): boolean {
		// Not once a member's access ended: the gate refuses the run whatever is listed, so allowing a
		// connection there changes nothing, and the ended note already names the way out.
		return ownerStamps(trigger) && !held(trigger) && !!trigger.confirmed_at && usesConnections(trigger) && trigger.stamp_listed?.ended !== true;
	}
	// The note under a list that no longer holds, or that has a new connection, sends the owner to
	// "Check connections": then the button stays visible, like Take over, not only on hover.
	function checkAsked(trigger: Trigger): boolean {
		const l = trigger.stamp_listed;
		return offersCheck(trigger) && (hostsAsked(trigger) || (!!l && !l.ended && listedNote(l, pausedOpen(trigger)) !== null));
	}
	// A confirmed plan whose hosts the owner has not been shown with its stamp: the same "Check"
	// opens its preview, where the hosts are listed and a new stamp carries them.
	function hostsAsked(trigger: Trigger): boolean {
		return offersCheck(trigger) && trigger.hosts_unconfirmed === true;
	}
	// Such a plan whose stamp lists no connection: the check is about its sites only, and says so.
	// With a connection it keeps "Check connections", the name other notes quote it by.
	function checksHostsOnly(trigger: Trigger): boolean {
		return hostsAsked(trigger) && (trigger.stamp_listed?.entries.length ?? 0) === 0;
	}
	async function stamped(trigger: Trigger): Promise<void> {
		checking[trigger.id] = false;
		await loadTriggers(true);
	}

	// Run now = dispatch this trigger off-schedule. The engine runs it through
	// the same execute path (and consent gate) as a scheduled fire; 202 =
	// started (result lands in the run history), 409 = already running.
	async function runNow(trigger: Trigger): Promise<void> {
		if (busy[trigger.id]) return;
		busy[trigger.id] = true;
		try {
			const res = await fetch(`${getApiBase()}/triggers/${trigger.id}/run`, { method: 'POST' });
			if (res.status === 202) {
				addToast(t('triggers.run_started'), 'success');
				// The run is registered before the 202 is sent, so a reload shows it running —
				// and offers its stop, which is when an owner most wants one.
				await loadTriggers(true);
			} else if (res.status === 409) {
				// ⛔ Several different 409s, and telling the owner the wrong one is what this
				// branch is for. Each code the route sends has its own line; a code this view does
				// not know, or none, gets a line that claims nothing — never "already running",
				// which is true only for a run in flight (`runNowRefusalText`).
				const body: unknown = await res.json().catch(() => undefined);
				addToast(runNowRefusalText(body, { pausedWho: trigger.paused_who, stoppable: trigger.stoppable === true, ownerActs, bulk: (trigger.effect ?? '').startsWith('bulk_') }), 'info');
				// The list may be stale, which is how most of these are reached: reload it, so a
				// running row offers its stop and a plan waiting for its confirmation shows its way.
				await loadTriggers(true);
			} else if (res.status === 403) {
				// A proposal the owner has not confirmed yet, whose start would be its real
				// result (a reminder, a backup): refused on purpose, so it is not a failure. Any
				// other 403 keeps the plain line.
				const code = await res.json().then((b: { code?: string }) => b.code).catch(() => undefined);
				if (code === 'no_hand_test') addToast(t('triggers.run_needs_stamp'), 'info');
				else addToast(t('triggers.run_failed'), 'error');
			} else {
				addToast(t('triggers.run_failed'), 'error');
			}
		} catch {
			addToast(t('triggers.run_failed'), 'error');
		} finally {
			busy[trigger.id] = false;
		}
	}

	// Stop = end the run in flight (`POST /api/tasks/:id/stop`). Offered only on a row the
	// list reported as stoppable. 202 = the stop was REQUESTED, not completed — the run can
	// still finish on its own, and the toast says so. Every refusal gets its own
	// sentence, told apart by the route's `code`: a run that ended since the list loaded,
	// a phase nothing can interrupt (pausing is what is left), an id that names more than
	// one task, and a 403 for someone who neither owns the instance nor started the run.
	async function stopRun(trigger: Trigger): Promise<void> {
		if (busy[trigger.id]) return;
		busy[trigger.id] = true;
		try {
			const res = await fetch(`${getApiBase()}/tasks/${trigger.id}/stop`, { method: 'POST' });
			if (res.status === 202) {
				addToast(t('triggers.stop_requested'), 'success');
			} else if (res.status === 403) {
				addToast(t('triggers.stop_forbidden'), 'error');
			} else if (res.status === 409) {
				const code = await res.json().then((b: { code?: string }) => b.code).catch(() => undefined);
				addToast(t(code === 'unstoppable' ? 'triggers.stop_unstoppable'
					: code === 'ambiguous_id' ? 'triggers.stop_ambiguous'
					: code === 'not_running' ? 'triggers.stop_not_running'
					: 'triggers.stop_failed'), code === 'not_running' ? 'info' : 'error');
			} else {
				addToast(t('triggers.stop_failed'), 'error');
			}
			await loadTriggers(true);
		} catch {
			addToast(t('triggers.stop_failed'), 'error');
		} finally {
			busy[trigger.id] = false;
		}
	}

	async function deleteTrigger(trigger: Trigger): Promise<void> {
		if (busy[trigger.id]) return;
		if (!window.confirm(t('triggers.delete_confirm'))) return;
		busy[trigger.id] = true;
		try {
			// A webhook trigger goes through its own route, which removes its subscription at the store
			// first; the task delete refuses one that still holds a subscription. Chosen by the source,
			// so a row whose webhook view could not be read is still deleted through it.
			if (trigger.source === 'webhook' || trigger.webhook !== undefined) {
				const res = await fetch(`${getApiBase()}/triggers/webhook/${trigger.id}`, { method: 'DELETE' });
				if (!res.ok) addToast(webhookRefusalText(await res.json().catch(() => undefined)), 'error');
				await loadTriggers();
				return;
			}
			const res = await fetch(`${getApiBase()}/tasks/${trigger.id}`, { method: 'DELETE' });
			ensureOk(res);
			await loadTriggers();
		} catch {
			addToast(t('common.save_failed'), 'error');
		} finally {
			busy[trigger.id] = false;
		}
	}

	// Take over = the owner's consent to what the preview shows (`plan-takeover.ts`): who the plan
	// then runs for, what else changes. The POST carries the preview's digest, so a plan that
	// changed in between is refused (`changed`) and shown again rather than taken over unseen.
	// Not at a bulk run: no helper set one up (U-039). The route answers the same.
	function offersTakeover(trigger: Trigger): boolean {
		return viewer === 'owner' && pausedOpen(trigger) && !(trigger.effect ?? '').startsWith('bulk_');
	}

	// What the row of a run parked on a question says: whose answer it waits for when only a
	// person's test run by hand may answer, else that it waits for an answer.
	function waitingLabel(q: NonNullable<Trigger['open_question']>): string {
		if (q.hand_test === undefined) return t('triggers.waiting_answer');
		return q.hand_test.who ? tf('triggers.waiting_answer_from', { who: q.hand_test.who }) : t('triggers.waiting_answer_test_run');
	}

	// A completed plan keeps its pause (reopened, it would need the takeover still), but nothing is
	// due on it: no takeover label or button, not in the notices, as the badge's count leaves it out
	// too. It has its own mark and line instead (`pausedDone`, U-275).
	function pausedOpen(trigger: Trigger): boolean {
		return trigger.paused === true && trigger.status !== 'completed';
	}

	// Run now on a completed plan that keeps its pause is refused: nothing takes it over and nothing
	// reopens a paused plan, so it never runs again. So the button is not offered there (U-179).
	function pausedDone(trigger: Trigger): boolean {
		return trigger.paused === true && trigger.status === 'completed';
	}

	// Which line a completed, paused plan gets (U-275 N6): its workflow's takeover first, by name;
	// no workflow sentence; or, when the engine could not say, the condition as before.
	// `foreign` / `unreadable` (U-489): the engine says so only to a person with access, whose new
	// plan on that workflow it would refuse; the owner reads `none` there. So does `chat_unreadable`
	// (U-705): its workflow comes from a chat this person may not read.
	// `not_saved` / `asks_more` / `awaits_stamp` (U-522): a new plan on the workflow would be refused
	// for what it is, for anyone; a workflow that waits for the review of its steps only for the
	// owner, as the page creates the plan for a person with access.
	function pausedDoneCase(trigger: Trigger): 'workflow' | 'none' | 'unknown' | PausedDoneRefused {
		const wf = trigger.paused_done_workflow;
		if (wf === undefined) return 'unknown';
		if (wf === null) return 'none';
		const refused = wf.refused;
		if (refused === undefined) return 'workflow';
		if ((refused === 'foreign' || refused === 'unreadable' || refused === 'chat_unreadable') && ownerActs) return 'none';
		if (refused === 'awaits_stamp' && !ownerActs) return 'none';
		// A value a newer engine sends that this view does not know: no way it cannot name.
		return PAUSED_DONE_REFUSED.includes(refused) ? refused : 'none';
	}
	function pausedDoneHint(trigger: Trigger): string {
		const wf = trigger.paused_done_workflow;
		const takeover = { tab: t('hub.automation.workflows'), button: t('workflow_library.takeover.button') };
		if (wf === undefined) return ownerActs ? tf('triggers.paused_done_hint', takeover) : t('triggers.paused_done_hint_helper');
		const c = pausedDoneCase(trigger);
		if (wf === null || c === 'none') return t('triggers.paused_done_hint_none');
		// Without a name its workflow is "its workflow", in lynox's own words.
		const named = wf.name !== null;
		const workflow = { workflow: shownWhole(wf.name ?? '') };
		switch (c) {
			case 'foreign':
				return named ? tf('triggers.paused_done_hint_foreign_workflow_helper', workflow) : t('triggers.paused_done_hint_foreign_its_workflow_helper');
			case 'unreadable':
				return named ? tf('triggers.paused_done_hint_unreadable_workflow_helper', workflow) : t('triggers.paused_done_hint_unreadable_its_workflow_helper');
			case 'chat_unreadable':
				// Named by no name: the line refers to the chat the title above names (U-705).
				return t('triggers.paused_done_hint_chat_unreadable_helper');
			case 'not_saved':
				// From a chat this person cannot read, their lynox does not see the workflow to save it:
				// the way left is the owner, or a workflow of their own (U-528).
				if (trigger.chat_unreadable === true) return t('triggers.paused_done_hint_not_saved_hidden');
				return named ? tf('triggers.paused_done_hint_not_saved_workflow', workflow) : t('triggers.paused_done_hint_not_saved_its_workflow');
			case 'asks_more':
				if (trigger.chat_unreadable === true) return t('triggers.paused_done_hint_asks_more_hidden');
				if (ownerActs) return named ? tf('triggers.paused_done_hint_asks_more_workflow', workflow) : t('triggers.paused_done_hint_asks_more_its_workflow');
				return named ? tf('triggers.paused_done_hint_asks_more_workflow_helper', workflow) : t('triggers.paused_done_hint_asks_more_its_workflow_helper');
			case 'awaits_stamp': {
				const review = { tab: t('hub.automation.workflows'), button: t('workflow_library.stamp.review') };
				return named ? tf('triggers.paused_done_hint_awaits_stamp_workflow', { ...review, ...workflow }) : tf('triggers.paused_done_hint_awaits_stamp_its_workflow', review);
			}
			default:
				if (!named) return ownerActs ? tf('triggers.paused_done_hint_its_workflow', takeover) : t('triggers.paused_done_hint_its_workflow_helper');
				return ownerActs ? tf('triggers.paused_done_hint_workflow', { ...takeover, ...workflow }) : tf('triggers.paused_done_hint_workflow_helper', workflow);
		}
	}

	// At a paused plan, open or completed, Delete is the owner's: the route refuses it to a helper
	// (`paused`), so a helper is not offered it there. It waits for a known owner, as the confirm does.
	// The switch is offered to nobody at a paused plan (see the row's buttons).
	function ownerOnlyHere(trigger: Trigger): boolean {
		return trigger.paused === true && !ownerActs;
	}

	let takeoverFor = $state<Trigger | null>(null);
	let takeoverPreview = $state<TakeoverPreview | null>(null);
	// The lists of plans the open preview has unfolded: a new preview starts folded.
	const takeoverFolds = $derived(takeoverPreview === null ? undefined : new FoldGroup());
	// A line above the preview: why it was fetched again, or why the takeover was refused.
	let takeoverNote = $state('');
	let takeoverBusy = $state(false);
	// The preview could not be loaded: the dialog offers to load it again (ux, as U-011).
	let previewFailed = $state(false);
	let takeoverCancel = $state<HTMLButtonElement | null>(null);
	let takeoverDialog = $state<HTMLElement | null>(null);

	// Escape is the dialog's when focus is in it, or nowhere (after a re-fetch took the focused
	// button). Focus in an overlay above it, such as the command palette, is that overlay's Escape.
	function escapeIsOurs(): boolean {
		const at = document.activeElement;
		return at === null || at === document.body || (takeoverDialog?.contains(at) ?? false);
	}

	// Whether lynox hosts this instance, for the support line under a lasting failure. Asked only
	// when one happens; unknown reads as not hosted, so no address is offered that may not help.
	async function isHosted(): Promise<boolean> {
		try {
			const res = await fetch(`${getApiBase()}/secrets/status`);
			if (!res.ok) return false;
			const data = (await res.json()) as { managed?: string | null };
			return typeof data.managed === 'string' && data.managed !== '';
		} catch {
			return false;
		}
	}

	function dayOf(iso: string): string {
		return new Date(iso).toLocaleDateString(getLocale() === 'de' ? 'de-CH' : 'en-US', { day: '2-digit', month: '2-digit', year: 'numeric' });
	}

	// The day an access ended, in UTC: the push names it so (`plan-pause.ts` `dateOf`), and the
	// notice the push leads to must name the same day.
	function endDayOf(iso: string): string {
		return new Date(iso).toLocaleDateString(getLocale() === 'de' ? 'de-CH' : 'en-US', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC' });
	}

	// Each preview request is numbered: an answer for a dialog closed or opened on another plan
	// since is dropped, so no plan's lines stand under another plan's title.
	let previewRequest = 0;
	const currentPreview = (n: number, trigger: Trigger): boolean => n === previewRequest && takeoverFor?.id === trigger.id;

	async function fetchPreview(trigger: Trigger): Promise<void> {
		const n = ++previewRequest;
		takeoverPreview = null;
		previewFailed = false;
		try {
			const res = await fetch(`${getApiBase()}/triggers/${trigger.id}/takeover-preview`);
			if (!currentPreview(n, trigger)) return;
			ensureOk(res);
			const data = (await res.json()) as TakeoverPreview & { refusal: string | null; message?: string };
			if (!currentPreview(n, trigger)) return;
			if (data.refusal !== null) {
				takeoverNote = refusalText(data.refusal, { workflow: null, managed: false, fallback: data.message ?? t('takeover.load_failed') });
				if (data.refusal === 'nothing_to_take_over') void loadTriggers(true);
				return;
			}
			takeoverPreview = data;
		} catch {
			if (!currentPreview(n, trigger)) return;
			takeoverNote = t('takeover.load_failed');
			previewFailed = true;
		}
	}

	async function reloadPreview(): Promise<void> {
		if (takeoverFor === null) return;
		takeoverNote = '';
		await fetchPreview(takeoverFor);
	}

	// Where focus goes back to when the dialog closes: the row's button that opened it.
	let takeoverOpener: HTMLElement | null = null;

	async function openTakeover(trigger: Trigger): Promise<void> {
		takeoverOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		takeoverFor = trigger;
		takeoverNote = '';
		takeoverBusy = false;
		await fetchPreview(trigger);
	}

	function closeTakeover(): void {
		previewRequest++;
		takeoverFor = null;
		takeoverPreview = null;
		takeoverNote = '';
		const opener = takeoverOpener;
		takeoverOpener = null;
		if (opener?.isConnected === true) opener.focus();
	}

	// Focus on "Cancel" when the dialog opens: a confirmation that consents to something must not
	// be one Enter away from it.
	$effect(() => {
		if (takeoverFor !== null && takeoverCancel !== null) takeoverCancel.focus();
	});

	async function confirmTakeover(): Promise<void> {
		const trigger = takeoverFor;
		const preview = takeoverPreview;
		if (trigger === null || preview === null || takeoverBusy) return;
		// The dialog this takeover was confirmed in: an answer that comes after it was closed (or
		// another plan's opened) only reloads the list, and says nothing in a dialog it was not for.
		const n = previewRequest;
		takeoverBusy = true;
		try {
			const res = await fetch(`${getApiBase()}/triggers/${trigger.id}/takeover`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ expect: preview.expect }),
			});
			const body = res.ok ? {} : await res.json().then((b: { code?: string; error?: string }) => b).catch(() => ({} as { code?: string; error?: string }));
			const managed = res.status === 503 ? await isHosted() : false;
			// One check, after the last await of the answer: a dialog closed or opened for another plan
			// since is not this answer's.
			if (!currentPreview(n, trigger)) {
				if (res.ok) { addToast(t('takeover.done'), 'success'); refreshPausedPlans(); }
				await loadTriggers(true);
				return;
			}
			if (res.ok) {
				addToast(t('takeover.done'), 'success');
				closeTakeover();
				refreshPausedPlans();
				await loadTriggers(true);
				return;
			}
			const code = body.code ?? '';
			const text = refusalText(code, { workflow: preview.workflow?.name ?? null, managed, fallback: body.error ?? t('takeover.load_failed') });
			if (code === 'changed') {
				// What changed is shown, with the line above it; the owner decides again. The re-fetch
				// is the dialog's request now; closed or replaced meanwhile, nothing is written.
				const refetch = fetchPreview(trigger);
				const m = previewRequest;
				await refetch;
				if (!currentPreview(m, trigger)) return;
				takeoverNote = text;
				// The button that had focus left with the old preview; focus goes back to Cancel.
				takeoverCancel?.focus();
			} else if (code === 'nothing_to_take_over') {
				addToast(text, 'info');
				closeTakeover();
				await loadTriggers(true);
			} else {
				takeoverNote = text;
			}
		} catch {
			if (currentPreview(n, trigger)) takeoverNote = t('takeover.load_failed');
		} finally {
			// The dialog's own flag: a dialog opened since for another plan has its own (`openTakeover`).
			if (takeoverFor === null || takeoverFor.id === trigger.id) takeoverBusy = false;
		}
	}

	// A UTC cron as the reader lives it: hour, day and weekday in local time (`localSchedule`).
	const WEEKDAY_KEYS = ['tasks.sunday', 'tasks.monday', 'tasks.tuesday', 'tasks.wednesday', 'tasks.thursday', 'tasks.friday', 'tasks.saturday'] as const;
	function cronToHuman(cron: string): string {
		const s = localSchedule(cron);
		const at = (time: string): string => clockTime(time, getLocale());
		switch (s.kind) {
			case 'every_minute': return t('tasks.every_minute');
			case 'interval': return s.text;
			case 'every_minutes': return tf('tasks.every_n_minutes', { n: String(s.n) });
			case 'hourly': return t('tasks.every_hour');
			case 'hourly_at': return tf('tasks.every_hour_at', { t1: at(s.times[0]), t2: at(s.times[1]) });
			case 'every_hours': return tf('tasks.every_n_hours', { n: String(s.n), t1: at(s.times[0]), t2: at(s.times[1]) });
			case 'daily': return `${t('tasks.daily_at')} ${at(s.time)}`;
			case 'weekly': return `${t(WEEKDAY_KEYS[s.weekday]!)} ${at(s.time)}`;
			case 'weekly_utc': return `${t(WEEKDAY_KEYS[s.weekday]!)} ${at(s.time)} UTC`;
			case 'monthly': return tf('tasks.monthly_on_day', { day: monthDay(s.day, getLocale()), time: at(s.time) });
			case 'monthly_last': return tf('tasks.monthly_last_day', { time: at(s.time) });
			case 'monthly_utc': return tf('tasks.monthly_on_day_utc', { day: monthDay(s.day, getLocale()), time: at(s.time) });
			// The expression itself is no label: the card says it is a schedule of its own and shows
			// the expression on hover. The confirm card, where the owner decides on it, shows it in full.
			case 'raw': return t('tasks.custom_schedule');
		}
	}

	/** The backup plan's trigger: the engine refuses every task write to it (409), and the Backups
	 *  page is where it is set, so this view offers none of them. */
	function managedOnBackupsPage(trigger: Trigger): boolean {
		return trigger.effect === 'backup';
	}
	// The plan the Backups page wrote: titled by its kind (`shownTitle`), so its stored title is never shown.
	// A backup row on any other schedule keeps its stored title, set apart when someone else wrote it.
	function isBackupPlan(trigger: Trigger): boolean {
		return trigger.effect === 'backup' && planOfBackupCron(trigger.schedule_cron) !== undefined;
	}

	function typeLabel(trigger: Trigger): string {
		// Label from the clean effect·source axes (S3-behaviour-a). effect='run_workflow'
		// covers an FK-nulled workflow trigger too (pipeline_id undefined but effect kept),
		// which the old pipeline_id check mislabeled. A webhook trigger names its event instead.
		if (trigger.webhook !== undefined) return webhookTypeLabel(trigger.webhook);
		switch (trigger.effect) {
			case 'run_workflow': return t('triggers.type_workflow');
			case 'backup': return t('triggers.type_backup');
			case 'notify': return t('triggers.type_reminder');
			case 'run_agent': return trigger.source === 'watch' ? t('triggers.type_watch') : t('triggers.type_scheduled');
			default: return t('triggers.type_scheduled');
		}
	}

	/** Whether a run's time has passed, as the list is drawn (it reloads on its own while open). */
	function isDue(iso: string): boolean {
		const at = new Date(iso).getTime();
		return Number.isFinite(at) && at <= Date.now();
	}

	function fmtDate(iso: string): string {
		// The time is written by `clockTime`, as on the schedule line beside it, so a card has one form.
		const d = new Date(iso);
		// A time the engine handed over that is not one reads as unknown, in the card's own language.
		if (Number.isNaN(d.getTime())) return t('tasks.date_unknown');
		const locale = getLocale();
		const day = d.toLocaleDateString(locale === 'de' ? 'de-CH' : 'en-US', { day: '2-digit', month: '2-digit', year: 'numeric' });
		return `${day}, ${clockTime(`${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`, locale)}`;
	}

	// A missing key renders with NO class, which reads as "no verdict" rather than as
	// the verdict it is — so a word added to the engine's vocabulary has to be added
	// here in the same change. `stopped` is not a failure: someone ended the run on
	// purpose (its owner, or the chat or mandate it depended on ended), so it gets the
	// muted colour rather than the danger one.
	const runStatusColor: Record<string, string> = {
		success: 'text-success',
		failed: 'text-danger',
		timeout: 'text-danger',
		// ⚠ `text-text-muted`, not `text-muted`: the theme token is `--color-text-muted`
		// (app.css), while success and danger are `--color-success`/`--color-danger`. A
		// utility for a token that does not exist compiles and renders NOTHING — the
		// same silent no-verdict this entry exists to remove.
		stopped: 'text-text-muted',
		// The run stopped where its approval told it to (a bulk run at its approved maximum)
		// and waits for the owner: not a failure, so not red.
		halted: 'text-text-muted',
		// The engine lost the run and did not start it again. It did not finish, which the
		// owner should see, but it is not the run's own failure: amber, not red.
		interrupted: 'text-warning',
		// The spending cap or a check before the run kept it from starting. Nothing went
		// wrong in it and nothing of it happened: amber, never the success colour.
		not_run: 'text-warning',
		// A run the refused page alone kept from its work: lynox chose not to read, nothing broke.
		// Amber, as a run that did not start, never the danger colour.
		page_not_read: 'text-warning',
		// A run the held overwrite alone kept from its work: lynox chose not to write, nothing broke.
		rows_not_written: 'text-warning',
		// A spending limit stopped a workflow run after some of its steps: they did their work, the
		// rest did not run. Not a failure: amber, as a run that did not start.
		limit_stopped: 'text-warning',
	};
	// Colour alone does not tell these apart from the rest (and not at all to a reader
	// who does not see colour), so every run that did not succeed carries a word. `stopped`
	// and `halted` share the muted colour, which makes the word the only thing that
	// separates them; `failed` and `timeout` share the danger colour.
	const runStatusWord: Record<string, 'tasks.run_failed' | 'tasks.run_timeout' | 'tasks.run_halted' | 'tasks.run_interrupted' | 'tasks.run_stopped' | 'tasks.run_not_run' | 'tasks.run_page_not_read' | 'tasks.run_rows_not_written' | 'tasks.run_limit_stopped'> = {
		failed: 'tasks.run_failed',
		timeout: 'tasks.run_timeout',
		halted: 'tasks.run_halted',
		interrupted: 'tasks.run_interrupted',
		stopped: 'tasks.run_stopped',
		not_run: 'tasks.run_not_run',
		page_not_read: 'tasks.run_page_not_read',
		rows_not_written: 'tasks.run_rows_not_written',
		limit_stopped: 'tasks.run_limit_stopped',
	};
	// The engine stores a run that refused a read as failed, and its cause beside it. Where the cause
	// says the refused page was all that kept the run from its work (`only`), the card shows the run
	// by it; a run that also failed for something else stays failed.
	function shownRunStatus(trigger: Trigger): string {
		const reason = trigger.blocked_reason;
		if (trigger.last_run_status !== 'failed' || reason === undefined || reason === null) return trigger.last_run_status ?? '';
		if (reason.kind === 'read_refused' && reason.only === true) return 'page_not_read';
		if (reason.kind === 'overwrite_held' && reason.only === true) return 'rows_not_written';
		return trigger.last_run_status;
	}

	$effect(() => { void loadTriggers(); void loadSettingsViewer(); /* both catch their errors */ });

	// `running` and `stoppable` are snapshots, and a scheduled run starts on its own: without
	// a refresh, the Stop button of a run that began while the page was open never appears.
	// Only while the tab is visible — a hidden tab has nobody to show the button to.
	$effect(() => {
		const timer = setInterval(() => {
			if (document.visibilityState === 'visible') void loadTriggers(true);
		}, LIVE_REFRESH_MS);
		return () => clearInterval(timer);
	});
</script>

<div class="p-6 max-w-4xl mx-auto">
	<div class="flex items-center justify-between mb-1">
		<h1 class="text-xl font-light tracking-tight">{t('triggers.title')}</h1>
		<button onclick={createInChat} class="rounded-[var(--radius-sm)] bg-accent/10 px-3 py-1.5 text-sm text-accent-text hover:bg-accent/15">+ {t('triggers.create_in_chat')}</button>
	</div>
	<p class="text-xs text-text-subtle mb-4">{t('triggers.subtitle')}</p>
	<WebhookTriggerPanel owner={viewer === 'owner'} oncreated={() => void loadTriggers(true)} />

	{#if error}
		<div class="rounded-[var(--radius-md)] bg-danger/10 border border-danger/20 px-4 py-3 text-sm text-danger mb-4">{error}</div>
	{/if}

	<!-- Where a tap on the pause push lands: each ended access in full, address and all (the push
	     shortens the name to fit). The owner's only — a helper's list carries no `paused_ended`. -->
	{#if viewer === 'owner'}
		{#each endedNotices(triggers.filter(pausedOpen), endDayOf) as notice}
			<div class="rounded-[var(--radius-md)] bg-warning/10 border border-warning/20 px-4 py-3 text-sm text-text mb-4 break-words" data-paused-notice><MarkedLine text={notice} /></div>
		{/each}
	{/if}

	{#if loading}
		<p class="text-text-subtle text-sm mb-4">{t('common.loading')}</p>
	{:else if triggers.length > 0}
		<div class="space-y-2 mb-6">
			{#each triggers as trigger (trigger.id)}
				<div class="rounded-[var(--radius-md)] border border-border bg-bg-subtle px-4 py-3 group {trigger.enabled === 0 ? 'opacity-60' : ''}">
					<!-- Stacked below `sm`: the controls are a fixed ~290px and the card is ~310px
					     wide on a phone, so side by side left the text column a few pixels and the
					     title — `line-clamp`, so `overflow: hidden` — collapsed to nothing. That
					     predates the confirmation block, and the block needs the room most: what is
					     being confirmed has to be readable. -->
					<div class="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
						<div class="flex-1 min-w-0">
							<!-- Wrapping, so the badges move to their own line on a narrow card instead
							     of squeezing the title: the badges are `shrink-0` and the title clamps. -->
							<div class="flex flex-wrap items-center gap-x-2 gap-y-1">
								<!-- A plan to take over, or, in the owner's view, one a person with access set up or changed:
								     its title is someone else's value, as in the notice above (`pausedTitleLine`). A bulk run's trigger is named by its
								     stage instead (`shownTitle`), its host on a line of its own below; it offers no takeover. -->
								<p class="text-sm font-medium line-clamp-2 break-words" data-trigger-title>{#if trigger.chat_unreadable === true}<span class="italic text-text-subtle pr-1" data-trigger-unreadable>{t('triggers.unreadable_chat_title')}</span>{:else if (pausedOpen(trigger) || (ownerActs && writtenByMember(trigger))) && !(trigger.effect ?? '').startsWith('bulk_') && !isBackupPlan(trigger)}<MarkedLine text={pausedTitleLine(trigger)} mono={false} />{:else}{shownTitle(trigger)}{/if}</p>
								<span class="shrink-0 text-[10px] rounded-[var(--radius-sm)] bg-bg-muted px-1.5 py-0.5 text-text-muted" data-trigger-type>{typeLabel(trigger)}</span>
								{#if trigger.webhook !== undefined && stateBadgeKey(trigger.webhook.state) !== null}
									<span class="shrink-0 text-[10px] rounded-[var(--radius-sm)] px-1.5 py-0.5 {trigger.webhook.state === 'active' ? 'bg-success/10 text-success' : 'bg-warning/15 text-warning'}" data-webhook-state={trigger.webhook.state}>{t(stateBadgeKey(trigger.webhook.state)!)}</span>
								{/if}
								<!-- The backup plan: only the Backups page writes it, so it has no pause, chat or delete here. -->
								{#if managedOnBackupsPage(trigger)}
									<span class="shrink-0 text-[10px] text-text-muted" data-trigger-backup-plan>{t('triggers.managed_by_backups')}</span>
								{/if}
								<!-- Not at a completed plan: its own mark says it does not run, and it has no switch
								     that "Paused" would offer to resume (U-275 N6). -->
								{#if trigger.enabled === 0 && trigger.status !== 'completed'}
									<span class="shrink-0 text-[10px] rounded-[var(--radius-sm)] bg-warning/15 px-1.5 py-0.5 text-warning" data-trigger-switched-off>{t('triggers.paused')}</span>
								{/if}
								<!-- Only where a confirmation is the way: a paused plan says its takeover, a bulk run's
								     trigger its run's preview (U-276). -->
								{#if held(trigger) && stampable(trigger)}
									<span class="shrink-0 text-[10px] rounded-[var(--radius-sm)] bg-warning/15 px-1.5 py-0.5 text-warning" data-trigger-held>{t('triggers.awaiting_confirmation')}</span>
								{/if}
								<!-- A run parked on a question is in flight but does nothing until it is answered:
								     the row says what it waits for, and leads to the question where the reader may
								     read its chat. "Running" would read as work going on. -->
								{#if trigger.open_question}
									{@const waitLabel = waitingLabel(trigger.open_question)}
									{#if trigger.open_question.thread_id}
										<a class="min-w-0 max-w-[16rem] truncate text-[10px] rounded-[var(--radius-sm)] bg-warning/15 px-1.5 py-0.5 text-warning underline" href={`/app?thread=${encodeURIComponent(trigger.open_question.thread_id)}`} title={waitLabel} data-trigger-waiting>{waitLabel}</a>
									{:else}
										<span class="min-w-0 max-w-[16rem] truncate text-[10px] rounded-[var(--radius-sm)] bg-warning/15 px-1.5 py-0.5 text-warning" title={waitLabel} data-trigger-waiting>{waitLabel}</span>
									{/if}
								{:else if trigger.running === true}
									<span class="shrink-0 text-[10px] rounded-[var(--radius-sm)] bg-accent/10 px-1.5 py-0.5 text-accent-text" data-trigger-running>{t('triggers.running')}</span>
								{/if}
								{#if pausedOpen(trigger)}
									<span class="shrink-0 text-[10px] rounded-[var(--radius-sm)] bg-warning/15 px-1.5 py-0.5 text-warning" data-trigger-paused>{t('triggers.paused_takeover')}</span>
								{/if}
								{#if pausedDone(trigger)}
									<span class="shrink-0 text-[10px] rounded-[var(--radius-sm)] bg-bg-muted px-1.5 py-0.5 text-text-muted" data-trigger-paused-done>{t('triggers.paused_done')}</span>
								{/if}
								<!-- A completed plan runs no more: without a mark it read as active (only its schedule,
								     no next run). One that keeps its pause has its own mark above. -->
								{#if trigger.status === 'completed' && trigger.paused !== true}
									<span class="shrink-0 text-[10px] rounded-[var(--radius-sm)] bg-bg-muted px-1.5 py-0.5 text-text-muted" data-trigger-completed>{t('triggers.completed')}</span>
								{/if}
							</div>
							<!-- A bulk run's host on a line of its own, under the clamped title (U-403 N1): as one box in
							     the title's two lines it took them over or was cut away whole. -->
							{#if shownHost(trigger) !== null}
								<p class="mt-0.5 text-sm" data-trigger-host><BulkHost value={shownHost(trigger) ?? ''} testid="trigger-bulk-host" /></p>
							{/if}
							<!-- Who set it up or changed it last, when that was a helper, worded as on an
							     approval card (U-202). The owner's own trigger has none. -->
							{#each trigger.setup ?? [] as line, i (i)}
								<p class="mt-0.5 text-xs text-text-muted break-words" data-trigger-setup={line.kind}>{tf(`approvals.setup.${approvalSetupKind(line, viewer)}`, { name: visibleText(approvalSetupName(line.name, { t })) })}</p>
							{/each}
							<!-- A helper has no takeover button: who lets the plan run again is said here,
							     visibly. A bulk run never reaches this pause (it has no helper's mark). -->
							{#if trigger.webhook !== undefined}
								<WebhookTriggerDetails triggerId={trigger.id} view={trigger.webhook} {fmtDate} onchanged={() => void loadTriggers(true)} />
							{/if}
							{#if viewer === 'mandate' && pausedOpen(trigger) && !(trigger.effect ?? '').startsWith('bulk_')}
								<p class="mt-1 text-xs text-text-muted" data-trigger-paused-owner>{t('triggers.paused_owner_takes_over')}</p>
							{/if}
							<div class="flex flex-wrap gap-2 mt-1.5 text-xs text-text-subtle">
								{#if trigger.schedule_cron}
									<span class="flex items-center gap-1" data-trigger-schedule title={isCustomSchedule(trigger.schedule_cron) ? markHidden(trigger.schedule_cron) : undefined}>
										<Icon name="clock" size="xs" />
										{cronToHuman(trigger.schedule_cron)}
									</span>
								{/if}
								<!-- A waiting trigger keeps its next_run_at, and that date is usually in the
								     past — it is not a next run, so it is not labelled as one. It is said
								     in the consent block below instead, where it is the thing a person
								     needs: what confirming starts, and when. -->
								<!-- Nor does a trigger the worker will not start: one whose run is parked on an
								     open question (it keeps the moment it parked as next_run_at until the
								     question is answered), one that is completed or stopped (completing a
								     trigger leaves its next_run_at as it was), and a failed one without a
								     schedule. Nor one that is running: its next_run_at moves only once the run
								     has ended, and the running badge says what happens. -->
								{#if showsNextRun(trigger)}
									<!-- A next_run_at in the past is due since then (until the worker takes it, or
									     when it could not start it), not a next run before the last one. -->
									{@const due = isDue(trigger.next_run_at)}
									<span data-next-run={due ? 'due' : 'next'}>{due ? t('tasks.due_since') : t('tasks.next_run')}: {fmtDate(trigger.next_run_at)}</span>
								{/if}
								{#if trigger.last_run_at}
									<span class={runStatusColor[shownRunStatus(trigger)] ?? ''} data-run-status={trigger.last_run_status} data-run-shown={shownRunStatus(trigger)}>{t('tasks.last_run')}: {fmtDate(trigger.last_run_at)}{#if Object.hasOwn(runStatusWord, shownRunStatus(trigger))}&nbsp;· {t(runStatusWord[shownRunStatus(trigger)]!)}{/if}</span>
								{/if}
								{#if escalationNotice(trigger)}
									{@const notice = escalationNotice(trigger)!}
									<span class={notice.warn ? 'text-warning' : ''} data-escalation-notice={trigger.last_escalation_outcome}>{fmtDate(notice.at)} · {t(notice.key)}</span>
								{/if}
							</div>
							{#if escalationChatLink(trigger)}
								{@const chatLink = escalationChatLink(trigger)!}
								<p class="mt-1 mb-1 text-xs" data-escalation-chat={trigger.last_escalation_chat?.kind}><a class="text-accent-text underline" href={chatLink.href}>{t(chatLink.key)}</a></p>
							{/if}
							<!-- A completed plan that keeps its pause has no way back at the plan: nothing takes it
							     over or reopens it. The line names the way there is (U-275). -->
							{#if pausedDone(trigger)}
								<p class="mt-1 text-xs text-text-muted break-words" data-trigger-paused-done-hint={pausedDoneCase(trigger)}><MarkedLine text={pausedDoneHint(trigger)} mono={false} /></p>
							{/if}
							<!-- Why its run does not do its work, with the way out: a watch the policy keeps from its
							     page, or the cause its last failed run stored. Only causes lynox itself knows, said in
							     lynox's own sentences; the run's result text is never shown here. The host is set
							     apart as a value, as the plan views set apart what someone else wrote. -->
							{#if trigger.blocked_reason}
								{@const parts = blockedReasonParts(withShownRetry(trigger.blocked_reason, showsNextRun(trigger) ? Date.parse(trigger.next_run_at) : null), t, { now: new Date(), lang: getLocale() })}
								{#if parts.before !== '' || parts.hosts.length > 0}
								<p class="mt-1 text-xs text-warning break-words" data-blocked-reason={trigger.blocked_reason.kind}>{parts.before}{#each parts.hosts as host, h (h)}{h > 0 ? ' ' : ''}<bdi data-foreign-value class="inline-block max-w-full rounded-[var(--radius-sm)] border border-text-subtle bg-bg-muted px-1 font-mono">{#each hostLabels(host) as label, i (i)}<span class="inline-block max-w-full [overflow-wrap:anywhere]"><HyphenGlue text={label} /></span><wbr />{/each}</bdi>{/each}{parts.after}</p>
								{/if}
								<!-- A run that needed a yes is refused again when it runs on its own, so "Run now" is no
								     way there; the way is a chat, where lynox asks the owner (U-845). Only where the
								     engine says it would ask (`asks`), and only to the owner, whom it asks. -->
								{#if viewer === 'owner' && trigger.blocked_reason.kind === 'read_refused' && trigger.blocked_reason.asks === true}
								<p class="mt-1 text-xs text-text-muted break-words" data-read-refused-way>{t('triggers.run_cause.read_refused_way')}</p>
								{/if}
								<!-- A run that held an overwrite and was also stopped by a spending limit says so after the cause:
								     the held overwrite is the cause named, and without this line the limit is told nowhere
								     (a run started by hand opens no thread). The engine sends it to the owner only. -->
								{#if trigger.blocked_reason.kind === 'overwrite_held' && trigger.blocked_reason.limitStopped === true}
								<p class="mt-1 text-xs text-text-muted break-words" data-overwrite-held-limit-stopped>{t('triggers.run_cause.overwrite_held_limit_stopped')}</p>
								{/if}
								<!-- The same for a held overwrite: a run on its own is held again; in the chat lynox asks the
								     owner before it overwrites. -->
								{#if viewer === 'owner' && trigger.blocked_reason.kind === 'overwrite_held' && trigger.blocked_reason.asks === true}
								<p class="mt-1 text-xs text-text-muted break-words" data-overwrite-held-way>{t('triggers.run_cause.overwrite_held_way')}</p>
								{/if}
							{/if}
							<!-- A failed run: its error is the run's own text, which this list never shows; the line
							     points to the run (a workflow's in the workflow runs, an agent's or a watch's in the run
							     history), where it is shown. Only where the engine named a run the reader may open. -->
							{#if failedRunLink(trigger) && shownRunStatus(trigger) !== 'page_not_read' && shownRunStatus(trigger) !== 'rows_not_written'}
								{@const runHref = failedRunLink(trigger)!}
								<p class="mt-1 text-xs text-text-muted break-words" data-failed-run-link>{t('tasks.run_error_in_run')} <a class="text-accent-text underline" href={runHref}>{t('tasks.open_run')}</a></p>
							{/if}
							<!-- A confirmed watch names its page too: its escalation leaves the address out when
							     someone the owner let in set it up, and points here (PRD B6). -->
							{#if showsWatchAddress(trigger) && !held(trigger)}
								<p class="mt-1 break-words text-xs text-text-muted" data-trigger-watch>
									<span class="font-medium">{t('triggers.watch_url')}:</span>
									<WatchAddress host={watchOf(trigger)?.host ?? ''} rest={watchOf(trigger)?.rest ?? ''} testid="trigger-watch-address" />
								</p>
							{/if}
							<!-- What the person it runs for gets when it runs, for every run, held or not (U-853). -->
							{#if grantEndKey(trigger)}
								<p class="mt-1 text-xs text-text-muted break-words" data-trigger-grant-end={grantEndKey(trigger)}>{t(grantEndKey(trigger)!)}</p>
							{/if}
							<!-- A completed plan that keeps its pause has one way, a new plan (U-275, its line above):
							     no confirmation is offered or named there. -->
							{#if held(trigger) && !pausedDone(trigger)}
								<!-- Confirming allows this to run without the owner present, so what the run
								     would carry out is shown beside the button — a button next to nothing but an
								     agent-written heading is a rubber stamp. `displaySafe` removes what could
								     forge that text; it is written by the agent and can quote what the agent read
								     elsewhere. A watch runs on a PAGE and never receives that text, so it is asked
								     about its address and cadence instead (`showsWatchTarget`) — and if the stored
								     address cannot be read, it is asked nothing at all, because there would be
								     nothing to agree to. One gate for the button (`offersConfirmation`), so it can
								     never outlive the thing it consents to. -->
								<div class="mt-2 space-y-1.5" data-trigger-consent>
									<!-- Only a known owner confirms here; anyone else is told who does, in place of the hint and the button. -->
									{#if showsAwaitingHint(trigger)}
										<p class="text-xs text-warning" data-trigger-awaits>{t(awaitingHintKey(trigger))}</p>
									{/if}
									{#if ownerStamps(trigger)}
										<!-- The owner's block reads the schedule from the stamp preview, so what
										     is shown is what the stamp holds (`StampConfirm`). -->
										<StampConfirm id={trigger.id} mode="held" cronText={cronToHuman} onstamped={() => void stamped(trigger)} />
									{:else if showsInstruction(trigger)}
										{@const head = planTextHeading('instruction', trigger.text_by, viewerTag)}
										<!-- The heading says who wrote the text; "by you" only to its writer (`planTextHeading`). -->
										<div class="text-xs text-text-muted" data-consent-instruction>
											<span class="font-medium" data-consent-label="instruction">{head.heading}:</span>
											{#if head.byLine !== null}<p class="break-words" data-consent-text-by><MarkedLine text={head.byLine} /></p>{/if}
											<p class="mt-0.5 max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-1.5">{displaySafe(instructionOf(trigger))}</p>
										</div>
									{/if}
									{#if !ownerStamps(trigger) && showsWatchTarget(trigger)}
										<div class="text-xs text-text-muted" data-consent-watch>
											<span class="font-medium" data-consent-label="watch">{t('triggers.watch_url')}:</span>
											<p class="mt-0.5 break-words rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-1.5"><WatchAddress host={watchOf(trigger)?.host ?? ''} rest={watchOf(trigger)?.rest ?? ''} testid="consent-watch-address" /></p>
											{#if watchOf(trigger)?.intervalMinutes}
												<p class="mt-0.5" data-consent-cadence>{tf('triggers.watch_every', { minutes: String(watchOf(trigger)?.intervalMinutes) })}</p>
											{/if}
										</div>
									{/if}
								</div>
							{/if}
							{#if ownerActs && !held(trigger) && trigger.stamp_listed}
								{@const listed = trigger.stamp_listed}
								{@const note = listedNote(listed, pausedOpen(trigger))}
								<div class="mt-2 text-xs text-text-muted" data-stamp-listed>
									<span class="font-medium">{t('stamp.listed_heading')}:</span>
									<ul class="mt-0.5 list-disc pl-4 space-y-0.5">
										{#each listed.entries as entry}
											<li class="break-words" data-stamp-entry={entry.state}><MarkedLine text={listedLine(entry)} /></li>
										{/each}
									</ul>
									{#if note}
										<p class="mt-0.5 text-warning" data-stamp-note>{note}</p>
									{/if}
								</div>
							{/if}
							{#if hostsAsked(trigger)}
								<p class="mt-2 text-xs text-warning" data-hosts-unconfirmed>{t('stamp.hosts_unconfirmed')}</p>
							{/if}
							{#if ownerActs && trigger.recipients_unconfirmed === true && trigger.status !== 'completed'}
								<!-- The engine does not count this trigger's instruction as the owner's, so its run
								     sends to none of the recipients it names. The hint leads to the button; the
								     button opens the instruction to confirm. Not at a completed plan: it has no
								     run left for a confirmation to act on, as its switch is hidden there too. -->
								<div class="mt-2 text-xs" data-recipients-unconfirmed>
									<p class="text-warning">{t('recipients.unconfirmed_hint')}</p>
									{#if confirmingRecipients[trigger.id]}
										<RecipientConfirm id={trigger.id} onconfirmed={() => { confirmingRecipients[trigger.id] = false; void loadTriggers(true); }} onclose={() => (confirmingRecipients[trigger.id] = false)} />
									{:else}
										<button onclick={() => (confirmingRecipients[trigger.id] = true)} class="mt-1 rounded-[var(--radius-sm)] border border-border bg-bg px-3 py-1 text-xs text-text-muted hover:text-text" data-recipients-open>{t('recipients.button')}</button>
									{/if}
								</div>
							{/if}
							{#if checking[trigger.id] && offersCheck(trigger)}
								<StampConfirm id={trigger.id} mode="check" cronText={cronToHuman} onstamped={() => void stamped(trigger)} onclose={() => (checking[trigger.id] = false)} />
							{/if}
						</div>
						<!-- The controls hide until hover only from `sm` up and only where hovering
						     exists. A touch screen wider than `sm` has no hover, and there they only
						     appeared when a tap happened to leave the card in `:hover`. Below `sm` the
						     row wraps under the text; hidden controls there left blank space in it, an
						     empty line when nothing else in the row shows. -->
						<div class="flex flex-wrap items-center gap-2 sm:shrink-0 sm:mt-0.5">
							<!-- Stop: only where a stop can end the run. Not hidden until hover like the
							     others — a run the owner wants to end should not need finding. -->
							{#if trigger.stoppable === true}
								<button onclick={() => stopRun(trigger)} disabled={busy[trigger.id]} aria-label={t('triggers.stop_run')} title={t('triggers.stop_run')} class="rounded-[var(--radius-sm)] border border-danger/30 bg-danger/10 px-2 py-0.5 text-[10px] text-danger hover:bg-danger/20 disabled:opacity-40" data-trigger-stop>■ {t('triggers.stop_run')}</button>
							{/if}
							<!-- Not offered while waiting: the engine refuses the run after the request
							     has already been answered as started. Not at a paused plan either: it
							     would be refused, and the way out is the takeover, which the badge and
							     the takeover button (or, to a helper, the line under the badge) say. -->
							<!-- Nor where the policy keeps a watch from its page: the run would read nothing. A
							     failed run's stored cause keeps it: the next run may read the page. -->
							<!-- Nor to a person with access at a plan someone else set up or last changed: the
							     server starts only their own by hand. No line in its place: the plan keeps its schedule (U-594). -->
							{#if !held(trigger) && !pausedDone(trigger) && !pausedOpen(trigger) && !holdsNextRun(trigger.blocked_reason) && trigger.owner_switches_on !== true}
								<button onclick={() => runNow(trigger)} data-trigger-run-now disabled={busy[trigger.id]} aria-label={t('triggers.run_now')} title={t('triggers.run_now')} class="sm:[@media(hover:hover)]:opacity-0 group-hover:opacity-100 focus-visible:opacity-100 rounded-[var(--radius-sm)] border border-accent/30 bg-accent/10 px-2 py-0.5 text-[10px] text-accent-text hover:bg-accent/20 transition-opacity disabled:opacity-40">▶ {t('triggers.run_now')}</button>
							{/if}
							<!-- Not at a paused plan. Open, it waits for its takeover: next to its badge the switch
							     read as a second pause, and a helper's is refused. After the takeover it comes
							     back, and an own pause set before stays. Nor at a completed plan, paused or not: it never
							     runs again, whatever the switch says, and a switch without effect contradicts its mark (U-275 N2, N6). -->
							<!-- A person with access pauses any plan, and resumes only one of their own: at
							     someone else's paused plan the resume would be refused, so the line says who resumes it. -->
							{#if trigger.paused !== true && trigger.status !== 'completed' && trigger.enabled === 0 && trigger.owner_switches_on === true}
								<span data-trigger-resume-owner-only class="text-[10px] text-text-muted">{t('triggers.resume_owner_only_notice')}</span>
							{:else if trigger.paused !== true && trigger.status !== 'completed' && !managedOnBackupsPage(trigger)}
								<button onclick={() => togglePause(trigger)} disabled={busy[trigger.id]} data-trigger-toggle class="sm:[@media(hover:hover)]:opacity-0 group-hover:opacity-100 focus-visible:opacity-100 rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-0.5 text-[10px] text-text-muted hover:text-text transition-opacity disabled:opacity-40">{trigger.enabled === 0 ? t('triggers.resume') : t('triggers.pause')}</button>
							{/if}
							<!-- Not for a plan from a chat this person cannot read: the chat would be asked about words it was not shown. -->
							{#if trigger.chat_unreadable !== true && !managedOnBackupsPage(trigger)}
								<button onclick={() => manageInChat(trigger)} aria-label={t('triggers.manage_in_chat')} title={t('triggers.manage_in_chat')} class="sm:[@media(hover:hover)]:opacity-0 group-hover:opacity-100 focus-visible:opacity-100 rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-0.5 text-[10px] text-text-muted hover:text-text transition-opacity"><Icon name="chat" size="xs" /></button>
							{/if}
							{#if !ownerOnlyHere(trigger) && !managedOnBackupsPage(trigger)}
								<button onclick={() => deleteTrigger(trigger)} disabled={busy[trigger.id]} data-trigger-delete class="sm:[@media(hover:hover)]:opacity-0 group-hover:opacity-100 focus-visible:opacity-100 rounded-[var(--radius-sm)] border border-danger/30 bg-danger/10 px-2 py-0.5 text-[10px] text-danger hover:bg-danger/20 transition-opacity disabled:opacity-40">{t('triggers.delete')}</button>
							{/if}
							{#if offersCheck(trigger)}
								<button onclick={() => (checking[trigger.id] = !checking[trigger.id])} aria-expanded={checking[trigger.id] === true} class="{checkAsked(trigger) ? '' : 'sm:[@media(hover:hover)]:opacity-0 group-hover:opacity-100 focus-visible:opacity-100'} rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-0.5 text-[10px] text-text-muted hover:text-text transition-opacity" data-trigger-check>{t(checksHostsOnly(trigger) ? 'stamp.check_hosts' : 'stamp.check')}</button>
							{/if}
							<!-- Take over: always visible, like Stop — a paused plan does nothing until it is.
							     Last, so it ends the row where the hidden controls hold their place (ux). -->
							{#if offersTakeover(trigger)}
								<button onclick={() => openTakeover(trigger)} disabled={busy[trigger.id]} class="rounded-[var(--radius-sm)] border border-accent/30 bg-accent/10 px-2 py-0.5 text-[10px] text-accent-text hover:bg-accent/20 disabled:opacity-40" data-trigger-takeover>{t('takeover.button')}</button>
							{/if}
						</div>
					</div>
				</div>
			{/each}
		</div>
	{:else}
		<div class="text-center py-12 text-text-subtle">
			<p class="text-sm">{t('triggers.no_triggers')}</p>
			<p class="text-xs mt-2">{t('triggers.no_triggers_hint')}</p>
		</div>
	{/if}
</div>

<!-- Escape closes the dialog while focus is in it or nowhere (a re-fetch can take the focused
     button); focus in an overlay above it, such as the command palette, keeps Escape for that. -->
<svelte:window onkeydown={(e) => { if (takeoverFor !== null && e.key === 'Escape' && escapeIsOurs()) closeTakeover(); }} />
{#if takeoverFor !== null}
	<div
		class="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4"
		role="dialog"
		aria-modal="true"
		aria-labelledby="takeover-title"
		tabindex="-1"
		bind:this={takeoverDialog}
		data-takeover-dialog
	>
		<div class="w-full max-w-md max-h-[85vh] overflow-y-auto rounded-[var(--radius-md)] border border-border bg-bg p-5 shadow-lg">
			<h2 id="takeover-title" class="text-sm font-medium mb-1">{t('takeover.title')}</h2>
			<p class="text-xs text-text-subtle mb-3 break-words" data-takeover-subtitle><MarkedLine text={pausedTitleLine(takeoverFor)} mono={false} /></p>
			{#if takeoverNote !== ''}
				<p class="text-xs text-warning mb-3" role="status" data-takeover-note><MarkedLine text={takeoverNote} /></p>
			{/if}
			{#if takeoverPreview !== null}
				<ul class="space-y-2 text-xs text-text-muted" data-takeover-lines>
					{#each takeoverLines(takeoverPreview, dayOf) as line}
						<li class="break-words" data-takeover-line={line.kind}><MarkedLine text={line.text} group={takeoverFolds} /></li>
					{/each}
				</ul>
			{:else if takeoverNote === ''}
				<p class="text-xs text-text-subtle">{t('takeover.loading')}</p>
			{/if}
			<div class="flex flex-wrap items-center justify-end gap-2 mt-5">
				<button
					bind:this={takeoverCancel}
					onclick={closeTakeover}
					class="rounded-[var(--radius-sm)] border border-border bg-bg-muted px-3 py-1 text-xs text-text-muted hover:bg-bg transition-colors"
				>{t('common.cancel')}</button>
				{#if previewFailed}
					<button
						onclick={reloadPreview}
						class="rounded-[var(--radius-sm)] border border-border bg-bg px-3 py-1 text-xs text-text hover:bg-bg-muted transition-colors"
						data-takeover-reload
					>{t('takeover.reload')}</button>
				{/if}
				{#if takeoverPreview !== null}
					<button
						onclick={confirmTakeover}
						disabled={takeoverBusy}
						class="rounded-[var(--radius-sm)] border border-accent/30 bg-accent/10 px-3 py-1 text-xs text-accent-text hover:bg-accent/20 transition-colors disabled:opacity-40"
						data-takeover-confirm
					>{t('takeover.button')}</button>
				{/if}
			</div>
		</div>
	</div>
{/if}

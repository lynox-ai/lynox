<script lang="ts">
	import { getApiBase } from '../config.svelte.js';
	import { t } from '../i18n.svelte.js';
	import { ensureOk, loadFailedText } from '../load-failed.js';
	import { addToast } from '../stores/toast.svelte.js';
	import { alarmLines, eventCounts, heldLines, notKeptLine, webhookRefusalText, type WebhookEvent, type WebhookNotKept, type WebhookView } from '../utils/webhook-trigger.js';

	// What a webhook trigger's row says under its title, for the owner: its state with the way on,
	// the failure alarm in its bound wording, and its failed and dropped events, opened on demand, under
	// a line naming how many deliveries it did not keep over its cap, where there were any. A
	// failed event that kept its values can be run again, after a confirmation that names the risk of
	// a second run; one a spending limit ended says instead when it can, while that period cap holds. Nothing here names the address, the token or the subscription: the engine sends none.

	let { triggerId, view, fmtDate, onchanged }: {
		triggerId: string;
		view: WebhookView;
		fmtDate: (iso: string) => string;
		onchanged: () => void;
	} = $props();

	let busy = $state(false);
	let eventsOpen = $state(false);
	let events = $state<WebhookEvent[] | null>(null);
	let notKept = $state<WebhookNotKept | null>(null);
	let eventsError = $state('');

	async function reenable(): Promise<void> {
		if (busy) return;
		busy = true;
		try {
			const res = await fetch(`${getApiBase()}/triggers/webhook/${triggerId}/enable`, { method: 'POST' });
			if (res.ok) addToast(t('triggers.webhook.reenabled'), 'success');
			else addToast(webhookRefusalText(await res.json().catch(() => undefined)), 'error');
			onchanged();
		} catch {
			addToast(t('triggers.webhook.refusal.other'), 'error');
		} finally {
			busy = false;
		}
	}

	async function loadEvents(): Promise<void> {
		eventsError = '';
		try {
			const res = await fetch(`${getApiBase()}/triggers/webhook/${triggerId}/events`);
			ensureOk(res);
			const data = (await res.json()) as { events?: WebhookEvent[]; not_kept?: WebhookNotKept | null };
			events = data.events ?? [];
			notKept = data.not_kept ?? null;
		} catch (e) {
			eventsError = loadFailedText(e);
		}
	}

	async function toggleEvents(): Promise<void> {
		eventsOpen = !eventsOpen;
		if (eventsOpen) await loadEvents();
	}

	async function retry(event: WebhookEvent): Promise<void> {
		if (busy) return;
		if (!window.confirm(t('triggers.webhook.events.retry_confirm'))) return;
		busy = true;
		try {
			const res = await fetch(`${getApiBase()}/triggers/webhook/${triggerId}/events/${event.id}/run`, { method: 'POST' });
			if (res.ok) addToast(t('triggers.webhook.events.retry_started'), 'success');
			else {
				const body: unknown = await res.json().catch(() => undefined);
				// A period cap reached since the list was loaded: the route names it, and the toast says
				// what the event's row says once the list is loaded again.
				const held = body !== null && typeof body === 'object' && (body as { code?: unknown }).code === 'limit_reached' ? heldLines(body as WebhookEvent) : [];
				addToast(held.length > 0 ? held.join(' ') : webhookRefusalText(body), 'error');
			}
		} catch {
			addToast(t('triggers.webhook.refusal.other'), 'error');
		} finally {
			busy = false;
		}
		await loadEvents();
		onchanged();
	}

	function stateWord(state: string): string {
		return state === 'failed' ? t('triggers.webhook.events.state.failed') : state === 'dropped' ? t('triggers.webhook.events.state.dropped') : state;
	}
</script>

<div class="mt-1.5 space-y-1.5 text-xs" data-webhook-details>
	{#if view.state === 'removed_by_provider'}
		<div class="text-text-muted" data-webhook-removed>
			<p class="break-words">{t('triggers.webhook.removed_by_provider_note')}</p>
			<button onclick={() => void reenable()} disabled={busy} class="mt-1 rounded-[var(--radius-sm)] border border-accent/30 bg-accent/10 px-2 py-0.5 text-[10px] text-accent-text hover:bg-accent/20 disabled:opacity-40" data-webhook-reenable>{t('triggers.webhook.reenable')}</button>
		</div>
	{:else if view.state === 'connection_removed'}
		<p class="text-text-muted break-words" data-webhook-connection-removed>{t('triggers.webhook.connection_removed_note')}</p>
	{/if}
	{#if view.alarm !== null}
		<div class="rounded-[var(--radius-sm)] border border-warning/30 bg-warning/10 px-3 py-2 text-text space-y-1" role="status" data-webhook-alarm>
			{#each alarmLines(view.alarm) as line, i (i)}<p class="break-words" data-webhook-alarm-line>{line}</p>{/each}
		</div>
	{/if}
	<div class="flex flex-wrap items-center gap-2 text-text-subtle">
		<span data-webhook-counts>{eventCounts(view)}</span>
		<button onclick={() => void toggleEvents()} aria-expanded={eventsOpen} class="text-accent-text underline" data-webhook-events-toggle>{eventsOpen ? t('triggers.webhook.events.hide') : t('triggers.webhook.events.show')}</button>
	</div>
	{#if eventsOpen}
		{#if eventsError === '' && notKept !== null && notKept.count > 0}
			<p class="text-warning break-words" data-webhook-not-kept>{notKeptLine(notKept, fmtDate)}</p>
		{/if}
		{#if eventsError !== ''}
			<p class="text-danger" role="alert" data-webhook-events-error>{eventsError}</p>
		{:else if events !== null && events.length === 0}
			<p class="text-text-muted" data-webhook-events-empty>{t(notKept !== null && notKept.count > 0 ? 'triggers.webhook.events.empty_besides_not_kept' : 'triggers.webhook.events.empty')}</p>
		{:else if events !== null}
			<ul class="space-y-1" data-webhook-events>
				{#each events as ev (ev.id)}
					<li class="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-text-muted" data-webhook-event={ev.state}>
						<span>{fmtDate(ev.received_at)}</span>
						<span class={ev.state === 'failed' ? 'text-danger' : 'text-warning'}>{stateWord(ev.state)}</span>
						{#if ev.reason !== null}<span class="break-words" data-webhook-event-reason>{ev.reason}</span>{/if}
						{#if ev.state === 'failed' && heldLines(ev).length > 0}
							<span class="basis-full" data-webhook-event-held={ev.held_by}>{heldLines(ev).join(' ')}</span>
						{:else if ev.state === 'failed' && ev.runs_again === true}
							<span class="basis-full" data-webhook-event-retry-note>{t(ev.after_change === true ? 'triggers.webhook.events.retry_note_after_change' : 'triggers.webhook.events.retry_note')}</span>
							<button onclick={() => void retry(ev)} disabled={busy} class="rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-0.5 text-[10px] text-text-muted hover:text-text disabled:opacity-40" data-webhook-event-retry>{t('triggers.webhook.events.retry')}</button>
						{/if}
					</li>
				{/each}
			</ul>
		{/if}
	{/if}
</div>

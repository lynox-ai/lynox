<script lang="ts">
	import { getApiBase } from '../config.svelte.js';
	import { t } from '../i18n.svelte.js';
	import { ensureOk } from '../load-failed.js';
	import { addToast } from '../stores/toast.svelte.js';
	import { WEBHOOK_TOPICS, topicLabel, webhookRefusalText } from '../utils/webhook-trigger.js';

	// The owner sets up a webhook trigger here, in a form and not in the chat: the route signs the
	// instance up with the store under a token no run may ever see, so creating one is the owner's
	// own act. The panel shows only where the instance has webhook triggers switched on and the
	// owner reads the page; the route refuses everyone else whatever the page shows.

	let { owner, oncreated }: { owner: boolean; oncreated: () => void } = $props();

	let on = $state(false);
	let open = $state(false);
	let busy = $state(false);
	let loadFailed = $state(false);
	let refusal = $state('');
	let workflows = $state<Array<{ id: string; name: string }>>([]);
	let connections = $state<Array<{ id: string; name: string }>>([]);
	let title = $state('');
	let pipelineId = $state('');
	let connectionId = $state('');
	let topic = $state<string>(WEBHOOK_TOPICS[1]);

	async function loadSwitch(): Promise<void> {
		try {
			const res = await fetch(`${getApiBase()}/config`);
			ensureOk(res);
			const data = (await res.json()) as { inbound_webhooks?: { on?: unknown } };
			on = data.inbound_webhooks?.on === true;
		} catch {
			on = false;
		}
	}

	$effect(() => { void loadSwitch(); });

	async function openForm(): Promise<void> {
		open = true;
		refusal = '';
		loadFailed = false;
		try {
			const [wf, ap] = await Promise.all([
				fetch(`${getApiBase()}/workflows/library?limit=100`).then(ensureOk),
				fetch(`${getApiBase()}/api-profiles`).then(ensureOk),
			]);
			const wfData = (await wf.json()) as { workflows?: Array<{ id: string; name: string }> };
			const apData = (await ap.json()) as { profiles?: Array<{ id: string; name: string; built_in_provider?: string | null }> };
			workflows = (wfData.workflows ?? []).map((w) => ({ id: w.id, name: w.name }));
			// Only a connection the engine knows as its Shopify sign-in: the route takes no other.
			connections = (apData.profiles ?? []).filter((p) => p.built_in_provider === 'Shopify').map((p) => ({ id: p.id, name: p.name }));
			pipelineId = workflows[0]?.id ?? '';
			connectionId = connections[0]?.id ?? '';
		} catch {
			loadFailed = true;
		}
	}

	function closeForm(): void {
		open = false;
		refusal = '';
	}

	const ready = $derived(title.trim() !== '' && pipelineId !== '' && connectionId !== '' && !busy);

	async function submit(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		if (!ready) return;
		busy = true;
		refusal = '';
		try {
			const res = await fetch(`${getApiBase()}/triggers/webhook`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ title: title.trim(), pipelineId, connectionId, topic }),
			});
			if (res.ok) {
				addToast(t('triggers.webhook.created'), 'success');
				title = '';
				open = false;
				oncreated();
				return;
			}
			refusal = webhookRefusalText(await res.json().catch(() => undefined));
		} catch {
			refusal = t('triggers.webhook.refusal.other');
		} finally {
			busy = false;
		}
	}
</script>

{#if on && owner}
	<div class="mb-4" data-webhook-panel>
		{#if !open}
			<button onclick={() => void openForm()} class="rounded-[var(--radius-sm)] border border-border bg-bg px-3 py-1.5 text-sm text-text-muted hover:text-text" data-webhook-create>+ {t('triggers.webhook.create')}</button>
		{:else}
			<form onsubmit={(e) => void submit(e)} class="rounded-[var(--radius-md)] border border-border bg-bg-subtle px-4 py-3 space-y-3 text-sm" data-webhook-form>
				<h2 class="text-sm font-medium">{t('triggers.webhook.form.heading')}</h2>
				<p class="text-xs text-text-muted">{t('triggers.webhook.form.why')}</p>
				{#if loadFailed}
					<p class="text-xs text-danger" role="alert" data-webhook-load-failed>{t('triggers.webhook.form.load_failed')}</p>
				{/if}
				<label class="block">
					<span class="block text-xs text-text-muted mb-1">{t('triggers.webhook.form.title')}</span>
					<input bind:value={title} maxlength="200" class="w-full rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-1" data-webhook-title />
				</label>
				<label class="block">
					<span class="block text-xs text-text-muted mb-1">{t('triggers.webhook.form.workflow')}</span>
					{#if workflows.length > 0}
						<select bind:value={pipelineId} class="w-full rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-1" data-webhook-workflow>
							{#each workflows as w (w.id)}<option value={w.id}>{w.name}</option>{/each}
						</select>
					{:else if !loadFailed}
						<span class="block text-xs text-warning" data-webhook-workflow-none>{t('triggers.webhook.form.workflow_none')}</span>
					{/if}
				</label>
				<label class="block">
					<span class="block text-xs text-text-muted mb-1">{t('triggers.webhook.form.connection')}</span>
					{#if connections.length > 0}
						<select bind:value={connectionId} class="w-full rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-1" data-webhook-connection>
							{#each connections as c (c.id)}<option value={c.id}>{c.name}</option>{/each}
						</select>
					{:else if !loadFailed}
						<span class="block text-xs text-warning" data-webhook-connection-none>{t('triggers.webhook.form.connection_none')}</span>
					{/if}
				</label>
				<label class="block">
					<span class="block text-xs text-text-muted mb-1">{t('triggers.webhook.form.topic')}</span>
					<select bind:value={topic} class="w-full rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-1" data-webhook-topic>
						{#each WEBHOOK_TOPICS as tp (tp)}<option value={tp}>{topicLabel(tp)}</option>{/each}
					</select>
				</label>
				<p class="text-xs text-text-muted" data-webhook-no-write>{t('triggers.webhook.form.no_write')}</p>
				{#if refusal !== ''}
					<p class="text-xs text-danger break-words" role="alert" data-webhook-refusal>{refusal}</p>
				{/if}
				<div class="flex flex-wrap justify-end gap-2">
					<button type="button" onclick={closeForm} class="rounded-[var(--radius-sm)] border border-border bg-bg-muted px-3 py-1 text-xs text-text-muted hover:bg-bg">{t('common.cancel')}</button>
					<button type="submit" disabled={!ready} class="rounded-[var(--radius-sm)] border border-accent/30 bg-accent/10 px-3 py-1 text-xs text-accent-text hover:bg-accent/20 disabled:opacity-40" data-webhook-submit>{t('triggers.webhook.form.submit')}</button>
				</div>
			</form>
		{/if}
	</div>
{/if}

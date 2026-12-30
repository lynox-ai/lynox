<script lang="ts">
	// "Confirm workflow" for a workflow saved before its origin was recorded: the engine runs it as
	// after outside content, and no save changes that. Shows the workflow from the preview, its
	// steps as text someone else may have written, and confirms with the preview's `expect`: a
	// workflow changed since answers 409 `changed`, and this shows the new steps for a second look.
	// The engine stores the clean mark and nothing else.
	import { getApiBase } from '../config.svelte.js';
	import { t } from '../i18n.svelte.js';
	import { addToast } from '../stores/toast.svelte.js';
	import { markHidden, markedInstruction } from '../utils/trigger-consent.js';

	interface Props {
		id: string;
		onconfirmed: () => void;
		onclose: () => void;
	}
	let { id, onconfirmed, onclose }: Props = $props();

	interface Preview {
		name: string;
		description: string;
		steps: Array<{ id: string; task: string }>;
		parameters: string[];
		expect: string;
	}

	let preview = $state<Preview | null>(null);
	let failed = $state(false);
	let changed = $state(false);
	let gone = $state(false);
	let busy = $state(false);
	let note = $state<HTMLElement | null>(null);
	let request = 0;

	function readPreview(v: unknown): Preview | null {
		if (typeof v !== 'object' || v === null) return null;
		const o = v as Record<string, unknown>;
		if (typeof o['name'] !== 'string' || typeof o['expect'] !== 'string' || !Array.isArray(o['steps'])) return null;
		const steps: Array<{ id: string; task: string }> = [];
		for (const st of o['steps'] as unknown[]) {
			if (typeof st !== 'object' || st === null) return null;
			const s = st as Record<string, unknown>;
			if (typeof s['id'] !== 'string' || typeof s['task'] !== 'string') return null;
			steps.push({ id: s['id'], task: s['task'] });
		}
		const parameters = Array.isArray(o['parameters']) ? (o['parameters'] as unknown[]).filter((p): p is string => typeof p === 'string') : [];
		return { name: o['name'], description: typeof o['description'] === 'string' ? o['description'] : '', steps, parameters, expect: o['expect'] };
	}

	async function load(): Promise<void> {
		const mine = ++request;
		failed = false;
		try {
			const res = await fetch(`${getApiBase()}/workflows/${encodeURIComponent(id)}/confirm-origin-preview`);
			if (!res.ok) throw new Error();
			const answer = readPreview(await res.json());
			if (mine !== request) return;
			if (!answer) throw new Error();
			preview = answer;
		} catch {
			if (mine !== request) return;
			preview = null;
			failed = true;
		}
	}

	async function confirm(): Promise<void> {
		const shown = preview;
		if (busy || shown === null) return;
		busy = true;
		try {
			const res = await fetch(`${getApiBase()}/workflows/${encodeURIComponent(id)}/confirm-origin`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ expect: shown.expect }),
			});
			if (res.ok) {
				onconfirmed();
				return;
			}
			const code = res.status === 409 ? ((await res.json().catch(() => ({}))) as { code?: unknown }).code : undefined;
			if (code === 'changed') {
				changed = true;
				await load();
				note?.focus();
				return;
			}
			if (code === 'not_confirmable') {
				gone = true;
				preview = null;
				return;
			}
			addToast(t('triggers.confirm_failed'), 'error');
		} catch {
			addToast(t('triggers.confirm_failed'), 'error');
		} finally {
			busy = false;
		}
	}

	$effect(() => {
		void id;
		changed = false;
		gone = false;
		preview = null;
		void load();
	});
</script>

<div class="mt-2 space-y-1.5 text-xs text-text-muted" data-origin-confirm>
	<p class="font-medium text-text">{t('workflows.confirm_origin.title')}</p>
	{#if changed}
		<p class="text-warning" role="status" tabindex="-1" bind:this={note} data-origin-changed>{t('workflows.confirm_origin.changed')}</p>
	{/if}
	{#if gone}
		<p class="text-warning" role="status" data-origin-gone>{t('workflows.confirm_origin.not_confirmable')}</p>
	{:else if failed}
		<p class="text-warning">{t('triggers.confirm_failed')}</p>
	{:else if preview}
		<p class="max-h-24 overflow-y-auto whitespace-pre-wrap break-words rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-1.5" data-origin-instruction>{markedInstruction({ title: preview.name, description: preview.description || undefined })}</p>
		<div data-origin-steps>
			<span class="font-medium">{t('workflows.confirm_origin.steps')}:</span>
			<ol class="mt-0.5 max-h-48 space-y-1 overflow-y-auto">
				{#each preview.steps as step (step.id)}
					<li class="whitespace-pre-wrap break-words rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-1.5">{markHidden(step.task)}</li>
				{/each}
			</ol>
		</div>
		{#if preview.parameters.length > 0}
			<p data-origin-params><span class="font-medium">{t('workflows.confirm_origin.parameters')}:</span> <span class="rounded-[var(--radius-sm)] border border-border bg-bg px-1 [box-decoration-break:clone]">{preview.parameters.map(markHidden).join(' · ')}</span></p>
		{/if}
		<p class="text-text">{t('workflows.confirm_origin.body')}</p>
		<div class="flex flex-wrap gap-2">
			<button onclick={() => void confirm()} disabled={busy} class="rounded-[var(--radius-sm)] bg-accent/10 px-3 py-1 text-xs text-accent-text hover:bg-accent/15 disabled:opacity-40" data-origin-confirm-button>{t('recipients.confirm')}</button>
			<button onclick={onclose} class="rounded-[var(--radius-sm)] border border-border bg-bg px-3 py-1 text-xs text-text-muted hover:text-text" data-origin-cancel>{t('recipients.cancel')}</button>
		</div>
	{/if}
</div>

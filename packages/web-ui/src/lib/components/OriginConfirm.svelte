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
	import { templateText, visible } from '../utils/workflow-stamp.js';

	interface Props {
		id: string;
		onconfirmed: () => void;
		onclose: () => void;
	}
	let { id, onconfirmed, onclose }: Props = $props();

	// Everything that decides what a step does is shown: a harmless task text can sit beside a
	// recorded call to another recipient. A step this cannot read refuses the whole preview.
	interface Step {
		id: string;
		task: string;
		tool: string | null;
		inputTemplate: unknown;
		role: string | null;
		/** What the role sets at run time: the tools it allows and blocks; null for a role the engine does not know. */
		roleGrant: { allowTools: string[] | null; denyTools: string[] | null } | null;
		tools: string[];
	}
	interface Preview {
		name: string;
		goal: string;
		steps: Step[];
		parameters: Array<{ name: string; default: unknown }>;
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
		const steps: Step[] = [];
		for (const st of o['steps'] as unknown[]) {
			if (typeof st !== 'object' || st === null) return null;
			const s = st as Record<string, unknown>;
			if (typeof s['id'] !== 'string' || typeof s['task'] !== 'string') return null;
			const tool = s['tool'] ?? null;
			const role = s['role'] ?? null;
			const tools = s['tools'] ?? [];
			if ((tool !== null && typeof tool !== 'string') || (role !== null && typeof role !== 'string')) return null;
			if (!Array.isArray(tools) || !tools.every((x): x is string => typeof x === 'string')) return null;
			const inputTemplate = s['inputTemplate'] ?? null;
			if (inputTemplate !== null && tool === null) return null;
			const grant = s['roleGrant'] ?? null;
			const names = (v: unknown): string[] | null | false => (v === null || v === undefined ? null : Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : false);
			let roleGrant: Step['roleGrant'] = null;
			if (grant !== null) {
				if (typeof grant !== 'object') return null;
				const allow = names((grant as Record<string, unknown>)['allowTools']);
				const deny = names((grant as Record<string, unknown>)['denyTools']);
				if (allow === false || deny === false) return null;
				roleGrant = { allowTools: allow, denyTools: deny };
			}
			steps.push({ id: s['id'], task: s['task'], tool, inputTemplate, role, roleGrant, tools });
		}
		const rawParams = o['parameters'] ?? [];
		if (!Array.isArray(rawParams)) return null;
		const parameters: Array<{ name: string; default: unknown }> = [];
		for (const p of rawParams as unknown[]) {
			if (typeof p !== 'object' || p === null || typeof (p as { name?: unknown }).name !== 'string') return null;
			parameters.push({ name: (p as { name: string }).name, default: (p as { default?: unknown }).default ?? null });
		}
		return { name: o['name'], goal: typeof o['goal'] === 'string' ? o['goal'] : '', steps, parameters, expect: o['expect'] };
	}

	async function load(): Promise<void> {
		const mine = ++request;
		failed = false;
		try {
			const res = await fetch(`${getApiBase()}/workflows/${encodeURIComponent(id)}/confirm-origin-preview`);
			if (res.status === 409) {
				// It can no longer be confirmed: say that, not that a confirmation failed.
				if (mine !== request) return;
				preview = null;
				changed = false;
				gone = true;
				return;
			}
			if (!res.ok) throw new Error();
			const answer = readPreview(await res.json());
			if (mine !== request) return;
			if (!answer) throw new Error();
			preview = answer;
		} catch {
			if (mine !== request) return;
			preview = null;
			changed = false;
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
	{#if gone || failed}
		<p class="text-warning" role="status" data-origin-gone={gone ? '' : undefined}>{gone ? t('workflows.confirm_origin.not_confirmable') : t('triggers.confirm_failed')}</p>
		<button onclick={onclose} class="rounded-[var(--radius-sm)] border border-border bg-bg px-3 py-1 text-xs text-text-muted hover:text-text" data-origin-cancel>{t('recipients.cancel')}</button>
	{:else if preview}
		<p class="max-h-24 overflow-y-auto whitespace-pre-wrap break-words rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-1.5" data-origin-instruction>{markedInstruction({ title: preview.name, description: preview.goal || undefined })}</p>
		<div data-origin-steps>
			<span class="font-medium">{t('workflows.confirm_origin.steps')}:</span>
			<ol class="mt-0.5 max-h-48 space-y-1 overflow-y-auto">
				{#each preview.steps as step (step.id)}
					<li class="rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-1.5" data-origin-step>
						{#if step.tool}
							<p class="font-mono break-all" data-origin-call>{visible(step.tool)}</p>
							{#if templateText(step.inputTemplate) !== ''}
								<pre class="mt-1 overflow-hidden whitespace-pre-wrap break-all rounded border border-border px-2 py-1 font-mono" data-origin-template>{templateText(step.inputTemplate)}</pre>
							{/if}
						{/if}
						<p class="whitespace-pre-wrap break-words" data-origin-task>{markHidden(step.task)}</p>
						{#if step.role}<p class="mt-1 font-mono break-all" data-origin-role>{t('workflow_library.stamp.role')}: {visible(step.role)}</p>{/if}
						{#if step.roleGrant?.allowTools}<p class="mt-1 font-mono break-all" data-origin-role-allows>{t('workflow_library.stamp.role_allows')}: {visible(step.roleGrant.allowTools.join(', '))}</p>{/if}
						{#if step.roleGrant?.denyTools}<p class="mt-1 font-mono break-all" data-origin-role-blocks>{t('workflow_library.stamp.role_blocks')}: {visible(step.roleGrant.denyTools.join(', '))}</p>{/if}
						{#if step.tools.length > 0}<p class="mt-1 font-mono break-all" data-origin-tools>{t('workflow_library.stamp.tools')}: {visible(step.tools.join(', '))}</p>{/if}
					</li>
				{/each}
			</ol>
		</div>
		{#if preview.parameters.length > 0}
			<p data-origin-params><span class="font-medium">{t('workflows.confirm_origin.parameters')}:</span> <span class="rounded-[var(--radius-sm)] border border-border bg-bg px-1 [box-decoration-break:clone]">{preview.parameters.map((p) => (p.default === null ? markHidden(p.name) : `${markHidden(p.name)} = ${templateText(p.default)}`)).join(' · ')}</span></p>
		{/if}
		<p class="text-text">{t('workflows.confirm_origin.body')}</p>
		<div class="flex flex-wrap gap-2">
			<button onclick={() => void confirm()} disabled={busy} class="rounded-[var(--radius-sm)] bg-accent/10 px-3 py-1 text-xs text-accent-text hover:bg-accent/15 disabled:opacity-40" data-origin-confirm-button>{t('recipients.confirm')}</button>
			<button onclick={onclose} class="rounded-[var(--radius-sm)] border border-border bg-bg px-3 py-1 text-xs text-text-muted hover:text-text" data-origin-cancel>{t('recipients.cancel')}</button>
		</div>
	{/if}
</div>

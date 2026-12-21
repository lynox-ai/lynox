<script module lang="ts">
	/** What the user folded or unfolded, by run: a card that comes back after leaving the chat keeps it. */
	const chosenByRun = new Map<string, boolean>();
</script>

<script lang="ts">
	import { untrack } from 'svelte';
	import type { PipelineInfo, PipelineStepInfo } from '../stores/chat.svelte.js';
	import { formatStepTime, workflowLabel, workflowProgress } from '../utils/workflow-progress.js';
	import { t, tf } from '../i18n.svelte.js';

	interface Props {
		/** One run of a workflow: a card shows one run, never two. */
		pipeline: PipelineInfo;
		/** A question waits for an answer: the card folds, so the question below it stays in view. */
		questionOpen?: boolean;
		/** The step of this run that question comes from. */
		waitingStepId?: string | undefined;
	}

	let { pipeline, questionOpen = false, waitingStepId }: Props = $props();

	const progress = $derived(workflowProgress(pipeline.steps));
	const label = $derived(workflowLabel(pipeline.name));
	// What the user folds or unfolds stays that way; until then the card decides.
	let chosen = $state<boolean | null>(untrack(() => chosenByRun.get(pipeline.pipelineId) ?? null));
	const open = $derived(chosen ?? (!questionOpen && progress.state !== 'done'));
	// Folded, the head says what the step's line would: which step waits, also when others run beside it.
	const waitsFolded = $derived(!open && waitingStepId !== undefined);
	const headState = $derived(
		progress.state === 'done' ? (progress.skipped > 0 ? tf('chat.workflow_done_skipped', { s: String(progress.skipped) }) : t('chat.workflow_done'))
		: progress.state === 'failed' ? tf(progress.skipped > 0 ? 'chat.workflow_partly_skipped' : 'chat.workflow_partly', { k: String(progress.done), m: String(progress.total), f: String(progress.failed), s: String(progress.skipped) })
		: waitsFolded ? tf('chat.workflow_step_of_waiting', { n: String(pipeline.steps.findIndex((s) => s.id === waitingStepId) + 1), m: String(progress.total) })
		: tf('chat.workflow_step_of', { n: String(progress.at), m: String(progress.total) }),
	);

	const ticking = $derived(pipeline.steps.some((s) => s.status === 'running'));
	let now = $state(Date.now());
	$effect(() => {
		if (!ticking) return;
		now = Date.now();
		const timer = setInterval(() => { now = Date.now(); }, 1000);
		return () => clearInterval(timer);
	});

	function stepTime(step: PipelineStepInfo): string {
		if (step.status === 'running') return step.startedAt === undefined ? '' : formatStepTime(now - step.startedAt);
		return step.durationMs === undefined ? '' : formatStepTime(step.durationMs);
	}

	const stepName = (id: string): string => id.replace(/[-_]/g, ' ').replace(/^\p{Ll}/u, (c) => c.toUpperCase());
</script>

<div class="pipeline-progress rounded-[var(--radius-md)] border border-border bg-bg-subtle overflow-hidden" data-workflow-card>
	<button
		type="button"
		class="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm md:text-xs text-text"
		aria-expanded={open}
		onclick={() => { chosen = !open; chosenByRun.set(pipeline.pipelineId, chosen); }}
	>
		<span
			aria-hidden="true"
			class="h-1.5 w-1.5 shrink-0 rounded-full {progress.state === 'done' ? 'bg-success' : progress.state === 'failed' ? 'bg-danger' : waitsFolded ? 'bg-accent' : 'bg-warning animate-pulse'}"
		></span>
		<span class="flex min-w-0 flex-1 flex-wrap gap-x-1">
			<span class="flex min-w-0 max-w-full gap-1">
				<span class="truncate">{label ? tf('chat.prompt_origin_workflow', { name: label }) : t('history.pipeline')}</span>
				<span class="shrink-0 text-text-muted">·</span>
			</span>
			<span class="tabular-nums {waitsFolded ? 'text-accent-text' : 'text-text-muted'}" data-workflow-state>{headState}</span>
		</span>
		<svg aria-hidden="true" class="h-3 w-3 shrink-0 text-text-subtle transition-transform {open ? 'rotate-180' : ''}" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M19 9l-7 7-7-7" /></svg>
	</button>

	{#if open}
		<ul class="border-t border-border px-3 py-1.5 space-y-1">
			{#each pipeline.steps as step (step.id)}
				{@const waits = step.id === waitingStepId}
				<li class="flex items-center gap-2 text-sm md:text-xs" title={step.summary} data-step-status={waits ? 'waiting' : step.status}>
					<span aria-hidden="true" class="flex w-3 shrink-0 justify-center">
						{#if waits}
							<span class="h-1.5 w-1.5 rounded-full bg-accent"></span>
						{:else if step.status === 'running'}
							<span class="h-1.5 w-1.5 rounded-full bg-warning animate-pulse"></span>
						{:else if step.status === 'completed'}
							<span class="font-bold text-success">✓</span>
						{:else if step.status === 'failed'}
							<span class="font-bold text-danger">✗</span>
						{:else if step.status === 'skipped'}
							<span class="text-text-subtle">—</span>
						{:else}
							<span class="h-1.5 w-1.5 rounded-full bg-text-subtle/30"></span>
						{/if}
					</span>
					<span class="min-w-0 truncate {step.status === 'pending' || step.status === 'skipped' ? 'text-text-subtle' : 'text-text-muted'}">{stepName(step.id)}</span>
					{#if waits}
						<span class="shrink-0 text-accent-text">{t('chat.workflow_step_waiting')}</span>
					{:else}
						<span class="sr-only">{t(`chat.workflow_step_${step.status}`)}</span>
					{/if}
					{#if stepTime(step)}
						<span class="ml-auto shrink-0 tabular-nums text-text-subtle">{stepTime(step)}</span>
					{/if}
				</li>
			{/each}
		</ul>
	{/if}
</div>

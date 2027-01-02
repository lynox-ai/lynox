<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/stores';
	import { tick, untrack } from 'svelte';
	import { getApiBase } from '../config.svelte.js';
	import { formatCostIn, formatCountIn, formatDurationIn } from '../format.js';
	import { t, getLocale } from '../i18n.svelte.js';
	import { ensureOk, loadFailedText } from '../load-failed.js';
	import { tierName } from '../utils/tier-words.js';
	import { newChat, sendMessage } from '../stores/chat.svelte.js';
	import Icon from '../primitives/Icon.svelte';
	import { parseStoredTime, timeAgo } from '../utils/time.js';
	import { runContainedBadgeKey, runContainedNoteKeys, runContainedState } from '../stores/run-contained-text.js';

	// "💬 Fixen" (§4.6): fixing a failed run is chat-with-context, not a bespoke
	// retry UI. Open a fresh chat seeded with a typed reference to this run; the
	// server resolves it into a context preamble (the step trace + error + the
	// source workflow id) so the agent can diagnose, edit the workflow, and re-run.
	function onFixInChat(runId: string, name: string): void {
		newChat();
		const framing = `${t('workflows.fix_in_chat_prompt')} „${name}".`;
		void sendMessage(framing, undefined, undefined, { context: { kind: 'run', id: runId } });
		void goto('/app');
	}

	// Amounts and counts in the page's language, the same form as the footer and the run history.
	function pageLang(): 'de' | 'en' {
		return getLocale() === 'de' ? 'de' : 'en';
	}
	function formatCost(usd: number | null | undefined): string {
		return formatCostIn(usd, pageLang());
	}
	function formatDuration(ms: number | null | undefined): string {
		return formatDurationIn(ms, pageLang());
	}
	/** A whole percent in the page's form (DE `12 %`, EN `12%`). */
	function sharePercent(pct: number): string {
		return new Intl.NumberFormat(pageLang() === 'de' ? 'de-DE' : 'en-US', { style: 'percent', maximumFractionDigits: 0 }).format(pct / 100);
	}

	interface PipelineRun {
		id: string;
		manifest_name: string;
		status: string;
		total_duration_ms: number;
		total_cost_usd: number;
		step_count: number;
		error: string | null;
		started_at: string;
		/** Started from a chat that only reads (`run-contained-text.ts`). */
		contained?: boolean;
		contained_unknown?: string;
	}

	interface PipelineRunDetail extends PipelineRun {
		manifest_json: string;
		total_tokens_in: number;
		total_tokens_out: number;
		parent_run_id: string | null;
		completed_at: string | null;
	}

	interface StepResult {
		id: number;
		pipeline_run_id: string;
		step_id: string;
		status: string;
		result: string;
		error: string | null;
		duration_ms: number;
		tokens_in: number;
		tokens_out: number;
		cost_usd: number;
	}

	let runs = $state<PipelineRun[]>([]);
	let loading = $state(true);
	let error = $state('');

	let selectedRun = $state<PipelineRunDetail | null>(null);
	let selectedSteps = $state<StepResult[]>([]);
	let detailLoading = $state(false);
	let expandedSteps = $state<Set<string>>(new Set());

	async function loadRuns() {
		loading = true;
		error = '';
		try {
			const res = await fetch(`${getApiBase()}/workflows?limit=50`);
			ensureOk(res);
			const data = (await res.json()) as { runs: PipelineRun[] };
			runs = data.runs;
		} catch (e) {
			error = loadFailedText(e);
		}
		loading = false;
	}

	async function selectRun(id: string) {
		if (selectedRun?.id === id) { selectedRun = null; selectedSteps = []; return; }
		detailLoading = true;
		expandedSteps = new Set();
		try {
			const [runRes, stepsRes] = await Promise.all([
				fetch(`${getApiBase()}/workflows/${encodeURIComponent(id)}`),
				fetch(`${getApiBase()}/workflows/${encodeURIComponent(id)}/steps`),
			]);
			if (!runRes.ok || !stepsRes.ok) throw new Error();
			selectedRun = (await runRes.json()) as PipelineRunDetail;
			const stepsData = (await stepsRes.json()) as { steps: StepResult[] };
			selectedSteps = stepsData.steps;
		} catch {
			error = t('workflow.load_detail_failed');
		}
		detailLoading = false;
	}

	function toggleStep(stepId: string) {
		const next = new Set(expandedSteps);
		if (next.has(stepId)) next.delete(stepId); else next.add(stepId);
		expandedSteps = next;
	}

	function wfTimeAgo(iso: string): string {
		return timeAgo(iso, t('workflow.just_now'));
	}

	function parseManifestSteps(json: string): Array<{ id: string; task: string; input_from?: string[]; model?: string }> {
		try {
			const manifest = JSON.parse(json) as { agents?: Array<{ id: string; task: string; input_from?: string[]; model?: string }>; steps?: Array<{ id: string; task: string; input_from?: string[]; model?: string }> };
			return manifest.agents ?? manifest.steps ?? [];
		} catch { return []; }
	}

	const statusColor: Record<string, string> = {
		completed: 'bg-success/15 text-success',
		failed: 'bg-danger/10 text-danger',
		running: 'bg-warning/15 text-warning',
		// A run killed mid-flight (boot-swept, 2a/B4) \u2014 terminal but incomplete.
		// Muted text on a faint amber wash reads as "didn't finish", clearly
		// apart from running's BRIGHT amber (active) and from the grey fallback.
		interrupted: 'bg-warning/10 text-text-muted',
		planned: 'bg-accent/10 text-accent-text',
		// A spending limit stopped the run after some of its steps: not a failure, so amber, not red.
		limit_stopped: 'bg-warning/10 text-warning',
	};
	// The statuses shown in words; any other is shown as the engine names it.
	// A run's or step's status in words; one the view does not know stays as the engine wrote it.
	const statusWord: Record<string, string> = {
		completed: 'workflow.status.completed',
		failed: 'workflow.status.failed',
		running: 'workflow.status.running',
		interrupted: 'workflow.status.interrupted',
		planned: 'workflow.status.planned',
		pending: 'workflow.status.pending',
		skipped: 'workflow.status.skipped',
		limit_stopped: 'tasks.run_limit_stopped',
	};
	const LIMIT_STOPPED = 'limit_stopped';
	// The steps of a run a limit stopped that finished, for the result's heading ("up to step n"),
	// counted as the engine counts them: each top-level step of the workflow once, however many rows
	// it wrote (a for_each step writes one per item), and none that only belongs to a nested run.
	function stepsDone(steps: StepResult[], manifestJson: string): number {
		const topLevel = new Set(parseManifestSteps(manifestJson).map((s) => s.id));
		const done = new Set(steps.filter((s) => s.status === 'completed' && (topLevel.size === 0 || topLevel.has(s.step_id))).map((s) => s.step_id));
		return done.size;
	}
	// The fixed sentences a step's record carries when a spending limit stopped the run before it,
	// said in the reader's language instead of the engine's English.
	const LIMIT_STOP_STEP_ERROR: Record<string, 'workflow.step_limit_run' | 'workflow.step_limit_daily' | 'workflow.step_limit_monthly'> = {
		'Stopped at the limit per run: the next step would have gone over it. The steps before it keep their results.': 'workflow.step_limit_run',
		'Stopped at the daily budget: it was used up before the next step. The steps before it keep their results.': 'workflow.step_limit_daily',
		'Stopped at the monthly budget: it was used up before the next step. The steps before it keep their results.': 'workflow.step_limit_monthly',
	};
	// A step a spending limit stopped before it began is recorded failed with one of those sentences.
	// It is shown as the run is, stopped at the limit: the warning mark and the word, not a failure.
	function stepState(step: StepResult): string {
		return step.status === 'failed' && step.error !== null && Object.hasOwn(LIMIT_STOP_STEP_ERROR, step.error) ? LIMIT_STOPPED : step.status;
	}

	const statusIcon: Record<string, string> = {
		completed: '\u2713',
		failed: '\u2717',
		running: '\u25CE',
		interrupted: '\u25CC', // dotted circle: a broken/incomplete run
		planned: '\u25CB',
		pending: '\u25CB',
		limit_stopped: '\u26A0',
	};

	$effect(() => { void loadRuns(); /* catches and sets its error */ });

	// A link to one run (`?run=<id>`, from a plan whose run failed, `failedRunLink`): that run opens
	// with its error, once the list is loaded. A run older than the list's last is put on top, so its
	// detail has a row to open in. The link is then taken out of the address, so coming back to this
	// tab does not open the run again; a click closes it as any other.
	let linkedRun: string | null = null;
	$effect(() => {
		const id = $page.url.searchParams.get('run');
		if (loading || id === null || id === '' || id === linkedRun) return;
		linkedRun = id;
		untrack(() => { void openLinkedRun(id); });
	});

	async function openLinkedRun(id: string) {
		if (selectedRun?.id !== id) await selectRun(id);
		const shown = selectedRun;
		if (shown === null || shown.id !== id) return;
		if (!runs.some((r) => r.id === id)) runs = [shown, ...runs];
		const url = new URL($page.url);
		url.searchParams.delete('run');
		void goto(`${url.pathname}${url.search}`, { replaceState: true, keepFocus: true, noScroll: true });
		await tick();
		[...document.querySelectorAll<HTMLElement>('[data-run-id]')].find((el) => el.dataset['runId'] === id)?.scrollIntoView({ block: 'start' });
	}
</script>

<div class="p-6 max-w-4xl mx-auto">
	<h1 class="text-xl font-light tracking-tight mb-4">{t('workflow.runs_title')}</h1>

	{#if error}
		<div class="rounded-[var(--radius-md)] bg-danger/10 border border-danger/20 px-4 py-3 text-sm text-danger mb-4">{error}</div>
	{/if}

	{#if loading}
		<p class="text-text-subtle text-sm">{t('common.loading')}</p>
	{:else if !error && runs.length === 0}
		<div class="text-center py-12 text-text-subtle">
			<Icon name="workflow" size="lg" class="mx-auto mb-3 opacity-40" />
			<p class="text-sm">{t('workflow.empty')}</p>
			<p class="text-xs mt-2">{t('workflow.empty_hint')}</p>
		</div>
	{:else}
		<div class="space-y-2">
			{#each runs as run}
				<div data-run-id={run.id} class="rounded-[var(--radius-md)] border border-border bg-bg-subtle transition-colors {selectedRun?.id === run.id ? 'border-accent/40' : ''}">
					<!-- Run header row -->
					<button
						class="w-full px-4 py-3 text-left flex items-center gap-3"
						onclick={() => selectRun(run.id)}
					>
						<!-- Status icon -->
						<span class="text-sm font-mono {statusColor[run.status] ?? 'text-text-muted'} w-5 text-center shrink-0">
							{statusIcon[run.status] ?? '\u25CB'}
						</span>

						<!-- Name + meta -->
						<div class="flex-1 min-w-0">
							<p class="text-sm font-medium truncate">{run.manifest_name}</p>
							<div class="flex flex-wrap gap-3 mt-1 text-xs text-text-subtle">
								<span data-run-steps>{run.step_count === 1 ? t('workflow.steps_n_one') : t('workflow.steps_n').replace('{n}', formatCountIn(run.step_count, pageLang()))}</span>
								<span data-run-duration>{formatDuration(run.total_duration_ms)}</span>
								<span data-run-cost>{formatCost(run.total_cost_usd)}</span>
								<span>{wfTimeAgo(run.started_at)}</span>
								{#if runContainedState(run)}
									{@const rc = runContainedState(run)!}
									<span class="rounded-full px-2 py-0.5 bg-warning/10 text-warning" data-run-contained>{t(runContainedBadgeKey(rc.unknown))}</span>
								{/if}
							</div>
						</div>

						<!-- Status badge -->
						<span class="text-xs rounded-full px-2.5 py-0.5 shrink-0 {statusColor[run.status] ?? 'bg-bg-muted text-text-muted'}" data-run-status={run.status}>
							{Object.hasOwn(statusWord, run.status) ? t(statusWord[run.status]!) : run.status}
						</span>

						<!-- Expand indicator -->
						<Icon name="chevron_down" size="sm" class="text-text-subtle transition-transform {selectedRun?.id === run.id ? 'rotate-180' : ''}" />
					</button>

					<!-- Expanded detail panel -->
					{#if selectedRun?.id === run.id}
						<div class="border-t border-border px-4 py-4 space-y-4">
							{#if detailLoading}
								<p class="text-text-subtle text-xs">{t('common.loading')}</p>
							{:else}
								<!-- Stats row -->
								<div class="grid grid-cols-2 sm:grid-cols-4 gap-3">
									<div class="rounded-[var(--radius-sm)] bg-bg px-3 py-2">
										<p class="text-[10px] uppercase tracking-widest text-text-subtle">{t('workflow.duration')}</p>
										<p class="text-sm font-mono">{formatDuration(selectedRun.total_duration_ms)}</p>
									</div>
									<div class="rounded-[var(--radius-sm)] bg-bg px-3 py-2">
										<p class="text-[10px] uppercase tracking-widest text-text-subtle">{t('workflow.cost')}</p>
										<p class="text-sm font-mono" data-run-cost-total>{formatCost(selectedRun.total_cost_usd)}</p>
									</div>
									<div class="rounded-[var(--radius-sm)] bg-bg px-3 py-2">
										<p class="text-[10px] uppercase tracking-widest text-text-subtle">{t('workflow.tokens_in')}</p>
										<p class="text-sm font-mono" data-run-tokens-in>{formatCountIn(selectedRun.total_tokens_in, pageLang())}</p>
									</div>
									<div class="rounded-[var(--radius-sm)] bg-bg px-3 py-2">
										<p class="text-[10px] uppercase tracking-widest text-text-subtle">{t('workflow.tokens_out')}</p>
										<p class="text-sm font-mono" data-run-tokens-out>{formatCountIn(selectedRun.total_tokens_out, pageLang())}</p>
									</div>
								</div>

								<!-- Error message -->
								<!-- A run a limit stopped: its card on the Triggers page says why, in the reader's
								     language; here its steps say what was done, under their own heading. -->
								{#if selectedRun.error && selectedRun.status !== LIMIT_STOPPED}
									<div class="rounded-[var(--radius-md)] bg-danger/10 border border-danger/20 px-3 py-2 text-xs text-danger font-mono break-all">
										{selectedRun.error}
									</div>
								{/if}

								<!-- "💬 Fixen": discuss + fix a failed OR interrupted run in chat
								     (§4.6). An interrupted run carries its as-completed step rows,
								     so chat can see WHICH steps ran and what they cost — their
								     outputs are deliberately not persisted for a run that never
								     finalized, so it can diagnose the shape of the failure, not
								     replay the results. -->
								{#if run.status === 'failed' || run.status === 'interrupted'}
									<button
										onclick={() => onFixInChat(run.id, run.manifest_name)}
										class="flex items-center gap-1 rounded-[var(--radius-sm)] border border-accent/30 bg-accent/10 px-2.5 py-1 text-xs text-accent-text hover:bg-accent/20 transition-colors"
									>
										<Icon name="chat" size="xs" />
										{t('workflows.fix_in_chat')}
									</button>
								{/if}

								<!-- Started from a chat that only reads: its outputs carry what that chat read. -->
								{#if runContainedState(selectedRun)}
									{@const rc = runContainedState(selectedRun)!}
									<p class="text-xs text-text-muted border-l-2 border-warning/50 pl-3 py-1" role="note" data-run-contained-note>{runContainedNoteKeys(rc.unknown).map((k) => t(k)).join(' ')}</p>
								{/if}

								<!-- DAG visualization -->
								{#if selectedSteps.length > 0}
									{@const manifestSteps = parseManifestSteps(selectedRun.manifest_json)}
									{@const doneSteps = selectedRun.status === LIMIT_STOPPED ? stepsDone(selectedSteps, selectedRun.manifest_json) : 0}
									<div>
										<!-- Nothing of a run stopped before its first step ran: no "result up to step 0". -->
										<h3 class="text-xs font-medium uppercase tracking-widest text-text-subtle mb-2" data-step-results-heading>{doneSteps > 0 ? t('workflow.result_up_to').replace('{n}', String(doneSteps)) : t('workflow.step_results')}</h3>
										<div class="space-y-1">
											{#each selectedSteps as step}
												{@const mStep = manifestSteps.find(s => s.id === step.step_id)}
												{@const shown = stepState(step)}
												<div class="rounded-[var(--radius-sm)] border border-border bg-bg">
													<button
														class="w-full px-3 py-2 text-left flex items-center gap-2 text-sm"
														onclick={() => toggleStep(step.step_id)}
													>
														<span class="font-mono text-xs w-5 text-center shrink-0 {statusColor[shown] ?? 'text-text-muted'}" data-step-icon={shown}>
															{statusIcon[shown] ?? '\u25CB'}
														</span>
														<span class="flex-1 min-w-0 truncate font-medium text-xs">{step.step_id}</span>
														{#if mStep?.input_from && mStep.input_from.length > 0}
															<span class="text-[10px] text-text-subtle shrink-0">
																← {mStep.input_from.join(', ')}
															</span>
														{/if}
														{#if mStep?.model}
															<span class="text-[10px] {tierName(mStep.model) !== null ? '' : 'font-mono'} text-text-subtle shrink-0">{tierName(mStep.model) ?? mStep.model}</span>
														{/if}
														<span class="text-[10px] text-text-subtle shrink-0">{formatDuration(step.duration_ms)}</span>
														<span class="text-[10px] text-text-subtle shrink-0">{formatCost(step.cost_usd)}</span>
													</button>

													{#if expandedSteps.has(step.step_id)}
														{@const durationPct = selectedRun.total_duration_ms > 0 ? Math.round((step.duration_ms / selectedRun.total_duration_ms) * 100) : 0}
														{@const totalTokens = step.tokens_in + step.tokens_out}
														<div class="border-t border-border px-3 py-3 space-y-3">
															<!-- Meta row: model + dependencies -->
															<div class="flex flex-wrap items-center gap-2">
																{#if mStep?.model}
																	<span class="text-[10px] {tierName(mStep.model) !== null ? '' : 'font-mono'} rounded-full px-2 py-0.5 bg-accent/10 text-accent-text">{tierName(mStep.model) ?? mStep.model}</span>
																{/if}
																{#if mStep?.input_from && mStep.input_from.length > 0}
																	<span class="text-[10px] text-text-subtle">
																		{t('workflow.depends_on')}: <span class="font-mono text-text-muted">{mStep.input_from.join(', ')}</span>
																	</span>
																{/if}
																<span class="text-[10px] rounded-full px-2 py-0.5 {statusColor[shown] ?? 'bg-bg-muted text-text-muted'}" data-step-status={shown}>{Object.hasOwn(statusWord, shown) ? t(statusWord[shown]!) : shown}</span>
															</div>

															<!-- Task -->
															{#if mStep?.task}
																<div>
																	<p class="text-[10px] uppercase tracking-widest text-text-subtle mb-0.5">{t('workflow.task')}</p>
																	<p class="text-xs text-text">{mStep.task}</p>
																</div>
															{/if}

															<!-- Timing bar -->
															<div>
																<div class="flex items-center justify-between mb-1">
																	<p class="text-[10px] uppercase tracking-widest text-text-subtle">{t('workflow.duration')}</p>
																	<span class="text-[10px] font-mono text-text-muted" data-step-duration>{formatDuration(step.duration_ms)} ({sharePercent(durationPct)})</span>
																</div>
																<div class="w-full h-1.5 rounded-full bg-border overflow-hidden">
																	<div class="h-full rounded-full transition-all duration-300
																		{shown === 'failed' ? 'bg-danger/60' : 'bg-accent/60'}"
																		style="width: {Math.max(durationPct, 2)}%"></div>
																</div>
															</div>

															<!-- Token + Cost breakdown -->
															<div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
																<div class="rounded-[var(--radius-sm)] bg-bg-muted px-2.5 py-1.5">
																	<p class="text-[10px] uppercase tracking-widest text-text-subtle">{t('workflow.tokens_in')}</p>
																	<p class="text-xs font-mono text-text-muted">{formatCountIn(step.tokens_in, pageLang())}</p>
																</div>
																<div class="rounded-[var(--radius-sm)] bg-bg-muted px-2.5 py-1.5">
																	<p class="text-[10px] uppercase tracking-widest text-text-subtle">{t('workflow.tokens_out')}</p>
																	<p class="text-xs font-mono text-text-muted">{formatCountIn(step.tokens_out, pageLang())}</p>
																</div>
																<div class="rounded-[var(--radius-sm)] bg-bg-muted px-2.5 py-1.5">
																	<p class="text-[10px] uppercase tracking-widest text-text-subtle">{t('workflow.total_tokens')}</p>
																	<p class="text-xs font-mono text-text-muted">{formatCountIn(totalTokens, pageLang())}</p>
																</div>
																<div class="rounded-[var(--radius-sm)] bg-bg-muted px-2.5 py-1.5">
																	<p class="text-[10px] uppercase tracking-widest text-text-subtle">{t('workflow.cost')}</p>
																	<p class="text-xs font-mono text-text-muted">{formatCost(step.cost_usd)}</p>
																</div>
															</div>

															<!-- Result -->
															{#if step.result}
																<div>
																	<p class="text-[10px] uppercase tracking-widest text-text-subtle mb-0.5">{t('workflow.result')}</p>
																	<pre class="text-xs text-text-muted font-mono bg-bg-muted rounded-[var(--radius-sm)] p-2 overflow-x-auto max-h-40 whitespace-pre-wrap">{step.result}</pre>
																</div>
															{/if}

															<!-- Error -->
															{#if step.error}
																<div>
																	<!-- The limit's sentence is not an error: it has no error label. -->
																	{#if shown === LIMIT_STOPPED}
																		<p class="text-xs text-warning bg-warning/5 rounded-[var(--radius-sm)] p-2" data-step-limit-error>{t(LIMIT_STOP_STEP_ERROR[step.error]!)}</p>
																	{:else}
																		<p class="text-[10px] uppercase tracking-widest text-text-subtle mb-0.5" data-step-error-label>{t('workflow.error')}</p>
																		<pre class="text-xs text-danger font-mono bg-danger/5 rounded-[var(--radius-sm)] p-2 overflow-x-auto whitespace-pre-wrap">{step.error}</pre>
																	{/if}
																</div>
															{/if}
														</div>
													{/if}
												</div>
											{/each}
										</div>
									</div>
								{/if}

								<!-- Timestamp. Wraps with a gap: on a narrow screen the two otherwise run together. -->
								<div class="flex flex-wrap justify-between gap-x-3 text-[10px] text-text-subtle" data-run-times>
									<span>{t('workflow.started')}: {parseStoredTime(selectedRun.started_at).toLocaleString(getLocale() === 'de' ? 'de-CH' : 'en-US', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
									{#if selectedRun.completed_at}
										<span>{t('workflow.completed')}: {parseStoredTime(selectedRun.completed_at).toLocaleString(getLocale() === 'de' ? 'de-CH' : 'en-US', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
									{/if}
								</div>
							{/if}
						</div>
					{/if}
				</div>
			{/each}
		</div>
	{/if}
</div>

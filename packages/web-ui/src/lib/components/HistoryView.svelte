<script lang="ts">
	import { getApiBase } from '../config.svelte.js';
	import { linkPolicyOfHistoryRun, NO_KNOWN_TARGETS } from '../stores/link-policy.js';
	import { formatCostIn, formatCountIn, formatSecondsIn } from '../format.js';
	import MarkdownRenderer from './MarkdownRenderer.svelte';
	import { t, tf, getLocale } from '../i18n.svelte.js';
	import { ensureOk, loadFailedText } from '../load-failed.js';
	import { bulkTime } from './bulk-runs.js';
	import { unarchiveThread } from '../stores/threads.svelte.js';
	import { runLabel } from '../utils/scheduled-task-turn.js';
	import { tick, untrack } from 'svelte';
	import { page } from '$app/stores';
	import { goto } from '$app/navigation';

	interface RunRecord {
		id: string;
		session_id: string;
		task_text: string;
		response_text: string;
		status: string;
		cost_usd: number;
		duration_ms: number;
		model_id: string;
		tokens_in: number;
		tokens_out: number;
		tokens_cache_read: number;
		tokens_cache_write: number;
		user_wait_ms: number;
		created_at: string;
		run_type?: string;
		spawn_depth?: number;
		batch_parent_id?: string;
		spawn_parent_id?: string;
		/** For a sub-agent of a workflow step: the workflow run it ran in, as the server names it. */
		workflow_run?: { id: string; name: string };
	}

	interface ThreadInfo {
		id: string;
		title: string;
		is_archived: number;
		updated_at: string;
	}

	interface ToolCall {
		tool_name: string;
		input_json: string;
		output_json: string;
		duration_ms: number;
	}

	interface CostDay {
		day: string;
		cost_usd: number;
		run_count: number;
	}

	let { onrerun }: { onrerun?: (task: string) => void } = $props();

	let runs = $state<RunRecord[]>([]);
	let loading = $state(true);
	let loadingMore = $state(false);
	let expandedRun = $state<string | null>(null);
	let toolCalls = $state<ToolCall[]>([]);
	let toolCallsLoading = $state(false);
	let toolCallsError = $state(false);
	let expandedInputs = $state<Set<number>>(new Set());
	let writtenFiles = $derived(
		toolCalls
			.filter((tc) => tc.tool_name === 'write_file')
			.map((tc) => {
				try {
					const p = JSON.parse(tc.input_json) as Record<string, unknown>;
					return String(p['path'] ?? p['file_path'] ?? '');
				} catch {
					return '';
				}
			})
			.filter(Boolean)
	);
	interface ModelBreakdownEntry {
		model_id: string;
		cost_usd: number;
		run_count: number;
		tokens_in: number;
		tokens_out: number;
		tokens_cache_read: number;
		tokens_cache_write: number;
	}
	let stats = $state<{
		total_runs?: number;
		user_turn_runs?: number;
		total_cost_usd?: number;
		avg_duration_ms?: number;
		cost_by_model?: ModelBreakdownEntry[];
	} | null>(null);
	let hasMore = $state(true);
	let error = $state('');
	const PAGE_SIZE = 50;
	/** How many runs the pages brought so far: the next page's offset. A linked run read on its own is not counted. */
	let pagedCount = 0;

	// Search & filters
	let searchQuery = $state('');
	let searchDebounce: ReturnType<typeof setTimeout> | undefined;
	let filterStatus = $state('');
	let filterModel = $state('');
	let filterDateFrom = $state('');
	let filterDateTo = $state('');

	// Threads (for grouping)
	let threads = $state<ThreadInfo[]>([]);
	let expandedThreads = $state<Set<string>>(new Set());

	// Cost chart
	let costData = $state<CostDay[]>([]);
	let showCostChart = $state(false);

	// Model breakdown panel
	let showModelBreakdown = $state(false);

	/** Map a raw model_id to a display label and provider tag. */
	function prettyModel(id: string): { label: string; provider: string; tone: 'anthropic' | 'mistral' | 'openai' | 'other' } {
		const lower = id.toLowerCase();
		if (lower.startsWith('claude-opus'))   return { label: id.replace(/claude-opus-(\d)-(\d).*/, 'Claude Opus $1.$2'), provider: 'Anthropic', tone: 'anthropic' };
		if (lower.startsWith('claude-sonnet')) return { label: id.replace(/claude-sonnet-(\d)-(\d).*/, 'Claude Sonnet $1.$2'), provider: 'Anthropic', tone: 'anthropic' };
		if (lower.startsWith('claude-haiku'))  return { label: id.replace(/claude-haiku-(\d)-(\d).*/, 'Claude Haiku $1.$2'), provider: 'Anthropic', tone: 'anthropic' };
		if (lower.startsWith('claude-'))       return { label: id, provider: 'Anthropic', tone: 'anthropic' };
		if (lower.startsWith('mistral'))       return { label: id.replace(/^mistral-/, 'Mistral ').replace(/-latest$/, ''), provider: 'Mistral', tone: 'mistral' };
		if (lower.includes('gpt-'))            return { label: id, provider: 'OpenAI-compatible', tone: 'openai' };
		return { label: id || 'unknown', provider: '—', tone: 'other' };
	}

	function toneClasses(tone: 'anthropic' | 'mistral' | 'openai' | 'other'): string {
		switch (tone) {
			case 'anthropic': return 'bg-accent/15 text-accent-text border-accent/30';
			case 'mistral':   return 'bg-warning/15 text-warning border-warning/30';
			case 'openai':    return 'bg-success/15 text-success border-success/30';
			default:          return 'bg-text-subtle/15 text-text-subtle border-border';
		}
	}

	// Available models for filter (derived from stats)
	let availableModels = $derived(stats?.cost_by_model?.map((m) => m.model_id) ?? []);

	// Group runs by thread
	interface ThreadGroup {
		threadId: string;
		title: string;
		isArchived: boolean;
		isWorkflow: boolean;
		runs: RunRecord[];
		totalCost: number;
		lastActivity: string;
	}

	/**
	 * The group a run is listed in: its chat; for a sub-agent of a workflow step that ran for no chat,
	 * its workflow run (the step itself is not listed, so it would stand ungrouped); anything else,
	 * the ungrouped runs.
	 */
	function groupKeyOf(run: RunRecord): string {
		if (run.session_id) return run.session_id;
		return run.workflow_run ? `workflow:${run.workflow_run.id}` : '_orphan';
	}

	const groupedRuns = $derived.by(() => {
		if (searchQuery.trim()) return null; // flat list during search
		const threadMap = new Map<string, ThreadInfo>();
		for (const th of threads) threadMap.set(th.id, th);

		const groups = new Map<string, RunRecord[]>();
		for (const run of runs) {
			const key = groupKeyOf(run);
			const arr = groups.get(key);
			if (arr) arr.push(run);
			else groups.set(key, [run]);
		}

		const result: ThreadGroup[] = [];
		for (const [threadId, threadRuns] of groups) {
			const th = threadMap.get(threadId);
			const workflowRun = threadId.startsWith('workflow:') ? threadRuns[0]?.workflow_run : undefined;
			result.push({
				threadId,
				isWorkflow: workflowRun !== undefined,
				title: workflowRun?.name || th?.title || (threadId === '_orphan' ? t('history.ungrouped') : (threadRuns[0]?.task_text !== undefined ? runLabel(threadRuns[0].task_text) : undefined) || threadId.slice(0, 8)),
				isArchived: (th?.is_archived ?? 0) === 1,
				runs: threadRuns,
				totalCost: threadRuns.reduce((s, r) => s + r.cost_usd, 0),
				lastActivity: threadRuns[0]?.created_at ?? '',
			});
		}
		return result;
	});

	function buildQueryParams(offset = 0): string {
		const params = new URLSearchParams();
		params.set('limit', String(PAGE_SIZE));
		params.set('offset', String(offset));
		if (searchQuery.trim()) params.set('q', searchQuery.trim());
		if (!searchQuery.trim()) {
			if (filterStatus) params.set('status', filterStatus);
			if (filterModel) params.set('model', filterModel);
			if (filterDateFrom) params.set('dateFrom', filterDateFrom);
			if (filterDateTo) params.set('dateTo', filterDateTo);
		}
		return params.toString();
	}

	async function loadRuns() {
		loading = true;
		error = '';
		try {
			const [runsRes, statsRes, threadsRes] = await Promise.all([
				fetch(`${getApiBase()}/history/runs?${buildQueryParams()}`),
				fetch(`${getApiBase()}/history/stats`),
				fetch(`${getApiBase()}/threads?limit=50&includeArchived=true`),
			]);
			ensureOk(runsRes);
			const runsData = (await runsRes.json()) as { runs: RunRecord[] };
			runs = runsData.runs;
			pagedCount = runsData.runs.length;
			hasMore = runsData.runs.length >= PAGE_SIZE;
			stats = (await statsRes.json()) as typeof stats;
			if (threadsRes.ok) {
				const td = (await threadsRes.json()) as { threads: ThreadInfo[] };
				threads = td.threads;
			}
		} catch (e) {
			error = loadFailedText(e);
		}
		loading = false;
	}

	async function loadMore() {
		if (!hasMore || loadingMore) return;
		loadingMore = true;
		try {
			const res = await fetch(`${getApiBase()}/history/runs?${buildQueryParams(pagedCount)}`);
			ensureOk(res);
			const data = (await res.json()) as { runs: RunRecord[] };
			pagedCount += data.runs.length;
			// A run already listed (the linked one, read on its own) is not listed twice.
			const listed = new Set(runs.map((r) => r.id));
			runs = [...runs, ...data.runs.filter((r) => !listed.has(r.id))];
			hasMore = data.runs.length >= PAGE_SIZE;
		} catch (e) {
			error = loadFailedText(e);
		}
		loadingMore = false;
	}

	async function toggleRun(id: string) {
		if (expandedRun === id) {
			expandedRun = null;
			toolCalls = [];
			toolCallsError = false;
			expandedInputs = new Set();
			return;
		}
		expandedRun = id;
		toolCallsLoading = true;
		toolCallsError = false;
		expandedInputs = new Set();
		try {
			const res = await fetch(`${getApiBase()}/history/runs/${encodeURIComponent(id)}/tool-calls`);
			ensureOk(res);
			const data = (await res.json()) as { toolCalls: ToolCall[] };
			toolCalls = data.toolCalls;
		} catch {
			toolCalls = [];
			toolCallsError = true;
		}
		toolCallsLoading = false;
	}

	async function loadCostChart() {
		showCostChart = !showCostChart;
		if (!showCostChart || costData.length > 0) return;
		try {
			const res = await fetch(`${getApiBase()}/history/cost/daily?days=30&tzOffsetMin=${new Date().getTimezoneOffset()}`);
			if (res.ok) costData = ((await res.json()) as CostDay[]);
		} catch {
			/* silently fail */
		}
	}

	type ParentTarget = { kind: 'run'; id: string } | { kind: 'group'; key: string };

	/**
	 * Where a run's parent button leads: the parent run when the list holds it; for a sub-agent of a
	 * workflow step (the step is not listed), the group of its workflow run when the list shows one.
	 * `null` when neither is there, and the button is not shown: it never points at nothing.
	 */
	function parentTargetOf(run: RunRecord): ParentTarget | null {
		const parentId = run.spawn_parent_id ?? run.batch_parent_id;
		if (!parentId) return null;
		if (runs.some((r) => r.id === parentId)) return { kind: 'run', id: parentId };
		if (run.workflow_run && groupedRuns) {
			const key = `workflow:${run.workflow_run.id}`;
			if (groupedRuns.some((g) => g.threadId === key)) return { kind: 'group', key };
		}
		return null;
	}

	async function scrollToParent(target: ParentTarget) {
		expandedRun = null;
		toolCalls = [];
		// The target's group is opened first: a run in a closed group is not on the page.
		const key = target.kind === 'group' ? target.key : (() => { const r = runs.find((x) => x.id === target.id); return r && groupedRuns ? groupKeyOf(r) : undefined; })();
		if (key !== undefined && !expandedThreads.has(key)) expandedThreads = new Set([...expandedThreads, key]);
		await tick();
		const el = document.getElementById(target.kind === 'group' ? `group-${target.key}` : `run-${target.id}`);
		if (el) {
			el.scrollIntoView({ behavior: 'smooth', block: 'center' });
			// An outline inside the entry: a ring outside it is covered by the next entry in its group.
			el.classList.add('outline', 'outline-2', '-outline-offset-2', 'outline-accent');
			setTimeout(() => el.classList.remove('outline', 'outline-2', '-outline-offset-2', 'outline-accent'), 2000);
		}
	}

	function handleSearch() {
		clearTimeout(searchDebounce);
		searchDebounce = setTimeout(() => loadRuns(), 300);
	}

	function handleFilterChange() {
		void loadRuns(); /* catches and sets its error */
	}

	function exportCSV() {
		const headers = ['Date', 'Task', 'Status', 'Model', 'Cost (USD)', 'Duration (s)', 'AI Time (s)', 'User Wait (s)', 'Tokens In', 'Tokens Out', 'Cache Read', 'Cache Write'];
		const csvRows = [headers.join(',')];
		for (const run of runs) {
			const userWait = run.user_wait_ms ?? 0;
			csvRows.push(
				[
					run.created_at,
					'"' + run.task_text.replace(/"/g, '""') + '"',
					run.status,
					run.model_id,
					run.cost_usd.toFixed(6),
					(run.duration_ms / 1000).toFixed(1),
					((run.duration_ms - userWait) / 1000).toFixed(1),
					(userWait / 1000).toFixed(1),
					run.tokens_in,
					run.tokens_out,
					run.tokens_cache_read ?? 0,
					run.tokens_cache_write ?? 0
				].join(',')
			);
		}
		const blob = new Blob([csvRows.join('\n')], { type: 'text/csv' });
		const url = URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = url;
		a.download = `lynox-runs-${new Date().toISOString().slice(0, 10)}.csv`;
		a.click();
		URL.revokeObjectURL(url);
	}

	function highlightMatch(text: string, query: string): string {
		if (!query.trim()) return escapeHtml(text);
		const safeText = escapeHtml(text);
		const safeQuery = escapeHtml(query);
		const escaped = safeQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		return safeText.replace(new RegExp(`(${escaped})`, 'gi'), '<mark class="bg-accent/30 text-inherit rounded-sm px-0.5">$1</mark>');
	}

	function escapeHtml(str: string): string {
		return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
	}

	// The engine stamps a run with SQLite's `datetime('now')`: UTC, without a zone. Read as
	// local time it stood an hour early in Zurich; bulkTime reads it as UTC.
	function formatDateTime(value: string): string {
		const locale = getLocale() === 'de' ? 'de-CH' : 'en-US';
		const d = bulkTime(value);
		if (d === null) return value;
		return d.toLocaleString(locale, {
			day: 'numeric',
			month: 'numeric',
			year: 'numeric',
			hour: '2-digit',
			minute: '2-digit'
		});
	}

	// Words, counts, amounts and seconds in the page's language: one form for every amount on the
	// page, the footer's (DE `0,06 $`), and counts grouped as the language groups them.
	function lang(): 'de' | 'en' {
		return getLocale() === 'de' ? 'de' : 'en';
	}
	function formatCost(usd: number | null | undefined): string {
		return formatCostIn(usd, lang());
	}
	function count(n: number): string {
		return formatCountIn(n, lang());
	}
	function seconds(ms: number): string {
		return formatSecondsIn(ms, lang());
	}
	function runsCount(n: number): string {
		return n === 1 ? t('history.runs_n_one') : tf('history.runs_n', { n: count(n) });
	}
	/** A model's share of the cost, one place, in the page's language (DE `12,3 %`, EN `12.3%`). */
	function sharePercent(pct: number): string {
		return new Intl.NumberFormat(lang() === 'de' ? 'de-DE' : 'en-US', { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(pct / 100);
	}
	const STATUS_WORD: Record<string, string> = {
		completed: 'history.status.completed',
		failed: 'history.status.failed',
		running: 'history.status.running',
		aborted: 'history.status.aborted',
	};
	/** A run's status in words; one the view does not know stays as the engine wrote it. */
	function statusWord(status: string): string {
		return Object.hasOwn(STATUS_WORD, status) ? t(STATUS_WORD[status]!) : status;
	}

	/** A day of the cost chart (`YYYY-MM-DD`, the reader's own day) in the page's date form (DE `2.1.2027`). */
	function formatDay(day: string): string {
		const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
		if (!m) return day;
		return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).toLocaleDateString(lang() === 'de' ? 'de-CH' : 'en-US', { day: 'numeric', month: 'numeric', year: 'numeric' });
	}

	function cachePercent(run: RunRecord): number {
		const cacheRead = run.tokens_cache_read ?? 0;
		const totalIn = run.tokens_in + cacheRead + (run.tokens_cache_write ?? 0);
		return totalIn > 0 ? Math.round((cacheRead / totalIn) * 100) : 0;
	}

	function costBarMax(data: CostDay[]): number {
		return Math.max(...data.map((d) => d.cost_usd), 0.01);
	}

	$effect(() => {
		void loadRuns(); /* catches and sets its error */
	});

	// A link to one run (`?run=<id>`, from a plan whose agent's or watch's run failed,
	// `failedRunLink`): that run opens in its group once the list is loaded. A run the list does not
	// hold is read by its exact id through the run's own route, with the reader's check there, and put
	// on top; a run that route does not give stays closed. The link is then taken out of the address,
	// so coming back to this tab does not open the run again; a click closes it as any other.
	let linkedRun: string | null = null;
	$effect(() => {
		const id = $page.url.searchParams.get('run');
		if (loading || id === null || id === '' || id === linkedRun) return;
		linkedRun = id;
		untrack(() => { void openLinkedRun(id); });
	});

	async function openLinkedRun(id: string) {
		let run = runs.find((r) => r.id === id);
		if (run === undefined) {
			try {
				const res = await fetch(`${getApiBase()}/history/runs/${encodeURIComponent(id)}`);
				ensureOk(res);
				const read = (await res.json()) as RunRecord;
				if (read.id === id) run = read;
			} catch {
				run = undefined;
			}
			if (run === undefined) return;
			// A page may have brought it while it was read on its own.
			if (!runs.some((r) => r.id === id)) runs = [run, ...runs];
		}
		const key = groupedRuns ? groupKeyOf(run) : undefined;
		if (key !== undefined && !expandedThreads.has(key)) expandedThreads = new Set([...expandedThreads, key]);
		if (expandedRun !== id) await toggleRun(id);
		const url = new URL($page.url);
		url.searchParams.delete('run');
		void goto(`${url.pathname}${url.search}`, { replaceState: true, keepFocus: true, noScroll: true });
		await tick();
		document.getElementById(`run-${id}`)?.scrollIntoView({ block: 'start' });
	}
</script>

<div class="p-6 max-w-4xl mx-auto">
	<!-- Header -->
	<!-- Wraps on a narrow screen: the figures, then the buttons, each stay inside it. -->
	<div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 mb-4" data-history-head>
		<h1 class="text-xl font-light tracking-tight">{t('history.title')}</h1>
		<div class="flex flex-wrap items-center gap-x-4 gap-y-2 min-w-0">
			{#if stats}
				<div class="flex flex-wrap gap-x-2 gap-y-1 text-xs text-text-muted" data-history-figures>
					<span title={(stats.total_runs ?? 0) === 1 ? t('history.runs_all_title_one') : tf('history.runs_all_title', { n: count(stats.total_runs ?? 0) })}>{runsCount(stats.user_turn_runs ?? stats.total_runs ?? 0)}</span>
					<span aria-hidden="true">·</span>
					<span>{tf('history.total_amount', { amount: formatCost(stats.total_cost_usd ?? 0) })}</span>
					<span aria-hidden="true">·</span>
					<span>{tf('history.avg_seconds', { s: seconds(stats.avg_duration_ms ?? 0) })}</span>
				</div>
			{/if}
			<div class="flex flex-wrap gap-2">
				<button
					onclick={loadCostChart}
					class="rounded-[var(--radius-md)] border border-border px-2.5 py-1 text-xs hover:text-text hover:border-border-hover transition-all {showCostChart ? 'bg-accent/10 text-accent-text' : 'text-text-muted'}"
				>
					{t('history.cost_chart')}
				</button>
				<button
					onclick={() => (showModelBreakdown = !showModelBreakdown)}
					class="rounded-[var(--radius-md)] border border-border px-2.5 py-1 text-xs hover:text-text hover:border-border-hover transition-all {showModelBreakdown ? 'bg-accent/10 text-accent-text' : 'text-text-muted'}"
				>
					{t('history.model_breakdown')}
				</button>
				<button
					data-export-csv
					onclick={exportCSV}
					class="rounded-[var(--radius-md)] border border-border px-2.5 py-1 text-xs text-text-muted hover:text-text hover:border-border-hover transition-all"
				>
					{t('history.export_csv')}
				</button>
			</div>
		</div>
	</div>

	<!-- Cost Chart -->
	{#if showCostChart}
		<div class="rounded-[var(--radius-md)] border border-border bg-bg-subtle p-4 mb-4">
			{#if costData.length === 0}
				<p class="text-xs text-text-subtle">{t('history.no_cost_data')}</p>
			{:else}
				<div class="flex items-end gap-1 h-24">
					{#each costData.slice().reverse() as day (day.day)}
						{@const pct = (day.cost_usd / costBarMax(costData)) * 100}
						<div class="group flex-1 flex flex-col items-center justify-end h-full relative">
							<div
								class="w-full rounded-t-sm bg-accent/60 hover:bg-accent transition-colors min-h-[2px]"
								style="height: {Math.max(pct, 1)}%"
							></div>
							<div class="absolute bottom-full mb-1 hidden group-hover:block z-10 rounded bg-bg border border-border px-2 py-1 text-xs text-text whitespace-nowrap shadow-lg">
								<span data-day-date>{formatDay(day.day)}</span><br />{formatCost(day.cost_usd)} &middot; <span data-day-runs>{runsCount(day.run_count)}</span>
							</div>
						</div>
					{/each}
				</div>
				<div class="flex justify-between mt-1 text-xs md:text-[10px] text-text-subtle">
					<span data-chart-from>{formatDay(costData[costData.length - 1]?.day ?? '')}</span>
					<span data-chart-to>{formatDay(costData[0]?.day ?? '')}</span>
				</div>
			{/if}
		</div>
	{/if}

	<!-- Model Breakdown -->
	{#if showModelBreakdown}
		{@const breakdown = stats?.cost_by_model ?? []}
		{@const totalCost = breakdown.reduce((s, m) => s + m.cost_usd, 0)}
		<div class="rounded-[var(--radius-md)] border border-border bg-bg-subtle p-4 mb-4">
			{#if breakdown.length === 0}
				<p class="text-xs text-text-subtle">{t('history.no_model_data')}</p>
			{:else}
				<div class="space-y-2">
					{#each breakdown as m (m.model_id)}
						{@const pretty = prettyModel(m.model_id)}
						{@const share = totalCost > 0 ? (m.cost_usd / totalCost) * 100 : 0}
						<div class="group">
							<div class="flex items-center justify-between gap-2 text-sm">
								<div class="flex items-center gap-2 min-w-0">
									<span class="inline-block text-[10px] px-1.5 py-0.5 rounded border {toneClasses(pretty.tone)} shrink-0">{pretty.provider}</span>
									<span class="text-text truncate" title={m.model_id}>{pretty.label}</span>
								</div>
								<div class="flex items-center gap-3 text-xs text-text-muted shrink-0 font-mono">
									<span data-model-runs>{runsCount(m.run_count)}</span>
									<span class="text-text">{formatCost(m.cost_usd)}</span>
									<span class="w-12 text-right" data-model-share>{sharePercent(share)}</span>
								</div>
							</div>
							<div class="mt-1 h-1 rounded-full bg-border overflow-hidden">
								<div class="h-full bg-accent/60 rounded-full transition-all duration-500" style="width: {share}%"></div>
							</div>
							<div class="mt-1 flex gap-3 text-[10px] text-text-subtle font-mono">
								<span title={t('history.tokens_in')}>↓ {count(m.tokens_in)}</span>
								<span title={t('history.tokens_out')}>↑ {count(m.tokens_out)}</span>
								{#if m.tokens_cache_read > 0}
									<span title={t('history.tokens_cache_read')}>⚡ {count(m.tokens_cache_read)}</span>
								{/if}
							</div>
						</div>
					{/each}
				</div>
			{/if}
		</div>
	{/if}

	<!-- Search & Filters -->
	<div class="mb-4 space-y-2">
		<input
			type="text"
			placeholder={t('history.search')}
			bind:value={searchQuery}
			oninput={handleSearch}
			class="w-full rounded-[var(--radius-md)] border border-border bg-bg px-3 py-1.5 text-sm text-text placeholder:text-text-subtle focus:outline-none focus:border-accent"
		/>
		<div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
			<div class="flex flex-col gap-1 min-w-0">
				<label for="history-filter-status" class="text-[10px] font-mono uppercase tracking-widest text-text-subtle">{t('history.filter_status')}</label>
				<select
					id="history-filter-status"
					bind:value={filterStatus}
					onchange={handleFilterChange}
					class="w-full rounded-[var(--radius-md)] border border-border bg-bg px-2 py-1.5 text-xs text-text-muted focus:outline-none focus:border-accent"
				>
					<option value="">{t('history.all_statuses')}</option>
					<option value="completed">{statusWord('completed')}</option>
					<option value="failed">{statusWord('failed')}</option>
					<option value="running">{statusWord('running')}</option>
					<option value="aborted">{statusWord('aborted')}</option>
				</select>
			</div>
			{#if availableModels.length > 1}
				<div class="flex flex-col gap-1 min-w-0">
					<label for="history-filter-model" class="text-[10px] font-mono uppercase tracking-widest text-text-subtle">{t('history.filter_model')}</label>
					<select
						id="history-filter-model"
						bind:value={filterModel}
						onchange={handleFilterChange}
						class="w-full rounded-[var(--radius-md)] border border-border bg-bg px-2 py-1.5 text-xs text-text-muted focus:outline-none focus:border-accent"
					>
						<option value="">{t('history.all_models')}</option>
						{#each availableModels as model}
							<option value={model}>{model}</option>
						{/each}
					</select>
				</div>
			{/if}
			<div class="flex flex-col gap-1 min-w-0">
				<label for="history-filter-from" class="text-[10px] font-mono uppercase tracking-widest text-text-subtle">{t('history.from')}</label>
				<input
					id="history-filter-from"
					type="date"
					lang={lang()}
					bind:value={filterDateFrom}
					onchange={handleFilterChange}
					class="w-full rounded-[var(--radius-md)] border border-border bg-bg px-2 py-1.5 text-xs text-text-muted focus:outline-none focus:border-accent"
				/>
			</div>
			<div class="flex flex-col gap-1 min-w-0">
				<label for="history-filter-to" class="text-[10px] font-mono uppercase tracking-widest text-text-subtle">{t('history.to')}</label>
				<input
					id="history-filter-to"
					type="date"
					lang={lang()}
					bind:value={filterDateTo}
					onchange={handleFilterChange}
					class="w-full rounded-[var(--radius-md)] border border-border bg-bg px-2 py-1.5 text-xs text-text-muted focus:outline-none focus:border-accent"
				/>
			</div>
		</div>
	</div>

	{#if error}
		<div class="rounded-[var(--radius-md)] bg-danger/10 border border-danger/20 px-4 py-3 text-sm text-danger mb-4">
			{error}
		</div>
	{/if}

	{#if loading}
		<p class="text-text-subtle text-sm">{t('common.loading')}</p>
	{:else if runs.length === 0}
		<p class="text-text-subtle text-sm">{t('history.no_runs')}</p>
	{:else if groupedRuns}
		<!-- Grouped by thread -->
		<div class="space-y-3">
			{#each groupedRuns as group (group.threadId)}
				<div id="group-{group.threadId}" class="rounded-[var(--radius-md)] border border-border bg-bg-subtle overflow-hidden">
					<!-- Thread header -->
					<div class="flex items-center">
						<button
							onclick={() => {
								const next = new Set(expandedThreads);
								if (next.has(group.threadId)) next.delete(group.threadId);
								else next.add(group.threadId);
								expandedThreads = next;
							}}
							class="flex-1 min-w-0 px-4 py-3 text-left hover:bg-bg-muted transition-colors flex items-center gap-3"
						>
							<span class="text-text-subtle text-xs shrink-0">{expandedThreads.has(group.threadId) ? '▾' : '▸'}</span>
							<div class="flex-1 min-w-0">
								<div class="flex items-center gap-2">
									<span class="text-sm font-medium text-text truncate">{group.title}</span>
									{#if group.isWorkflow}
										<span class="shrink-0 rounded-[var(--radius-sm)] bg-accent/10 text-accent-text px-1.5 py-0.5 text-xs">{t('history.workflow_run')}</span>
									{/if}
									{#if group.isArchived}
										<span class="text-[9px] uppercase tracking-widest text-text-subtle bg-bg-muted rounded px-1.5 py-0.5">{t('history.archived')}</span>
									{/if}
								</div>
								<div class="flex gap-3 mt-0.5 text-xs text-text-muted">
									<span data-group-count>{runsCount(group.runs.length)}</span>
									<span data-group-cost>{formatCost(group.totalCost)}</span>
									<span>{formatDateTime(group.lastActivity)}</span>
								</div>
							</div>
						</button>
						{#if group.isArchived}
							<button
								onclick={async () => {
									await unarchiveThread(group.threadId);
									const th = threads.find((t) => t.id === group.threadId);
									if (th) th.is_archived = 0;
								}}
								class="shrink-0 mr-3 text-[9px] uppercase tracking-widest text-accent-text bg-accent/10 hover:bg-accent/20 rounded px-1.5 py-0.5 transition-colors"
							>
								{t('threads.unarchive')}
							</button>
						{/if}
					</div>

					<!-- Expanded runs -->
					{#if expandedThreads.has(group.threadId)}
						<div class="border-t border-border">
							{#each group.runs as run}
								{@render runItem(run)}
							{/each}
						</div>
					{/if}
				</div>
			{/each}
		</div>
		{#if hasMore}
			<button
				onclick={loadMore}
				disabled={loadingMore}
				class="w-full rounded-[var(--radius-md)] border border-border bg-bg-subtle px-4 py-2.5 text-sm text-text-muted hover:text-text hover:border-border-hover transition-all disabled:opacity-50 mt-3"
			>
				{loadingMore ? t('common.loading') : t('history.load_more')}
			</button>
		{/if}
	{:else}
		<!-- Flat list (search mode) -->
		<div class="space-y-2">
			{#each runs as run}
				{@render runItem(run)}
			{/each}
			{#if hasMore}
				<button
					onclick={loadMore}
					disabled={loadingMore}
					class="w-full rounded-[var(--radius-md)] border border-border bg-bg-subtle px-4 py-2.5 text-sm text-text-muted hover:text-text hover:border-border-hover transition-all disabled:opacity-50"
				>
					{loadingMore ? t('common.loading') : t('history.load_more')}
				</button>
			{/if}
		</div>
	{/if}
</div>

{#snippet runItem(run: RunRecord)}
		{@const parent = parentTargetOf(run)}
		<div id="run-{run.id}" class="flex gap-1.5">
			{#if run.status === 'failed'}
				<div class="w-[3px] shrink-0 rounded-full bg-danger"></div>
			{/if}
			<div
				class="flex-1 rounded-[var(--radius-md)] border border-border bg-bg-subtle overflow-hidden transition-all"
			>
					<button
						onclick={() => toggleRun(run.id)}
						class="w-full p-3 text-left hover:bg-bg-muted transition-colors"
					>
						<div class="flex items-center justify-between gap-2">
							<p class="text-sm font-medium truncate max-w-[60%]">
								{#if searchQuery.trim()}
									<!-- eslint-disable-next-line svelte/no-at-html-tags -- highlightMatch escapes the text and the query; the only markup it adds is a fixed <mark> -->
									{@html highlightMatch(run.task_text, searchQuery)}
								{:else}
									{run.task_text}
								{/if}
							</p>
							<span class="text-xs text-text-subtle whitespace-nowrap">{formatDateTime(run.created_at)}</span>
						</div>
						<div class="flex gap-3 mt-1 text-xs text-text-muted flex-wrap items-center">
							<span
								class="rounded-[var(--radius-sm)] px-1.5 py-0.5 {run.status === 'completed'
									? 'bg-success/15 text-success'
									: run.status === 'failed'
										? 'bg-danger/15 text-danger font-medium'
										: 'bg-bg-muted'}" data-run-status={run.status}>{statusWord(run.status)}</span>
							{#if run.run_type === 'batch_parent'}
								<span class="rounded-[var(--radius-sm)] bg-accent/10 text-accent-text px-1.5 py-0.5"
									>{t('history.pipeline')}</span>
							{:else if run.spawn_depth && run.spawn_depth > 0}
								<span class="rounded-[var(--radius-sm)] bg-bg-muted px-1.5 py-0.5">{t('history.spawned')}</span>
							{/if}
							{#if run.workflow_run && (!groupedRuns || run.session_id)}
								<!-- Listed outside its workflow run's group (in a chat, or a search): the run is named here. -->
								<span class="rounded-[var(--radius-sm)] bg-accent/10 text-accent-text px-1.5 py-0.5">{tf('history.in_workflow_run', { name: run.workflow_run.name })}</span>
							{/if}
							<span>{run.model_id}</span>
							<span data-run-cost>{formatCost(run.cost_usd)}</span>
							{#if (run.user_wait_ms ?? 0) > 0}
								<span data-run-seconds title={tf('history.ai_seconds_title', { ai: seconds(run.duration_ms - (run.user_wait_ms ?? 0)), total: seconds(run.duration_ms) })}>{tf('history.ai_seconds', { s: seconds(run.duration_ms - (run.user_wait_ms ?? 0)) })}</span>
							{:else}
								<span data-run-seconds>{tf('history.seconds', { s: seconds(run.duration_ms) })}</span>
							{/if}
							<span data-run-tokens
								>{tf('history.tokens_n', { n: count(
									run.tokens_in +
									run.tokens_out +
									(run.tokens_cache_read ?? 0) +
									(run.tokens_cache_write ?? 0)
								) })}</span>
							{#if (run.tokens_cache_read ?? 0) > 0}
								<span class="text-success" data-run-cache>{tf('history.cache_pct', { p: String(cachePercent(run)) })}</span>
							{/if}
						</div>
					</button>

					{#if expandedRun === run.id}
						<div class="border-t border-border p-4 space-y-3">
							<!-- Action buttons -->
							<div class="flex gap-2 flex-wrap">
								{#if onrerun}
									<button
										onclick={() => onrerun?.(run.task_text)}
										class="rounded-[var(--radius-sm)] border border-accent/30 bg-accent/10 px-2.5 py-1 text-xs text-accent-text hover:bg-accent/20 transition-colors"
									>
										&#x21bb; {t('history.rerun')}
									</button>
								{/if}
								{#if parent}
									<button
										onclick={() => scrollToParent(parent)}
										class="rounded-[var(--radius-sm)] border border-border bg-bg-muted px-2.5 py-1 text-xs text-text-muted hover:text-text transition-colors"
									>
										&uarr; {parent.kind === 'group' ? t('history.to_workflow_run') : t('history.parent_run')}
									</button>
								{/if}
							</div>

							<!-- Tool calls -->
							{#if toolCallsLoading}
								<p class="text-xs text-text-subtle animate-pulse">{t('history.loading_details')}</p>
							{:else if toolCallsError}
								<p class="text-xs text-danger">{t('history.load_details_failed')}</p>
							{:else if toolCalls.length > 0}
								<div>
									<p class="text-xs font-medium text-text-muted mb-2" data-tool-calls-head>
										{tf('history.tool_calls_n', { n: count(toolCalls.length) })}
									</p>
									{#each toolCalls as tc, idx}
										<details class="mb-1.5 md:mb-1 rounded border border-border bg-bg text-sm md:text-xs">
											<summary class="px-3 md:px-2 py-1.5 md:py-1 cursor-pointer text-text-muted hover:text-text">
												<span class="font-mono">{tc.tool_name}</span>
												<span class="ml-2 text-text-subtle">{tc.duration_ms}ms</span>
											</summary>
											<div class="px-2 py-1 border-t border-border">
												{#if tc.input_json.length > 500 && !expandedInputs.has(idx)}
													<pre class="whitespace-pre-wrap font-mono text-text-subtle">{tc.input_json.slice(0, 500)}</pre>
													<button
														onclick={() => { expandedInputs = new Set([...expandedInputs, idx]); }}
														class="text-accent-text text-[13px] md:text-[11px] hover:underline mt-1"
													>
														{tf('history.show_more_chars', { n: count(tc.input_json.length) })}
													</button>
												{:else}
													<pre class="whitespace-pre-wrap font-mono text-text-subtle">{tc.input_json}</pre>
													{#if tc.input_json.length > 500}
														<button
															onclick={() => { const next = new Set(expandedInputs); next.delete(idx); expandedInputs = next; }}
															class="text-accent-text text-[13px] md:text-[11px] hover:underline mt-1"
														>
															{t('history.show_less')}
														</button>
													{/if}
												{/if}
											</div>
										</details>
									{/each}
								</div>
							{/if}

							{#if writtenFiles.length > 0}
								<div>
									<p class="text-xs font-medium text-text-muted mb-2">
										{t('history.files_written')} ({writtenFiles.length})
									</p>
									<div class="space-y-1">
										{#each writtenFiles as filePath}
											<a
												href="{getApiBase()}/files/download?path={encodeURIComponent(filePath)}"
												download
												class="block rounded-[var(--radius-sm)] bg-bg-muted px-2 py-1 text-xs font-mono text-accent-text hover:underline"
												>{filePath}</a>
										{/each}
									</div>
								</div>
							{/if}

							{#if run.response_text}
								<div>
									<p class="text-xs font-medium text-text-muted mb-2">{t('history.response')}</p>
									<!-- The runs list does not say whether a run's chat read a store, so its
									     documents always show as code, never in a frame that runs scripts,
									     with a line above saying why. A save from it names the run's chat, which
									     stamps it where that chat read a store; a run without one saves nothing. -->
									{#await linkPolicyOfHistoryRun(run)}
										<MarkdownRenderer links={NO_KNOWN_TARGETS} content={run.response_text} framesHeld="history" sourceThreadId={run.session_id ?? null} />
									{:then policy}
										<MarkdownRenderer links={policy} content={run.response_text} framesHeld="history" sourceThreadId={run.session_id ?? null} />
									{/await}
								</div>
							{/if}
						</div>
					{/if}
					</div>
				</div>
{/snippet}

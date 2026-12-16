<!--
	ChatBulkRuns — the bulk runs planned from this chat: in a chat that read store data, a run is
	planned in a new chat opened from it, and the server records that chat as opened from this one
	(`GET /api/threads/:id/bulk-runs`). One card per run, newest first, with its name and status and
	the run's own view folded in below. No runs: no block at all. Loaded when the chat opens and
	whenever the page is shown again.
-->
<script lang="ts">
	import { getApiBase } from '../config.svelte.js';
	import { t, tf } from '../i18n.svelte.js';
	import BulkRunDetail from './BulkRunDetail.svelte';
	import { type BulkRun, bulkListLabel, bulkReadsList, bulkListUnread, bulkNothingToApprove, bulkPhaseKey, bulkPhaseHasSuffix, bulkWaitsForStart, bulkHaltSuffixKey } from './bulk-runs.js';

	let { threadId }: { threadId: string } = $props();

	let runs = $state<BulkRun[]>([]);
	let failed = $state(false);
	// The card folded open, and the run its view shows: a run's view can open another run (its undo,
	// the run it undoes, the one that replaced it), which has no card here and shows in the same place.
	let open = $state<{ card: string; shown: string } | null>(null);
	const i18n = { t, tf };

	/** The status as the run list shows it: the phase, and the halt's word where it has one. */
	function statusText(run: BulkRun): string {
		const phase = t(bulkNothingToApprove(run) ? 'bulk.phase.nothing' : bulkPhaseKey(run));
		if (!bulkPhaseHasSuffix(run) || bulkWaitsForStart(run)) return phase;
		return `${phase} ${t(bulkHaltSuffixKey(run))}`;
	}
	const nameOf = (run: BulkRun): string => bulkListLabel(run, i18n, bulkReadsList(run), bulkListUnread(run));

	let asked = 0;
	async function load(id: string): Promise<void> {
		const mine = ++asked;
		try {
			const res = await fetch(`${getApiBase()}/threads/${encodeURIComponent(id)}/bulk-runs`);
			if (mine !== asked) return;
			// Bulk runs off (404) is no run, not a failure; a chat the person may not read shows none.
			if (res.status === 404 || res.status === 403) { runs = []; failed = false; return; }
			if (!res.ok) { failed = true; return; }
			// An answer without a list of runs is read as none, never as a list to count.
			const body = (await res.json().catch(() => null)) as { runs?: unknown } | null;
			if (mine !== asked) return;
			runs = Array.isArray(body?.runs) ? (body.runs as BulkRun[]) : [];
			failed = false;
		} catch {
			if (mine === asked) failed = true;
		}
	}

	$effect(() => {
		const id = threadId;
		runs = [];
		failed = false;
		open = null;
		void load(id);
		const again = (): void => { if (document.visibilityState === 'visible') void load(id); };
		document.addEventListener('visibilitychange', again);
		return () => document.removeEventListener('visibilitychange', again);
	});
</script>

{#if failed}
	<!-- A reload that fails keeps the runs already shown, and an approval open among them. -->
	<p class="max-w-3xl lg:max-w-4xl xl:max-w-5xl mx-auto mb-2 text-[13px] md:text-xs text-text-muted" role="status" data-chat-bulk-runs-error>{t('contained.runs.load_error')}</p>
{/if}
{#if runs.length > 0}
	<section class="max-w-3xl lg:max-w-4xl xl:max-w-5xl mx-auto mb-2 max-h-[50vh] overflow-y-auto space-y-2" aria-labelledby="chat-bulk-runs-title" data-chat-bulk-runs>
		<div>
			<h2 id="chat-bulk-runs-title" class="text-sm font-medium">{t('contained.runs.title')}</h2>
			<p class="text-[13px] md:text-xs text-text-muted">{t('contained.runs.sub')}</p>
		</div>
		{#each runs as run (run.id)}
			<div class="rounded-[var(--radius-sm)] border border-border bg-bg px-3 py-2" data-chat-bulk-run={run.id}>
				<div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
					<span class="text-sm [overflow-wrap:anywhere]" data-chat-bulk-run-name>{nameOf(run)}</span>
					<span class="text-xs text-text-muted" data-chat-bulk-run-status>{statusText(run)}</span>
					<button type="button" class="text-sm underline text-accent hover:opacity-80"
						aria-expanded={open?.card === run.id}
						aria-label={`${t(open?.card === run.id ? 'contained.runs.hide' : 'contained.runs.show')}: ${nameOf(run)}`}
						onclick={() => { open = open?.card === run.id ? null : { card: run.id, shown: run.id }; }}
						data-chat-bulk-run-toggle>{t(open?.card === run.id ? 'contained.runs.hide' : 'contained.runs.show')}</button>
				</div>
				{#if open?.card === run.id}
					{@const card = run.id}
					<div class="mt-2" data-chat-bulk-run-detail={open.shown}>
						{#key open.shown}
							<BulkRunDetail runId={open.shown} onBack={() => { open = null; void load(threadId); }} onOpen={(id) => { open = { card, shown: id }; }} />
						{/key}
					</div>
				{/if}
			</div>
		{/each}
	</section>
{/if}

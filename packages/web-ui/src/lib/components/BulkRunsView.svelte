<!--
	BulkRunsView — the owner's surface for bulk runs (PRD bulk-changes-reversible §3.9):
	the run list and the merged contacts, as the Bulk runs section of Automation (`/app/hub?section=bulk`). A run
	opens on its own page in the same section (`?section=bulk&run=<id>`, <BulkRunDetail />), so a link
	to a run survives a reload.

	Every action here is an owner's act on the engine's routes (`/api/bulk/runs…`,
	`/api/merges…`); nothing is decided in the browser. What the routes refuse they say in a
	fixed sentence, shown as it comes.
-->
<script lang="ts">
	import { page } from '$app/stores';
	import { goto } from '$app/navigation';
	import { getApiBase } from '../config.svelte.js';
	import { t, tf, getLocale } from '../i18n.svelte.js';
	import BulkRunDetail from './BulkRunDetail.svelte';
	import { isMandateSession, isOwnerSession, loadSettingsViewer } from '../stores/settings-viewer.svelte.js';
	import ViewerUnavailableNotice from './settings-readonly/ViewerUnavailableNotice.svelte';
	import BulkHost from './BulkHost.svelte';
	import { bulkHaltSuffixKey, bulkHostOf, bulkListLabel, bulkListUnread, bulkLoadErrorKey, bulkReadsList, bulkPhaseHasSuffix, bulkPhaseKey, bulkMergeAnswer, bulkMergeLinkedText, bulkMergeState, bulkMergeTakeable, bulkNothingToApprove, bulkSystemName, bulkTableOf, bulkTemplateParts, bulkWhen, bulkUsd, bulkIsolatedName, bulkVisibleName, bulkWaitsForStart, type BulkMerge, type BulkRun } from './bulk-runs.js';

	let runs = $state<BulkRun[]>([]);
	let merges = $state<BulkMerge[]>([]);
	let loading = $state(true);
	let error = $state('');
	// Whether the last load read the run list. Only then does an empty list mean "no runs": a list
	// that could not be read shows its error alone.
	let runsRead = $state(false);
	// Emptying idle runs is on and has no effect here (no vault key): said under the intro.
	let retentionBlocked = $state<'no_vault_key' | null>(null);
	// Whether the engine answered that bulk runs are off on this instance (the list route's 404):
	// the page says so and where they are switched on, instead of "no runs yet".
	let runsOff = $state(false);
	let mergeAnswer = $state<{ text: string; ok: boolean; goTo: string | null } | null>(null);
	// The merge a refusal sent the owner to, marked in the list until the next action.
	let markedMerge = $state<string | null>(null);
	let confirmingMerge = $state<string | null>(null);
	let mergeBusy = $state(false);

	const selectedRun = $derived($page.url.searchParams.get('run'));
	// Taking a merge back is the owner's (the route refuses a mandate): the button shows only once
	// the server said the session is the owner's. The intro names the owner to a mandate.
	const ownerActs = $derived(isOwnerSession());
	const mandate = $derived(isMandateSession());
	void loadSettingsViewer();

	/** How far a run is, as „applied/total“, „–“ while it reads its list, and nothing for a list not read yet;
	 *  the same in the column and in the narrow date line. */
	function countText(run: BulkRun): string {
		return bulkReadsList(run) ? t('bulk.head.counts_pending') : bulkListUnread(run) !== null ? '' : `${run.applied}/${run.total}`;
	}

	/** The narrow line's separator. An expression keeps its spaces on the client and in server output alike;
	 *  edge whitespace in markup, entities included, is trimmed in server output. */
	const NARROW_SEP = ' · ';

	/** The status chip in its two unbreakable parts: the phase with the suffix's „·“, and the suffix's word.
	 *  „schreibt · gestoppt“ → „schreibt ·“ + „gestoppt“; without a suffix the phase alone. */
	function chipParts(run: BulkRun): { head: string; tail: string | null } {
		// A preview with nothing to approve says so, not „Vorschau bereit“, so it reads apart from one that has.
		const phase = t(bulkNothingToApprove(run) ? 'bulk.phase.nothing' : bulkPhaseKey(run));
		if (!bulkPhaseHasSuffix(run) || bulkWaitsForStart(run)) return { head: phase, tail: null };
		const suffix = t(bulkHaltSuffixKey(run));
		const dot = /^·\s*/.exec(suffix);
		return dot === null ? { head: phase, tail: suffix } : { head: `${phase} ·`, tail: suffix.slice(dot[0].length) };
	}

	function openRun(id: string | null): void {
		const url = new URL($page.url);
		if (id === null) url.searchParams.delete('run');
		else url.searchParams.set('run', id);
		void goto(`${url.pathname}${url.search}`, { keepFocus: true, noScroll: id === null });
	}

	async function load(): Promise<void> {
		loading = true;
		error = '';
		// Whether this load read the run list; written once, after its answers, like the rest.
		let read = false;
		let off = false;
		try {
			const [runRes, mergeRes] = await Promise.all([
				fetch(`${getApiBase()}/bulk/runs`),
				fetch(`${getApiBase()}/merges`),
			]);
			// Bulk runs ship off; a 404 here means the feature is off, not a failure. Any other
			// failure keeps the list as it was, as for the merges below.
			if (runRes.ok) {
				const body = (await runRes.json()) as { runs: BulkRun[]; retentionBlocked?: 'no_vault_key' | null };
				runs = body.runs;
				retentionBlocked = body.retentionBlocked ?? null;
				read = true;
			} else if (runRes.status === 404) {
				runs = [];
				read = true;
				off = true;
			}
			// No subject store answers 404: no merges. Any other failure keeps the list as it was
			// and says so, so an answer read against it is not read against an empty list.
			if (mergeRes.ok) merges = ((await mergeRes.json()) as { merges: BulkMerge[] }).merges;
			else if (mergeRes.status === 404) merges = [];
			const failed = [runRes, mergeRes].filter((r) => !r.ok && r.status !== 404).map((r) => r.status);
			if (failed.length > 0) error = t(bulkLoadErrorKey(failed));
		} catch {
			error = t(bulkLoadErrorKey([null]));
		}
		runsRead = read;
		runsOff = off;
		loading = false;
	}

	/** Take a merge back and say what came of it: by the route's status and code, with the
	 *  merge in the way named from its row of the list as loaded after the answer. */
	async function takeBackMerge(merge: BulkMerge): Promise<void> {
		mergeBusy = true;
		mergeAnswer = null;
		markedMerge = null;
		let status = 0;
		let body: unknown = null;
		try {
			const res = await fetch(`${getApiBase()}/merges/${encodeURIComponent(merge.id)}/rollback`, { method: 'POST' });
			status = res.status;
			body = res.ok ? null : await res.json().catch(() => null);
		} catch {
			// No answer at all: the route may have taken it back. Status 0 reads as "not certain".
		}
		confirmingMerge = null;
		await load();
		mergeAnswer = bulkMergeAnswer(status, body, merge, merges, { t, tf });
		mergeBusy = false;
	}

	function goToMerge(id: string): void {
		markedMerge = id;
		document.getElementById(`merge-${id}`)?.scrollIntoView({ block: 'center', inline: 'start', behavior: 'smooth' });
	}

	function when(iso: string): string {
		return bulkWhen(iso, getLocale(), true);
	}

	$effect(() => {
		// Reload the list whenever the owner comes back from a run's page.
		if (selectedRun === null) void load();
	});

	const i18n = { t, tf };
	const chipClass = 'inline-block rounded-full px-2 py-0.5 text-[11px]';
</script>

<!-- Where a run writes: the host of an external run boxed as code, a data-store run's table by its
     boxed name, a system lynox names as text. -->
{#snippet system(run: BulkRun)}{#if bulkHostOf(run.targetSystem)}<BulkHost value={bulkHostOf(run.targetSystem) ?? ''} />{:else if bulkTableOf(run) !== null}{t('bulk.system.table')} <BulkHost value={bulkTableOf(run) ?? ''} testid="bulk-run-table" />{:else}{bulkSystemName(run.targetSystem, i18n)}{/if}{/snippet}

{#if selectedRun !== null}
	<BulkRunDetail runId={selectedRun} onBack={() => openRun(null)} onOpen={(id) => openRun(id)} />
{:else}
	<div class="p-6 max-w-4xl mx-auto space-y-6">
		<ViewerUnavailableNotice />
		<section>
			<h1 class="text-xl font-light tracking-tight mb-2">{t('bulk.title')}</h1>
			<p class="text-sm text-text-muted mb-4">{t(mandate ? 'bulk.intro_mandate' : 'bulk.intro')}</p>
			{#if retentionBlocked === 'no_vault_key'}
				<p class="text-sm text-text-muted mb-4" data-testid="bulk-retention-blocked">{t('bulk.retention.no_vault_key')}</p>
			{/if}

			{#if error}
				<div class="rounded-[var(--radius-md)] bg-danger/10 border border-danger/20 px-4 py-3 text-sm text-danger mb-4">{error}</div>
			{/if}

			{#if loading}
				<p class="text-text-subtle text-sm">{t('common.loading')}</p>
			{:else if runs.length === 0 && runsRead && runsOff}
				<p class="text-sm text-text-muted py-6 text-center" data-testid="bulk-off">{#if mandate}{t('bulk.off_mandate')}{:else}{#each bulkTemplateParts(t('bulk.off'), ['settings'], {}) as part, i (i)}{#if 'text' in part}{part.text}{:else}<a href="/app/settings/policy-tools" class="text-accent-text underline">{t('bulk.off.settings')}</a>{/if}{/each}{/if}</p>
			{:else if runs.length === 0 && runsRead}
				<p class="text-sm text-text-subtle py-6 text-center">{t('bulk.empty')}</p>
			{:else if runs.length === 0}
				<!-- The list could not be read: the error above stands alone. -->
			{:else}
				<div class="overflow-x-auto @container">
					<table class="w-full text-sm">
						<thead>
							<tr class="text-left text-xs text-text-subtle border-b border-border">
								<th class="py-2 pr-3 font-medium">{t('bulk.col.run')}</th>
								<th class="py-2 pr-3 font-medium hidden sm:table-cell">{t('bulk.col.target')}</th>
								<!-- w-px below sm: the status column takes only its longest unbreakable part, the run column the rest (U-352). -->
								<th class="py-2 pr-3 font-medium w-px sm:w-auto" data-testid="bulk-col-status">{t('bulk.col.status')}</th>
								<th class="py-2 pr-3 font-medium hidden sm:table-cell">{t('bulk.col.targets')}</th>
								<th class="py-2 font-medium hidden sm:table-cell">{t('bulk.col.cost')}</th>
							</tr>
						</thead>
						<tbody>
							{#each runs as run (run.id)}
								{@const chip = chipParts(run)}
								<tr class="border-b border-border hover:bg-bg-muted cursor-pointer" onclick={() => openRun(run.id)}>
									<td class="py-2 pr-3">
										<button type="button" class="text-left hover:underline" onclick={(e) => { e.stopPropagation(); openRun(run.id); }}>{bulkListLabel(run, i18n, bulkReadsList(run), bulkListUnread(run))}</button>
										<!-- Below sm the count and target columns are hidden: the count leads the date line, and the
										     host stands on a line of its own, broken only where it is wider than the line alone (U-352).
										     The column's header is hidden too, so a screen reader hears the count with its name. While
										     the run reads its list the title already says „– Ziele“: the line is the date alone. -->
										<div class="text-xs text-text-subtle">{#if countText(run) !== '' && !bulkReadsList(run)}<span class="sr-only sm:hidden" data-testid="bulk-run-count-narrow-label">{`${t('bulk.col.targets')}: `}</span><span class="sm:hidden font-mono" data-testid="bulk-run-count-narrow">{countText(run)}</span><span class="sm:hidden">{NARROW_SEP}</span>{/if}{when(run.createdAt)}<span class="block sm:hidden [overflow-wrap:anywhere]" data-testid="bulk-run-host-narrow">{@render system(run)}</span></div>
									</td>
									<!-- From md the target column comes before the status column (U-338): the host box is as wide as the
									     host while the list leaves the other columns their least width, and breaks after a dot as below md
									     where it does not. 28rem with this cell's padding: measured in Chrome, the four other columns need
									     at most 410px (DE, an undo's title, every status chip, „1500/1500“, „1234.56 USD“); the rest is room
									     for a longer count or amount. Only on a list of 40rem or more, so the host keeps at least 12rem: with the
									     side bar pinned at md the list is narrower, and the host column shares as below md (the chip still
									     breaks after its „·“ there, which only eases the column). On the box, not the
									     cell: a browser ignores a cell's max-width. -->
									<td class="py-2 pr-3 hidden sm:table-cell md:@min-[40rem]:[&_code]:w-max md:@min-[40rem]:[&_code]:max-w-[calc(100cqw-28rem)]" data-testid="bulk-run-host">{@render system(run)}</td>
									<td class="py-2 pr-3">
										<!-- The chip may break after its „·“ and nowhere else: below sm the status column is as wide as
										     its longest part and the run column gets the rest (U-352); from sm to md it stays on one line;
										     from md the chip gives way, so the host can keep its width (U-338). -->
										<span class="{chipClass} sm:whitespace-nowrap md:whitespace-normal {run.phase === 'done' ? 'bg-success/15 text-success' : run.haltReason && !bulkWaitsForStart(run) ? 'bg-warning/15 text-warning' : 'bg-bg-muted text-text-muted'}" data-testid="bulk-run-phase"><span class="whitespace-nowrap">{chip.head}</span>{chip.tail !== null ? ' ' : ''}{#if chip.tail !== null}<span class="whitespace-nowrap">{chip.tail}</span>{/if}</span>
										{#if run.writeForm === 'unmeasured'}
											<span class="{chipClass} whitespace-nowrap bg-warning/15 text-warning">{t('bulk.unmeasured_chip')}</span>
										{/if}
										<!-- An emptied run keeps its status; the mark says its contents are gone. -->
										{#if run.purged}
											<span class="{chipClass} whitespace-nowrap bg-bg-muted text-text-muted" data-testid="bulk-run-purged">{t('bulk.purged.marker')}</span>
										{/if}
									</td>
									<td class="py-2 pr-3 hidden sm:table-cell font-mono text-xs" data-testid="bulk-run-count">{countText(run)}</td>
									<!-- Amounts read as on the run's own page, „0.25 USD“; nothing spent reads as a dash (U-339). -->
									<td class="py-2 hidden sm:table-cell font-mono text-xs whitespace-nowrap" data-testid="bulk-run-cost">{run.costUsd > 0 ? `${bulkUsd(run.costUsd)}\u00a0USD` : '–'}</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			{/if}
		</section>

		{#if merges.length > 0 || mergeAnswer}
			<section>
				<h2 class="text-base font-medium mb-1">{t('bulk.merges.title')}</h2>
				<p class="text-sm text-text-muted mb-3">{t('bulk.merges.intro')}</p>
				<div class="overflow-x-auto">
					<table class="w-full text-sm">
						<thead>
							<tr class="text-left text-xs text-text-subtle border-b border-border">
								<th class="py-2 pr-2 sm:pr-3 font-medium">{t('bulk.merges.col.merged')}</th>
								<th class="py-2 pr-2 sm:pr-3 font-medium">{t('bulk.col.status')}</th>
								<th class="py-2 pr-2 sm:pr-3 font-medium hidden sm:table-cell">{t('bulk.merges.col.linked')}</th>
								<th class="py-2"></th>
							</tr>
						</thead>
						<tbody>
							{#each merges as merge (merge.id)}
								<tr id="merge-{merge.id}" class="border-b border-border align-top {markedMerge === merge.id ? 'bg-warning/10' : ''}">
									<td class="py-2 pr-2 sm:pr-3"><bdi data-testid="bulk-merge-dup">{bulkVisibleName(merge.dupName)}</bdi> → <bdi data-testid="bulk-merge-canonical">{bulkVisibleName(merge.canonicalName)}</bdi><div class="text-xs text-text-subtle">{when(merge.createdAt)}</div></td>
									<td class="py-2 pr-2 sm:pr-3">
										{#if bulkMergeState(merge) === 'in_effect'}
											<span class="{chipClass} bg-success/15 text-success">{t('bulk.merges.in_effect')}</span>
										{:else}
											<span class="{chipClass} bg-bg-muted text-text-muted">{t(`bulk.merges.${bulkMergeState(merge)}`)}</span>
										{/if}
									</td>
									<td class="py-2 pr-2 sm:pr-3 hidden sm:table-cell text-xs text-text-muted">{bulkMergeLinkedText(merge, { tf })}</td>
									<td class="py-2 text-right">
										{#if bulkMergeTakeable(merge) && ownerActs}
											{#if confirmingMerge === merge.id}
												<div class="space-y-2 text-left">
													<p class="text-xs">{tf('bulk.merges.confirm', { dup: bulkIsolatedName(merge.dupName), canonical: bulkIsolatedName(merge.canonicalName) })}</p>
													<div class="flex gap-2 flex-wrap">
														<button type="button" class="rounded-[var(--radius-sm)] bg-accent text-accent-fg px-3 py-1 text-xs disabled:opacity-50" disabled={mergeBusy} onclick={() => takeBackMerge(merge)}>{t('bulk.merges.confirm_yes')}</button>
														<button type="button" class="rounded-[var(--radius-sm)] border border-border px-3 py-1 text-xs" onclick={() => { confirmingMerge = null; }}>{t('bulk.not_now')}</button>
													</div>
												</div>
											{:else}
												<button type="button" class="rounded-[var(--radius-sm)] border border-border px-2 sm:px-3 py-1 text-xs whitespace-nowrap hover:bg-bg-muted" onclick={() => { confirmingMerge = merge.id; mergeAnswer = null; markedMerge = null; }}>{t('bulk.merges.take_back')}</button>
											{/if}
										{/if}
									</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
				{#if mergeAnswer}
					<p class="text-xs mt-2 {mergeAnswer.ok ? 'text-success' : 'text-danger'}">
						{mergeAnswer.text}
						{#if mergeAnswer.goTo}
							{@const target = mergeAnswer.goTo}
							<button type="button" class="ml-1 rounded-[var(--radius-sm)] border border-border px-2 py-0.5 text-xs text-text hover:bg-bg-muted" onclick={() => goToMerge(target)}>{t('bulk.merges.go_to')}</button>
						{/if}
					</p>
				{/if}
			</section>
		{/if}
	</div>
{/if}

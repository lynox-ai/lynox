<script lang="ts">
	// The owner's stamp of one schedule (641 4b (ii-a), ii-c-min). Shows the schedule from the
	// stamp preview, never from the list the view polls, and confirms with the preview's `expect`:
	// what the owner reads is what the engine stamps, or it answers 409 `changed` and this shows the
	// new state for a second look. `mode`: `held` for a schedule waiting for its stamp, `check` for a
	// confirmed one whose connections the owner opened ("Check connections").
	import { untrack } from 'svelte';
	import { getApiBase } from '../config.svelte.js';
	import { t, tf } from '../i18n.svelte.js';
	import { addToast } from '../stores/toast.svelte.js';
	import { markedInstruction, markHidden, watchOf } from '../utils/trigger-consent.js';
	import MarkedLine from './MarkedLine.svelte';
	import { tierName } from '../utils/tier-words.js';
	import { isCustomSchedule } from '../utils/cron-human.js';
	import WatchAddress from './WatchAddress.svelte';
	import WholeValue from './WholeValue.svelte';
	import { personName, setApartMarked, shownWhole } from '../utils/plan-takeover.js';
	import { backupDoesKey, confirmable, connectionsParts, hiddenIn, hiddenNote, hidesText, paramsOf, readPreview, shownAs, type StampPreview } from '../utils/stamp-confirm.js';
	import { loadManagedStatus, managedWayOut } from '../stores/integrations/managed.svelte.js';
	import { planTextHeading } from '../utils/text-heading.js';

	interface Props {
		id: string;
		mode: 'held' | 'check';
		cronText: (cron: string) => string;
		onstamped: () => void;
		onclose?: () => void;
	}
	let { id, mode, cronText, onstamped, onclose }: Props = $props();

	let preview = $state<StampPreview | null>(null);
	let failed = $state(false);
	let changed = $state(false);
	let busy = $state(false);
	let note = $state<HTMLElement | null>(null);
	// Answers can overtake each other (a reload after a 409, "Load again"); only the latest counts.
	let request = 0;

	async function load(): Promise<void> {
		const mine = ++request;
		failed = false;
		try {
			const res = await fetch(`${getApiBase()}/tasks/${encodeURIComponent(id)}/stamp-preview`);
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
		if (busy || shown === null || !confirmable(shown)) return;
		busy = true;
		try {
			const res = await fetch(`${getApiBase()}/tasks/${encodeURIComponent(id)}/confirm`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ expect: shown.expect }),
			});
			if (res.ok) {
				addToast(t('triggers.confirmed'), 'success');
				onstamped();
				return;
			}
			const code = res.status === 409 ? ((await res.json().catch(() => ({}))) as { code?: unknown }).code : undefined;
			// Only `changed` asks for another look; every other refusal is final here (a pause
			// since the list loaded answers 409 `paused`, and a new preview would not change it).
			if (code === 'changed') {
				changed = true;
				await load();
				note?.focus();
				return;
			}
			addToast(t('triggers.confirm_failed'), 'error');
		} catch {
			addToast(t('triggers.confirm_failed'), 'error');
		} finally {
			busy = false;
		}
	}

	// Whether this is a managed instance decides the backup sentence (`backupDoesKey`). Asked only
	// for a backup: the schedules page mounts one block per waiting plan, and no other kind needs it.
	const isBackup = $derived(preview !== null && shownAs(preview) === 'backup');
	$effect(() => { if (isBackup) untrack(() => { void loadManagedStatus(); /* never rejects; until it answers the self-host sentence shows */ }); });

	$effect(() => {
		void id;
		changed = false;
		preview = null;
		void load();
	});

	const watch = $derived(preview?.subject.watch ? watchOf({ watch_config: preview.subject.watch }) : undefined);
	const selector = $derived.by(() => {
		if (!preview?.subject.watch) return null;
		try {
			const s = (JSON.parse(preview.subject.watch) as { selector?: unknown }).selector;
			return typeof s === 'string' && s !== '' ? markHidden(s) : null;
		} catch { return null; }
	});
	// The address as stored, whenever the parsed one above does not show exactly it: the run writes
	// the stored text into its prompt (without the characters it strips), while parsing drops line
	// breaks, tabs, a user part before the host and `..` segments with what they cancel, encodes
	// hidden and non-ASCII characters, and the display cuts each part at its length. Then the block
	// shows the stored address in full under the parsed host, hidden characters marked, so the owner
	// confirms what they read and the note's "marked above" points at a mark.
	const storedUrl = $derived.by(() => {
		if (!preview?.subject.watch || !watch) return null;
		try {
			const u = (JSON.parse(preview.subject.watch) as { url?: unknown }).url;
			if (typeof u !== 'string') return null;
			const p = new URL(u);
			const path = p.pathname === '/' && !u.slice(p.protocol.length + 2 + p.host.length).startsWith('/') ? '' : p.pathname;
			const shown = `${p.protocol}//${p.host}${path}${p.search}${p.hash}`;
			const cut = watch.host.endsWith('\u2026') || watch.rest.endsWith('\u2026');
			return shown !== u || cut ? markHidden(u) : null;
		} catch { return null; }
	});
	const sentence = $derived(preview ? connectionsParts(preview) : null);
	const hosts = $derived(preview?.hosts ?? []);
</script>

<div class="mt-2 space-y-1.5 text-xs text-text-muted" data-stamp-confirm={mode}>
	{#if changed}
		<p class="text-warning" role="status" tabindex="-1" bind:this={note} data-stamp-changed>{t('stamp.changed')}</p>
	{/if}
	{#if failed}
		<p data-stamp-failed>{t('stamp.load_failed')}</p>
		<button onclick={() => void load()} class="rounded-[var(--radius-sm)] border border-border bg-bg px-3 py-1 text-xs text-text-muted hover:text-text" data-stamp-reload>{t('takeover.reload')}</button>
	{:else if preview === null}
		<p>{t('common.loading')}</p>
	{:else}
		{@const s = preview.subject}
		{@const as = shownAs(preview)}
		{#if as === 'workflow'}
			<div data-stamp-workflow>
				<!-- The workflow's name is someone else's value: set apart, marked as `hiddenIn` checks it. -->
				<span class="font-medium">{t('stamp.workflow')}:</span> <MarkedLine text={setApartMarked(markHidden(preview.workflow?.name ?? s.pipeline_id ?? ''))} />
				{#if paramsOf(s.pipeline_params).length > 0}
					<p class="mt-0.5"><span class="font-medium">{t('stamp.params')}:</span> {paramsOf(s.pipeline_params).join(' · ')}</p>
				{/if}
			</div>
		{:else if as === 'watch' && watch}
			<div data-stamp-watch>
				<span class="font-medium">{t('triggers.watch_url')}:</span>
				{#if storedUrl !== null}
					<div class="mt-0.5 rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-1.5">
						<p data-stamp-watch-host><WholeValue value={watch.host} kind="url" class="font-medium text-text" testid="stamp-watch-host" /></p>
						<p class="mt-0.5 text-warning" data-stamp-watch-stored-hint>{t('stamp.watch_stored')}</p>
						<p class="mt-0.5 max-h-40 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]" data-stamp-watch-stored>{storedUrl}</p>
					</div>
				{:else}
					<p class="mt-0.5 break-words rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-1.5"><WatchAddress host={watch.host} rest={watch.rest} testid="stamp-watch-address" /></p>
				{/if}
				{#if watch.intervalMinutes}<p class="mt-0.5">{tf('triggers.watch_every', { minutes: String(watch.intervalMinutes) })}</p>{/if}
				{#if selector}<p class="mt-0.5"><span class="font-medium">{t('stamp.watch_selector')}:</span> {selector}</p>{/if}
			</div>
		{:else if as === 'instruction'}
			{@const head = planTextHeading('instruction', preview.text_by, 'owner')}
			<!-- Only the owner reads the stamp preview (the route is the owner's), so the reader is the owner. -->
			<div data-stamp-instruction>
				<span class="font-medium" data-stamp-text-heading>{head.heading}:</span>
				{#if head.byLine !== null}<p class="text-text-muted break-words" data-stamp-text-by><MarkedLine text={head.byLine} /></p>{/if}
				<p class="mt-0.5 max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-1.5">{markedInstruction({ title: s.title, description: s.description ?? undefined })}</p>
				{#if hosts.length > 0}
					<!-- The hosts the stamp lets its runs read from without asking, one per line; under them,
					     once for the whole plan, a line when it came from a chat that had read outside content. -->
					<div class="mt-1" data-stamp-hosts>
						<span class="font-medium">{t('stamp.hosts')}</span>
						<ul class="mt-0.5 list-disc pl-4 space-y-0.5">{#each hosts as h (h.host)}<li class="break-words" data-stamp-host><bdi class="font-mono">{markHidden(h.host)}</bdi></li>{/each}</ul>
						{#if hosts.some((h) => h.afterTaint)}<p class="mt-0.5 text-warning" data-stamp-hosts-after-taint>{t('stamp.hosts_after_taint')}</p>{/if}
					</div>
				{/if}
			</div>
		{:else if as === 'reminder'}
			<!-- A reminder sends its title to the owner's devices and runs nothing: the title is what
			     arrives, the description is never sent, so only the title is shown. -->
			{@const head = planTextHeading('reminder', preview.text_by, 'owner')}
			<div data-stamp-reminder>
				<span class="font-medium" data-stamp-text-heading>{head.heading}:</span>
				{#if head.byLine !== null}<p class="text-text-muted break-words" data-stamp-text-by><MarkedLine text={head.byLine} /></p>{/if}
				<p class="mt-0.5 max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-1.5">{markHidden(s.title)}</p>
				<p class="mt-0.5">{t('stamp.reminder_does')}</p>
			</div>
		{:else if as === 'backup'}
			<!-- A backup runs no text: what it does is lynox's own sentence. Its title is the plan's
			     name, which a failure or an ended plan pushes to the owner, so it is shown too. -->
			{@const head = planTextHeading('backup', preview.text_by, 'owner')}
			<div data-stamp-backup>
				<span class="font-medium" data-stamp-text-heading>{head.heading}:</span>
				{#if head.byLine !== null}<p class="text-text-muted break-words" data-stamp-text-by><MarkedLine text={head.byLine} /></p>{/if}
				<p class="mt-0.5 max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-1.5" data-stamp-backup-name>{markHidden(s.title)}</p>
				<p class="mt-0.5" data-stamp-backup-does>{t(backupDoesKey(managedWayOut()))}</p>
			</div>
		{/if}
		{#if s.schedule_cron}
			<!-- A schedule of its own is decided on as it is: the expression, set apart. -->
			<p data-stamp-schedule><span class="font-medium">{t('stamp.schedule')}:</span> {#if isCustomSchedule(s.schedule_cron)}<bdi class="font-mono" data-stamp-schedule-expr>{markHidden(s.schedule_cron)}</bdi>{:else}{markHidden(cronText(s.schedule_cron))}{/if}</p>
		{/if}
		{#if s.model_tier && as !== 'reminder' && as !== 'backup'}
			<!-- No model runs for a reminder or a backup, so a tier there would describe nothing. -->
			<p data-stamp-model><span class="font-medium">{t('stamp.model')}:</span> {tierName(s.model_tier) ?? markHidden(s.model_tier)}</p>
		{/if}
		{#if preview.asks !== null && preview.asks !== undefined}
			<!-- Whom the plan's questions reach besides the owner once stamped, as the run reads it. -->
			<p class="break-words" data-stamp-asks><MarkedLine text={tf('stamp.asks', { name: shownWhole(personName(preview.asks)) })} /></p>
		{/if}
		{#if sentence}
			<!-- One connection per line: in a run of boxes, where one ends and the next begins is lost. -->
			<div class="text-text break-words" data-stamp-connections><MarkedLine text={sentence.lead} />{#if sentence.items.length > 0}<ul class="mt-0.5 list-disc pl-4 space-y-0.5">{#each sentence.items as item, i (i)}<li data-stamp-connection><MarkedLine text={item} /></li>{/each}</ul>{/if}</div>
		{:else if mode === 'check'}
			<p data-stamp-none>{t('stamp.none')}</p>
		{/if}
		{#if hidesText(preview)}
			<p class="text-warning" data-stamp-hidden-text={hiddenIn(preview)}>{hiddenNote(hiddenIn(preview) === 'workflow', mode === 'check')}</p>
		{:else if as === 'workflow' && !confirmable(preview)}
			<!-- Its person's access ended: the way on is the workflow's takeover, which confirms its steps too. -->
			<p class="text-warning" data-stamp-workflow-unconfirmed>{preview.workflow?.ended === true ? tf('stamp.workflow_unconfirmed_ended', { button: t('workflow_library.takeover.button') }) : t('stamp.workflow_unconfirmed')}</p>
		{:else if !confirmable(preview)}
			<!-- A watch whose page cannot be read: nothing to agree to, so no button. -->
		{:else if mode === 'held' || sentence !== null || (as === 'instruction' && hosts.length > 0)}
			<button onclick={() => void confirm()} disabled={busy} aria-label={t('triggers.confirm_label')} title={t('triggers.confirm_label')} class="rounded-[var(--radius-sm)] bg-accent/10 px-3 py-1 text-xs text-accent-text hover:bg-accent/15 disabled:opacity-40" data-stamp-confirm-button>{t('triggers.confirm')}</button>
		{/if}
	{/if}
	{#if mode === 'check' && onclose}
		<button onclick={onclose} class="ml-2 rounded-[var(--radius-sm)] border border-border bg-bg px-3 py-1 text-xs text-text-muted hover:text-text" data-stamp-close>{t('stamp.close')}</button>
	{/if}
</div>

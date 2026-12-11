<script lang="ts">
	import { untrack } from 'svelte';
	import { getApiBase } from '../config.svelte.js';
	import { t, tf } from '../i18n.svelte.js';
	import { erasureDoneText } from '../utils/erasure-done.js';
	import {
		previewPersonErasure,
		erasePerson,
		type PersonErasurePreview,
		type PersonErasureOutcome,
		type PersonErasureResult,
	} from '../api/person-erasure.js';
	import { noticeRun, setAsideCopiesNotice, type SetAsideCopy } from '../erasure-set-aside.js';
	import { managedWayOut, loadManagedStatus } from '../stores/integrations/managed.svelte.js';

	// Erasing one person (owner only): preview with the text, the owner ticks the mentions
	// that should go, then one confirm. What is tied to the person always goes and is not
	// selectable. A partial answer is shown as partial, never as done; "not covered" is
	// rendered from the keys the engine answered, so the sentence is exactly its list.

	let { subjectId, onclose, onerased }: {
		subjectId: string;
		onclose: () => void;
		onerased: (id: string) => void;
	} = $props();

	let preview = $state<PersonErasurePreview | null>(null);
	let picked = $state<Set<string>>(new Set());
	let busy = $state(false);
	let notice = $state<PersonErasureOutcome['kind'] | null>(null);
	let result = $state<PersonErasureResult | null>(null);
	// Once the erasure has answered in full there is nothing left to do or cancel: the panel
	// says it is finished, offers to close and drops the warning colour, which belongs to an
	// erasure still to come. A partial answer is not done and keeps all three.
	const done = $derived(notice === 'erased');

	const bound = $derived(preview ? [
		...preview.entries.filter(e => e.matchedBy === 'subject'),
		...preview.memories.filter(m => m.matchedBy === 'subject'),
	] : []);
	const mentions = $derived(preview ? [
		...preview.entries.filter(e => e.matchedBy !== 'subject').map(e => ({ id: e.id, text: e.text, store: 'entry' as const })),
		...preview.memories.filter(m => m.matchedBy !== 'subject').map(m => ({ id: m.id, text: m.text, store: 'memory' as const })),
		// A legacy record under the person's name: ticking it erases it and every memory it links.
		...preview.legacyEntities.map(n => ({
			id: n.id,
			text: tf('erasure.legacy_entity', { name: n.name, n: String(n.memoryIds.length) }) + (n.description ? ` — ${n.description}` : ''),
			store: 'entity' as const,
		})),
	] : []);

	async function load(keepNotice = false) {
		busy = true;
		if (!keepNotice) notice = null;
		const r = await previewPersonErasure(getApiBase(), subjectId);
		busy = false;
		if ('preview' in r) {
			preview = r.preview;
			picked = new Set();
		} else {
			preview = null;
			notice = r.refused.kind;
		}
	}

	function toggle(id: string) {
		const next = new Set(picked);
		if (next.has(id)) next.delete(id); else next.add(id);
		picked = next;
	}

	async function confirm() {
		if (!preview) return;
		busy = true;
		const entryIds = mentions.filter(m => m.store === 'entry' && picked.has(m.id)).map(m => m.id);
		const memoryIds = mentions.filter(m => m.store === 'memory' && picked.has(m.id)).map(m => m.id);
		const entityIds = mentions.filter(m => m.store === 'entity' && picked.has(m.id)).map(m => m.id);
		const outcome = await erasePerson(getApiBase(), { subjectId, plan: preview.plan, entryIds, memoryIds, entityIds });
		busy = false;
		notice = outcome.kind;
		result = outcome.kind === 'erased' || outcome.kind === 'partial' ? outcome.result : null;
		if (outcome.kind === 'erased') { preview = null; onerased(subjectId); return; }
		// Partial or changed: reload, so what is shown is what is left.
		if (outcome.kind === 'partial' || outcome.kind === 'changed') await load(true);
	}

	$effect(() => { untrack(() => { void load(); }); });
	// Never rejects; picks the way out the set-aside notice names (both until it is known).
	$effect(() => { untrack(() => { void loadManagedStatus(); }); });
</script>

<div class="mt-3 rounded-[var(--radius-md)] border p-3 text-sm {done ? 'border-border bg-bg-subtle' : 'border-danger/30 bg-danger/10'}" role="region" aria-label={t(done ? 'erasure.done_title' : 'erasure.title')}>
	<div class="flex items-start justify-between gap-2">
		<h3 class="font-medium {done ? 'text-text' : 'text-danger'}">{t(done ? 'erasure.done_title' : 'erasure.title')}</h3>
		<button onclick={onclose} class="shrink-0 text-xs text-text-subtle hover:text-text">{t(done ? 'erasure.close' : 'erasure.cancel')}</button>
	</div>

	{#if notice === 'erased' && result}
		<p class="mt-2" role="status">{erasureDoneText(result.counts.entries, result.counts.memories)}</p>
		{#if result.left.entries + result.left.memories + result.left.legacyEntities > 0}
			<p class="mt-1 text-text-muted">{tf('erasure.left', { n: String(result.left.entries + result.left.memories + result.left.legacyEntities) })}</p>
		{/if}
		{#if !result.scrubbed}<p class="mt-1 text-text-muted">{t('erasure.not_scrubbed')}</p>{/if}
		{#if result.left.blocks.length > 0}<p class="mt-1 text-text-muted">{t('erasure.blocks')}</p>{/if}
		{@render notCovered(result.notCovered, result.setAsideCopies)}
	{:else}
		{#if notice === 'partial' && result}
			<p class="mt-2 text-danger" role="alert">{tf('erasure.partial', { step: t(`erasure.step.${result.failed ?? 'subject'}`) })}</p>
		{:else if notice && notice !== 'erased'}
			<p class="mt-2 text-danger" role="alert">{t(`erasure.${notice}`)}</p>
		{/if}

		{#if busy && !preview}
			<p class="mt-2 text-text-subtle">{t('common.loading')}</p>
		{:else if preview}
			<p class="mt-2 text-text-muted">{t('erasure.intro')}</p>

			<p class="mt-3 text-[10px] font-mono uppercase tracking-widest text-text-subtle">{t('erasure.bound')} ({bound.length})</p>
			{#if bound.length === 0}
				<p class="mt-1 text-xs text-text-subtle">{t('erasure.bound_none')}</p>
			{:else}
				<ul class="mt-1 space-y-1">
					{#each bound as row (row.id)}
						<li class="rounded-[var(--radius-sm)] bg-bg-muted px-2.5 py-1.5 text-xs text-text-muted">{row.text}</li>
					{/each}
				</ul>
			{/if}

			{#if mentions.length > 0}
				<p class="mt-3 text-[10px] font-mono uppercase tracking-widest text-text-subtle">{t('erasure.matches')} ({mentions.length})</p>
				<ul class="mt-1 space-y-1">
					{#each mentions as row (row.id)}
						<li>
							<label class="flex items-start gap-2 rounded-[var(--radius-sm)] bg-bg-muted px-2.5 py-1.5 text-xs text-text-muted">
								<input type="checkbox" checked={picked.has(row.id)} onchange={() => toggle(row.id)} class="mt-0.5" />
								<span>{row.text}</span>
							</label>
						</li>
					{/each}
				</ul>
			{/if}

			{#if preview.blocksMentioning.length > 0}
				<p class="mt-3 text-xs text-text-muted">{t('erasure.blocks')}</p>
			{/if}

			{#if (preview.plans ?? 0) > 0}
				<p class="mt-3 text-xs text-text-muted" data-testid="erasure-plans">{tf(preview.plans === 1 ? 'erasure.plans_one' : 'erasure.plans_many', { n: String(preview.plans) }) + ((preview.accessEnds ?? 0) > 0 ? ` ${t('erasure.access_ends')}` : '')}</p>
			{/if}

			{@render notCovered(preview.notCovered, preview.setAsideCopies)}

			<button onclick={confirm} disabled={busy}
				class="mt-3 w-full rounded-[var(--radius-md)] bg-danger px-3 py-2 text-sm text-white hover:opacity-90 disabled:opacity-50 transition-opacity">
				{busy ? t('common.loading') : notice === 'partial' ? t('erasure.retry') : t('erasure.confirm')}
			</button>
		{:else if notice === 'busy' || notice === 'failed'}
			<button onclick={() => load()} class="mt-2 text-xs underline">{t('erasure.retry')}</button>
		{/if}
	{/if}
</div>

{#snippet notCovered(keys: readonly string[], copies: readonly SetAsideCopy[] | null | undefined)}
	{@const setAside = setAsideCopiesNotice(copies, managedWayOut(), t)}
	<p class="mt-3 text-[10px] font-mono uppercase tracking-widest text-text-subtle">{t('erasure.not_covered')}</p>
	<ul class="mt-1 list-disc pl-4 text-xs text-text-muted">
		{#each keys as key (key)}<li>{t(`erasure.nc.${key}`)}</li>{/each}
		{#if setAside.length > 0}
			<li data-testid="erasure-set-aside">{#each noticeRun(setAside) as seg, j (j)}{#if 'mark' in seg}<code class="inline-block max-w-full rounded-[var(--radius-sm)] bg-border px-1 py-0.5 font-mono text-[11px] [overflow-wrap:anywhere]">{seg.mark}</code>{:else if 'mail' in seg}<a href="mailto:{seg.mail}" class="text-accent-text underline">{seg.mail}</a>{:else}{seg.text}{/if}{/each}</li>
		{/if}
	</ul>
{/snippet}

<script lang="ts">
	import { t } from '../i18n.svelte.js';
	import type { PromptSegment } from '../stores/chat.svelte.js';
	import { ANSWERED_STATE_KEY } from '../utils/answered-state.js';
	import { answeredLine } from '../utils/answered-line.js';
	import { VALUE_MARK_CLASS, boxedSegments, pieceParts, type BoxedSegment } from '../utils/value-box.js';

	interface Props {
		question: string;
		segments?: PromptSegment[] | undefined;
		state: 'allowed' | 'denied';
	}

	let { question, segments, state: decided }: Props = $props();

	const VALUE_CLASS = 'rounded-[var(--radius-sm)] border border-text-subtle bg-bg-muted px-1 font-mono';
	const line = $derived(answeredLine(segments));
	const whole = $derived(segments !== undefined && segments.length > 0 ? boxedSegments(segments) : [{ kind: 'frame' as const, text: question }]);
</script>

{#snippet value(seg: BoxedSegment)}<bdi data-prompt-value data-foreign-value dir="ltr" class={VALUE_CLASS}>{#if seg.marks?.open}<span class={VALUE_MARK_CLASS}>{seg.marks.open}</span>{/if}{#each pieceParts(seg.text, seg.quoted === true) as pp, k (k)}{#if pp.hidden}<span class={VALUE_MARK_CLASS}>{pp.text}</span>{:else}{pp.text}{/if}{/each}{#if seg.marks?.close}<span class={VALUE_MARK_CLASS}>{seg.marks.close}</span>{/if}</bdi>{/snippet}
{#snippet words(segs: readonly BoxedSegment[])}{#each segs as seg, i (i)}{#if seg.kind === 'value'}{@render value(seg)}{:else}{seg.text}{/if}{/each}{/snippet}

{#snippet mark()}
	<span aria-hidden="true" class={decided === 'allowed' ? 'text-success' : 'text-text-subtle'}>{decided === 'allowed' ? '\u2713' : '\u2717'}</span>
	<span class="shrink-0"><span class="text-text-muted font-medium" data-answered data-answered-state={decided}>{t(ANSWERED_STATE_KEY[decided])}</span><span class="group-open/answered:hidden">:</span></span>
{/snippet}

<!-- One line, so two questions of the same wording do not stand as two blocks; the whole text on a click.
     A question its line would not name in full stands whole. -->
{#if line}
<details class="group/answered min-w-0 flex-1" data-answered-line>
	<summary class="flex cursor-pointer list-none items-baseline gap-1 [&::-webkit-details-marker]:hidden">
		{@render mark()}
		<span class="min-w-0 truncate py-0.5 text-text-subtle group-open/answered:hidden" data-answered-about>{@render words(line)}</span>
		<svg xmlns="http://www.w3.org/2000/svg" class="h-3 w-3 shrink-0 self-center text-text-subtle group-open/answered:rotate-180" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M19 9l-7 7-7-7" /></svg>
	</summary>
	<div class="whitespace-pre-wrap pl-4 text-text-subtle [overflow-wrap:anywhere]" data-answered-whole>{@render words(whole)}</div>
</details>
{:else}
<div class="min-w-0 flex-1 text-text-subtle" data-answered-line>
	{@render mark()}
	<span class="whitespace-pre-wrap [overflow-wrap:anywhere]" data-answered-whole>{@render words(whole)}</span>
</div>
{/if}

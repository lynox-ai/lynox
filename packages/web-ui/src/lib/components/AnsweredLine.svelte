<script lang="ts">
	import { t } from '../i18n.svelte.js';
	import type { PromptSegment } from '../stores/chat.svelte.js';
	import { ANSWERED_STATE_KEY } from '../utils/answered-state.js';
	import { answeredLine } from '../utils/answered-line.js';
	import { VALUE_MARK_CLASS, boxedSegments, pieceParts, type BoxedSegment } from '../utils/value-box.js';
	import { valueDirection } from '../utils/value-breaks.js';

	interface Props {
		question: string;
		segments?: PromptSegment[] | undefined;
		state: 'allowed' | 'allowed-in-chat' | 'denied';
	}

	let { question, segments, state: decided }: Props = $props();

	const VALUE_CLASS = 'rounded-[var(--radius-sm)] border border-text-subtle bg-bg-muted px-1 font-mono';
	const line = $derived(answeredLine(question, segments));
	const whole = $derived(segments !== undefined && segments.length > 0 ? boxedSegments(segments) : [{ kind: 'frame' as const, text: question }]);
</script>

<!-- In the folded line a line break inside a value would read as a space, so it shows as a muted
     sign, read aloud as "line break", between the value's lines (U-775). The opened text keeps the
     break itself. -->
{#snippet piece(text: string, breaks: boolean)}{#if breaks}{#each text.split(/\r?\n/u) as part, j (j)}{#if j > 0}<span role="img" aria-label={t('chat.value_line_break')} class="mx-0.5 text-text-subtle" data-value-break>↵</span>{/if}{part}{/each}{:else}{text}{/if}{/snippet}
{#snippet value(seg: BoxedSegment, breaks: boolean)}<bdi data-prompt-value data-foreign-value dir={valueDirection(seg.text)} class={VALUE_CLASS}>{#if seg.marks?.open}<span class={VALUE_MARK_CLASS}>{seg.marks.open}</span>{/if}{#each pieceParts(seg.text, seg.quoted === true) as pp, k (k)}{#if pp.hidden}<span class={VALUE_MARK_CLASS}>{pp.text}</span>{:else}{@render piece(pp.text, breaks)}{/if}{/each}{#if seg.marks?.close}<span class={VALUE_MARK_CLASS}>{seg.marks.close}</span>{/if}</bdi>{/snippet}
{#snippet words(segs: readonly BoxedSegment[], breaks: boolean)}{#each segs as seg, i (i)}{#if seg.kind === 'value'}{@render value(seg, breaks)}{:else}{seg.text}{/if}{/each}{/snippet}

<!-- Four rows at most, so the next question below stays in reach; the whole text on a click, in a
     box that scrolls for the same reason. The values wrap, as the end of an address says whose it is. The rows' height holds a value's box, so no row shows half of the next. -->
<details class="group/answered min-w-0 flex-1" data-answered-line>
	<summary class="flex cursor-pointer list-none items-center gap-1 [&::-webkit-details-marker]:hidden">
		<span class="min-w-0 line-clamp-4 leading-6 text-text-subtle [overflow-wrap:anywhere]" data-answered-row-text><span aria-hidden="true" class={decided === 'denied' ? 'text-text-subtle' : 'text-success'}>{decided === 'denied' ? '\u2717' : '\u2713'}</span> <span class="text-text-muted font-medium" data-answered data-answered-state={decided}>{t(ANSWERED_STATE_KEY[decided])}</span><span class="group-open/answered:hidden">: <span data-answered-about>{@render words(line, true)}</span></span></span>
		<svg xmlns="http://www.w3.org/2000/svg" class="h-3 w-3 shrink-0 self-center text-text-subtle group-open/answered:rotate-180" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M19 9l-7 7-7-7" /></svg>
	</summary>
	<!-- A scrolling region takes the keyboard focus, so it can be scrolled without a pointer. -->
	<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
	<div role="region" aria-label={t(ANSWERED_STATE_KEY[decided])} tabindex="0" class="relative max-h-[30dvh] overflow-y-auto scrollbar-thin whitespace-pre-wrap pl-4 leading-6 text-text-subtle [overflow-wrap:anywhere]" data-answered-whole>{@render words(whole, false)}</div>
</details>

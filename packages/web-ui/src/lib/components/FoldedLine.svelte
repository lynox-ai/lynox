<script lang="ts">
	import { t } from '../i18n.svelte.js';
	import { VALUE_MARK_CLASS, pieceParts, type BoxedSegment } from '../utils/value-box.js';
	import { valueDirection } from '../utils/value-breaks.js';

	interface Props {
		/** The folded line of an answered question (`answeredLine`). */
		segs: readonly BoxedSegment[];
	}

	let { segs }: Props = $props();

	const VALUE_CLASS = 'rounded-[var(--radius-sm)] border border-text-subtle bg-bg-muted px-1 font-mono';
	/** The sign a value's line break shows as. */
	const BREAK_SIGN = '\u21B5';
</script>

<!-- One line, so a line break inside a value would read as a space. It shows as a sign between the
     value's lines, drawn by the style sheet and not as a character of the text, in the accent colour
     and the system's font, so no value can look like it: a value that itself holds the sign shows
     it as its code point. A screen reader reads "line break", with a space on either side, so the
     name never runs into the value's words. The answered line (AnsweredLine) and the bar between the
     click and the run's next output (ChatView) both draw their line with this. -->
{#snippet piece(text: string)}{#each text.split(/\r?\n/u) as part, j (j)}{#if j > 0}<span aria-hidden="true" class="mx-0.5 font-sans text-accent-text before:content-['↵']" data-value-break></span><span class="sr-only" data-value-break-name>{` ${t('chat.value_line_break')} `}</span>{/if}{#each part.split(BREAK_SIGN) as run, r (r)}{#if r > 0}<span class="font-sans" data-value-codepoint>U+21B5</span>{/if}{run}{/each}{/each}{/snippet}
{#snippet value(seg: BoxedSegment)}<bdi data-prompt-value data-foreign-value dir={valueDirection(seg.text)} class={VALUE_CLASS}>{#if seg.marks?.open}<span class={VALUE_MARK_CLASS}>{seg.marks.open}</span>{/if}{#each pieceParts(seg.text, seg.quoted === true) as pp, k (k)}{#if pp.hidden}<span class={VALUE_MARK_CLASS}>{pp.text}</span>{:else}{@render piece(pp.text)}{/if}{/each}{#if seg.marks?.close}<span class={VALUE_MARK_CLASS}>{seg.marks.close}</span>{/if}</bdi>{/snippet}{#each segs as seg, i (i)}{#if seg.block === true}<bdi data-prompt-value data-prompt-code dir="ltr">{seg.text}</bdi>{:else if seg.kind === 'value'}{@render value(seg)}{:else}{seg.text}{/if}{/each}

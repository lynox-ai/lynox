<script lang="ts">
	import { t } from '../i18n.svelte.js';
	import { printCodePoint } from '../hidden-chars.js';
	import { VALUE_BOX_NAME_KEY, VALUE_BOX_ROLE, VALUE_EDGE_CLOSE, VALUE_EDGE_OPEN, VALUE_MARK_CLASS, pieceParts, type BoxedSegment } from '../utils/value-box.js';
	import { valueDirection } from '../utils/value-breaks.js';

	interface Props {
		/** The folded line of an answered question (`answeredLine`). */
		segs: readonly BoxedSegment[];
	}

	let { segs }: Props = $props();

	const VALUE_CLASS = 'rounded-[var(--radius-sm)] border border-text-subtle bg-bg-muted px-1 font-mono';
	/** The character a value's line break used to show as; in a value it shows as its code point. */
	const BREAK_SIGN = '\u21B5';
	const BREAK_SIGN_SHOWN = printCodePoint(BREAK_SIGN, true);
	/** Around the sign's name, for a screen reader only: the name never runs into the value's words. */
	const NAME_SPACE = ' ';
</script>

<!-- One line, so a line break inside a value would read as a space. It shows as a sign between the
     value's lines: a drawing, not a character of the text, so a copy does not carry it, in the accent
     colour where the value's text is muted. A value that holds the character ↵ itself shows it as its
     code point (⟨U+21B5⟩), in the same accent colour; an arrow that only looks like it stays in the
     value's colour and font. A screen reader reads the sign as an image named "line break", with a
     space on either side, so the name never runs into the value's words. The answered line
     (AnsweredLine) and the bar between the click and the run's next output (ChatView) both draw
     their line with this. -->
{#snippet piece(text: string)}{#each text.split(/\r?\n/u) as part, j (j)}{#if j > 0}<span class="sr-only">{NAME_SPACE}</span><svg role="img" aria-label={t('chat.value_line_break')} xmlns="http://www.w3.org/2000/svg" class="mx-0.5 inline h-3 w-3 align-baseline text-accent-text" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5" data-value-break><path stroke-linecap="round" stroke-linejoin="round" d="M20 5v7a3 3 0 0 1-3 3H5m0 0 4-4m-4 4 4 4" /></svg><span class="sr-only">{NAME_SPACE}</span>{/if}{#each part.split(BREAK_SIGN) as run, r (r)}{#if r > 0}<span class="font-sans text-accent-text" data-value-codepoint>{BREAK_SIGN_SHOWN}</span>{/if}{run}{/each}{/each}{/snippet}
{#snippet value(seg: BoxedSegment)}<bdi role={VALUE_BOX_ROLE} aria-label={t(VALUE_BOX_NAME_KEY)} data-prompt-value data-foreign-value dir={valueDirection(seg.text)} class={VALUE_CLASS}><span class={VALUE_MARK_CLASS}>{VALUE_EDGE_OPEN}</span>{#if seg.marks?.open}<span class={VALUE_MARK_CLASS}>{seg.marks.open}</span>{/if}{#each pieceParts(seg.text, seg.quoted === true) as pp, k (k)}{#if pp.hidden}<span class={VALUE_MARK_CLASS}>{pp.text}</span>{:else}{@render piece(pp.text)}{/if}{/each}{#if seg.marks?.close}<span class={VALUE_MARK_CLASS}>{seg.marks.close}</span>{/if}<span class={VALUE_MARK_CLASS}>{VALUE_EDGE_CLOSE}</span></bdi>{/snippet}{#each segs as seg, i (i)}{#if seg.block === true}<bdi data-prompt-value data-prompt-code dir="ltr">{seg.text}</bdi>{:else if seg.kind === 'value'}{@render value(seg)}{:else}{seg.text}{/if}{/each}

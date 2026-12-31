<script lang="ts">
	import { getLocale, t, type Locale } from '../i18n.svelte.js';
	import { getLinkPolicy, type PromptSegment } from '../stores/chat.svelte.js';
	import { uncheckedWordsIn } from '../stores/link-policy.js';
	import { insertChecked } from '../utils/allowed-targets.js';
	import { renderPromptSegments } from '../utils/prompt-markdown.js';
	import { ANSWERED_STATE_KEY } from '../utils/answered-state.js';
	import { answeredLine } from '../utils/answered-line.js';
	import { splitPromptHead } from '../utils/prompt-head.js';
	import { VALUE_MARK_CLASS, pieceParts, type BoxedSegment } from '../utils/value-box.js';
	import { valueDirection } from '../utils/value-breaks.js';

	interface Props {
		question: string;
		segments?: PromptSegment[] | undefined;
		/** The engine's own line for the answered question, sent live with it (`answeredLine`). */
		ownLine?: PromptSegment[] | undefined;
		state: 'allowed' | 'allowed-in-chat' | 'denied';
		/** The language the card was asked in: a link it names is checked in that language, as on the card. */
		lang?: Locale | undefined;
		/** The card drew its question as markdown (a tool's consent). The engine's own confirmations
		 *  (guard, deep) draw it as written: its head, then one line per line, a value boxed, the lines of
		 *  a code block of the engine's on one ground without a box (PromptQuestionField). */
		markdown?: boolean | undefined;
	}

	let { question, segments, ownLine, state: decided, lang, markdown }: Props = $props();

	const VALUE_CLASS = 'rounded-[var(--radius-sm)] border border-text-subtle bg-bg-muted px-1 font-mono';
	/** A line of the engine's code block, as on the card (PromptQuestionField's BLOCK_LINE_CLASS). */
	const BLOCK_LINE_CLASS = 'block font-mono bg-bg-muted border-l-2 border-border px-2';
	/** Ends a line that is not the last, so a copy keeps the break (as PromptQuestionField). */
	const LINE_END = '\n';
	const line = $derived(answeredLine(question, segments, ownLine));
	const hasSegments = $derived(segments !== undefined && segments.length > 0);
	/** The opened text in the shape the open card had. A card drawn as markdown: its renderer,
	 *  its links checked as there. The engine's own confirmation: the card's split into head, lines and
	 *  code block (`splitPromptHead`). Without segments it stays as written: the web UI cannot tell a
	 *  markdown mark from a name (`__init__.py`). */
	const rendered = $derived(markdown === true && hasSegments && segments !== undefined ? renderPromptSegments(segments) : null);
	const split = $derived(splitPromptHead(question, segments));
</script>

<!-- In the folded line a line break inside a value would read as a space, so it shows as a muted
     sign, read aloud as "line break", between the value's lines. The opened text written as
     the engine's confirmation keeps the break itself; drawn as markdown, it follows the card's renderer. -->
{#snippet piece(text: string, breaks: boolean)}{#if breaks}{#each text.split(/\r?\n/u) as part, j (j)}{#if j > 0}<span role="img" aria-label={t('chat.value_line_break')} class="mx-0.5 text-text-subtle" data-value-break>↵</span>{/if}{part}{/each}{:else}{text}{/if}{/snippet}
{#snippet value(seg: BoxedSegment, breaks: boolean)}<bdi data-prompt-value data-foreign-value dir={valueDirection(seg.text)} class={VALUE_CLASS}>{#if seg.marks?.open}<span class={VALUE_MARK_CLASS}>{seg.marks.open}</span>{/if}{#each pieceParts(seg.text, seg.quoted === true) as pp, k (k)}{#if pp.hidden}<span class={VALUE_MARK_CLASS}>{pp.text}</span>{:else}{@render piece(pp.text, breaks)}{/if}{/each}{#if seg.marks?.close}<span class={VALUE_MARK_CLASS}>{seg.marks.close}</span>{/if}</bdi>{/snippet}
{#snippet words(segs: readonly BoxedSegment[], breaks: boolean)}{#each segs as seg, i (i)}{#if seg.block === true}<bdi data-prompt-value data-prompt-code dir="ltr">{seg.text}</bdi>{:else if seg.kind === 'value'}{@render value(seg, breaks)}{:else}{seg.text}{/if}{/each}{/snippet}

<!-- Four rows at most, so the next question below stays in reach; the whole text on a click, in a
     box that scrolls for the same reason. The values wrap, as the end of an address says whose it is. The rows' height holds a value's box, so no row shows half of the next. -->
<details class="group/answered min-w-0 flex-1" data-answered-line>
	<summary class="flex cursor-pointer list-none items-center gap-1 [&::-webkit-details-marker]:hidden">
		<span class="min-w-0 line-clamp-4 leading-6 text-text-subtle [overflow-wrap:anywhere]" data-answered-row-text><span aria-hidden="true" class={decided === 'denied' ? 'text-text-subtle' : 'text-success'}>{decided === 'denied' ? '\u2717' : '\u2713'}</span> <span class="text-text-muted font-medium" data-answered data-answered-state={decided}>{t(ANSWERED_STATE_KEY[decided])}</span><span class="group-open/answered:hidden">: <span data-answered-about>{@render words(line, true)}</span></span></span>
		<svg xmlns="http://www.w3.org/2000/svg" class="h-3 w-3 shrink-0 self-center text-text-subtle group-open/answered:rotate-180" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M19 9l-7 7-7-7" /></svg>
	</summary>
	<!-- A scrolling region takes the keyboard focus, so it can be scrolled without a pointer. -->
	{#if rendered !== null}
	<!-- Filled by insertChecked: renderPromptSegments (utils/prompt-markdown.ts), its links checked on the inserted nodes, as on the card.
	     A link that passed has the card's look (the link rule on the card's question box in ChatView); that rule is scoped to ChatView and does not reach here.
	     The region does not carry the card box's mark: ChatView looks the open card's box up by it. -->
	<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
	<div role="region" aria-label={t(ANSWERED_STATE_KEY[decided])} tabindex="0" class="relative max-h-[30dvh] overflow-y-auto scrollbar-thin pl-4 leading-6 text-text-subtle [overflow-wrap:anywhere] [&_strong]:text-text-muted [&_blockquote]:border-l-2 [&_blockquote]:border-accent/30 [&_blockquote]:pl-3 [&_blockquote]:my-1 [&_p]:my-1 [&_pre]:max-w-full [&_pre]:[white-space:break-spaces] [&_a[href]]:text-accent-text [&_a[href]]:underline [&_a[href]]:decoration-current [&_a[href]]:decoration-1 [&_a[href]]:underline-offset-2 [&_a[href]:hover]:decoration-2 [&_a[href]_strong]:text-inherit" data-answered-whole use:insertChecked={{ html: rendered, links: getLinkPolicy(), words: uncheckedWordsIn(lang ?? getLocale()) }}></div>
	{:else}
	<!-- As the card's field: its head, then a line per line (a line that is not the last ends in a
	     newline, an empty one is a break), the lines of the engine's code block on one ground. -->
	<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
	<div role="region" aria-label={t(ANSWERED_STATE_KEY[decided])} tabindex="0" class="relative max-h-[30dvh] overflow-y-auto scrollbar-thin [white-space:break-spaces] pl-4 leading-6 text-text-subtle [overflow-wrap:anywhere]" data-answered-whole>{#if split.head.length > 0}<span data-prompt-head class="block">{@render words(split.head, false)}</span>{/if}{#each split.lines as ln, i (i)}<span data-prompt-line data-prompt-block-line={split.block.at(i) === true ? '' : undefined} class={split.block.at(i) === true ? BLOCK_LINE_CLASS : 'block'}>{#if ln.length === 0}<br />{:else}{@render words(ln, false)}{#if i < split.lines.length - 1}{LINE_END}{/if}{/if}</span>{/each}</div>
	{/if}
</details>

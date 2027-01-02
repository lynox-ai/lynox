<script lang="ts">
	import { getLocale, t, tIn, type Locale } from '../i18n.svelte.js';
	import { getLinkPolicy, type PromptSegment } from '../stores/chat.svelte.js';
	import { uncheckedWordsIn } from '../stores/link-policy.js';
	import { insertChecked } from '../utils/allowed-targets.js';
	import { renderPromptSegments } from '../utils/prompt-markdown.js';
	import { VALUE_BOX_NAME_KEY } from '../utils/value-box.js';
	import { ANSWERED_STATE_KEY } from '../utils/answered-state.js';
	import { answeredLine } from '../utils/answered-line.js';
	import { splitPromptHead } from '../utils/prompt-head.js';
	import FoldedLine from './FoldedLine.svelte';
	import PromptParts from './PromptParts.svelte';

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
		/** Answered first in another tab or on another device: the state is the recorded one, and a word says so. */
		elsewhere?: boolean | undefined;
	}

	let { question, segments, ownLine, state: decided, lang, markdown, elsewhere }: Props = $props();
	const uid = $props.id();
	/** The summary's name: the state alone (and the word that another tab answered), never the folded
	 *  line. A name made from the summary's content would flatten each value's box and the break's
	 *  drawing into words that a value's text can spell. The line stays in the accessibility tree as
	 *  the summary's content, each box its own group (FoldedLine); a screen reader that reads a summary
	 *  as a button reads its name only, so there the folded line is not heard before the text is opened,
	 *  where the whole question stands. That trade is on purpose: it fails safe. */
	/** Each value box's name, in the language the question was asked in (as on the card). */
	const boxName = $derived(tIn(lang ?? getLocale(), VALUE_BOX_NAME_KEY));
	const summaryName = $derived(elsewhere ? `${uid}-state ${uid}-elsewhere` : `${uid}-state`);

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
	const rendered = $derived(markdown === true && hasSegments && segments !== undefined ? renderPromptSegments(segments, boxName) : null);
	const split = $derived(splitPromptHead(question, segments));
	/** A question without segments, which only an older engine sends, stands as one text, as it did
	 *  before the card's shape came here: a line break it ends on adds no empty row. */
	const asWritten = $derived(question.replace(/[\r\n]+$/u, ''));
</script>

<!-- The folded line draws a line break inside a value as a sign (FoldedLine). The opened text
     written as the engine's confirmation keeps the break itself and wraps as the card does
     (PromptParts); drawn as markdown, it follows the card's renderer. -->
<!-- Four rows at most, so the next question below stays in reach; the whole text on a click, in a
     box that scrolls for the same reason. The values wrap, as the end of an address says whose it is. The rows' height holds a value's box, so no row shows half of the next. -->
<details class="group/answered min-w-0 flex-1" data-answered-line>
	<summary aria-labelledby={summaryName} class="flex cursor-pointer list-none items-center gap-1 [&::-webkit-details-marker]:hidden">
		<span class="min-w-0 line-clamp-4 leading-6 text-text-subtle [overflow-wrap:anywhere]" data-answered-row-text><span aria-hidden="true" class={decided === 'denied' ? 'text-text-subtle' : 'text-success'}>{decided === 'denied' ? '\u2717' : '\u2713'}</span> <span id="{uid}-state" class="text-text-muted font-medium" data-answered data-answered-state={decided}>{t(ANSWERED_STATE_KEY[decided])}</span>{#if elsewhere}<span id="{uid}-elsewhere" class="text-text-subtle" data-answered-elsewhere>{t('chat.answered_elsewhere')}</span>{/if}<span class="group-open/answered:hidden">: <span data-answered-about><FoldedLine segs={line} /></span></span></span>
		<svg xmlns="http://www.w3.org/2000/svg" class="h-3 w-3 shrink-0 self-center text-text-subtle group-open/answered:rotate-180" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M19 9l-7 7-7-7" /></svg>
	</summary>
	<!-- A scrolling region takes the keyboard focus, so it can be scrolled without a pointer. -->
	{#if rendered !== null}
	<!-- Filled by insertChecked: renderPromptSegments (utils/prompt-markdown.ts), its links checked on the inserted nodes, as on the card.
	     A link that passed has the card's look (the link rule on the card's question box in ChatView); that rule is scoped to ChatView and does not reach here.
	     The region does not carry the card box's mark: ChatView looks the open card's box up by it. -->
	<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
	<div role="region" aria-label={t(ANSWERED_STATE_KEY[decided])} tabindex="0" class="relative max-h-[30dvh] overflow-y-auto scrollbar-thin pl-4 leading-6 text-text-subtle [overflow-wrap:anywhere] [&_strong]:text-text-muted [&_blockquote]:border-l-2 [&_blockquote]:border-accent/30 [&_blockquote]:pl-3 [&_blockquote]:my-1 [&_p]:my-1 [&_pre]:max-w-full [&_pre]:[white-space:break-spaces] [&_a[href]]:text-accent-text [&_a[href]]:underline [&_a[href]]:decoration-current [&_a[href]]:decoration-1 [&_a[href]]:underline-offset-2 [&_a[href]:hover]:decoration-2 [&_a[href]_strong]:text-inherit" data-answered-whole use:insertChecked={{ html: rendered, links: getLinkPolicy(), words: uncheckedWordsIn(lang ?? getLocale()) }}></div>
	{:else if !hasSegments}
	<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
	<div role="region" aria-label={t(ANSWERED_STATE_KEY[decided])} tabindex="0" class="relative max-h-[30dvh] overflow-y-auto scrollbar-thin [white-space:break-spaces] pl-4 leading-6 text-text-subtle [overflow-wrap:anywhere]" data-answered-whole>{asWritten}</div>
	{:else}
	<!-- As the card's field: its head, then a line per line (a line that is not the last ends in a
	     newline, an empty one is a break), the lines of the engine's code block on one ground, each
	     part wrapped as on the card (PromptParts). -->
	<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
	<div role="region" aria-label={t(ANSWERED_STATE_KEY[decided])} tabindex="0" class="relative max-h-[30dvh] overflow-y-auto scrollbar-thin [white-space:break-spaces] pl-4 leading-6 text-text-subtle [overflow-wrap:anywhere]" data-answered-whole>{#if split.head.length > 0}<span data-prompt-head class="block"><PromptParts segs={split.head} {boxName} /></span>{/if}{#each split.lines as ln, i (i)}<span data-prompt-line data-prompt-block-line={split.block.at(i) === true ? '' : undefined} class={split.block.at(i) === true ? BLOCK_LINE_CLASS : 'block'}>{#if ln.length === 0}<br />{:else}<PromptParts segs={ln} {boxName} />{#if i < split.lines.length - 1}{LINE_END}{/if}{/if}</span>{/each}</div>
	{/if}
</details>

<script lang="ts">
	import { untrack } from 'svelte';
	import { getLocale, tIn, tfIn, type Locale } from '../i18n.svelte.js';
	import { prefersReducedMotion, scrollBehaviorForMotion } from '../utils/pipeline-status.js';
	import { linesBelow, promptFieldTooLow } from '../utils/prompt-head.js';
	import { VALUE_BOX_CLASS, VALUE_MARK_CLASS, VALUE_PIECE_CLASS, VALUE_TAIL_CLASS, boxedTails, pieceParts, valueBoxRuns, type BoxedSegment, type TailedSegment } from '../utils/value-box.js';
	import { hyphenGlued, valueDirection } from '../utils/value-breaks.js';

	interface Props {
		/** The opening, as segments; stays in view, never scrolls. A short value in it stays a value. */
		head: BoxedSegment[];
		/** The question's lines below the head, each as its segments; only these scroll. */
		lines: BoxedSegment[][];
		/** For each of `lines`: whether it is a line of the engine's code block (`splitPromptHead`). */
		block?: boolean[];
		/** Set when there is no room for about four lines: the card then keeps its height. */
		tooLow?: boolean;
		/** The language of the confirmation this field shows; its own words follow it. Absent: the page's. */
		locale?: Locale | undefined;
	}

	let { head, lines, block = [], tooLow = $bindable(false), locale }: Props = $props();
	const lang = $derived(locale ?? getLocale());

	/** A line of the engine's code block: the block's lines stand together on one ground with a bar
	 *  on the left, in a fixed-width font, so the block reads as one, apart from the system's words. */
	const BLOCK_LINE_CLASS = 'block font-mono bg-bg-muted border-l-2 border-border px-2';

	/** Ends a line of the field that is not the last, so a copy keeps the break (see the markup). */
	const LINE_END = '\n';

	let field = $state<HTMLElement | null>(null);
	let fade = $state<HTMLElement | null>(null);
	/** Lines of the value not wholly in view below the field's edge. */
	let below = $state(0);

	const label = $derived(below === 1 ? tIn(lang, 'common.read_more_lines_one') : tfIn(lang, 'common.read_more_lines', { n: String(below) }));

	function measure(): void {
		const el = field;
		if (!el) return;
		const bottom = el.getBoundingClientRect().bottom;
		const lineHeight = parseFloat(getComputedStyle(el).lineHeight) || 22;
		below = linesBelow([...el.querySelectorAll<HTMLElement>('[data-prompt-line]')].map((l) => { const r = l.getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; }), bottom, lineHeight);
		const stack = el.closest<HTMLElement>('[data-chat-stack]');
		const over = stack ? stack.scrollHeight - stack.clientHeight : 0;
		tooLow = promptFieldTooLow(el, over, lineHeight, tooLow);
	}

	let frame = 0;
	function schedule(): void {
		if (typeof requestAnimationFrame === 'undefined') { measure(); return; }
		cancelAnimationFrame(frame);
		frame = requestAnimationFrame(measure);
	}

	$effect(() => {
		const el = field;
		void lines;
		void head;
		if (!el) return;
		untrack(measure);
		const stack = el.closest<HTMLElement>('[data-chat-stack]');
		const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => schedule());
		ro?.observe(el);
		// A field held at its full height does not change size when only its lines do (the font
		// arriving, say), so each line is watched too.
		for (const line of el.querySelectorAll<HTMLElement>('[data-prompt-line]')) ro?.observe(line);
		if (stack) ro?.observe(stack);
		window.addEventListener('resize', schedule);
		return () => {
			ro?.disconnect();
			window.removeEventListener('resize', schedule);
			if (typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(frame);
			tooLow = false;
		};
	});

	/** On to the first line not wholly seen above the fade: it stands whole at the top after, so no
	 *  line is only ever seen cut or under the fade. A line that already starts at or above the top
	 *  (one long value wrapped over many screen lines) is read on by whole screen lines, counted from
	 *  its own top, so the screen line cut by the edge or the fade stands whole at the top after. */
	function readOn(): void {
		const el = field;
		if (!el) return;
		const lineHeight = parseFloat(getComputedStyle(el).lineHeight) || 22;
		const fadeHeight = fade?.offsetHeight ?? 0;
		const top = el.getBoundingClientRect().top;
		const seenTo = top + el.clientHeight - fadeHeight;
		let step = 0;
		for (const line of el.querySelectorAll<HTMLElement>('[data-prompt-line]')) {
			const box = line.getBoundingClientRect();
			if (box.bottom > seenTo + 0.5) {
				step = box.top - top;
				if (step < 0.5) step += Math.max(1, Math.floor((seenTo - box.top + 0.5) / lineHeight)) * lineHeight;
				break;
			}
		}
		if (step < 0.5) step = Math.max(lineHeight, el.clientHeight - Math.max(lineHeight, fadeHeight));
		el.scrollBy({ top: step, behavior: scrollBehaviorForMotion(prefersReducedMotion()) });
	}
</script>

<!-- Every value, in the head and in the field, stands in the same box as every value of a question
     (`renderPromptSegments`): set apart from the system's words, one unit that breaks only between
     its pieces, and the frame's pair of marks around it moved inside, read only by a screen reader
     and in a copy. A full stop or a question mark of the frame right after a box stands with it in
     one row (`boxedTails`). Rendered as elements, not markup, so nothing in a value is ever read as
     HTML. The text of the engine's code block has no box: the block is what sets it apart, its lines
     on one ground (`BLOCK_LINE_CLASS`), the value as text, three backticks in it included. -->
{#snippet box(seg: BoxedSegment)}<bdi data-prompt-value data-foreign-value dir={valueDirection(seg.text)} class={VALUE_BOX_CLASS}>{#if seg.marks?.open}<span class={VALUE_MARK_CLASS}>{seg.marks.open}</span>{/if}{#each valueBoxRuns(seg.text) as run, r (r)}{#if run.kind === 'space'}{run.text}{:else}{#each run.pieces as piece, p (p)}{#if p > 0}<wbr />{/if}<span class={VALUE_PIECE_CLASS}>{#each pieceParts(piece, seg.quoted === true) as pp, k (k)}{#if pp.hidden}<span class={VALUE_MARK_CLASS}>{pp.text}</span>{:else}{#each hyphenGlued(pp.text) as g, h (h)}{#if g.glued}<span data-hyphen-glued class="whitespace-nowrap">{g.text}</span>{:else}{g.text}{/if}{/each}{/if}{/each}</span>{/each}{/if}{/each}{#if seg.marks?.close}<span class={VALUE_MARK_CLASS}>{seg.marks.close}</span>{/if}</bdi>{/snippet}{#snippet code(seg: BoxedSegment)}<bdi data-prompt-value data-prompt-code dir="ltr">{seg.text}</bdi>{/snippet}{#snippet part(b: TailedSegment)}{#if b.seg.block === true}{@render code(b.seg)}{b.tail}{:else if b.seg.kind === 'value'}{#if b.tail !== ''}<span data-value-tail class={VALUE_TAIL_CLASS}>{@render box(b.seg)}{b.tail}</span>{:else}{@render box(b.seg)}{/if}{:else}{b.seg.text}{/if}{/snippet}

<!-- The question opens with its head, which never scrolls; below it the value's lines scroll in
     their own field. While lines lie below the field's edge, a fade on the field and a button on its
     own row under it say how many; the button never covers a line, so the end of a command stays
     readable.
     A line that is not the last ends in a newline. The line is a block and shows nothing more, but a
     copy keeps the break: Firefox runs a boxed value at the end of a line into the next line without
     it. An empty line has none, its break is already there. -->
<div data-prompt-question class="relative flex min-h-0 min-w-0 flex-1 flex-col text-sm text-text-muted font-sans leading-relaxed">
	{#if head.length > 0}
		<div data-prompt-head class="shrink-0 [white-space:break-spaces] [overflow-wrap:anywhere]">{#each boxedTails(head) as b, i (i)}{@render part(b)}{/each}</div>
	{/if}
	<div class="relative flex min-h-0 flex-1 flex-col">
		<pre data-prompt-field bind:this={field} onscroll={schedule} class="relative min-h-0 flex-1 max-h-64 overflow-y-auto scrollbar-thin [white-space:break-spaces] font-sans [overflow-wrap:anywhere]">{#each lines as line, i (i)}<span data-prompt-line data-prompt-block-line={block.at(i) === true ? '' : undefined} class={block.at(i) === true ? BLOCK_LINE_CLASS : 'block'}>{#if line.length === 0}<br />{:else}{#each boxedTails(line) as b, j (j)}{@render part(b)}{/each}{#if i < lines.length - 1}{LINE_END}{/if}{/if}</span>{/each}</pre>
		{#if below > 0}
			<div data-prompt-fade bind:this={fade} class="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-bg-subtle to-transparent"></div>
		{/if}
	</div>
	{#if below > 0}
		<div class="flex shrink-0 justify-end pt-1">
			<button data-prompt-read-more type="button" onclick={readOn} class="whitespace-nowrap rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-0.5 text-xs text-text-muted hover:text-text">{label} <span aria-hidden="true">↓</span></button>
		</div>
	{/if}
</div>

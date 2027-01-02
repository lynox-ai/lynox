<script lang="ts">
	import { getLocale, tIn } from '../i18n.svelte.js';
	import Icon from '../primitives/Icon.svelte';
	import { askedSentence } from '../utils/answered-line.js';
	import { isGuardConsent } from '../utils/consent-buttons.js';
	import { barPieces, promptBarSegments } from '../utils/prompt-bar.js';
	import { VALUE_BOX_NAME_KEY, VALUE_BOX_ROLE, VALUE_EDGE_CLOSE, VALUE_EDGE_OPEN, VALUE_MARK_CLASS, pieceParts, type BoxedSegment } from '../utils/value-box.js';
	import { valueDirection } from '../utils/value-breaks.js';
	import type { PendingPromptHead } from '../stores/chat.svelte.js';
	import { findPromptFormByKind, formatRunElapsed, prefersReducedMotion, promptAnchorShown, promptFormInView, promptQuestionElement, scrollBehaviorForMotion, type PromptFormSight } from '../utils/pipeline-status.js';

	interface Props {
		prompt: PendingPromptHead;
		/** Total prompts the active run has fired. >1 → counter is shown. */
		promptCount: number;
		/** Epoch ms when the active run started. Used for the "Run läuft seit X" hint. */
		runStartedAt: number | null;
		/** Refuses the question with this id, on the card's own path. */
		onDeny?: ((promptId: string) => void) | undefined;
	}

	let { prompt, promptCount, runStartedAt, onDeny }: Props = $props();

	// The bar speaks the language of the confirmation it stands for, as its card does; any other
	// question, the page's.
	const lang = $derived(prompt.consentLanguage ?? getLocale());
	const t = (key: string): string => tIn(lang, key);

	/** The value box of the card, in the bar's row: past the room its piece has, it ends in its own …
	 *  inside its border. */
	const BAR_VALUE_CLASS = 'min-w-0 truncate rounded-[var(--radius-sm)] border border-text-subtle bg-bg-muted px-1 font-mono';
	// The engine's yes/no confirmation: the sentence it asks, so its values keep the room the reasons
	// after it would take; those stand on the card.
	const asked = $derived(prompt.kind === 'permission' && isGuardConsent(prompt.consent) ? askedSentence(prompt.segments) : undefined);
	const pieces = $derived(prompt.kind === 'permission' ? barPieces(asked ?? promptBarSegments(prompt.segments ?? [{ kind: 'frame', text: prompt.question }])) : []);

	// "Deny" stands here only for the engine's own yes/no confirmation, by its marker, never by the
	// words of the options. There is no "Allow": the bar cuts values short and leaves blocks out, and
	// it shows exactly when the card with the whole text is off screen.
	const deniable = $derived(onDeny !== undefined && prompt.kind === 'permission' && isGuardConsent(prompt.consent) && prompt.promptId !== undefined);

	// The row leaves out whole words, so it says itself that the question goes on.
	let row = $state<HTMLElement>();
	let cut = $state(false);
	$effect(() => {
		const el = row;
		void pieces;
		if (!el) return;
		const measure = (): void => { cut = el.scrollHeight > el.clientHeight + 1; };
		measure();
		if (typeof ResizeObserver === 'undefined') return;
		const ro = new ResizeObserver(measure);
		ro.observe(el);
		return () => ro.disconnect();
	});

	/** The id is read from the button pressed, which holds the question it was drawn for. */
	function deny(e: MouseEvent & { currentTarget: HTMLButtonElement }): void {
		const shownFor = e.currentTarget.dataset['promptId'];
		if (shownFor !== undefined) onDeny?.(shownFor);
	}

	// Tick for elapsed-time display. Every 30s matches the user-facing
	// precision (seconds → minutes). Cleared on unmount.
	let now = $state(Date.now());
	$effect(() => {
		const id = setInterval(() => { now = Date.now(); }, 30_000);
		return () => clearInterval(id);
	});

	const elapsedRaw = $derived(formatRunElapsed(runStartedAt, now));
	const elapsed = $derived(
		elapsedRaw === null
			? null
			: elapsedRaw.unit === 'seconds'
				? t('prompt_anchor.duration_seconds').replace('{n}', String(elapsedRaw.value))
				: t('prompt_anchor.duration_minutes').replace('{n}', String(elapsedRaw.value)),
	);
	const showCounter = $derived(promptCount > 1);
	const counterLabel = $derived(t('prompt_anchor.question_n').replace('{n}', String(promptCount)));
	const runForLabel = $derived(elapsed ? t('prompt_anchor.run_for').replace('{duration}', elapsed) : null);

	// The bar points to a question that is off screen. While the question's opening line is on screen it
	// shows the question once, there; the bar would only repeat it. The card sits in the scrolling stack
	// above the input, which never lets the whole card leave — so the measure is where the QUESTION opens
	// (`promptQuestionElement`) inside the visible part of that stack. It is read on every scroll and
	// resize, when the stack's content changes (which also finds the next question's card) and when the
	// stack or the card changes size. An IntersectionObserver reports only threshold crossings and misses
	// a card taller than its stack scrolling under its own top.
	// Keyed on the question's kind and id, not the prop object: the head is rebuilt whenever any field of
	// the pending question changes, and re-measuring from scratch on each would blink the bar.
	const promptKind = $derived(prompt.kind);
	const promptKey = $derived(prompt.promptId ?? prompt.question);
	let sight = $state<PromptFormSight>({ kind: 'seen', inView: true });
	const shown = $derived(promptAnchorShown(sight));
	$effect(() => {
		const kind = promptKind;
		void promptKey;
		if (typeof document === 'undefined' || typeof window === 'undefined' || typeof MutationObserver === 'undefined') {
			sight = { kind: 'unobservable' };
			return;
		}
		const stack = document.querySelector<HTMLElement>('[data-chat-stack]');
		const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => schedule());
		let watched: HTMLElement | null = null;
		let frame = 0;
		let last: boolean | 'absent' | null = null;
		const measure = (): void => {
			frame = 0;
			const el = findPromptFormByKind(document, kind);
			if (el !== watched) {
				if (watched) ro?.unobserve(watched);
				if (el) ro?.observe(el);
				watched = el;
			}
			// Compared against `last`, never against `sight`: reading `sight` here would make it a
			// dependency of this effect, and every change of view would tear the listeners down.
			if (!el || !stack) { if (last !== 'absent') { last = 'absent'; sight = { kind: 'absent' }; } return; }
			const view = stack.getBoundingClientRect();
			const inView = promptFormInView(promptQuestionElement(el).getBoundingClientRect(), Math.max(view.top, 0), Math.min(view.bottom, window.innerHeight));
			if (last !== inView) { last = inView; sight = { kind: 'seen', inView }; }
		};
		function schedule(): void { if (frame === 0) frame = requestAnimationFrame(measure); }
		measure();
		const mo = new MutationObserver(schedule);
		mo.observe(stack ?? document.body, { childList: true, subtree: true, characterData: true });
		if (stack) ro?.observe(stack);
		// Scroll does not bubble; captured at the document it is seen for the stack and the page alike.
		document.addEventListener('scroll', schedule, { capture: true, passive: true });
		window.addEventListener('resize', schedule, { passive: true });
		return () => {
			mo.disconnect();
			ro?.disconnect();
			document.removeEventListener('scroll', schedule, { capture: true });
			window.removeEventListener('resize', schedule);
			if (frame !== 0) cancelAnimationFrame(frame);
		};
	});

	function expandInlinePrompt(): void {
		if (typeof document === 'undefined') return;
		const el = findPromptFormByKind(document, prompt.kind);
		if (!el) return;
		// Scrolls the stack alone, to where the question opens — not `scrollIntoView`, which moves every
		// scrolling ancestor (on a phone with the keyboard open, the page itself). To the card's top, not
		// centred: a card taller than its stack would keep the question cut off and this bar on screen.
		const stack = el.closest<HTMLElement>('[data-chat-stack]');
		if (stack) {
			// To the card's own top: its padding and the workflow line above the question come along.
			const top = stack.scrollTop + el.getBoundingClientRect().top - stack.getBoundingClientRect().top;
			stack.scrollTo({ top: Math.max(0, top), behavior: scrollBehaviorForMotion(prefersReducedMotion()) });
		}
		el.focus({ preventScroll: true });
	}
</script>

<!-- A value in its box: the frame's marks moved into it and its escapes are read only by a
     screen reader and kept in a copy (as on the card, PromptQuestionField). The box is its own group,
     named in the question's language, with its edges ⟦ ⟧ for a screen reader and a copy (`VALUE_BOX_ROLE`). -->
{#snippet value(seg: BoxedSegment)}<bdi role={VALUE_BOX_ROLE} aria-label={t(VALUE_BOX_NAME_KEY)} data-prompt-value data-foreign-value dir={valueDirection(seg.text)} class={BAR_VALUE_CLASS}><span class={VALUE_MARK_CLASS}>{VALUE_EDGE_OPEN}</span>{#if seg.marks?.open}<span class={VALUE_MARK_CLASS}>{seg.marks.open}</span>{/if}{#each pieceParts(seg.text, seg.quoted === true) as pp, k (k)}{#if pp.hidden}<span class={VALUE_MARK_CLASS}>{pp.text}</span>{:else}{pp.text}{/if}{/each}{#if seg.marks?.close}<span class={VALUE_MARK_CLASS}>{seg.marks.close}</span>{/if}<span class={VALUE_MARK_CLASS}>{VALUE_EDGE_CLOSE}</span></bdi>{/snippet}

{#if shown}
<div
	class="prompt-anchor border-t border-accent/30 bg-accent/5 px-4 py-2"
	role="region"
	data-prompt-anchor
	aria-label={t('prompt_anchor.aria_label')}
>
	<!-- On a phone the question has the first row to itself, the workflow's name and the buttons the second. -->
	<div class="max-w-3xl mx-auto flex items-center gap-2 min-w-0 max-md:flex-wrap">
	<div class="flex min-w-0 items-center gap-2 max-md:basis-full">
		<Icon name="chat" size="xs" class="flex-shrink-0" />
		<!-- A confirmation as one row of words: its frame without markdown marks and without the blocks it
		     opens, each value of its own lines in its box and as written (`promptBarSegments`). Other
		     questions are plain text on their card too, and so is a confirmation that reads as nothing.
		     The pieces wrap: what does not fit goes to the next row, which is cut off (every piece is a
		     line high plus a box's top and bottom border, a word's or a label's border unseen, so no sliver of the
		     next row shows under a row of words), so a word or a label with its value leaves whole.
		     A value's piece takes its label and a few characters' room to start with and grows to its
		     text where the row has room; past that the box ends in its own … within its border. The tags
		     run on without white space between them: any would show as a space in the row. -->
		{#if pieces.length > 0}
			<span bind:this={row} data-prompt-anchor-question class="flex min-w-0 flex-wrap items-baseline overflow-hidden max-h-[calc(1lh+2px)] text-xs md:text-sm text-text font-medium">{#each pieces as piece, i (i)}{#if piece.kind === 'value'}<span class="flex min-w-0 grow max-w-max" style:flex-basis="{piece.lead.length + 7}ch">{#if piece.lead}<span class="shrink-0 whitespace-pre border-y border-transparent">{piece.lead}</span>{/if}{@render value(piece.seg)}</span>{:else}<span class="shrink-0 whitespace-pre border-y border-transparent">{piece.text}</span>{/if}{/each}</span>
			<!-- Always in the row, so that showing it never changes what fits. -->
			<span data-prompt-anchor-cut={cut} class="-ml-2 shrink-0 text-xs md:text-sm text-text font-medium {cut ? '' : 'invisible'}" aria-hidden="true">…</span>
		{:else}
			<span data-prompt-anchor-question class="text-xs md:text-sm text-text font-medium truncate min-w-0">{prompt.question}</span>
		{/if}

	</div>

		<!-- Who asked, in the half a non-technical user recognises; the step id and task are one tap away.
		     The question has the room first. The name wraps out of its one-line box, dot and all, where
		     fewer than about ten of its characters would fit: "P…" names nothing. -->
		{#if prompt.origin?.workflowName}
			<span class="flex h-[1lh] min-w-0 flex-1 basis-0 flex-wrap overflow-hidden text-[11px] text-text-subtle" data-prompt-anchor-workflow>
				<span class="h-full w-0"></span>
				<span class="flex max-w-full gap-2" style:min-width="{Math.min(prompt.origin.workflowName.length, 10) + 2}ch"><span class="max-md:hidden" aria-hidden="true">·</span><span class="min-w-0 truncate">{prompt.origin.workflowName}</span></span>
			</span>
		{/if}

		{#if showCounter || runForLabel}
			<span class="hidden md:inline text-text-subtle flex-shrink-0" aria-hidden="true">·</span>
			<span class="hidden md:inline text-[11px] text-text-subtle font-mono flex-shrink-0 tabular-nums">
				{#if showCounter}{counterLabel}{/if}{#if showCounter && runForLabel} · {/if}{#if runForLabel}{runForLabel}{/if}
			</span>
		{/if}

		{#if deniable}
			<!-- A new button for each question: a press begun on one never ends on the next. -->
			{#key prompt.promptId}
				<button
					type="button"
					data-prompt-anchor-deny
					data-prompt-id={prompt.promptId}
					onclick={deny}
					class="ml-auto flex-shrink-0 rounded-[var(--radius-sm)] border border-border bg-bg px-3 py-1 text-xs text-text-muted hover:text-text focus:outline-none focus:ring-2 focus:ring-accent/40"
				>{t('chat.deny')}</button>
			{/key}
		{/if}
		<button
			type="button"
			onclick={expandInlinePrompt}
			class="{deniable ? '' : 'ml-auto'} flex-shrink-0 rounded-[var(--radius-sm)] bg-accent px-3 py-1 text-xs text-accent-fg hover:opacity-90 focus:outline-none focus:ring-2 focus:ring-accent/40"
		>{t(deniable ? 'prompt_anchor.view' : 'prompt_anchor.answer')}</button>
	</div>
</div>
{/if}

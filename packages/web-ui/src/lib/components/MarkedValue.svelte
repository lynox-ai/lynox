<script lang="ts">
	import MarkedLine, { VALUE_BOX } from './MarkedLine.svelte';
	import { segments } from '../utils/plan-takeover.js';
	import HyphenGlue from './HyphenGlue.svelte';
	import { valueDirection, valueSegments, type ValueKind } from '../utils/value-breaks.js';

	// One value someone else wrote, set apart with the box classes of `MarkedLine` (`VALUE_BOX`), and
	// kept whole by the value rule (U-428): the box moves to the next line whole while it fits, a
	// longer value breaks between its pieces (after a dot, `@` or `/`), never at a hyphen; only a
	// piece longer than a line breaks inside, and there not right after a hyphen nor, in an account,
	// before the `@` that ends it (`HyphenGlue`).
	// `text` comes from `shownValue` / `shownWhole`, which did the neutralising: this only draws.
	// Anything that is not exactly one marked value is drawn by `MarkedLine` as it is.
	// Unlike MarkedLine's box, which runs with the text and closes on each line, this box is one
	// block in the line, so a value over several lines keeps one closed edge. Only a value of
	// right-to-left letters and white space alone reads right to left; every other reads left to right
	// whatever letter it starts with (`valueDirection`): its pieces are boxes of their own, which carry
	// no direction, so an address led by a right-to-left letter would otherwise show its pieces in
	// reverse (with `@com.paypal.attacker.io` after it, it would read as if it ended in `paypal.com`).
	let { text, kind = 'account', testid = undefined }: { text: string; kind?: ValueKind; testid?: string | undefined } = $props();
	const parts = $derived(segments(text));
	const one = $derived(parts.length === 1 && parts[0]!.foreign ? parts[0]!.text : null);
</script>

{#if one !== null}<span class="inline-block max-w-full" data-testid={testid}><bdi data-foreign-value dir={valueDirection(one)} class="{VALUE_BOX} font-mono inline-block max-w-full">{#each valueSegments(one, kind) as seg, i (i)}{#if i > 0}<wbr />{/if}<span class="inline-block max-w-full break-all [overflow-wrap:anywhere]"><HyphenGlue text={seg} closing={kind === 'account'} /></span>{/each}</bdi></span>{:else}<span class="inline-block max-w-full" data-testid={testid}><MarkedLine {text} /></span>{/if}

<!--
	BulkHost — a value the planner or the owner set (a host, an address, an allowed domain), boxed as
	code where it meets the page's own words, like a planner-set field name (U-333). It wraps after a
	dot, a slash or a space, never at a hyphen inside a name; each piece stays whole while it fits on a
	line, and only a piece longer than a line breaks inside (U-423). A space stays text outside the
	pieces, so it shows and a line may end there.
	The box is one block in the line (U-391): a host that fits on a line moves to the next one whole,
	and a longer one wraps inside the box, which stays one rectangle with a closed edge. As a box that
	ran with the text, its first line had no frame and its middle lines ran to the card's edge.
-->
<script lang="ts">
	import { BULK_HOST_BOX, bulkBoxParts } from './bulk-runs.js';

	// `bound`: punctuation follows the box on its last line (U-550 N1), inside a `whitespace-nowrap`
	// span; the box then wraps on its own and leaves the room of one character for it.
	// `ordered`: the value is a name the engine compares as stored (a target's key), shown in that
	// order, left to right, even beside letters written right to left (U-610). Each piece is a box of
	// its own, so each carries the order too.
	let { value, testid = 'bulk-host', bound = false, ordered = false }: { value: string; testid?: string; bound?: boolean; ordered?: boolean } = $props();
	const order = $derived(ordered ? ' [unicode-bidi:isolate-override] [direction:ltr]' : '');
	const parts = $derived(bulkBoxParts(value));
</script>

<code {...(ordered ? { dir: 'ltr' } : {})} class="{BULK_HOST_BOX} inline-block {bound ? 'max-w-[calc(100%-1ch)] whitespace-normal' : 'max-w-full'}{order}" data-testid={testid}>{#each parts as part, i (i)}{@const word = part.trimEnd()}{#if word !== ''}<span class="inline-block max-w-full break-all{order}">{word}</span>{/if}{part.slice(word.length)}{#if i < parts.length - 1 && word.length === part.length}<wbr />{/if}{/each}</code>

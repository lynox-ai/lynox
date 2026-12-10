<script lang="ts">
	import HyphenGlue from './HyphenGlue.svelte';
	import { valueSegments, type ValueKind } from '../utils/value-breaks.js';

	// A host or URL kept whole (U-391): the box moves to the next line when the value fits on one,
	// and a longer value breaks between its pieces, after a dot (a URL also after a slash), not at a
	// hyphen. Each piece is its own box: whole while it fits on a line; only a piece longer than a
	// line (a long id in a path) breaks inside, rather than running out of the card, and there not
	// right after a hyphen nor, in an account, before the `@` that ends it (`HyphenGlue`).
	// `overflow-wrap: anywhere` lets a piece of one-letter words joined by hyphens still break,
	// before a hyphen, where the line rules alone allow no break.
	let { value, kind = 'host', class: cls = '', testid = undefined }: { value: string; kind?: ValueKind; class?: string; testid?: string | undefined } = $props();
</script>

<span class="inline-block max-w-full {cls}" data-testid={testid}>{#each valueSegments(value, kind) as seg, i (i)}{#if i > 0}<wbr />{/if}<span class="inline-block max-w-full break-all [overflow-wrap:anywhere]"><HyphenGlue text={seg} closing={kind === 'account'} /></span>{/each}</span>

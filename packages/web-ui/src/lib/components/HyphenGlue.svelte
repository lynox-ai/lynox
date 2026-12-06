<script lang="ts">
	import { hyphenGlued } from '../utils/value-breaks.js';

	// Text drawn so that no line ends right after a hyphen (`hyphenGlued`): each hyphen with its
	// neighbours is one element that does not wrap. No element of its own around the text, so it
	// takes the font, box and breaking of where it stands; its text is the text, unchanged.
	let { text }: { text: string } = $props();
</script>

{#each hyphenGlued(text) as part, i (i)}{#if part.glued}<span data-hyphen-glued class="whitespace-nowrap">{part.text}</span>{:else}{part.text}{/if}{/each}

<script lang="ts">
	import { valueGlued } from '../utils/value-breaks.js';

	// Text drawn so that no line ends right after a hyphen (`hyphenGlued`): each hyphen with its
	// neighbours is one element that does not wrap. With `closing`, for a piece of an account
	// (`valueSegments`), the `@` that ends it is held with the character before it the same way, so it
	// never starts a line alone (`valueGlued`). No element of its own around the text,
	// so it takes the font, box and breaking of where it stands; its text is the text, unchanged.
	let { text, closing = false }: { text: string; closing?: boolean } = $props();
</script>

{#each valueGlued(text, closing) as part, i (i)}{#if part.glue === 'hyphen'}<span data-hyphen-glued class="whitespace-nowrap">{part.text}</span>{:else if part.glue === 'closer'}<span data-closer-glued class="whitespace-nowrap">{part.text}</span>{:else}{part.text}{/if}{/each}

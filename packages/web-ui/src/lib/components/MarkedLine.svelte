<script lang="ts" module>
	/** The box a value someone else wrote is drawn in; `MarkedValue` draws the same one. */
	export const VALUE_BOX = 'rounded-[var(--radius-sm)] border border-text-subtle bg-bg-muted px-1 box-decoration-clone';
</script>

<script lang="ts">
	import HyphenGlue from './HyphenGlue.svelte';
	import { gluedSegments, moreLabel, moreText, type Segment } from '../utils/plan-takeover.js';
	import type { FoldGroup } from '../utils/fold-group.svelte.js';
	import { t } from '../i18n.svelte.js';
	// A sentence of lynox's with the values someone else wrote in it (marked by `shownValue`) set
	// apart, each in its own isolated element: a value cannot pass for lynox's words, nor turn the
	// direction of the text around it. The box has no outer space of its own: the spaces in the
	// sentence keep it from its neighbours, and a value at the start of a line stays flush with the
	// lines below. Inside it keeps 4 px (`px-1`), so an empty value still draws a box, and a value
	// that wraps gets a closed box on each line (`box-decoration-clone`). A 1 px edge in
	// `text-subtle` draws the box: measured on the rendered page, at least 4:1
	// against the card, the dialog, the warning notice and the warning badge, light and dark
	// (lowest: the badge in light, 4.09:1), where the grey grounds differ from each other by less
	// than 1.2:1.
	// `mono` sets the value in the code font, for a value inside a sentence; a title
	// keeps its own font and width (`mono={false}`), and the box alone sets it apart.
	// `glueHyphens` keeps a value from breaking right after a hyphen (`HyphenGlue`), for a name that
	// stands alone, where a reader would take the break for a hyphenation.
	// A list of plans past five (`planList`) keeps its rest folded: "and {n} more" is a button in
	// the sentence, and pressing it puts the remaining titles in its place, in the same sentence,
	// each in its own box. There is no folding back. Focus goes to the first title it put in, so a
	// keyboard or screen reader carries on where the button was.
	// Punctuation right behind a box or the button (`gluedSegments`) is drawn with it in one element
	// that does not wrap (`data-glued`), so it never stands alone at the start of the next line. The
	// box inside it wraps as before (`whitespace-normal`): a long value still breaks within its box.
	let { text, mono = true, group = undefined, glueHyphens = false }: { text: string; mono?: boolean; group?: FoldGroup | undefined; glueHyphens?: boolean } = $props();
	// Given the dialog's fold group (`group`), a press opens the same list in every
	// sentence that names it; on its own, the text the list was opened for: new text (another
	// preview, another language) starts folded. Focus moves only in the sentence that was pressed,
	// and only after a press.
	let openedFor = $state<string | null>(null);
	let pressedFor = $state<string | null>(null);
	const isOpen = (key: string): boolean => (group !== undefined ? group.has(key) : openedFor === text);
	const press = (key: string): void => { pressedFor = text; if (group !== undefined) group.open(key); else openedFor = text; };
	const gap = ' ';
	const focusFirst = (node: HTMLElement): void => { node.focus(); };
	// lynox's own fixed term for a person a person erasure took the address of is no one's value:
	// its box stays on one line (U-574).
	const wrapOf = (p: Segment, glued: boolean): string => (p.text === t('mandate.deleted') ? ' whitespace-nowrap' : glued ? ' whitespace-normal' : '');
</script>

{#snippet content(p: Segment)}{#if glueHyphens}<HyphenGlue text={p.text} />{:else}{p.text}{/if}{/snippet}{#snippet value(p: Segment, focus: boolean, glued: boolean)}{#if focus}<bdi data-foreign-value tabindex="-1" use:focusFirst class="{VALUE_BOX} {mono ? 'font-mono' : ''}{wrapOf(p, glued)} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">{@render content(p)}</bdi>{:else}<bdi data-foreign-value class="{VALUE_BOX} {mono ? 'font-mono' : ''}{wrapOf(p, glued)}">{@render content(p)}</bdi>{/if}{/snippet}{#snippet moreButton(n: number, key: string, glued: boolean)}<button type="button" class="underline underline-offset-2 rounded-[var(--radius-sm)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent{glued ? ' whitespace-normal' : ''}" aria-expanded="false" aria-label={moreLabel(n)} data-testid="plans-more" onclick={() => press(key)}>{moreText(n)}</button>{/snippet}{#each gluedSegments(text) as s, i (i)}{#if s.more !== undefined}{#if isOpen(s.more.key)}{@const pieces = s.opened ?? []}{@const last = pieces.length - 1}{@const first = pieces.findIndex((q) => q.foreign)}{#each pieces as p, j (j)}{@const tail = p.tail + (j === last ? s.tail : '')}{#if p.foreign}{#if tail !== ''}<span data-glued class="whitespace-nowrap">{@render value(p, pressedFor === text && j === first, true)}{tail}</span>{:else}{@render value(p, pressedFor === text && j === first, false)}{/if}{:else}{p.text}{tail}{/if}{/each}{:else}{gap}{#if s.tail !== ''}<span data-glued class="whitespace-nowrap">{@render moreButton(s.more.n, s.more.key, true)}{s.tail}</span>{:else}{@render moreButton(s.more.n, s.more.key, false)}{/if}{/if}{:else if s.foreign}{#if s.tail !== ''}<span data-glued class="whitespace-nowrap">{@render value(s, false, true)}{s.tail}</span>{:else}{@render value(s, false, false)}{/if}{:else}{s.text}{/if}{/each}

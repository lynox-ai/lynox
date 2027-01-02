<script lang="ts">
	import { VALUE_BOX_CLASS, VALUE_BOX_ROLE, VALUE_EDGE_CLOSE, VALUE_EDGE_OPEN, VALUE_MARK_CLASS, VALUE_PIECE_CLASS, VALUE_TAIL_CLASS, boxedTails, pieceParts, valueBoxRuns, type BoxedSegment, type TailedSegment } from '../utils/value-box.js';
	import { hyphenGlued, valueDirection } from '../utils/value-breaks.js';

	interface Props {
		/** The segments of one part of a question (its head, or one of its lines), ready for their boxes. */
		segs: readonly BoxedSegment[];
		/** Each box's name for a screen reader, in the language the question was asked in, as in the
		 *  answer bar (PromptAnchor): the caller's `tIn(lang, VALUE_BOX_NAME_KEY)`. */
		boxName: string;
	}

	let { segs, boxName }: Props = $props();
</script>

<!-- Every value stands in the same box as every value of a question (`renderPromptSegments`): set
     apart from the system's words, one unit that breaks only between its pieces, and the frame's pair
     of marks around it moved inside, read only by a screen reader and in a copy. For a screen reader
     the box is its own group, named in the question's language, between its edges ⟦ ⟧ (`VALUE_BOX_ROLE`). A full stop or a
     question mark of the frame right after a box stands with it in one row (`boxedTails`). Rendered as
     elements, not markup, so nothing in a value is ever read as HTML. The text of the engine's code
     block has no box: the block is what sets it apart (the caller's line class), the value as text,
     three backticks in it included. The open card (PromptQuestionField) and the opened text of an
     answered one (AnsweredLine) draw their parts with this, so the two wrap alike. -->
{#snippet box(seg: BoxedSegment)}<bdi role={VALUE_BOX_ROLE} aria-label={boxName} data-prompt-value data-foreign-value dir={valueDirection(seg.text)} class={VALUE_BOX_CLASS}><span class={VALUE_MARK_CLASS}>{VALUE_EDGE_OPEN}</span>{#if seg.marks?.open}<span class={VALUE_MARK_CLASS}>{seg.marks.open}</span>{/if}{#each valueBoxRuns(seg.text) as run, r (r)}{#if run.kind === 'space'}{run.text}{:else}{#each run.pieces as piece, p (p)}{#if p > 0}<wbr />{/if}<span class={VALUE_PIECE_CLASS}>{#each pieceParts(piece, seg.quoted === true) as pp, k (k)}{#if pp.hidden}<span class={VALUE_MARK_CLASS}>{pp.text}</span>{:else}{#each hyphenGlued(pp.text) as g, h (h)}{#if g.glued}<span data-hyphen-glued class="whitespace-nowrap">{g.text}</span>{:else}{g.text}{/if}{/each}{/if}{/each}</span>{/each}{/if}{/each}{#if seg.marks?.close}<span class={VALUE_MARK_CLASS}>{seg.marks.close}</span>{/if}<span class={VALUE_MARK_CLASS}>{VALUE_EDGE_CLOSE}</span></bdi>{/snippet}{#snippet code(seg: BoxedSegment)}<bdi data-prompt-value data-prompt-code dir="ltr">{seg.text}</bdi>{/snippet}{#snippet part(b: TailedSegment)}{#if b.seg.block === true}{@render code(b.seg)}{b.tail}{:else if b.seg.kind === 'value'}{#if b.tail !== ''}<span data-value-tail class={VALUE_TAIL_CLASS}>{@render box(b.seg)}{b.tail}</span>{:else}{@render box(b.seg)}{/if}{:else}{b.seg.text}{/if}{/snippet}{#each boxedTails(segs) as b, i (i)}{@render part(b)}{/each}

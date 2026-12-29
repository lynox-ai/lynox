import { boxedSegments, type BoxedSegment } from './value-box.js';

/**
 * The engine's own confirmation opens with text the system wrote (the tool or action, e.g.
 * "⚠ Command: delete files (cannot be undone) — \"") and goes on with the value it asks about,
 * which can run to many lines. With little height only the value scrolls: the head stays above
 * it, so a person always sees what kind of action they are deciding, however far they scrolled.
 *
 * The head runs up to the first LONG value: one with a line break, or longer than a line, or the
 * first value of the engine's code block, however short (`blockSegments`). Short
 * values before it stay in the head, so an external tool's name (a short value between frames)
 * does not cut the head off before the action it names. Without segments (an older engine), or
 * without a long value (a question that is short, or all system text), there is no head to keep
 * apart: the question shows as one, as it always did.
 *
 * Head or field, each value keeps its kind and stands in its box (`boxedSegments`): a short value
 * between two frames, the common case, as much as the long one the field scrolls.
 */
const LONG_VALUE = 80;

export interface PromptSplit {
	/** The opening that never scrolls, as its segments: a short value in it stays a value. Empty
	 *  when there is none. */
	head: BoxedSegment[];
	/** Everything from the first long value on (all of the question when there is none), as the
	 *  lines the field shows and counts, each as its segments: a value in a line stays a value. An
	 *  empty line has none. */
	lines: BoxedSegment[][];
	/** For each of `lines`: whether it is a line of the engine's code block, shown with the block's
	 *  other lines as one block (`blockSegments`). */
	block: boolean[];
}

export interface Segment {
	kind: 'frame' | 'value';
	text: string;
	/** A block the engine set in a code fence for the instance only (`onBoxBlock`). */
	onBoxOnly?: true | undefined;
}

/** The two pieces of the fence `onBoxBlock` writes into its frames: the one that opens the block
 *  and the one that closes it. Two blocks in a row merge into one frame, so a frame may hold both. */
const BLOCK_FENCE = /\n\n```\n|\n```/gu;
const BLOCK_OPEN = '\n\n```\n';

/**
 * The engine's code block (`onBoxBlock`) as the field shows it: the fence is markup for the cards
 * that render markdown, and in this field, which renders no markup, it stood as text, with each line
 * of the block in a box of its own. Here a fence piece becomes a line break and the value in it a
 * block value (`block`), its lines shown together as one code block (`PromptSplit.block`).
 *
 * Only a frame marked for the instance and made of nothing but fence pieces is read so: the engine
 * writes no other such frame, and a frame of any other shape stays as written. A value never ends
 * up in the frame or the frame in the value, so nothing of either is lost: the value's own text,
 * three backticks included, stays the value.
 */
function blockSegments(segments: readonly Segment[]): (Segment & { block?: true })[] {
	const out: (Segment & { block?: true })[] = [];
	/** Whether the last segment out is the line break a closing fence became. */
	let closed = false;
	for (const s of segments) {
		closed = false;
		if (s.onBoxOnly !== true) { out.push({ kind: s.kind, text: s.text }); continue; }
		if (s.kind === 'value') { out.push({ kind: 'value', text: s.text, block: true }); continue; }
		const fences = s.text.match(BLOCK_FENCE) ?? [];
		if (fences.length === 0 || s.text.replace(BLOCK_FENCE, '') !== '') { out.push({ kind: 'frame', text: s.text }); continue; }
		let opened = false;
		for (const fence of fences) {
			// A block with nothing in it (an empty value: the engine sends no value segment) still
			// shows, as one empty line of the block.
			if (fence !== BLOCK_OPEN && opened) out.push({ kind: 'value', text: '', block: true });
			opened = fence === BLOCK_OPEN;
			closed = !opened;
			out.push({ kind: 'frame', text: '\n' });
		}
	}
	// The line break that closed the last block ends nothing.
	if (closed) out.pop();
	return out;
}

export function splitPromptHead(question: string, segments: readonly Segment[] | undefined): PromptSplit {
	if (!segments || segments.length === 0) {
		const lines: BoxedSegment[][] = question.split('\n').map((text) => (text === '' ? [] : [{ kind: 'frame', text }]));
		return { head: [], lines, block: lines.map(() => false) };
	}
	const shown = blockSegments(segments);
	const boxed = boxedSegments(shown);
	shown.forEach((s, i) => { if (s.block === true) boxed[i]!.block = true; });
	// A block value never stands in the head, however short: only the field shows a block's ground,
	// and in the head it would read as the system's words. The head ends before the first one.
	const firstLong = shown.findIndex((s) => s.kind === 'value' && (s.block === true || s.text.includes('\n') || s.text.length > LONG_VALUE));
	if (firstLong <= 0) return { head: [], ...segmentLines(boxed) };
	const head = boxed.slice(0, firstLong);
	// The head is a block of its own: a line break that ends it (the field's first line follows on
	// one of its own anyway) would only add an empty line under it.
	const last = head[head.length - 1];
	if (last?.kind === 'frame') last.text = last.text.replace(/\n$/u, '');
	// The line break a block's fence became is then nothing: it goes.
	if (last?.kind === 'frame' && last.text === '') head.pop();
	return { head, ...segmentLines(boxed.slice(firstLong)) };
}

/** Segments as lines: a line break, in a frame or a value, starts a new line, and each part keeps
 *  its kind. A value broken over lines stands in a box on each line it has text on, and holds its
 *  marks on the first and the last of them, so a line break at its start or end loses neither; a
 *  value with no text at all (empty, or only line breaks) still stands, as one empty box. A block
 *  value has no box: its lines, empty ones included, are lines of the code block (`block`). */
function segmentLines(segments: readonly BoxedSegment[]): { lines: BoxedSegment[][]; block: boolean[] } {
	const lines: BoxedSegment[][] = [[]];
	const block: boolean[] = [false];
	for (const s of segments) {
		const parts: BoxedSegment[] = [];
		s.text.split('\n').forEach((text, j) => {
			if (j > 0) { lines.push([]); block.push(false); }
			if (s.block === true) block[block.length - 1] = true;
			// A value with no text at all gets its one empty box below.
			if (text === '') return;
			const part: BoxedSegment = { kind: s.kind, text, ...(s.quoted === true ? { quoted: true } : {}), ...(s.block === true ? { block: true } : {}) };
			lines[lines.length - 1]!.push(part);
			parts.push(part);
		});
		if (s.kind !== 'value' || s.block === true) continue;
		if (parts.length === 0) {
			// Empty, or only line breaks: one empty box, on the line the value began on.
			const empty: BoxedSegment = { kind: 'value', text: '', ...(s.quoted === true ? { quoted: true } : {}) };
			const at = lines.length - 1 - (s.text.split('\n').length - 1);
			lines[at]!.push(empty);
			parts.push(empty);
		}
		if (s.marks === undefined) continue;
		const first = parts[0]!;
		const last = parts[parts.length - 1]!;
		if (first === last) first.marks = s.marks;
		else { first.marks = { open: s.marks.open, close: '' }; last.marks = { open: '', close: s.marks.close }; }
	}
	return { lines, block };
}

/**
 * How much of the value is not yet in view, in lines. Each of the value's own lines that runs past
 * the field's bottom edge counts with the screen lines it still hides there, rounded up, and at
 * least one: a line cut in half counts, a short line below counts once, and a long line (a path
 * the browser wraps over many screen lines) counts every screen line it hides, so the end of a
 * long value cannot hide behind a "1".
 */
export function linesBelow(lineBoxes: readonly { top: number; bottom: number }[], fieldBottom: number, lineHeight: number): number {
	let n = 0;
	for (const { top, bottom } of lineBoxes) {
		if (bottom <= fieldBottom + 0.5) continue;
		const hidden = bottom - Math.max(top, fieldBottom);
		n += Math.max(1, Math.ceil((hidden - 0.5) / lineHeight));
	}
	return n;
}

/**
 * How far one "read more" scrolls a box whose lines are elements of their own, from each line's
 * box, the box's top and inner height and the height of its fade: on to the first line not wholly
 * seen above the fade, so it stands whole at the top after and no line is only ever seen cut or
 * under the fade. A line that already starts at or above the top (one long line wrapped over many
 * screen lines) is read on by whole screen lines, counted from its own top. Without such a line,
 * by the box's height less the fade, at least one line.
 *
 * The confirmation's field computes the same step in its own script, which stays apart from this
 * module on purpose; `read-more-same-form.test.ts` holds the two equal.
 */
export function readOnLineStep(lineBoxes: readonly { top: number; bottom: number }[], boxTop: number, clientHeight: number, fadeHeight: number, lineHeight: number): number {
	const seenTo = boxTop + clientHeight - fadeHeight;
	let step = 0;
	for (const line of lineBoxes) {
		if (line.bottom > seenTo + 0.5) {
			step = line.top - boxTop;
			if (step < 0.5) step += Math.max(1, Math.floor((seenTo - line.top + 0.5) / lineHeight)) * lineHeight;
			break;
		}
	}
	if (step < 0.5) step = Math.max(lineHeight, clientHeight - Math.max(lineHeight, fadeHeight));
	return step;
}

/**
 * How far the content of a scrolled box reaches below its visible part, in pixels, for a box whose
 * lines are not elements of their own (rendered markup). Measured where the content ends — the
 * bottom of its last element, `contentBottom` — so a trailing margin, which scrolls but holds no
 * text, is not counted; never more than is left to scroll. `contentBottom` is null when the content
 * does not end in an element (text after the last one): then what is left to scroll is taken.
 */
export function contentLeftBelow(box: { scrollHeight: number; clientHeight: number; scrollTop: number; bottom: number }, contentBottom: number | null): number {
	const toScroll = box.scrollHeight - box.clientHeight - box.scrollTop;
	return contentBottom === null ? toScroll : Math.min(toScroll, contentBottom - box.bottom);
}

/** The nodes `contentBottomOf` reads: a box's last child and its siblings before it. */
export interface TailNode {
	nodeType: number;
	textContent: string | null;
	previousSibling: TailNode | null;
	getBoundingClientRect?: () => { bottom: number };
}

/**
 * Where a box's content ends, for `contentLeftBelow`: the bottom of its last element, passing over
 * text that is only whitespace (rendered markup ends in a line break). Null when text follows the
 * last element, or there is none: then what is left to scroll is taken.
 */
export function contentBottomOf(lastChild: TailNode | null): number | null {
	let tail = lastChild;
	while (tail && tail.nodeType === 3 && (tail.textContent ?? '').trim() === '') tail = tail.previousSibling;
	return tail && tail.nodeType === 1 && tail.getBoundingClientRect ? tail.getBoundingClientRect().bottom : null;
}

/**
 * How many lines `left` pixels of content below a box's edge are, rounded up so a cut line counts.
 * 0 below one pixel: the sizes are rounded pixels and the scroll position is not, so fractional
 * zoom leaves up to a pixel at the very end. Any more, and part of a line is hidden.
 */
export function linesLeftBelow(left: number, lineHeight: number): number {
	if (left < 1) return 0;
	return Math.max(1, Math.ceil(left / Math.max(1, lineHeight) - 0.01));
}

/**
 * How far one "read more" scrolls a box of `clientHeight` with a fade of `fadeHeight` at its
 * bottom: by the whole lines seen above the fade, at least one. The line under the fade, or cut
 * by the edge, is then on screen after; no line is passed over.
 */
export function readOnStep(clientHeight: number, lineHeight: number, fadeHeight: number): number {
	const line = Math.max(1, lineHeight);
	return Math.max(1, Math.floor((clientHeight - fadeHeight) / line)) * line;
}

/**
 * Whether the field has too little room to show about four lines once it shrinks with the window.
 * Then the card keeps its own height and the stack scrolls instead, buttons included: the question
 * wins over the buttons. `over` is how far the stack's content runs past its visible part.
 * The room is measured one way in each state, and the two can differ by a rounded pixel or two, so
 * the state changes only a margin past four lines: at one window height it never flips back and
 * forth.
 */
const TOO_LOW_MARGIN = 4;
export function promptFieldTooLow(field: { clientHeight: number; scrollHeight: number }, over: number, lineHeight: number, wasTooLow: boolean): boolean {
	const room = field.clientHeight - Math.max(0, over);
	if (field.scrollHeight <= room + 1) return false;
	const four = 4 * lineHeight;
	return wasTooLow ? room < four + TOO_LOW_MARGIN : room < four - TOO_LOW_MARGIN;
}

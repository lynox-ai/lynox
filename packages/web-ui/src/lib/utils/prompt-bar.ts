import { Marked, type Token, type Tokens } from 'marked';
import { VALUE_SLOT } from './prompt-markdown.js';
import { boxedSegments, promptValueShown, type BoxedSegment } from './value-box.js';

/**
 * The one line the "Answer" bar shows for an open question, as segments.
 *
 * The card renders a confirmation's frame as markdown; the bar is one line of text, so it shows
 * what that markdown reads as: the words, without `**`, `>`, `#` or list marks. The bar says what
 * "Answer" answers; the card shows the content. So a block the frame opens (a quote or a code block:
 * a mail's text, a plan's title and steps) is left out, its frame words and its values alike, with
 * no mark in its place. A value in the frame's own lines is never read as markdown: it keeps its own
 * characters, `**` included, and stands in its box, so a value that imitates the frame has a visible
 * edge. Only a question that is one value and nothing else (as `ask_user` sends it) shows as plain
 * text, as on the card: there is no frame for it to imitate.
 *
 * The frame is read whole, with each value swapped for `VALUE_SLOT` (which every frame is cleared of
 * first, and which stands in every value as its code point, `promptValueShown`), because markdown in a frame can span a value: `_(read via “` … `”)_`.
 * A value inside a block comes back as `BLOCK_SLOT` and is left out. If the slots do not come back
 * one for one, each frame is read on its own instead: a stray mark may show, but no value is lost
 * or moved.
 */
export interface BarSegment {
	kind: 'frame' | 'value';
	text: string;
	/** Part of a sentence the folded line of the answered question keeps (`answeredLine`). */
	shortLine?: true;
}

/** Where a value stood inside a block: left out of the bar. A private-use code point, like `VALUE_SLOT`. */
const BLOCK_SLOT = String.fromCodePoint(0xe001);
const SLOTS = new RegExp(`[${VALUE_SLOT}${BLOCK_SLOT}]`, 'gu');

const lexer = new Marked({
	gfm: true,
	tokenizer: {
		// As on the card (prompt-markdown.ts): a link-reference definition would read as nothing.
		def() {
			return undefined;
		},
	},
});

export function promptBarSegments(segments: readonly BarSegment[], markOpenPrinted = false): BoxedSegment[] {
	return questionAsWords(segments, blockSlots, markOpenPrinted);
}

/** The same reading with the blocks in it, for a line that stands without the card: a plan's steps
 *  or a command are only in one. */
export function wholeQuestionAsWords(segments: readonly BarSegment[], markOpenPrinted = false): BoxedSegment[] {
	return questionAsWords(segments, (text) => text, markOpenPrinted);
}

/** `block` reads the text of a quote or a code block. `markOpenPrinted`: as `boxedSegments`. */
function questionAsWords(segments: readonly BarSegment[], block: (text: string) => string, markOpenPrinted: boolean): BoxedSegment[] {
	// A frame is cleared of the slots. A value is not read with the frame, so it keeps them: its box
	// shows each as its code point (`boxedSegments`), as on the card.
	const clean = segments.map((s) => ({ kind: s.kind, text: s.kind === 'value' ? s.text : s.text.replace(SLOTS, '') }));
	// The whole question is one value: the card shows it as prose, with no box, and a character in it
	// that draws nothing as its code point.
	if (clean.length === 1 && clean[0]?.kind === 'value') return oneLine([{ kind: 'frame', text: promptValueShown(clean[0].text, true) }]);
	const values = clean.filter((s) => s.kind === 'value').map((s) => s.text);
	const read = plainText(block, clean.map((s) => (s.kind === 'frame' ? s.text : VALUE_SLOT)).join(''));
	const parts = read.split(SLOTS);
	const slots = read.match(SLOTS) ?? [];
	const out: BarSegment[] = [];
	if (slots.length === values.length) {
		parts.forEach((frame, i) => {
			out.push({ kind: 'frame', text: frame });
			const value = values[i];
			if (value !== undefined && slots[i] === VALUE_SLOT) out.push({ kind: 'value', text: value });
		});
	} else {
		for (const s of clean) out.push(s.kind === 'frame' ? { kind: 'frame', text: plainText(block, s.text) } : s);
	}
	return oneLine(boxedSegments(joined(out), markOpenPrinted));
}

/** Frames next to each other are one frame: where a block's value was left out, the words around
 *  it meet. */
function joined(segments: readonly BarSegment[]): BarSegment[] {
	const out: BarSegment[] = [];
	for (const s of segments) {
		const last = out[out.length - 1];
		if (s.kind === 'frame' && last?.kind === 'frame') last.text += s.text;
		else out.push({ ...s });
	}
	return out;
}

/** One line: runs of white space in the frame become one space, the line has no space at its
 *  ends, and an empty frame is dropped. A value is left as it is. */
function oneLine(segments: BoxedSegment[]): BoxedSegment[] {
	const out = segments.map((s) => (s.kind === 'frame' ? { ...s, text: s.text.replace(/\s+/gu, ' ') } : s));
	const first = out[0];
	if (first?.kind === 'frame') first.text = first.text.trimStart();
	const last = out[out.length - 1];
	if (last?.kind === 'frame') last.text = last.text.trimEnd();
	return out.filter((s) => s.kind === 'value' || s.text !== '');
}

/** What markdown reads as, as plain text: block ends and line breaks become a space. Raw HTML
 *  shows as its characters, as the card escapes it to text. */
function plainText(block: (text: string) => string, markdown: string): string {
	return walk(block, lexer.lexer(markdown));
}

function walk(block: (text: string) => string, tokens: readonly Token[]): string {
	return tokens.map((token) => read(block, token)).join('');
}

function read(block: (text: string) => string, token: Token): string {
	switch (token.type) {
		case 'space':
		case 'hr':
		case 'br':
			return ' ';
		case 'code':
			return ` ${block(token.text)} `;
		case 'blockquote':
			return ` ${block(walk(block, token.tokens ?? []))} `;
		case 'codespan':
		case 'html':
		case 'escape':
			return token.text;
		case 'list':
			return (token as Tokens.List).items.map((item) => `${walk(block, item.tokens)} `).join('');
		case 'table': {
			const table = token as Tokens.Table;
			return [table.header, ...table.rows].map((row) => row.map((cell) => `${walk(block, cell.tokens)} `).join('')).join('');
		}
		case 'paragraph':
		case 'heading':
			return `${walk(block, token.tokens ?? [])} `;
		default:
			return 'tokens' in token && Array.isArray(token.tokens) ? walk(block, token.tokens) : 'text' in token && typeof token.text === 'string' ? token.text : '';
	}
}

/** A block's text, left out: only where its values stood, so they are left out too and the rest
 *  stay in their places. */
function blockSlots(text: string): string {
	return (text.match(SLOTS) ?? []).map(() => BLOCK_SLOT).join('');
}

/** A piece of the bar's line as it is laid out: a frame word with the space after it, or a value
 *  with the frame word right before it (its label, as `An: `), which goes with it. */
export type BarPiece = { kind: 'word'; text: string } | { kind: 'value'; lead: string; seg: BoxedSegment };

/**
 * The line in pieces the bar can wrap between: frame words one by one, each value whole and held to
 * its label. The bar shows only its first row, so where the line is too long a word, or a label
 * with its value, goes out whole; a value box that stays shortens itself, with its own ellipsis
 * inside its border.
 */
export function barPieces(line: readonly BoxedSegment[]): BarPiece[] {
	const out: BarPiece[] = [];
	for (const seg of line) {
		if (seg.kind === 'value') {
			const last = out[out.length - 1];
			const lead = last?.kind === 'word' && /\S/u.test(last.text) ? (out.pop(), last.text) : '';
			out.push({ kind: 'value', lead, seg });
		} else {
			for (const text of seg.text.match(/\S+\s*|\s+/gu) ?? []) out.push({ kind: 'word', text });
		}
	}
	return out;
}

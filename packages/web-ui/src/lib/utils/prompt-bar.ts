import { Marked, type Token, type Tokens } from 'marked';
import { VALUE_SLOT } from './prompt-markdown.js';
import { boxedSegments, type BoxedSegment } from './value-box.js';

/**
 * The one line the "Answer" bar shows for an open question, as segments.
 *
 * The card renders a confirmation's frame as markdown; the bar is one line of text, so it shows
 * what that markdown reads as: the words, without `**`, `>`, `#` or list marks. A value is never
 * read as markdown: it keeps its own characters, `**` included, and stands in its box as on the
 * card, so a value that imitates the frame has the same visible edge here as there.
 *
 * The frame is read whole, with each value swapped for `VALUE_SLOT` (which every value is cleared
 * of first), because markdown in a frame can span a value: `_(read via “` … `”)_`. If the slots
 * do not come back one for one, each frame is read on its own instead: a stray mark may show, but
 * no value is lost or moved.
 */
export interface BarSegment {
	kind: 'frame' | 'value';
	text: string;
}

const lexer = new Marked({ gfm: true });

export function promptBarSegments(segments: readonly BarSegment[]): BoxedSegment[] {
	const values: string[] = [];
	const withSlots = segments
		.map((s) => {
			if (s.kind === 'frame') return s.text;
			values.push(s.text.split(VALUE_SLOT).join(''));
			return VALUE_SLOT;
		})
		.join('');
	const parts = plainText(withSlots).split(VALUE_SLOT);
	const read: BarSegment[] = [];
	if (parts.length - 1 === values.length) {
		parts.forEach((frame, i) => {
			read.push({ kind: 'frame', text: frame });
			if (i < values.length) read.push({ kind: 'value', text: values[i] ?? '' });
		});
	} else {
		for (const s of segments) read.push(s.kind === 'frame' ? { kind: 'frame', text: plainText(s.text.split(VALUE_SLOT).join('')) } : { kind: 'value', text: s.text.split(VALUE_SLOT).join('') });
	}
	return oneLine(boxedSegments(read));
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

/** What markdown reads as, as plain text: block ends and line breaks become a space. Raw HTML in
 *  a frame is dropped; the card does not show it either. */
function plainText(markdown: string): string {
	return walk(lexer.lexer(markdown));
}

function walk(tokens: readonly Token[]): string {
	return tokens.map(read).join('');
}

function read(token: Token): string {
	switch (token.type) {
		case 'space':
		case 'hr':
		case 'br':
			return ' ';
		case 'html':
			return '';
		case 'codespan':
		case 'code':
		case 'escape':
			return token.text;
		case 'list':
			return (token as Tokens.List).items.map((item) => `${walk(item.tokens)} `).join('');
		case 'table': {
			const table = token as Tokens.Table;
			return [table.header, ...table.rows].map((row) => row.map((cell) => `${walk(cell.tokens)} `).join('')).join('');
		}
		case 'paragraph':
		case 'heading':
		case 'blockquote':
			return `${walk(token.tokens ?? [])} `;
		default:
			return 'tokens' in token && Array.isArray(token.tokens) ? walk(token.tokens) : 'text' in token && typeof token.text === 'string' ? token.text : '';
	}
}

import { Marked, type Token, type Tokens } from 'marked';
import { VALUE_SLOT } from './prompt-markdown.js';
import { boxedSegments, type BoxedSegment } from './value-box.js';

/**
 * The one line the "Answer" bar shows for an open question, as segments.
 *
 * The card renders a confirmation's frame as markdown; the bar is one line of text, so it shows
 * what that markdown reads as: the words, without `**`, `>`, `#` or list marks. A value is never
 * read as markdown: it keeps its own characters, `**` included, and stands in its box, so a value
 * that imitates the frame has a visible edge. That holds also for a value the card shows unboxed in
 * a quote or a code block: there the quote's or the block's own edge sets it apart, and the one-line
 * bar has neither. Only a question that is one value and nothing else (as `ask_user` sends it) shows
 * as plain text, as on the card: there is no frame for it to imitate.
 *
 * The frame is read whole, with each value swapped for `VALUE_SLOT` (which every value and every
 * frame is cleared of first), because markdown in a frame can span a value: `_(read via “` … `”)_`.
 * If the slots do not come back one for one, each frame is read on its own instead: a stray mark
 * may show, but no value is lost or moved.
 */
export interface BarSegment {
	kind: 'frame' | 'value';
	text: string;
}

const lexer = new Marked({
	gfm: true,
	tokenizer: {
		// As on the card (prompt-markdown.ts): a link-reference definition would read as nothing.
		def() {
			return undefined;
		},
	},
});

export function promptBarSegments(segments: readonly BarSegment[]): BoxedSegment[] {
	const clean = segments.map((s) => ({ kind: s.kind, text: s.text.split(VALUE_SLOT).join('') }));
	// The whole question is one value: the card shows it as prose, with no box.
	if (clean.length === 1 && clean[0]?.kind === 'value') return oneLine([{ kind: 'frame', text: clean[0].text }]);
	const values = clean.filter((s) => s.kind === 'value').map((s) => s.text);
	const parts = plainText(clean.map((s) => (s.kind === 'frame' ? s.text : VALUE_SLOT)).join('')).split(VALUE_SLOT);
	const out: BarSegment[] = [];
	if (parts.length - 1 === values.length) {
		parts.forEach((frame, i) => {
			out.push({ kind: 'frame', text: frame });
			const value = values[i];
			if (value !== undefined) out.push({ kind: 'value', text: value });
		});
	} else {
		for (const s of clean) out.push(s.kind === 'frame' ? { kind: 'frame', text: plainText(s.text) } : s);
	}
	return oneLine(boxedSegments(out));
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
		case 'codespan':
		case 'code':
		case 'html':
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

import { promptBarSegments, type BarSegment } from './prompt-bar.js';
import { FRAME_MARK_AFTER, boxedSegments, type BoxedSegment } from './value-box.js';

/** The words a question ends on that offer the button, not what was asked: "… — Allow?", and for a
 *  request that carries data "… — Allow outbound data?". Read in lynox's own last words only. */
const TRAILING_OFFER = /(?:(?:\s*\u2014|\.)\s*(?:Erlauben|Allow)|\s*\u2014\s*(?:Daten nach aussen senden|Allow outbound data))$/u;
const LEADING_WARNING = /^\s*\u26A0\uFE0F?\s*/u;

/**
 * What an answered confirmation was about, on one line: the first line of its question, up to the
 * first question mark lynox wrote. A question mark inside a value (an address, a file name, a cell)
 * is the value's and ends nothing, so the cut goes by the segments, never by the joined text.
 * Each value stays a value, for its box: a foreign word must not read as lynox's own here either.
 *
 * A question that opens with how things stand before the answer ("KEY is sent only to …") and asks
 * further down gives the line that asks: "Allowed: KEY is sent only to …" would be wrong after a yes.
 * One that opens with lynox's warning mark names its subject there and keeps its first line.
 *
 * `segments` is absent from an older engine; the question then reads as lynox's text throughout, as
 * it does on the card.
 */
export function answeredLine(question: string, segments: readonly BarSegment[] | undefined): BoxedSegment[] {
	const all: readonly BarSegment[] = segments !== undefined && segments.length > 0 ? segments : [{ kind: 'frame', text: question }];
	const first = firstLine(all);
	const opening = first[0];
	const warns = opening?.kind === 'frame' && LEADING_WARNING.test(opening.text);
	const asks = warns || asksIn(first) ? first : firstLine(lines(all).find(asksIn) ?? all);
	const only = asks[0];
	// A line that is one value holds no word of lynox's: nothing in it is cut.
	if (asks.length === 1 && only?.kind === 'value') return boxedSegments(asks);
	// Read as words first: a cut through `**Send email?**` would leave its marks behind.
	const read = promptBarSegments(asks);
	const line = upToQuestionMark(read.length > 0 ? read : promptBarSegments(all)).line;
	const head = line[0];
	if (head?.kind === 'frame') head.text = head.text.replace(LEADING_WARNING, '');
	const last = line.at(-1);
	if (last?.kind === 'frame') last.text = last.text.trimEnd().replace(/\?$/u, '').replace(TRAILING_OFFER, '');
	return line.filter((s) => s.kind === 'value' || s.text !== '');
}

/**
 * The sentence an open confirmation asks, for the bar: its first line up to and with the question
 * mark lynox wrote there. `undefined` where the first line holds none, where the question came
 * without segments, or where it is one value: the end of the sentence is not guessed.
 */
export function askedSentence(segments: readonly BarSegment[] | undefined): BoxedSegment[] | undefined {
	if (segments === undefined) return undefined;
	const first = firstLine(segments);
	if (!asksIn(first)) return undefined;
	const { line, asked } = upToQuestionMark(promptBarSegments(first));
	return asked ? line : undefined;
}

const asksIn = (line: readonly BarSegment[]): boolean => line.some((s) => s.kind === 'frame' && s.text.includes('?'));

function upToQuestionMark(read: readonly BoxedSegment[]): { line: BoxedSegment[]; asked: boolean } {
	const line: BoxedSegment[] = [];
	for (const seg of read) {
		const end = seg.kind === 'frame' ? seg.text.indexOf('?') : -1;
		line.push(end === -1 ? { ...seg } : { ...seg, text: seg.text.slice(0, end + 1) });
		if (end !== -1) return { line, asked: true };
	}
	return { line, asked: false };
}

/** The question by the line breaks lynox wrote; one inside a value is the value's. */
function lines(all: readonly BarSegment[]): BarSegment[][] {
	const out: BarSegment[][] = [[]];
	for (const segment of all) {
		const parts = segment.kind === 'value' ? [segment.text] : segment.text.split(/[\r\n]+/u);
		parts.forEach((text, i) => {
			if (i > 0) out.push([]);
			if (text !== '') out.at(-1)?.push({ kind: segment.kind, text });
		});
	}
	return out;
}

/** The segments up to the first line break after the question has begun, in a frame or in a value. */
function firstLine(all: readonly BarSegment[]): BarSegment[] {
	const out: BarSegment[] = [];
	let begun = false;
	for (const [i, segment] of all.entries()) {
		const text = begun || segment.kind === 'value' ? segment.text : segment.text.trimStart();
		if (text === '' && segment.kind === 'frame') continue;
		begun = true;
		const end = text.search(/[\r\n]/u);
		if (end === -1) { out.push({ kind: segment.kind, text }); continue; }
		out.push({ kind: segment.kind, text: text.slice(0, end) });
		// A value that goes on below keeps the frame's closing mark, and "…" says that it goes on.
		const next = all[i + 1];
		if (segment.kind === 'value') out.push({ kind: 'frame', text: `${next?.kind === 'frame' ? (FRAME_MARK_AFTER.exec(next.text)?.[0] ?? '') : ''} \u2026` });
		break;
	}
	return out;
}

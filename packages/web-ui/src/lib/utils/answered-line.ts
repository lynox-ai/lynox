import { promptBarSegments, type BarSegment } from './prompt-bar.js';
import { FRAME_MARK_AFTER, type BoxedSegment } from './value-box.js';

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
 * `undefined` where the line would leave out a value of the question (`namesAll`): "Send email"
 * says nothing of the recipient, and two approvals of one key for two addresses would read the same.
 * The question then stands whole. So it does without segments, which only an older engine sends.
 */
export function answeredLine(segments: readonly BarSegment[] | undefined): BoxedSegment[] | undefined {
	const line = upToQuestionMark(firstLineRead(segments ?? [])).line;
	if (line.length === 0 || !namesAll(line, segments ?? [])) return undefined;
	const head = line[0];
	if (head?.kind === 'frame') head.text = head.text.replace(LEADING_WARNING, '');
	const last = line.at(-1);
	if (last?.kind === 'frame') last.text = last.text.trimEnd().replace(/\?$/u, '').replace(TRAILING_OFFER, '');
	return line.filter((s) => s.kind === 'value' || s.text !== '');
}

/**
 * The sentence an open confirmation asks, for the bar: its first line up to and with the question
 * mark lynox wrote there. `undefined` where the first line holds none or the question came without
 * segments, as the end of the sentence is not guessed, and where a value stands only after it:
 * "Save this connection?" must not leave out the host it is about.
 */
export function askedSentence(segments: readonly BarSegment[] | undefined): BoxedSegment[] | undefined {
	const { line, asked } = upToQuestionMark(firstLineRead(segments ?? []));
	return asked && namesAll(line, segments ?? []) ? line : undefined;
}

/** The first line, read as words: a cut through `**Send email?**` would leave its marks behind. */
function firstLineRead(all: readonly BarSegment[]): BoxedSegment[] {
	const first = firstLine(all);
	// A line that is one value holds no word of lynox's, and would be read as if it did.
	return first.some((s) => s.kind === 'frame') ? promptBarSegments(first) : [];
}

/** Whether the line, which holds the question's first values, leaves none of the others unsaid. */
function namesAll(line: readonly BoxedSegment[], all: readonly BarSegment[]): boolean {
	const values = all.filter((s) => s.kind === 'value').map((s) => s.text);
	const count = line.filter((s) => s.kind === 'value').length;
	const named = new Set(values.slice(0, count));
	return values.slice(count).every((text) => named.has(text));
}

function upToQuestionMark(read: readonly BoxedSegment[]): { line: BoxedSegment[]; asked: boolean } {
	const line: BoxedSegment[] = [];
	for (const seg of read) {
		const end = seg.kind === 'frame' ? seg.text.indexOf('?') : -1;
		line.push(end === -1 ? { ...seg } : { ...seg, text: seg.text.slice(0, end + 1) });
		if (end !== -1) return { line, asked: true };
	}
	return { line, asked: false };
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

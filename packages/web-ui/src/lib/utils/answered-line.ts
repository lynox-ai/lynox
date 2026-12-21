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
 * `segments` is absent from an older engine; the question then reads as lynox's text throughout, as
 * it does on the card.
 */
export function answeredLine(question: string, segments: readonly BarSegment[] | undefined): BoxedSegment[] {
	const all: readonly BarSegment[] = segments !== undefined && segments.length > 0 ? segments : [{ kind: 'frame', text: question }];
	// Read as words first: a cut through `**Send email?**` would leave its marks behind.
	const read = promptBarSegments(firstLine(all));
	const line: BoxedSegment[] = [];
	for (const seg of read.length > 0 ? read : promptBarSegments(all)) {
		const text = seg.kind === 'frame' && line.length === 0 ? seg.text.replace(LEADING_WARNING, '') : seg.text;
		const end = seg.kind === 'frame' ? text.indexOf('?') : -1;
		line.push({ ...seg, text: end === -1 ? text : text.slice(0, end) });
		if (end !== -1) break;
	}
	const last = line.at(-1);
	if (last?.kind === 'frame') last.text = last.text.trimEnd().replace(TRAILING_OFFER, '');
	return line.filter((s) => s.kind === 'value' || s.text !== '');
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

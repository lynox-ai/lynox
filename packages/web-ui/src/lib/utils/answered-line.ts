import { printCodePoint } from '../hidden-chars.js';
import { promptBarSegments, wholeQuestionAsWords, type BarSegment } from './prompt-bar.js';
import { boxedSegments, pieceParts, type BoxedSegment } from './value-box.js';

/** The words a question ends on that offer the button, not what was asked: "… — Allow?", and for a
 *  request that carries data "… — Allow outbound data?". Read in lynox's own last words only. */
const TRAILING_OFFER = /(?:(?:\s*\u2014|\.)\s*(?:Erlauben|Allow)|\s*\u2014\s*(?:Daten nach aussen senden|Allow outbound data))$/u;
const LEADING_WARNING = /^\s*\u26A0\uFE0F?\s*/u;

/**
 * What an answered confirmation was about: the first line of its question, up to the first question
 * mark lynox wrote. A question mark inside a value (an address, a file name, a cell) is the value's
 * and ends nothing, so the cut goes by the segments, never by the joined text. Each value stays a
 * value, for its box: a foreign word must not read as lynox's own here either.
 *
 * Where that line would leave out a value of the question (`namesAll`), it is the whole question
 * read as words instead: "Send email" says nothing of the recipient, and two approvals of one key for
 * two addresses would read the same. Without segments, which only an older engine sends, the question
 * stands as it came: its values cannot be told from its marks.
 *
 * A sentence the engine marked (`shortLine`) is a fact the line must keep, wherever it stands: after
 * the first line, after its question mark, or on the first line before it. It is taken out of the
 * question and follows the line, and where the whole question is read instead, it comes first,
 * so a long mail cannot push it out of the rows the line shows.
 *
 * The engine may say the question in one line of its own (`line`: a mail to few recipients). That
 * line stands in place of the first line, and a sentence the engine marked follows it,
 * but only where it names nothing the question does not: every value of it is a value of the
 * question, and it has one at least (`ownLineFits`). Otherwise the line is formed as without it.
 */
export function answeredLine(question: string, segments: readonly BarSegment[] | undefined, line?: readonly BarSegment[] | undefined): BoxedSegment[] {
	const all = segments ?? [];
	if (all.length === 0) return clean([{ kind: 'frame', text: question }]);
	const kept = keptSentences(all);
	if (line !== undefined && ownLineFits(line, all)) {
		const own = boxedSegments(line.map((s) => ({ kind: s.kind, text: s.text })));
		return kept.length === 0 ? own : [...own, KEPT_SEPARATOR, ...kept];
	}
	if (kept.length === 0) {
		const short = upToQuestionMark(firstLineRead(all)).line;
		return clean(short.length > 0 && namesAll(short, all) ? withoutOffer(short) : wholeAsWords(all));
	}
	const rest = all.filter((s) => s.shortLine !== true);
	const keptValues = all.filter((s) => s.shortLine === true && s.kind === 'value').map((s) => s.text);
	const short = upToQuestionMark(firstLineRead(rest)).line;
	return short.length > 0 && namesAll(short, rest, keptValues)
		? [...clean(withoutOffer(short)), KEPT_SEPARATOR, ...kept]
		: [...kept, KEPT_SEPARATOR, ...clean(wholeAsWords(rest))];
}

/** Whether the engine's own line may stand for the question: it holds a value, and each of its values
 *  is one of the question's, letter for letter. A line cannot bring in a name the question does not show. */
function ownLineFits(line: readonly BarSegment[], all: readonly BarSegment[]): boolean {
	const asked = new Set(all.filter((s) => s.kind === 'value').map((s) => s.text));
	const values = line.filter((s) => s.kind === 'value');
	return values.length > 0 && values.every((s) => asked.has(s.text));
}

/** Between the line and a sentence it keeps. */
const KEPT_SEPARATOR: BoxedSegment = { kind: 'frame', text: ' · ' };

/** The leading ⚠ off, and no empty frame left. */
function clean(line: readonly BoxedSegment[]): BoxedSegment[] {
	return line
		.map((s, i) => (i === 0 && s.kind === 'frame' ? { ...s, text: s.text.replace(LEADING_WARNING, '') } : s))
		.filter((s) => s.kind === 'value' || s.text !== '');
}

/** The marked sentences read as words, each run of marked segments one sentence, in their order. */
function keptSentences(all: readonly BarSegment[]): BoxedSegment[] {
	const runs: number[][] = [];
	let run: number[] | null = null;
	all.forEach((s, i) => {
		if (s.shortLine !== true) { run = null; return; }
		if (run === null) { run = []; runs.push(run); }
		run.push(i);
	});
	// For a run of values only: boxed in the whole question, so a value quoted by the frames around
	// its run is seen as quoted. A run with words is read on its own (`promptBarSegments`).
	const boxed = boxedSegments(all.map((s) => ({ kind: s.kind, text: s.text })));
	const out: BoxedSegment[] = [];
	for (const r of runs) {
		const segs = r.map((i) => all[i]!);
		// A run of values only keeps its boxes: read as words, a lone value would turn into prose. The
		// space between two of its values stays one space, so the boxes do not touch.
		const words = segs.some((s) => s.kind === 'frame' && s.text.trim() !== '')
			? promptBarSegments(segs.map((s) => ({ kind: s.kind, text: s.text })))
			: valuesOnly(r, all, boxed);
		const read = clean(words.map((s, i) => (i === 0 && s.kind === 'frame' ? { ...s, text: s.text.trimStart() } : s)));
		if (read.length === 0) continue;
		if (out.length > 0) out.push({ kind: 'frame', text: ' ' });
		out.push(...read);
	}
	return out;
}

/** A run of values with nothing but space between them: each value in its box, the space between two
 *  of them one space, none at its ends. */
function valuesOnly(run: readonly number[], all: readonly BarSegment[], boxed: readonly BoxedSegment[]): BoxedSegment[] {
	const out: BoxedSegment[] = [];
	for (const i of run) {
		const b = boxed[i]!;
		if (b.kind === 'value') out.push({ ...b });
		else if (all[i]!.text !== '' && out.at(-1)?.kind === 'value') out.push({ kind: 'frame', text: ' ' });
	}
	while (out.at(-1)?.kind === 'frame') out.pop();
	return out;
}

/** The line as plain text, for a tooltip: a value with the marks its box holds and without the
 *  escapes the box hides, a line break in it as the sign the line shows. */
export function answeredLineText(line: readonly BoxedSegment[]): string {
	return line.map((s) => (s.kind !== 'value' || s.block === true ? s.text
		: `${s.marks?.open ?? ''}${pieceParts(s.text, s.quoted === true).filter((p) => !p.hidden).map((p) => p.text).join('').replaceAll('\u21B5', printCodePoint('\u21B5', true)).replace(/\r?\n/gu, ' \u21B5 ')}${s.marks?.close ?? ''}`)).join('');
}

function withoutOffer(line: BoxedSegment[]): BoxedSegment[] {
	const last = line.at(-1);
	if (last?.kind === 'frame') last.text = last.text.trimEnd().replace(/\?$/u, '').replace(TRAILING_OFFER, '');
	return line;
}

/** The whole question without the marks of its markdown; a question that is one value keeps its box. */
function wholeAsWords(all: readonly BarSegment[]): BoxedSegment[] {
	return all.length === 1 && all[0]?.kind === 'value' ? boxedSegments(all) : wholeQuestionAsWords(all);
}

function valueCount(line: readonly { kind: 'frame' | 'value' }[]): number {
	return line.filter((s) => s.kind === 'value').length;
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

/** Whether the line, which holds the question's first values, leaves none of the others unsaid. A
 *  value of several lines is not said by its first one. */
function namesAll(line: readonly BoxedSegment[], all: readonly BarSegment[], alsoNamed: readonly string[] = []): boolean {
	const values = all.filter((s) => s.kind === 'value').map((s) => s.text);
	const named = values.slice(0, valueCount(line));
	return !named.some((text) => /[\r\n]/u.test(text)) && values.slice(named.length).every((text) => named.includes(text) || alsoNamed.includes(text));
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
	for (const segment of all) {
		const text = out.length > 0 || segment.kind === 'value' ? segment.text : segment.text.trimStart();
		const end = text.search(/[\r\n]/u);
		const kept = end === -1 ? text : text.slice(0, end);
		if (kept !== '' || segment.kind === 'value') out.push({ kind: segment.kind, text: kept });
		if (end !== -1) break;
	}
	return out;
}

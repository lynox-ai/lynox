import { hiddenCharIndexes, printCodePoint } from '../hidden-chars.js';
import { CLOSING_MARKS, valueSegments } from './value-breaks.js';

/**
 * A private-use code point: it means nothing a reader can rely on, and many fonts draw it as
 * nothing. The renderers of a question also put two of them in a value's place while they read the
 * frame (`VALUE_SLOT` in `prompt-markdown.ts`, `BLOCK_SLOT` in `prompt-bar.ts`). A value that
 * carries one cannot keep it there, and it cannot lose it either: the engine's card and the mail
 * still carry it, so a card that dropped it would show another value than the one asked about.
 */
const PRIVATE_USE = /\p{Co}/u;
/** The direction marks: in prose they stand as their code point wherever they stand, since one
 *  before a digit or a space can reorder what follows (`IBAN`, a mark, then two groups of digits). */
const DIRECTION_MARK = /[\u200E\u200F\u061C]/u;
const DRAWS_NOTHING = /[\s\p{Co}]/u;
const MARK_OPEN = '\u27E8';
/**
 * The two characters that open and close every value's box for a screen reader and in a copy
 * (`VALUE_EDGE_OPEN`, `VALUE_EDGE_CLOSE`). A value that carries one shows it as its code point, so
 * value text can never produce an edge of its own box or of another.
 */
const EDGE = /[\u27E6\u27E7]/u;

/**
 * A value's text as every place that shows a question shows it, through the one printer of
 * `hidden-chars.ts` (`⟨U+XXXX⟩`), applied once:
 * - a private-use character stands as its code point, and so does an edge of a box (`⟦`, `⟧`). A `⟨`
 *   in a boxed value stays as it is: the engine's mail confirmation prints its own marks into the
 *   values it sends (the same printer), and marking their opener again would change the engine's
 *   text. `markOpenPrinted` marks it too, for a line that folds an answered question (`answeredLine`):
 *   there lynox shows a value's ↵ as its code point itself, and typed text must not spell that form;
 * - `prose` (a value that is the whole question, the model's own words): every character that
 *   draws nothing stands as its code point too, as `visibleText` marks it, and a direction mark
 *   wherever it stands;
 * - a value with no character a reader sees (white space only, or only characters that draw
 *   nothing) stands as the code point of each of its characters, so its box is never empty or
 *   empty-looking: it says what the value is.
 */
export function promptValueShown(text: string, prose = false, markOpenPrinted = false): string {
	const chars = Array.from(text);
	const hidden = new Set(hiddenCharIndexes(text, { inPlace: prose }));
	if (!chars.some((c, i) => !hidden.has(i) && !DRAWS_NOTHING.test(c))) return chars.map((c) => printCodePoint(c, true)).join('');
	return chars.map((c, i) => (!prose && !markOpenPrinted && c === MARK_OPEN ? c : printCodePoint(c, PRIVATE_USE.test(c) || EDGE.test(c) || (prose && (hidden.has(i) || DIRECTION_MARK.test(c)))))).join('');
}

/**
 * The box every value of a question stands in, and the rules that come with it, for each place a
 * question is shown: the markup of `renderPromptSegments` and the head and field of the engine's
 * own confirmation (`PromptQuestionField`). One source, so a value reads the same wherever a
 * question shows it. Why each class is there: see `valueBoxOpen` in `prompt-markdown.ts`.
 */
export const VALUE_BOX_CLASS = 'rounded-[var(--radius-sm)] border border-text-subtle bg-bg-muted px-1 box-decoration-clone font-mono inline-block max-w-full [overflow-wrap:anywhere]';
/** A piece of a value: never wider than the box, and broken inside when longer than a line. */
export const VALUE_PIECE_CLASS = 'inline-block max-w-full break-all';
/** A frame's mark moved into the box: on no screen, read by a screen reader and in a copy. */
export const VALUE_MARK_CLASS = 'sr-only';
/**
 * Every value's box is its own group for a screen reader, named from i18n (`VALUE_BOX_NAME_KEY`):
 * in browse mode a screen reader announces where the group starts and ends itself, and no text of
 * the value can produce that announcement. Its name is the word for a value, never the value's
 * text. In a copy and for a screen reader that reads every punctuation mark, the box is set apart by
 * `VALUE_EDGE_OPEN` and `VALUE_EDGE_CLOSE` (in `VALUE_MARK_CLASS`, on no screen), which a value shows
 * as code points (`promptValueShown`).
 */
export const VALUE_BOX_ROLE = 'group';
export const VALUE_BOX_NAME_KEY = 'chat.value_box';
export const VALUE_EDGE_OPEN = '\u27E6';
export const VALUE_EDGE_CLOSE = '\u27E7';
/**
 * A value's box together with the punctuation of the frame right after it (`boxedTails`): one row
 * that does not wrap, the box in it wrapping again and narrowed by room for the mark, so the mark
 * stands at the box's last line and never alone on the next. The row is a plain inline span: the
 * box's width is measured against the paragraph, not against the row (an inline block around it
 * would size itself by the box and the box by it, and break a short value). And a copy or a screen
 * reader takes the sentence as one line, with no break around the box (a flex row would make the
 * box a block, and a copy would break the line before and after it).
 */
export const VALUE_TAIL_CLASS = 'text-nowrap *:text-wrap *:max-w-[calc(100%-1.5em)]!';

/**
 * The closing punctuation at the start of `frame` that stands with the value's box before it, or
 * undefined. When another value follows right after the frame, a mark at its end that would open
 * that value (`FRAME_MARK_BEFORE`) is not taken: it belongs to the next value, not to this box.
 */
export function tailOf(frame: string, valueFollows: boolean): string | undefined {
	const tail = CLOSING_MARKS.exec(frame)?.[0];
	if (tail === undefined || !valueFollows || tail.length !== frame.length) return tail;
	const open = FRAME_MARK_BEFORE.exec(tail)?.[0];
	const kept = open === undefined ? tail : tail.slice(0, tail.length - open.length);
	return kept === '' ? undefined : kept;
}

/** A run of a value: its own white space, or a run without it cut into pieces. */
export type ValueRun = { kind: 'space'; text: string } | { kind: 'pieces'; pieces: string[] };

/**
 * A value as its box shows it: white space a line may break at stays between the pieces as it is,
 * and each run without it is cut where `valueSegments` lets a URL break (after a dot or a slash,
 * never at a hyphen). Every character of the value lands in exactly one run. Only the white space
 * a line breaks at stands outside a piece: a space that does not break (U+00A0, U+202F, …) stays
 * in its piece, which breaks anywhere when it has to, so it can never hold a line past the box.
 * Whether runs of white space collapse is up to the box's container: in markup they do, in a field
 * that keeps white space they take room and wrap.
 */
export function valueBoxRuns(value: string): ValueRun[] {
	return value
		.split(/([ \t\n\r\f]+)/u)
		.flatMap((run, i): ValueRun[] => (i % 2 === 1 ? [{ kind: 'space', text: run }] : run === '' ? [] : [{ kind: 'pieces', pieces: valueSegments(run, 'url') }]));
}

/**
 * Where a value stands in its box, the box is what sets it apart: the pair of quotation marks a
 * frame put right around it leaves the page and moves into the box, as text only a screen reader
 * or a copy reads, so they still hear and get where the value begins and ends. A mark inside the
 * value stays, it is the value's; a lone mark of the frame (an inch, say) stays too, and so do two
 * marks of different languages.
 *
 * The marks as they stand right at the end of the text before a box and the start after it:
 * straight (escaped, in markup, or not) or a language's own.
 */
export const FRAME_MARK_BEFORE = /(?:&quot;|["“”„‟«»])$/u;
export const FRAME_MARK_AFTER = /^(?:&quot;|["“”„‟«»])/u;

/** Whether `open` and `close` are one pair of marks: straight with straight, or a language's own. */
export function marksPair(open: string, close: string): boolean {
	const straight = (m: string): string => (m === '&quot;' ? '"' : m);
	return ['""', '“”', '„“', '‟”', '«»', '»«'].includes(straight(open) + straight(close));
}

/**
 * Every character the engine escapes in a value it quotes (`escapeQuoted` in `src/tools/dialog-text.ts`):
 * `\\` and each character that reads as a double quotation mark. Kept equal to the engine's by a test.
 */
export const QUOTE_LIKE = /[\\"“”„‟″‶＂〝〞〟〃ˮ״❝❞❠ʺ˝˵˶⹂🙶🙷🙸‴‷⁗\u{030B}\u{030E}\u{030F}]/gu;
const ESCAPED_QUOTE_LIKE = new RegExp(`\\\\(${QUOTE_LIKE.source})`, 'gu');

/** A part of a piece: shown, or hidden (an escape, read only by a screen reader and in a copy). */
export interface PiecePart { hidden: boolean; text: string }

/**
 * A piece of a value as its box shows it. A quoted value is shown as written: the box is the
 * boundary, not the `\` the engine set before each character it escapes (`escapeQuoted`). The
 * escapes stay in the box as hidden text, so what a screen reader reads and a copy takes keeps
 * them: a quotation mark in the value cannot end it there, where the frame's own marks stand around
 * the box (`FRAME_MARK_BEFORE`). A piece is cut only after a dot or a slash, never between an
 * escape and its character. An unquoted value has no escapes: every `\` in it is its own.
 *
 * One exception: a combining mark the engine escapes (a double acute and its kin) stays with the
 * letter right before it in the piece, in one run of text, and its escape is dropped. Hidden text
 * between the two would set the mark on the wrong letter ("Erdős" would read as another name), and
 * a mark on a letter is read as part of it, never as a quotation mark that could end the value.
 * A mark with no letter before it (at the start of a piece, after a space, a dot or a slash) keeps
 * its escape: on its own it would read as a quotation mark.
 */
export function pieceParts(piece: string, quoted: boolean): PiecePart[] {
	if (!quoted) return [{ hidden: false, text: piece }];
	const parts: PiecePart[] = [];
	const shown = (text: string): void => {
		const last = parts.at(-1);
		if (last !== undefined && !last.hidden) last.text += text;
		else parts.push({ hidden: false, text });
	};
	let at = 0;
	for (const m of piece.matchAll(ESCAPED_QUOTE_LIKE)) {
		const i = m.index ?? 0;
		if (i > at) shown(piece.slice(at, i));
		const mark = m[1] ?? '';
		const last = parts.at(-1);
		if (COMBINING.test(mark) && last !== undefined && !last.hidden && AFTER_LETTER.test(last.text)) shown(mark);
		else { parts.push({ hidden: true, text: '\\' }); shown(mark); }
		at = i + m[0].length;
	}
	if (at < piece.length || parts.length === 0) shown(piece.slice(at));
	return parts;
}

const COMBINING = /^\p{M}$/u;
/** A letter, with any marks it already carries, at the end of the shown text before an escape. */
const AFTER_LETTER = /\p{L}\p{M}*$/u;

/** The opening and closing marks a dialog quotes a value in (en “…”, de „…“). */
const QUOTE_OPEN = /[“„]$/u;
const QUOTE_CLOSE = /^[”“]/u;

interface PlainSegment { kind: 'frame' | 'value'; text: string }

/** Whether the value at `index` stands between a frame's opening mark and the next frame's closing
 *  one: the engine then escaped the quotes in it, and its box shows it as written. */
export function quotedValue(segments: readonly PlainSegment[], index: number): boolean {
	const before = segments[index - 1];
	const after = segments[index + 1];
	return before?.kind === 'frame' && QUOTE_OPEN.test(before.text) && after?.kind === 'frame' && QUOTE_CLOSE.test(after.text);
}

/** A segment ready for its box: a value with the frame's marks it holds, and whether it is quoted. */
export interface BoxedSegment {
	kind: 'frame' | 'value';
	text: string;
	/** For a value: it stands between the frame's quotation marks, so the engine escaped it (`pieceParts`). */
	quoted?: boolean;
	/** For a value: the pair of the frame's marks moved into its box, read only by a screen reader and in a copy. */
	marks?: { readonly open: string; readonly close: string };
	/** For a value: it is the text of the engine's code block, shown in the block, not in a box. */
	block?: true;
}

/**
 * A question's segments as their boxes show them, for a place that renders them as elements: each
 * value marked when it is quoted (`pieceParts` shows it as written), and a pair of the frame's marks
 * right around it moved from the frames into its box (see `FRAME_MARK_BEFORE`). Plain text, so a
 * mark is never `&quot;` here.
 */
export function boxedSegments(segments: readonly PlainSegment[], markOpenPrinted = false): BoxedSegment[] {
	const out: BoxedSegment[] = segments.map((s, i) => (s.kind !== 'value' ? { kind: s.kind, text: s.text } : quotedValue(segments, i) ? { kind: s.kind, text: promptValueShown(s.text, false, markOpenPrinted), quoted: true } : { kind: s.kind, text: promptValueShown(s.text, false, markOpenPrinted) }));
	out.forEach((s, i) => {
		if (s.kind !== 'value') return;
		const before = out[i - 1];
		const after = out[i + 1];
		if (before?.kind !== 'frame' || after?.kind !== 'frame') return;
		const open = FRAME_MARK_BEFORE.exec(before.text)?.[0];
		const close = FRAME_MARK_AFTER.exec(after.text)?.[0];
		if (open === undefined || close === undefined || open === '&quot;' || close === '&quot;' || !marksPair(open, close)) return;
		before.text = before.text.slice(0, -open.length);
		after.text = after.text.slice(close.length);
		s.marks = { open, close };
	});
	return out;
}

/** A segment with the punctuation of the frame right after it, when it is a value's box (`tail`). */
export interface TailedSegment { seg: BoxedSegment; tail: string }

/**
 * `segments` with the closing punctuation (`CLOSING_MARKS`) that directly follows a value's box taken
 * from the next frame into the box's `tail`, as `MarkedLine` does: the box and its tail are drawn in
 * one row (`VALUE_TAIL_CLASS`), so a question mark or a full stop never stands alone at the start of
 * the next line. What the segments read stays as it was.
 */
export function boxedTails(segments: readonly BoxedSegment[]): TailedSegment[] {
	const out: TailedSegment[] = [];
	for (let i = 0; i < segments.length; i++) {
		const s = segments[i]!;
		const next = segments[i + 1];
		const tail = s.kind === 'value' && next?.kind === 'frame' ? tailOf(next.text, segments[i + 2]?.kind === 'value') : undefined;
		if (tail === undefined || next === undefined) { out.push({ seg: s, tail: '' }); continue; }
		out.push({ seg: s, tail });
		if (next.text.length > tail.length) out.push({ seg: { ...next, text: next.text.slice(tail.length) }, tail: '' });
		i++;
	}
	return out;
}

/**
 * Where a host or a URL may break across lines (U-391). A value that fits on one line moves to the
 * next line whole; a longer one breaks between pieces, a host after a dot, a URL after a dot or a
 * slash (never inside the `//` of its scheme), so not inside a name or at a hyphen. The page keeps
 * each piece whole while it fits on a line, with a `<wbr>` between them (`WholeValue`); only a piece
 * longer than a line (a long id in a path) breaks inside, and there not right after a hyphen
 * (`hyphenGlued`).
 */
export type ValueKind = 'host' | 'url' | 'account';

/**
 * The value in pieces that each end where a break may fall: `acme-store.` / `myshopify.` / `com`. An
 * account (a provider's label: a shop, an address) also after `@` and `/`: `buero@` / `kunden-crm.` /
 * `example`. A character printed as its code point (`<U+202E>`) holds none of these, so it stays in
 * one piece.
 */
export function valueSegments(value: string, kind: ValueKind): string[] {
	return value.split(kind === 'host' ? /(?<=\.)/ : kind === 'account' ? /(?<=[.@/])/ : /(?<=[./])(?!\/)/);
}

/** What can split a value into pieces of its own (`valueSegments`, any kind) or marks an address
 *  or a name of code: a dot, a slash, an `@`, an underscore. */
const BREAK_POINT = /[./@_]/u;

/** The first letter of a value; a mark of direction, a digit or a sign is none. */
const FIRST_LETTER = /\p{L}/u;
/** A letter of a living script written right to left. JavaScript has no `\p{Bidi_Class}`, so the
 *  scripts are named; a historic one falls back to left to right. Only scripts every browser's
 *  tables know: a newer name would fail the whole module where they do not. */
const RTL_LETTER = /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}\p{Script=Adlam}]/u;
/** A character printed as its code point (`⟨U+200F⟩`, `<U+202E>`): text lynox wrote, not the value's letters. */
const PRINTED_CODE_POINT = /[<\u27e8]U\+[0-9A-F]{4,6}[>\u27e9]/gu;
/** What parts a value's words: every white space, the box's own runs (`valueBoxRuns`) and what the
 *  degraded rendering turns into a blank, and more. */
const WORD_GAP = /[\s\u0085]+/u;

/**
 * The direction of a value's box. Its pieces are boxes of their own and carry no direction: in a
 * box that reads right to left they stand right to left, whatever they hold. So a value reads left
 * to right when it has a break point (an address led by a right-to-left letter would otherwise show
 * its pieces in reverse: with `@com.paypal.attacker.io` after it, it would read as if it ended in
 * `paypal.com`), and when two of its words in a row hold no right-to-left letter (`א paypal com`,
 * `א 1234 5678` would show those words in reverse). It reads right to left when its first letter is
 * of a right-to-left script, so a right-to-left name of several words reads in its order; left to
 * right otherwise. A character printed as its code point is not a letter of the value.
 * Never `auto`: a value with no letter (a number in groups, a phone number) would then take the
 * direction of an invisible mark before it and show its groups in reverse.
 * Accepted gaps, both left to right: a right-to-left name with a dot (an abbreviation), and one
 * with two words of another script in a row.
 */
export function valueDirection(value: string): 'ltr' | 'rtl' {
	if (BREAK_POINT.test(value)) return 'ltr';
	const letters = value.replace(PRINTED_CODE_POINT, '');
	const first = FIRST_LETTER.exec(letters)?.[0];
	if (first === undefined || !RTL_LETTER.test(first)) return 'ltr';
	const rtlWord = letters.split(WORD_GAP).filter((w) => w !== '').map((w) => RTL_LETTER.test(w));
	return rtlWord.some((rtl, i) => !rtl && rtlWord[i + 1] === false) ? 'ltr' : 'rtl';
}

/** A sentence split at a placeholder, with its other placeholders filled: the value goes between the parts. */
export function placeholderParts(sentence: string, placeholder: string): { before: string; after: string } {
	const i = sentence.indexOf(placeholder);
	return i < 0 ? { before: sentence, after: '' } : { before: sentence.slice(0, i), after: sentence.slice(i + placeholder.length) };
}

/** `text` as the characters a reader sees, so a hyphen is never glued to half of an emoji or an
 *  accent; code points where the browser has no `Intl.Segmenter`, which still keeps an emoji whole. */
function graphemes(text: string): string[] {
	if (typeof Intl.Segmenter !== 'function') return Array.from(text);
	return Array.from(new Intl.Segmenter('und', { granularity: 'grapheme' }).segment(text), (s) => s.segment);
}
/** What after a hyphen is a break of its own, so the hyphen is left alone: a space, and the
 *  invisible break and joiner characters (zero-width space, word joiner, soft hyphen). */
const BREAK_AFTER = /^[\s\u200b\u2060\u00ad]/u;
/** What counts as a hyphen here: the hyphen-minus, the Unicode hyphen (U+2010) and the minus sign
 *  (U+2212), which at a line's end would part a number from its sign. Not the en dash (U+2013): a dash
 *  between words may end a line. The non-breaking hyphen (U+2011) never breaks anyway. */
const HYPHENS = new Set(['-', '\u2010', '\u2212']);
const ANY_HYPHEN = /[-\u2010\u2212]/u;
/** A character after a hyphen longer than this (in UTF-16 units) is not glued: a grapheme has no
 *  bound of its own (a chain of joined emoji, a letter under many marks), and an element that does
 *  not wrap is kept narrow. A joined emoji of a family or a letter with two accents fits. */
const GLUED_GRAPHEME_MAX = 12;
/** A run of more hyphens than this is a separator line, not a word's hyphen: it is left free to break. */
const HYPHEN_RUN_MAX = 3;

/**
 * Text cut so that every hyphen stays with the character after it: `acme-store` gives `acme`, `-s`
 * (glued), `tore`. The page draws a glued part in one element that does not wrap (`HyphenGlue`), so a
 * line never ends right after a hyphen, where a reader takes it for a hyphenation and joins the
 * parts without it. A text longer than its line still breaks, inside a word instead. Only the
 * drawing changes: the parts join to the text, so it reads and copies as it is.
 * The character after the hyphen is a whole grapheme (an emoji, a letter with its accent). A hyphen
 * before a break of its own (`BREAK_AFTER`) or at the end is left alone, and so is a run of more
 * than `HYPHEN_RUN_MAX`.
 */
export function hyphenGlued(text: string): { text: string; glued: boolean }[] {
	if (!ANY_HYPHEN.test(text)) return [{ text, glued: false }];
	const g = graphemes(text);
	const out: { text: string; glued: boolean }[] = [];
	let plain = '';
	let i = 0;
	while (i < g.length) {
		if (!HYPHENS.has(g[i]!)) { plain += g[i]; i++; continue; }
		let j = i;
		while (j < g.length && HYPHENS.has(g[j]!)) j++;
		const next = g[j];
		if (j - i <= HYPHEN_RUN_MAX && next !== undefined && next.length <= GLUED_GRAPHEME_MAX && !BREAK_AFTER.test(next)) {
			if (plain !== '') out.push({ text: plain, glued: false });
			out.push({ text: g.slice(i, j + 1).join(''), glued: true });
			plain = '';
			i = j + 1;
		} else {
			plain += g.slice(i, j).join('');
			i = j;
		}
	}
	if (plain !== '') out.push({ text: plain, glued: false });
	return out;
}

/** The `@` that ends a piece of an account (`valueSegments` cuts right after it). A dot or a slash
 *  needs no hold: no line may start with one, `break-all` or not (Unicode line breaking, LB13). An
 *  `@` is a letter to it, so a line could start with the `@` alone. */
const CLOSER = '@';
/** A run of more `@` than this at a piece's end is left free to break, as a long hyphen run is. */
const CLOSER_RUN_MAX = 3;

/** A part of a piece: plain text, a hyphen held with the character after it, or the `@` that ends
 *  the piece held with the character before it. */
interface GluedPart { text: string; glue: 'hyphen' | 'closer' | null }

/**
 * Where the `@` at the end of `g` is held from, as a grapheme index, or -1 when it is left alone:
 * the character before it, and the hyphens right before that character (so the hyphen stays held
 * too). Left alone: a piece without an `@` at its end, one that is nothing but `@`, a run of more
 * than `CLOSER_RUN_MAX`, and an `@` after a break of its own or after a character too long to hold
 * (`GLUED_GRAPHEME_MAX`).
 */
function closerFrom(g: readonly string[]): number {
	let j = g.length;
	while (j > 0 && g[j - 1] === CLOSER) j--;
	if (j === g.length || j === 0 || g.length - j > CLOSER_RUN_MAX) return -1;
	const before = g[j - 1]!;
	if (before.length > GLUED_GRAPHEME_MAX || BREAK_AFTER.test(before)) return -1;
	// The run of hyphens right before the `@` (when the character is one) or right before the character.
	const end = HYPHENS.has(before) ? j : j - 1;
	let h = j - 1;
	while (h > 0 && HYPHENS.has(g[h - 1]!)) h--;
	return end - h > HYPHEN_RUN_MAX ? j - 1 : h;
}

/**
 * A piece of a value cut for drawing, as `hyphenGlued` does, and with `closing` the `@` that ends
 * the piece held with the character before it: a piece of an account wider than its line breaks
 * inside, and without this its `@` could start the next line alone, where it reads like a fault.
 * The parts join to the text, so it reads and copies as it is.
 */
export function valueGlued(text: string, closing = false): GluedPart[] {
	const hyphens = (t: string): GluedPart[] => hyphenGlued(t).map((p) => ({ text: p.text, glue: p.glued ? 'hyphen' : null }));
	if (!closing || !text.endsWith(CLOSER)) return hyphens(text);
	const g = graphemes(text);
	const from = closerFrom(g);
	if (from < 0) return hyphens(text);
	const body = g.slice(0, from).join('');
	return [...(body === '' ? [] : hyphens(body)), { text: g.slice(from).join(''), glue: 'closer' }];
}

/**
 * Punctuation that closes on what stands before it: it never starts a line of its own, so it is
 * drawn with a value's box right before it. With the German closing quotes (“ ‘ › « ‹, which open
 * elsewhere): right behind a box, with no space, they close.
 */
export const CLOSING_MARKS = /^[.,:;!?…)\]’”»“‘›«‹]+/u;

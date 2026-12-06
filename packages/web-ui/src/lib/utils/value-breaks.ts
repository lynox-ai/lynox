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

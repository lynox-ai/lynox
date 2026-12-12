// Text a person reads before something acts on it, with every hidden character shown.

import { hiddenCharIndexes } from './hidden-chars.js';

/** Text the reader acts on, with every hidden character (`hidden-chars.ts`, the same file the
 *  engine refuses a judge rule by) shown as its code point, `⟨U+XXXX⟩`. Not removed: what acts
 *  on the text reads it as it is, so what the reader sees must be that text too: a removed
 *  character would be one the reader never saw and the model or the recipient still gets.
 *  `inPlace: false` for a value that is not running text, such as an address. */
export function visibleText(text: string, opts: { inPlace?: boolean } = {}): string {
	const hidden = new Set(hiddenCharIndexes(text, opts));
	if (hidden.size === 0 && !text.includes(OPEN)) return text;
	return Array.from(text, (c, i) => printCodePoint(c, hidden.has(i))).join('');
}

/** One character as a view that prints hidden characters shows it: a hidden one (`hidden`) as its
 *  code point, `⟨U+XXXX⟩`, and every `⟨` too, wherever it stands. So every `⟨` that is left starts
 *  a mark, and typed text that spells one (`⟨U+202E⟩`) never reads as the real character, also with
 *  a character inside it that draws nothing and is not printed. Brackets of other scripts that look
 *  alike are not covered. The one printer of this form: `markHidden` and the bulk preview use it too. */
export function printCodePoint(c: string, hidden: boolean): string {
	return hidden || c === OPEN ? `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩` : c;
}

const OPEN = '\u27E8';

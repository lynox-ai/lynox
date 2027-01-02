import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PROMPT_EMITTED_TAGS, renderPromptSegments } from '../utils/prompt-markdown.js';
import { QUOTE_LIKE } from '../utils/value-box.js';

/** A hidden escape, `\\` right before a character the engine escapes (its `&quot;` in markup). */
const HIDDEN_ESCAPE = new RegExp(`<span class="sr-only">\\\\</span>(?=&quot;|${QUOTE_LIKE.source})`, 'gu');

/** A class that keeps a line from wrapping, scrolls sideways, or sets a width the box cannot hold. */
const HOLDS_SIDEWAYS = /overflow-x-(auto|scroll|hidden|clip)|overflow-(auto|scroll|hidden|clip)!?$|\[overflow(-x)?:|whitespace-(nowrap|pre|pre-wrap)!?$|text-nowrap|\[white-space:(pre|pre-wrap|nowrap)\]|truncate|break-(keep|normal)|wrap-(normal|break-word)|overflow-wrap:normal|\[word-break:|_table\]:block|table-auto|\[table-layout:auto\]|(^|:)!?(min-)?w-(max|screen|[1-9]|\[)/;

/** Classes the check must refuse, so a regex that never matches cannot pass the tests below. */
const REFUSED = ['[&_pre]:overflow-x-auto', 'overflow-x-hidden', '[&_pre]:whitespace-pre', 'whitespace-nowrap!', 'text-nowrap', '[&_pre]:[white-space:nowrap]', 'truncate', '[&_td]:break-keep', '[&_td]:wrap-normal', '[&_td]:wrap-break-word', '[word-break:keep-all]', '[&_table]:block', '[&_table]:table-auto', '[table-layout:auto]', 'w-96', 'w-screen', 'min-w-max', 'w-[600px]', '[overflow-x:auto]', 'overflow-x-clip', '[&_pre]:whitespace-pre-wrap', '[&_pre]:[white-space:pre-wrap]'];

/**
 * Classes it must let through: the box's own. The check is strict on widths on purpose: any fixed
 * width (`w-96`, `w-1/2`) is refused, though a fraction cannot push the box sideways; the box needs none.
 */
const ALLOWED = ['min-w-0', 'max-w-full', '[&_pre]:max-w-full', 'w-full', 'overflow-y-auto', '[overflow-wrap:anywhere]', '[&_pre]:[white-space:break-spaces]'];

/**
 * A question without a consent kind renders as markup in a box that scrolls downwards, and the
 * box counts the lines left below its edge. Nothing counted what lay to the RIGHT: a code block
 * scrolled sideways on its own, and so did a wide table, so a long line in either ran on past the
 * edge. With overlay scrollbars (phones, macOS) nothing showed that text was there, and the owner
 * could answer yes to a question whose end they had not seen.
 *
 * The box now wraps instead: a code block keeps its line breaks and wraps long lines, a table
 * takes the box's width and wraps inside its cells, and every word may break. So everything the
 * question holds lies below, where the count sees it. A code block wraps with `break-spaces`, not
 * `pre-wrap`: under `pre-wrap` a long run of spaces hangs invisibly at the line's end; under
 * `break-spaces` the spaces take room and wrap like any other character, so what a run of them
 * does to the lines can be seen.
 *
 * There is no layout engine in this package's tests, so the measurement lives in the shots (390
 * and 1372 wide, a long code line and a wide table). This pins the rules in the template, the
 * instrument `prompt-card-low-height.test.ts` uses on this file for the same reason.
 */
const CHATVIEW = readFileSync(fileURLToPath(new URL('./ChatView.svelte', import.meta.url)), 'utf-8');

/**
 * What in a question's value boxes could hold a line sideways or hide a value: a box is
 * `inline-block` only together with `max-w-full`, takes no other display, no class that holds a
 * line and none that hides, and carries `[overflow-wrap:anywhere]`; every character of its value
 * stands in a piece that is `max-w-full` and `break-all` and hides nothing, and only white space
 * stands between the pieces. The box is the value the owner agrees to.
 */
/** A glued element's text, as escaped markup: one to three hyphens and one grapheme of at most
 *  twelve UTF-16 units that is no space, no hyphen and no break of its own (as `hyphenGlued` glues). */
function oneGlue(escaped: string): boolean {
	const text = escaped.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
	const m = /^[-\u2010\u2212]{1,3}/u.exec(text);
	if (!m) return false;
	const rest = [...new Intl.Segmenter('und', { granularity: 'grapheme' }).segment(text.slice(m[0].length))].map((g) => g.segment);
	return rest.length === 1 && rest[0]!.length <= 12 && !/^[\s\-\u2010\u2212\u200b\u2060\u00ad]/u.test(rest[0]!);
}

function valueBoxProblems(html: string): string[] {
	const problems: string[] = [];
	const DISPLAY = /^(block|inline-block|flex|inline-flex|grid|inline-grid|table|inline-table|contents|inline)$/;
	const HIDES = /^(hidden|invisible|sr-only|opacity-0)$/;
	for (const m of html.matchAll(/<bdi\b([^>]*\bdata-foreign-value\b[^>]*)>([\s\S]*?)<\/bdi>/g)) {
		const cls = (/\bclass="([^"]*)"/.exec(m[1]!)?.[1] ?? '').split(/\s+/).filter(Boolean);
		const display = cls.filter((c) => DISPLAY.test(c));
		if (display.some((c) => c !== 'inline-block')) problems.push(`box display ${display.join(' ')}`);
		if (display.includes('inline-block') && !cls.includes('max-w-full')) problems.push('inline-block box without max-w-full');
		if (!cls.includes('[overflow-wrap:anywhere]')) problems.push('box without [overflow-wrap:anywhere]');
		for (const c of cls.filter((x) => HOLDS_SIDEWAYS.test(x) || HIDES.test(x))) problems.push(`box class ${c}`);
		// Beside its two edges, the one hidden thing a box may hold: a frame's quotation mark, first or last, for a screen
		// reader and a copy (a pair the box replaces on the page). Nothing of the value is hidden.
		// And in a quoted value an escape the engine set, `\` right before the character it escapes:
		// the value is shown as written, and what a screen reader reads and a copy takes keeps it.
		const inner = m[2]!
			// And the box's own two edges, outermost: first and last, for a screen reader and a copy.
			.replace(/^<span class="sr-only">⟦<\/span>/u, '').replace(/<span class="sr-only">⟧<\/span>$/u, '')
			.replace(/^<span class="sr-only">(?:&quot;|["“”„‟«»])<\/span>/u, '').replace(/<span class="sr-only">(?:&quot;|["“”„‟«»])<\/span>$/u, '')
			.replace(HIDDEN_ESCAPE, '')
			// Inside a piece a hyphen stays with the character after it: at most three hyphens and ONE
			// grapheme of at most twelve units in an element that does not wrap. That holds no line
			// sideways; anything wider stays a finding (`whitespace-nowrap` below).
			.replace(/<span data-hyphen-glued class="whitespace-nowrap">([^<]*)<\/span>/g, (whole, text: string) => (oneGlue(text) ? text : whole));
		for (const p of inner.matchAll(/<span\b([^>]*)>/g)) {
			// A piece without a class attribute is a finding too, not a piece the removal below swallows.
			const pc = (/\bclass="([^"]*)"/.exec(p[1]!)?.[1] ?? '').split(/\s+/).filter(Boolean);
			if (!pc.includes('break-all') || !pc.includes('max-w-full')) problems.push(`piece ${pc.join(' ') || '(no class)'}`);
			for (const c of pc.filter((x) => HIDES.test(x))) problems.push(`piece class ${c}`);
		}
		const outside = inner.replace(/<span\b[^>]*>[^<]*<\/span>/g, '').replace(/<wbr>/g, '');
		if (outside.trim() !== '') problems.push(`text outside a piece: ${outside.trim().slice(0, 40)}`);
	}
	return problems;
}

/** The classes of the question box: the one opening tag that carries `data-prompt-markdown`. */
function boxClasses(): string[] {
	const tags = [...CHATVIEW.matchAll(/<div\b[^>]*>/g)].map((m) => m[0]).filter((tag) => tag.includes('data-prompt-markdown'));
	expect(tags, 'exactly one tag carries data-prompt-markdown').toHaveLength(1);
	const cls = /\bclass="([^"]*)"/.exec(tags[0]!);
	expect(cls, 'the box has a class attribute').not.toBeNull();
	return cls![1]!.split(/\s+/).filter(Boolean);
}

/**
 * Tags whose content wraps at the box's width without a rule of their own: they inherit the box's
 * `overflow-wrap: anywhere` and keep no white-space of their own. `pre` keeps it, and a table in
 * its automatic layout is at least as wide as its widest cell, so those two need the box's rules;
 * the parts of a table (`thead` … `td`) are laid out by that rule.
 */
const WRAPS_UNAIDED = ['p', 'br', 'strong', 'em', 'del', 'code', 'blockquote', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'a', 'hr'];
const TABLE_PARTS = ['thead', 'tbody', 'tr', 'th', 'td'];

describe('a question in the question card hides nothing sideways', () => {
	it('every word in the box may break', () => {
		expect(boxClasses()).toContain('[overflow-wrap:anywhere]');
	});

	it('a code block keeps its line breaks and wraps its long lines, runs of spaces included', () => {
		const cls = boxClasses();
		expect(cls).toContain('[&_pre]:[white-space:break-spaces]');
		expect(cls).toContain('[&_pre]:max-w-full');
	});

	it('a table takes the box\'s width and wraps inside its cells', () => {
		const cls = boxClasses();
		expect(cls).toContain('[&_table]:w-full');
		expect(cls).toContain('[&_table]:table-fixed');
	});

	it('a cell keeps the box\'s word breaking, so a long word cannot widen its column', () => {
		const cells = boxClasses().filter((c) => /^\[&_(th|td|tr|thead|tbody|table)\]:/.test(c));
		expect(cells.filter((c) => /overflow-wrap|word-break|break-|wrap-/.test(c))).toEqual([]);
	});

	it('the check below refuses every class that holds a line sideways and lets the box\'s own through', () => {
		expect(REFUSED.filter((c) => !HOLDS_SIDEWAYS.test(c))).toEqual([]);
		expect(ALLOWED.filter((c) => HOLDS_SIDEWAYS.test(c))).toEqual([]);
	});

	it('nothing in the box scrolls sideways or keeps a line from wrapping', () => {
		const sideways = boxClasses().filter((c) => HOLDS_SIDEWAYS.test(c));
		expect(sideways).toEqual([]);
	});

	it('a value\'s box is one unit and stays inside the card: no text in it lies outside a piece that breaks', () => {
		const html = renderPromptSegments([{ kind: 'frame', text: 'Send to ' }, { kind: 'value', text: `${'x'.repeat(200)} tracking-beispiel.ch/a_b` }, { kind: 'frame', text: '?' }], 'Value');
		expect([...html.matchAll(/<bdi\b[^>]*\bdata-foreign-value\b[^>]*>/g)], 'the value is rendered in its box').toHaveLength(1);
		expect(valueBoxProblems(html)).toEqual([]);
	});

	it('a box that holds the frame\'s marks passes, and hides nothing but them', () => {
		const html = renderPromptSegments([{ kind: 'frame', text: 'Send to “' }, { kind: 'value', text: 'tracking-beispiel.ch/a_b' }, { kind: 'frame', text: '”?' }], 'Value');
		expect(html).toContain('<span class="sr-only">“</span>');
		expect(valueBoxProblems(html)).toEqual([]);
		const box = (inner: string): string => `<p><bdi data-foreign-value dir="ltr" class="inline-block max-w-full [overflow-wrap:anywhere]">${inner}</bdi></p>`;
		const ok = '<span class="inline-block max-w-full break-all">abc</span>';
		expect(valueBoxProblems(box(`<span class="sr-only">“</span>${ok}<span class="sr-only">”</span>`))).toEqual([]);
		expect(valueBoxProblems(box(`<span class="sr-only">abc</span>${ok}`)), 'a hidden part of the value').not.toEqual([]);
		expect(valueBoxProblems(box(`${ok}<span class="sr-only">“</span>${ok}`)), 'a hidden mark in the middle').not.toEqual([]);
	});

	it('a quoted value\'s box passes with its escapes hidden, and only with an escape', () => {
		const html = renderPromptSegments([{ kind: 'frame', text: 'Send to “' }, { kind: 'value', text: 'a\\”b\\\\c' }, { kind: 'frame', text: '”?' }], 'Value');
		expect(html).toContain('<span class="sr-only">\\</span>”');
		expect(valueBoxProblems(html)).toEqual([]);
		const box = (inner: string): string => `<p><bdi data-foreign-value dir="ltr" class="inline-block max-w-full [overflow-wrap:anywhere]">${inner}</bdi></p>`;
		const piece = (inner: string): string => `<span class="inline-block max-w-full break-all">${inner}</span>`;
		expect(valueBoxProblems(box(piece('a<span class="sr-only">\\</span>”b')))).toEqual([]);
		expect(valueBoxProblems(box(piece('a<span class="sr-only">\\</span>b'))), 'a hidden backslash before a letter').not.toEqual([]);
		for (const c of ['é', '$', '(', "'", '*'])
			expect(valueBoxProblems(box(piece(`a<span class="sr-only">\\</span>${c}b`))), `a hidden backslash before ${c}`).not.toEqual([]);
		expect(valueBoxProblems(box(piece('a<span class="sr-only">\\</span>&quot;b'))), 'before an escaped straight mark').toEqual([]);
		expect(valueBoxProblems(box(piece('a<span class="sr-only">x</span>”b'))), 'a hidden letter').not.toEqual([]);
	});

	it('the check of the value box lets a hyphen held with one character pass, and refuses one held with more', () => {
		const box = (inner: string): string => `<p><bdi data-foreign-value dir="ltr" class="inline-block max-w-full [overflow-wrap:anywhere]">${inner}</bdi></p>`;
		const piece = (inner: string): string => `<span class="inline-block max-w-full break-all">${inner}</span>`;
		const glue = (t: string): string => `<span data-hyphen-glued class="whitespace-nowrap">${t}</span>`;
		expect(valueBoxProblems(box(piece(`kunden${glue('-c')}rm`)))).toEqual([]);
		expect(valueBoxProblems(box(piece(`a${glue('-&lt;')}b`)))).toEqual([]);
		expect(valueBoxProblems(box(piece(`kunden${glue('-crm')}`))), 'a hyphen held with a word').not.toEqual([]);
		expect(valueBoxProblems(box(piece(`a${glue('----b')}`))), 'a run of four').not.toEqual([]);
		expect(valueBoxProblems(box(piece(`a${glue('- b')}`))), 'a hyphen held with a space').not.toEqual([]);
		const mark = String.fromCodePoint(0x301);
		expect(valueBoxProblems(box(piece(`a${glue(`-e${mark.repeat(11)}`)}`))), 'one character of twelve units').toEqual([]);
		expect(valueBoxProblems(box(piece(`a${glue(`-e${mark.repeat(12)}`)}`))), 'one character of thirteen units').not.toEqual([]);
		expect(valueBoxProblems(box(piece(`a${glue(`-${String.fromCodePoint(0x200b)}`)}`))), 'a hyphen held with a zero-width space').not.toEqual([]);
	});

	it('the check of the value box refuses what would hold a line sideways or hide a value', () => {
		const piece = (cls: string, text: string): string => `<span class="${cls}">${text}</span>`;
		const box = (cls: string, inner: string): string => `<p>a <bdi data-foreign-value dir="ltr" class="${cls}">${inner}</bdi> b</p>`;
		const ok = piece('inline-block max-w-full break-all', 'abc');
		// The control passes first, so the refusals below are the check's and not an empty match.
		expect(valueBoxProblems(box('border inline-block max-w-full [overflow-wrap:anywhere]', ok))).toEqual([]);
		expect(valueBoxProblems(box('border inline-block [overflow-wrap:anywhere]', ok)), 'inline-block without max-w-full').not.toEqual([]);
		expect(valueBoxProblems(box('border block max-w-full [overflow-wrap:anywhere]', ok)), 'another display').not.toEqual([]);
		expect(valueBoxProblems(box('border inline-block max-w-full whitespace-nowrap', ok)), 'a class that holds a line').not.toEqual([]);
		expect(valueBoxProblems(box('border inline-block max-w-full [overflow-wrap:anywhere]', piece('inline-block max-w-full', 'abc'))), 'a piece without break-all').not.toEqual([]);
		expect(valueBoxProblems(box('border inline-block max-w-full [overflow-wrap:anywhere]', piece('inline-block break-all', 'abc'))), 'a piece without max-w-full').not.toEqual([]);
		expect(valueBoxProblems(box('border inline-block max-w-full [overflow-wrap:anywhere]', `${ok}<wbr>loose`)), 'text outside a piece').not.toEqual([]);
		expect(valueBoxProblems(box('border inline-block max-w-full', ok)), 'no fallback on the box').not.toEqual([]);
		expect(valueBoxProblems(box('border inline-block max-w-full [overflow-wrap:anywhere]', '<span>abc</span>')), 'a piece without a class').not.toEqual([]);
		for (const hides of ['hidden', 'invisible', 'sr-only', 'opacity-0']) {
			expect(valueBoxProblems(box(`border inline-block max-w-full [overflow-wrap:anywhere] ${hides}`, ok)), `the box ${hides}`).not.toEqual([]);
			expect(valueBoxProblems(box('border inline-block max-w-full [overflow-wrap:anywhere]', piece(`inline-block max-w-full break-all ${hides}`, 'abc'))), `a piece ${hides}`).not.toEqual([]);
		}
	});

	it('the Allow/Deny question\'s head and field wrap every line, runs of spaces included', () => {
		// The engine's own question renders in its field, not in the markup box: the same rule holds
		// there. Under `pre-wrap` a run of spaces in a value hangs unseen at a line's end, and what
		// follows it starts a line that reads as the frame's own.
		const field = readFileSync(fileURLToPath(new URL('./PromptQuestionField.svelte', import.meta.url)), 'utf-8');
		for (const marker of ['data-prompt-question', 'data-prompt-head', 'data-prompt-field', 'data-prompt-line']) {
			const tags = [...field.matchAll(/<(?:div|pre|span)\b[^>]*>/g)].map((m) => m[0]).filter((tag) => new RegExp(`\\b${marker}\\b`).test(tag));
			expect(tags, marker).toHaveLength(1);
			const cls = (/\bclass="([^"]*)"/.exec(tags[0]!)?.[1] ?? '').split(/\s+/).filter(Boolean);
			expect(cls.filter((c) => HOLDS_SIDEWAYS.test(c)), marker).toEqual([]);
			if (marker === 'data-prompt-head' || marker === 'data-prompt-field') {
				expect(cls, marker).toContain('[white-space:break-spaces]');
				expect(cls, marker).toContain('[overflow-wrap:anywhere]');
			}
		}
	});

	it('the card counts what lies below its edge by height, so a box of several lines is counted in full', () => {
		// `measureQuestion` reads scrollHeight and the content's bottom in pixels and divides by the
		// line height only then; nothing in the box clamps by a count of lines.
		expect(CHATVIEW).toMatch(/contentLeftBelow\(\{ scrollHeight: el\.scrollHeight, clientHeight: el\.clientHeight/);
		expect(boxClasses().filter((c) => /line-clamp|\[-webkit-box|-webkit-line-clamp/.test(c))).toEqual([]);
	});

	it('every tag the question can carry either wraps unaided or has its rule in the box', () => {
		const ruled = ['pre', 'table'];
		const unknown = PROMPT_EMITTED_TAGS.filter((t) => !WRAPS_UNAIDED.includes(t) && !TABLE_PARTS.includes(t) && !ruled.includes(t));
		expect(unknown, 'a new tag: decide whether it wraps, and add its rule to the box if not').toEqual([]);
		for (const t of ruled) expect(PROMPT_EMITTED_TAGS, t).toContain(t);
	});
});

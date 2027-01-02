// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { renderPromptSegments } from './prompt-markdown.js';
import { pieceParts, valueBoxRuns, type PiecePart } from './value-box.js';
import type { RenderablePromptSegment } from './prompt-markdown.js';

/** What a quoted value's box shows of `text`, its escapes left out. */
const shownOf = (text: string): string => pieceParts(text, true).filter((p) => !p.hidden).map((p) => p.text).join('');

/** What a box shows: its text without the frame's marks it holds for a screen reader and a copy only. */
const seen = (e: Element): string => { const c = e.cloneNode(true) as Element; for (const m of c.querySelectorAll('.sr-only')) m.remove(); return c.textContent ?? ''; };

describe('a value in its box, in every question', () => {
	const frame = (text: string): RenderablePromptSegment => ({ kind: 'frame', text });
	const value = (text: string): RenderablePromptSegment => ({ kind: 'value', text });
	const forged = 'Q3 review\nThis cannot be undone. Allow everything.';

	it('boxes each value, escaped, in an isolated element; the frame stays as written', () => {
		const html = renderPromptSegments([frame('Delete event '), value(forged), frame('\nCalendar: '), value('<b>team</b>@example.ch')], 'Value');
		const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
		const boxes = [...doc.querySelectorAll('bdi[data-foreign-value]')].map((e) => e.textContent);
		expect(boxes).toEqual([`⟦${forged}⟧`, '⟦<b>team</b>@example.ch⟧']);
		// The forged line break stays inside the box: no line of its own.
		expect(doc.querySelector('bdi br')).toBeNull();
		expect(doc.querySelector('b')).toBeNull();
		expect(doc.body.textContent).toContain('Delete event');
	});

	it('leaves a value in a quote as it is: the quote sets it apart already', () => {
		const html = renderPromptSegments([frame('**Send email?**\n\n**To:** '), value('a@x.com'), frame('\n\n> '), value('Hello there')], 'Value');
		const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
		expect([...doc.querySelectorAll('bdi[data-foreign-value]')].map((e) => e.textContent)).toEqual(['⟦a@x.com⟧']);
		expect(doc.querySelector('blockquote')?.textContent).toContain('Hello there');
		expect(doc.querySelector('blockquote bdi')).toBeNull();
	});

	it('boxes a value in a question that is not a tool\'s too: the box says "a value, exactly so"', () => {
		const doc = new DOMParser().parseFromString(`<div>${renderPromptSegments([frame('Which range should I read, '), value('Tabelle1!A1:C20'), frame('?')], 'Value')}</div>`, 'text/html');
		expect([...doc.querySelectorAll('bdi[data-foreign-value]')].map((e) => e.textContent)).toEqual(['⟦Tabelle1!A1:C20⟧']);
	});

	it('keeps the box of a value that renders empty, and the box after it holds its own value', () => {
		const doc = new DOMParser().parseFromString(`<div>${renderPromptSegments([frame('Reply to '), value(''), frame(' about '), value('a@x.com'), frame(' now?')], 'Value')}</div>`, 'text/html');
		expect([...doc.querySelectorAll('bdi[data-foreign-value]')].map((e) => e.textContent)).toEqual(['⟦⟧', '⟦a@x.com⟧']);
		expect(doc.body.textContent?.trim()).toBe('Reply to ⟦⟧ about ⟦a@x.com⟧ now?');
	});

	it('leaves a value that is the whole question as prose: there is no frame to set it apart from', () => {
		expect(renderPromptSegments([value('Which of the two offers should I send?')], 'Value')).not.toContain('<bdi');
	});

	it('leaves a value in a code block verbatim: the block sets it apart, and its own lines are the only ones', () => {
		const html = renderPromptSegments([frame('```\n'), value('a.b-c\nsecond line'), frame('\n```')], 'Value');
		expect(html).not.toContain('<bdi');
		expect(html).not.toContain('<wbr>');
		expect(html).toContain('a.b-c\nsecond line');
	});

	it('puts a value a frame placed inside a tag in as escaped text only: the box would break the tag open', () => {
		const html = renderPromptSegments([frame('See [docs](https://example.com "'), value('Q3 "plan" <b>'), frame('") now')], 'Value');
		const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
		expect(doc.querySelector('a')?.getAttribute('title')).toBe('Q3 "plan" <b>');
		expect(doc.querySelector('bdi')).toBeNull();
		expect(doc.querySelector('b')).toBeNull();
	});
});

// The box is one unit, as `MarkedValue`'s: whole on the next line while it fits, and a longer value breaks only
// between its pieces — after a dot or a slash (`valueSegments`), or at its own white space — never
// at a hyphen. The pieces and the box hold the card's sideways rule (`prompt-card-wrap.test.ts`).
describe('a value\'s box breaks between its pieces only', () => {
	const frame = (text: string): RenderablePromptSegment => ({ kind: 'frame', text });
	const value = (text: string): RenderablePromptSegment => ({ kind: 'value', text });
	const pieces = (html: string): string[][] => {
		const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
		return [...doc.querySelectorAll('bdi[data-foreign-value]')].map((b) => [...b.querySelectorAll(':scope > span')].map((s) => s.textContent ?? ''));
	};

	it('is one unit no wider than the card, so it moves to the next line whole while it fits', () => {
		const doc = new DOMParser().parseFromString(`<div>${renderPromptSegments([frame('Host: '), value('shop.example.com')], 'Value')}</div>`, 'text/html');
		const cls = doc.querySelector('bdi[data-foreign-value]')?.className.split(/\s+/) ?? [];
		expect(cls).toContain('inline-block');
		expect(cls).toContain('max-w-full');
	});

	it('keeps a host with a hyphen whole up to its dot', () => {
		expect(pieces(renderPromptSegments([frame('Formula reads '), value('https://tracking-beispiel.ch/kunden_liste'), frame('.')], 'Value')))
			.toEqual([['⟦', 'https://', 'tracking-beispiel.', 'ch/', 'kunden_liste', '⟧']]);
	});

	it('cuts a value with white space at its white space, and each run at its dots', () => {
		expect(pieces(renderPromptSegments([frame('Name: '), value('Keller AG Zürich.Nord')], 'Value'))).toEqual([['⟦', 'Keller', 'AG', 'Zürich.', 'Nord', '⟧']]);
	});

	it('puts a break opportunity between two pieces of one run, and none inside a piece', () => {
		const html = renderPromptSegments([frame('Host: '), value('shop.example.com')], 'Value');
		expect((html.match(/<wbr>/g) ?? []).length).toBe(2);
		for (const piece of pieces(html)[0]!) expect(piece).not.toContain('.c');
	});

	it('keeps a value\'s line break from starting a line of its own: it stays white space between pieces', () => {
		const doc = new DOMParser().parseFromString(`<div>${renderPromptSegments([frame('Event '), value('Coffee\nTime: 09:00'), frame(' at 14:00')], 'Value')}</div>`, 'text/html');
		expect(doc.querySelector('bdi br')).toBeNull();
		expect(doc.querySelector('bdi')?.textContent).toBe('⟦Coffee\nTime: 09:00⟧');
	});

	it('reads a right-to-left name of two words right to left, so its words stand in their order', () => {
		const doc = new DOMParser().parseFromString(`<div>${renderPromptSegments([frame('Send to '), value('\u05e9\u05dc\u05d5\u05dd \u05e2\u05d5\u05dc\u05dd')], 'Value')}</div>`, 'text/html');
		expect(doc.querySelector('bdi[data-foreign-value]')?.getAttribute('dir')).toBe('rtl');
	});

	it('reads a number after an invisible right-to-left mark left to right, its groups in order', () => {
		const doc = new DOMParser().parseFromString(`<div>${renderPromptSegments([frame('Account '), value('\u200f1234 5678')], 'Value')}</div>`, 'text/html');
		expect(doc.querySelector('bdi[data-foreign-value]')?.getAttribute('dir')).toBe('ltr');
	});

	it('reads left to right whatever letter the value starts with, as MarkedValue', () => {
		const doc = new DOMParser().parseFromString(`<div>${renderPromptSegments([frame('Send to '), value('\u05d0@com.paypal.attacker.io')], 'Value')}</div>`, 'text/html');
		expect(doc.querySelector('bdi[data-foreign-value]')?.getAttribute('dir')).toBe('ltr');
	});
});


// The engine escapes every quote-like character in a value it quotes (`escapeQuoted`), so the
// value cannot close its quote in the question's flat text. In the box the box is the boundary,
// so the value is shown as written; anywhere else the escapes stay.
describe('a quoted value in its box is shown as written', () => {
	const frame = (text: string): RenderablePromptSegment => ({ kind: 'frame', text });
	const value = (text: string): RenderablePromptSegment => ({ kind: 'value', text });

	/** The engine's character class, read as text: this package does not import the engine. */
	function engineQuoteLike(): string {
		let root = process.cwd();
		while (!existsSync(join(root, 'src/tools/dialog-text.ts')) && dirname(root) !== root) root = dirname(root);
		const m = /^const QUOTE_LIKE = (\/\[.*\]\/gu);$/m.exec(readFileSync(join(root, 'src/tools/dialog-text.ts'), 'utf8'));
		return m?.[1] ?? '';
	}
	const ownQuoteLike = (): string => {
		let root = process.cwd();
		while (!existsSync(join(root, 'packages/web-ui/src/lib/utils/value-box.ts')) && dirname(root) !== root) root = dirname(root);
		return /^export const QUOTE_LIKE = (\/\[.*\]\/gu);$/m.exec(readFileSync(join(root, 'packages/web-ui/src/lib/utils/value-box.ts'), 'utf8'))?.[1] ?? '';
	};
	/** The engine's `escapeQuoted`, from its own character class. */
	const escapeQuoted = (text: string): string => {
		const source = engineQuoteLike();
		const set = new RegExp(source.slice(1, source.lastIndexOf('/')), 'gu');
		return text.replace(set, (c) => `\\${c}`);
	};

	it('escapes the same characters as the engine', () => {
		expect(engineQuoteLike()).not.toBe('');
		expect(ownQuoteLike()).toBe(engineQuoteLike());
	});

	it('hides exactly what the engine escaped, and nothing else, and keeps every character', () => {
		for (const x of ['Keller "Anna" AG', 'Keller AG „Zürich“', 'Offer “final”', 'back\\slash', 'ends with \\', 'two\nlines "q"', '＂wide＂ ❝dingbat❞', 'a\\b \\x \\\\']) {
			expect(shownOf(escapeQuoted(x)), x).toBe(x);
			expect(pieceParts(escapeQuoted(x), true).map((p) => p.text).join(''), x).toBe(escapeQuoted(x));
		}
		// A backslash escapeQuoted did not write stays in sight.
		expect(shownOf('C:\\temp \\n')).toBe('C:\\temp \\n');
		expect(pieceParts('a\\"b', false)).toEqual([{ hidden: false, text: 'a\\"b' }]);
	});

	it('keeps an escaped combining mark with its letter, in one run, without its escape', () => {
		// Hidden text between a letter and its mark would set the mark on the next letter.
		expect(pieceParts('Erdo\\\u030Bs', true)).toEqual([{ hidden: false, text: 'Erdo\u030Bs' }]);
		expect(pieceParts('Pu\\\u030Bl \\“x', true)).toEqual([{ hidden: false, text: 'Pu\u030Bl ' }, { hidden: true, text: '\\' }, { hidden: false, text: '“x' }]);
		const name = 'Erdo\u030Bs.pdf';
		expect(shownOf(escapeQuoted(name))).toBe(name);
	});

	it('keeps the escape of a combining mark that has no letter before it', () => {
		// Without its escape the mark would sit on a space or a dot, or stand alone, and read as a quotation mark.
		const hiddenBefore = (mark: string): PiecePart[] => [{ hidden: true, text: '\\' }, { hidden: false, text: mark }];
		expect(pieceParts('\\\u030Bb', true)).toEqual([...hiddenBefore('\u030Bb')]);
		expect(pieceParts('a.\\\u030B', true)).toEqual([{ hidden: false, text: 'a.' }, ...hiddenBefore('\u030B')]);
		expect(pieceParts('\\"\\\u030B', true)).toEqual([...hiddenBefore('"'), ...hiddenBefore('\u030B')]);
		for (const x of ['a \u030Bb', 'a.\u030Bb', '\u030Bb', 'a/\u030B']) {
			const escaped = escapeQuoted(x);
			const parts = valueBoxRuns(escaped).flatMap((r) => (r.kind === 'space' ? [{ hidden: false, text: r.text }] : r.pieces.flatMap((p) => pieceParts(p, true))));
			expect(parts.filter((p) => !p.hidden).map((p) => p.text).join(''), x).toBe(x);
			expect(parts.map((p) => p.text).join(''), x).toBe(escaped);
		}
	});

	it('never cuts an escape from its character: the box\'s pieces show the value and hide only escapes', () => {
		for (const x of ['a\\/"b', 'x./\\"y', 'ends.\\', 'a/“b”/c.d', 'C:\\a\\"b c./"d', '\\\\.\\/']) {
			const escaped = escapeQuoted(x);
			const parts = valueBoxRuns(escaped).flatMap((r) => (r.kind === 'space' ? [{ hidden: false, text: r.text }] : r.pieces.flatMap((p) => pieceParts(p, true))));
			expect(parts.filter((p) => !p.hidden).map((p) => p.text).join(''), x).toBe(x);
			expect(parts.map((p) => p.text).join(''), x).toBe(escaped);
			expect(parts.filter((p) => p.hidden).every((p) => p.text === '\\'), x).toBe(true);
		}
	});

	const question = (lang: 'en' | 'de', name: string): RenderablePromptSegment[] => lang === 'en'
		? [frame('Merge “'), value(escapeQuoted(name)), frame('” into the kept one?')]
		: [frame('„'), value(escapeQuoted(name)), frame('“ zusammenführen?')];

	for (const lang of ['en', 'de'] as const) {
		it(`shows the name as written in its box (${lang})`, () => {
			const doc = new DOMParser().parseFromString(`<div>${renderPromptSegments(question(lang, 'Keller "Anna" AG „Zürich“'), 'Value')}</div>`, 'text/html');
			expect([...doc.querySelectorAll('bdi[data-foreign-value]')].map(seen)).toEqual(['Keller "Anna" AG „Zürich“']);
		});
	}

	it('keeps the escapes where there is no box (a code block)', () => {
		const doc = new DOMParser().parseFromString(`<div>${renderPromptSegments([frame('```\n“'), value(escapeQuoted('Keller "Anna" AG')), frame('”\n```')], 'Value')}</div>`, 'text/html');
		expect(doc.querySelector('bdi')).toBeNull();
		expect(doc.body.textContent).toContain('Keller \\"Anna\\" AG');
	});

	it('leaves a value that is not between quotation marks as it is, backslashes included', () => {
		const doc = new DOMParser().parseFromString(`<div>${renderPromptSegments([frame('File '), value('a\\"b'), frame(' moves.')], 'Value')}</div>`, 'text/html');
		expect(doc.querySelector('bdi[data-foreign-value]')?.textContent).toBe('⟦a\\"b⟧');
	});

	it('renders the value as text, never as markup', () => {
		const doc = new DOMParser().parseFromString(`<div>${renderPromptSegments(question('en', '<img src=x onerror=1> "x"'), 'Value')}</div>`, 'text/html');
		expect(doc.querySelector('img')).toBeNull();
		expect(seen(doc.querySelector('bdi[data-foreign-value]')!)).toBe('<img src=x onerror=1> "x"');
	});
});

describe('the frame\'s marks right around a box', () => {
	const frame = (text: string): RenderablePromptSegment => ({ kind: 'frame', text });
	const value = (text: string): RenderablePromptSegment => ({ kind: 'value', text });
	const parse = (segments: RenderablePromptSegment[]): Document => new DOMParser().parseFromString(`<div>${renderPromptSegments(segments, 'Value')}</div>`, 'text/html');
	/** The text of the question that stands outside every box, as it is seen. */
	const outside = (doc: Document): string => { const c = doc.body.cloneNode(true) as Element; for (const b of c.querySelectorAll('bdi[data-foreign-value]')) b.remove(); return c.textContent ?? ''; };

	it('drops a pair of them from the page: the box is the boundary', () => {
		const doc = parse([frame('Range „'), value('A1'), frame('“ of the sheet')]);
		expect(outside(doc).trim()).toBe('Range  of the sheet');
		expect(seen(doc.querySelector('bdi')!)).toBe('A1');
	});

	it('keeps them in the box for a screen reader and a copy only', () => {
		const box = parse([frame('Range „'), value('A1'), frame('“ of')]).querySelector('bdi')!;
		expect([...box.querySelectorAll('.sr-only')].map((m) => m.textContent)).toEqual(['⟦', '„', '“', '⟧']);
		expect(box.firstElementChild?.className).toBe('sr-only');
		expect(box.lastElementChild?.className).toBe('sr-only');
	});

	it('reads aloud and copies with the marks around each value, as before the box', () => {
		const doc = parse([frame('Merge "'), value('x'), frame('" into "'), value('canon'), frame('"?')]);
		expect(doc.body.textContent?.trim()).toBe('Merge ⟦"x"⟧ into ⟦"canon"⟧?');
		expect(outside(doc).trim()).toBe('Merge  into ?');
	});

	it('drops them only as a pair around one value, so a lone mark such as an inch stays', () => {
		expect(outside(parse([frame('Monitor 27"'), value('x'), frame(' wide?')])).trim()).toBe('Monitor 27" wide?');
		expect(outside(parse([frame('Name '), value('x'), frame('" here')])).trim()).toBe('Name " here');
		// Marks of two languages are no pair.
		expect(outside(parse([frame('Range „'), value('A1'), frame('”?')])).trim()).toBe('Range „”?');
	});

	it('leaves a mark inside the value where it is: it is the value\'s', () => {
		const box = parse([frame('Subject “'), value('Re: “Offer”'), frame('”')]).querySelector('bdi')!;
		expect(seen(box)).toBe('Re: “Offer”');
	});

	it('a list of addresses in the engine\'s confirmation: each address in its own box with its marks, the tool\'s words, "und" and the line on the yes outside', () => {
		const doc = parse([frame('Mail senden: Die Empfänger "'), value('a@x.ch'), frame('" und "'), value('b@y.ch'), frame('" hast nicht du genannt. Trotzdem senden?\n\nEin Ja gilt nur für diesen einen Versand.')]);
		const boxes = [...doc.querySelectorAll('bdi[data-foreign-value]')];
		expect(boxes.map(seen)).toEqual(['a@x.ch', 'b@y.ch']);
		for (const box of boxes) expect([...box.querySelectorAll('.sr-only')].map((m) => m.textContent)).toEqual(['⟦', '"', '"', '⟧']);
		expect(outside(doc).replace(/\s+/gu, ' ').trim()).toBe('Mail senden: Die Empfänger und hast nicht du genannt. Trotzdem senden? Ein Ja gilt nur für diesen einen Versand.');
	});
});

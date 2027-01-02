// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { renderPromptSegments, VALUE_SLOT, type RenderablePromptSegment } from './prompt-markdown.js';
import { boxedSegments, promptValueShown } from './value-box.js';
import { promptBarSegments } from './prompt-bar.js';
import { printCodePoint } from '../hidden-chars.js';
import { buildBodyBlock } from '../../../../../src/integrations/mail/send-core.js';
import { flattenPrompt, promptSegments } from '../../../../../src/core/prompt-value.js';

// A question's value is raw text from the engine: what the card shows of it must be that text,
// character for character, or a mark that says which character stands there. Never a character
// the browser made of an entity, and never nothing where the value has something.

const frame = (text: string): RenderablePromptSegment => ({ kind: 'frame', text });
const value = (text: string): RenderablePromptSegment => ({ kind: 'value', text });
const parse = (html: string): HTMLElement => new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html').body;
/** What a box shows: its text without the frame's marks it holds for a screen reader and a copy only. */
const seen = (e: Element | null): string => { if (e === null) return '(no box)'; const c = e.cloneNode(true) as Element; for (const m of c.querySelectorAll('.sr-only')) m.remove(); return c.textContent ?? ''; };
const box = (segments: RenderablePromptSegment[]): string => seen(parse(renderPromptSegments(segments, 'Value')).querySelector('bdi[data-foreign-value]'));
const prose = (text: string): string => parse(renderPromptSegments([value(text)], 'Value')).textContent ?? '';
/** A frame that carries the slot: the reading does not reconcile, so the degraded rendering runs. */
const degraded = (segments: RenderablePromptSegment[]): string => renderPromptSegments([frame(`Host${VALUE_SLOT}: `), ...segments], 'Value');
const rlo = '&#x202E;moc&#x2E;knab';
/** A character no reader sees, other than a line break the prose keeps. */
const UNSEEN = /[\p{Cc}\p{Cf}\u2028\u2029](?<!\n)/u;

describe('an entity in a value set apart from its frame is text', () => {
	it('shows an entity in a boxed value as written, so no override turns the value around', () => {
		const out = parse(renderPromptSegments([frame('Send to '), value(rlo), frame('?')], 'Value'));
		expect(seen(out.querySelector('bdi[data-foreign-value]'))).toBe(rlo);
		expect(out.textContent).not.toContain('\u202E');
	});

	it.each([
		['decimal', '&#8238;'],
		['hex', '&#x202E;'],
		['named', '&rlm;'],
		['legacy name without its semicolon', '&shy'],
		['doubly encoded', '&amp;#x202E;'],
	])('shows a %s entity in a box as written', (_name, entity) => {
		expect(box([frame('To: '), value(`moc${entity}knab`), frame('.')])).toBe(`moc${entity}knab`);
	});

	it('shows `&amp;` in a value as `&amp;`, which is what the value says', () => {
		expect(box([frame('Subject: '), value('Tom &amp; Jerry'), frame('.')])).toBe('Tom &amp; Jerry');
	});

	it('shows an entity right after a hyphen as it shows one without the hyphen: as written', () => {
		expect(box([frame('Team: '), value('R-&amp;D'), frame('.')])).toBe('R-&amp;D');
		expect(box([frame('Team: '), value('R&amp;D'), frame('.')])).toBe('R&amp;D');
	});

	it('keeps the entity as text where the value has no box: a quote, a code block, a tag', () => {
		expect(parse(renderPromptSegments([frame('Note:\n\n> '), value(rlo)], 'Value')).textContent).toContain(rlo);
		expect(parse(renderPromptSegments([frame('```\n'), value(rlo), frame('\n```')], 'Value')).textContent).toContain(rlo);
		const link = parse(renderPromptSegments([frame('See [docs](https://example.com "'), value(rlo), frame('") now')], 'Value')).querySelector('a');
		expect(link?.getAttribute('title')).toBe(rlo);
	});

	it('shows an entity as written in the degraded rendering too', () => {
		const out = parse(degraded([value('Tom &amp; Jerry'), frame(' and '), value(rlo)]));
		expect([...out.querySelectorAll('bdi[data-foreign-value]')].map(seen)).toEqual(['Tom &amp; Jerry', rlo]);
		expect(out.textContent).not.toContain('\u202E');
	});
});

describe('the model\'s own prose, a value that is the whole question', () => {
	it('reads an entity that names a character a reader sees, as a frame does', () => {
		expect(prose('Tom &amp; Jerry').trim()).toBe('Tom & Jerry');
		expect(prose('Caf&eacute; &#233; &#xE9; &laquo;x&raquo;').trim()).toBe('Café é é «x»');
		expect(prose('a &amp;#x202E; b').trim()).toBe('a &#x202E; b');
	});

	// Each class once as a decimal, a hex and, where one exists, a named entity.
	it.each([
		['direction override', ['&#8238;', '&#x202E;']],
		['direction mark', ['&#8207;', '&#x200F;', '&rlm;', '&lrm;']],
		['direction isolate', ['&#8295;', '&#x2067;']],
		['zero width', ['&#8203;', '&#x200B;', '&ZeroWidthSpace;', '&zwj;', '&zwnj;']],
		['soft hyphen', ['&#173;', '&#xAD;', '&shy;']],
		['control character', ['&#27;', '&#x1B;', '&#133;', '&#x85;', '&Tab;', '&NewLine;']],
		['line and paragraph separator', ['&#8232;', '&#x2029;']],
		['white space that is no space', ['&#12;', '&#x3000;', '&#160;', '&#xA0;', '&nbsp;']],
		['private use, in every plane', ['&#xE000;', '&#57344;', '&#xF0000;', `&#x${(0x100000).toString(16)};`, `&#${0x10fffd};`]],
		['the opener of a mark', ['&#x27E8;', '&#10216;']],
		['no character at all', ['&#0;', '&#xD800;', '&#55296;', `&#x${(0x110000).toString(16)};`, `&#${9_999_999};`]],
		['legacy name a browser reads before more letters', ['&shyx;', '&shy1;', '&shy_;', '&shy']],
	])('shows an entity in the prose that would decode to a %s as written', (_name, entities) => {
		for (const e of entities) {
			const shown = prose(`Pay moc${e}knab now?`);
			expect(shown, e).toContain(`moc${e}knab`);
			expect(shown, e).not.toMatch(UNSEEN);
			expect(shown, e).not.toMatch(/[\p{Co}\u00A0]/u);
		}
	});

	it('shows a direction mark as its code point also where real text could put one, before digits', () => {
		const shown = prose('IBAN\u200F 1234 5678');
		expect(shown).toContain(`IBAN${printCodePoint('\u200F', true)} 1234 5678`);
		expect(shown).not.toMatch(UNSEEN);
	});

	it('cannot forge a mark of ours: an encoded or a typed opener stands as its code point', () => {
		// The opener is refused; the closer alone makes no mark.
		expect(prose('moc&#x27E8;U+202E&#x27E9;knab')).toContain('moc&#x27E8;U+202E⟩knab');
		expect(prose('moc⟨U+202E⟩knab')).toContain(`moc${printCodePoint('⟨', true)}U+202E⟩knab`);
	});

	it('shows a raw character that draws nothing as its code point, not only an encoded one', () => {
		const shown = prose('Pay moc\u202Eknab now?');
		expect(shown).toContain(`moc${printCodePoint('\u202E', true)}knab`);
		expect(shown).not.toMatch(UNSEEN);
	});

	it('keeps its line breaks and a joiner real text puts between two parts of an emoji', () => {
		const html = renderPromptSegments([value('Line one\nLine two 👩\u200D💻')], 'Value');
		expect(html).toContain('<br>');
		expect(parse(html).textContent).toContain('👩\u200D💻');
	});

	it('degrades with only a visible entity read, and a raw hidden character as its code point', () => {
		const out = renderPromptSegments([value(`Tom &amp; Jerry &#x202E;x\u200By${VALUE_SLOT}`)], 'Value');
		const text = parse(out).textContent ?? '';
		expect(text).toContain('Tom & Jerry &#x202E;x');
		expect(text).toContain(printCodePoint('\u200B', true));
		expect(text).not.toMatch(UNSEEN);
	});
});

describe('a value no reader would see says what it is', () => {
	it.each([
		['one space', ' ', '⟨U+0020⟩'],
		['white space only', ' \t', '⟨U+0020⟩⟨U+0009⟩'],
		['a no-break space', '\u00A0', '⟨U+00A0⟩'],
		['a zero width space', '\u200B', '⟨U+200B⟩'],
		['a joiner and a direction mark', '\u200D\u200F', '⟨U+200D⟩⟨U+200F⟩'],
		['the slot character alone', VALUE_SLOT, '⟨U+E000⟩'],
	])('shows a value of %s as the code point of each character, in its box', (_name, text, shown) => {
		expect(box([frame('Delete '), value(text), frame('?')])).toBe(shown);
		expect(boxedSegments([frame('Delete '), value(text), frame('?')]).find((s) => s.kind === 'value')?.text).toBe(shown);
	});

	it.each([
		['a private-use character of plane 15', '\u{F0000}', '⟨U+F0000⟩'],
		['a private-use character of plane 0 other than a slot', '\uF000', '⟨U+F000⟩'],
	])('shows a value of only %s as its code point', (_name, text, shown) => {
		expect(box([frame('Delete '), value(text), frame('?')])).toBe(shown);
	});

	it('leaves a value a reader sees as it is', () => {
		expect(promptValueShown('a b')).toBe('a b');
		expect(box([frame('Delete '), value('report.pdf'), frame('?')])).toBe('report.pdf');
	});

	it('says what the model\'s prose is when nothing in it shows', () => {
		expect(prose('\u200B').trim()).toBe('⟨U+200B⟩');
	});
});

describe('a slot character in a value stands as its code point, on every place that shows the question', () => {
	const mark = printCodePoint(VALUE_SLOT, true);

	it('on the card, in its box', () => {
		expect(box([frame('Body: '), value(`x${VALUE_SLOT}y`), frame('.')])).toBe(`x${mark}y`);
	});

	it('in a quote, where a mail\'s text stands', () => {
		const text = parse(renderPromptSegments([frame('Text:\n\n> '), value(`Hallo${VALUE_SLOT}Welt`)], 'Value')).textContent ?? '';
		expect(text).toContain(`Hallo${mark}Welt`);
		expect(text).not.toContain(VALUE_SLOT);
	});

	it('in the degraded rendering', () => {
		const out = parse(degraded([value(`x${VALUE_SLOT}y`)]));
		expect(seen(out.querySelector('bdi[data-foreign-value]'))).toBe(`x${mark}y`);
	});

	it('in the field and the head, and in the bar', () => {
		expect(boxedSegments([frame('Body: '), value(`x${VALUE_SLOT}y`)])[1]?.text).toBe(`x${mark}y`);
		expect(promptBarSegments([frame('**Body:** '), value(`x${VALUE_SLOT}y`)]).filter((s) => s.kind === 'value').map((s) => s.text)).toEqual([`x${mark}y`]);
		expect(promptBarSegments([value(`Pay moc\u202Eknab${VALUE_SLOT}?`)]).map((s) => s.text).join('')).toBe(`Pay moc${printCodePoint('\u202E', true)}knab${mark}?`);
	});

	it('marks every private-use character in a value, not only the slot', () => {
		expect(box([frame('Body: '), value('a\uF000b\u{100000}c'), frame('.')])).toBe('a⟨U+F000⟩b⟨U+100000⟩c');
	});

	it('shows a mark the engine printed into a mail line as the engine and the CLI show it', () => {
		const block = buildBodyBlock('Pay 1234\u202E5678 now, x\u27E8y', 'en');
		const engine = promptSegments(block).filter((s) => s.kind === 'value').map((s) => s.text);
		expect(engine).toContain('Pay 1234⟨U+202E⟩5678 now, x⟨U+27E8⟩y');
		const card = parse(renderPromptSegments(promptSegments(block).map((s) => ({ kind: s.kind, text: s.text })), 'Value'));
		expect(card.querySelector('blockquote')?.textContent).toContain('Pay 1234⟨U+202E⟩5678 now, x⟨U+27E8⟩y');
		expect(flattenPrompt(block)).toContain('Pay 1234⟨U+202E⟩5678 now, x⟨U+27E8⟩y');
		expect(card.textContent).not.toContain('⟨U+27E8⟩U+');
		// The head, the field and the bar box the value without the card markup: the same text there.
		const segs = [frame('Body: '), value('x⟨U+202E⟩y'), frame('.')];
		expect(boxedSegments(segs)[1]?.text).toBe('x⟨U+202E⟩y');
		expect(promptBarSegments(segs).filter((s) => s.kind === 'value').map((s) => s.text)).toEqual(['x⟨U+202E⟩y']);
	});

	it('with the one printer the engine\'s mail confirmation uses', () => {
		expect(mark).toBe('⟨U+E000⟩');
	});
});

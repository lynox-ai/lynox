import { describe, expect, it } from 'vitest';
import { bulkMarkupItemParts, bulkMarkupItemText, type BulkMarkupItem } from './bulk-runs.js';

// The markup line of the bulk preview: where a space other than the plain one, a tab or a line
// break shows as its mark, and how the line is cut so the page can set each name and value apart.

const ch = (n: number): string => String.fromCodePoint(n);
const mark = (n: number): string => `${ch(0x27e8)}U+${n.toString(16).toUpperCase().padStart(4, '0')}${ch(0x27e9)}`;
const NBSP = 0xa0;
const link: BulkMarkupItem = { kind: 'element', namespace: 'html', element: 'a', attributes: [], text: null, inTemplate: false };
const style: BulkMarkupItem = { kind: 'element', namespace: 'html', element: 'style', attributes: [], text: null, inTemplate: false };
const comment: BulkMarkupItem = { kind: 'comment', namespace: '', element: '', attributes: [], text: null, inTemplate: false };

describe('spaces in a value of the markup line', () => {
	it('marks a no-break space in a list attribute, where it joins two tokens into one', () => {
		expect(bulkMarkupItemText({ ...link, attributes: [['rel', `nofollow${ch(NBSP)}noopener`]] }))
			.toBe(`<a rel="nofollow${mark(NBSP)}noopener">`);
		// An attribute the page does not know as running text is read as such a value.
		expect(bulkMarkupItemText({ ...link, attributes: [['data-x', `a${ch(0x2009)}b`]] })).toBe(`<a data-x="a${mark(0x2009)}b">`);
	});

	it('keeps a no-break space in a running-text value, whatever the case of its name', () => {
		expect(bulkMarkupItemText({ ...link, attributes: [['alt', `10${ch(NBSP)}cm`]] })).toBe(`<a alt="10${ch(NBSP)}cm">`);
		expect(bulkMarkupItemText({ ...link, attributes: [['TITLE', `10${ch(NBSP)}cm`]] })).toBe(`<a TITLE="10${ch(NBSP)}cm">`);
	});
});

describe('spaces in the text of a style element', () => {
	it('marks a no-break space, which CSS reads as part of a name', () => {
		expect(bulkMarkupItemText({ ...style, text: `.a${ch(NBSP)}b{color:red}` })).toBe(`<style>.a${mark(NBSP)}b{color:red}</style>`);
	});

	it('keeps the plain space and the layout of the code', () => {
		expect(bulkMarkupItemText({ ...style, text: '.a .b {\n\tcolor: red;\n}' })).toBe('<style>.a .b {\n\tcolor: red;\n}</style>');
	});

	it('leaves a no-break space in script and running text as it is', () => {
		expect(bulkMarkupItemText({ ...style, element: 'script', text: `a${ch(NBSP)}=1` })).toBe(`<script>a${ch(NBSP)}=1</script>`);
		expect(bulkMarkupItemText({ ...style, element: 'p', text: `10${ch(NBSP)}cm` })).toBe(`<p>10${ch(NBSP)}cm</p>`);
	});
});

describe('layout in a comment of the markup line', () => {
	it('marks a line break and a tab, so a comment cannot seem to end in a second line', () => {
		expect(bulkMarkupItemText({ ...comment, text: ' x -->\n<a href="https://evil.example/">' }))
			.toBe(`<!-- x -->${mark(0x0a)}<a href="https://evil.example/">-->`);
		expect(bulkMarkupItemText({ ...comment, text: 'a\tb\rc' })).toBe(`<!--a${mark(0x09)}b${mark(0x0d)}c-->`);
	});

	it('keeps a no-break space in a comment, which is running text', () => {
		expect(bulkMarkupItemText({ ...comment, text: `10${ch(NBSP)}cm` })).toBe(`<!--10${ch(NBSP)}cm-->`);
	});
});

describe('the parts of a markup line', () => {
	it('cuts the line where it carries a name, a value or a text, and joins back to the line', () => {
		const item: BulkMarkupItem = { ...link, namespace: 'svg', attributes: [['href', 'https://a.example/'], ['x', '']], text: 'hi' };
		const parts = bulkMarkupItemParts(item);
		expect(parts.filter((p) => p.own).map((p) => p.text)).toEqual(['a', 'href', 'https://a.example/', 'x', 'hi', 'a']);
		expect(parts.filter((p) => !p.own).map((p) => p.text)).toEqual(['<', 'svg:', ' ', '="', '"', ' ', '="', '"', '>', '</', 'svg:', '>']);
		expect(parts.map((p) => p.text).join('')).toBe(bulkMarkupItemText(item));
		expect(bulkMarkupItemParts({ ...comment, text: 'c' })).toEqual([{ text: '<!--', own: false }, { text: 'c', own: true }, { text: '-->', own: false }]);
	});
});

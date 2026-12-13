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
		expect(bulkMarkupItemText({ ...style, element: 'title', text: `10${ch(NBSP)}cm` })).toBe(`<title>10${ch(NBSP)}cm</title>`);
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
		expect(bulkMarkupItemParts({ ...comment, text: 'c' }))
			.toEqual([{ text: '<!--', own: false, dir: null }, { text: 'c', own: true, dir: 'auto' }, { text: '-->', own: false, dir: null }]);
	});

	it('isolates names, values that are not running text and code left to right, running text in its own direction', () => {
		const dirs = (item: BulkMarkupItem): [string, string | null][] => bulkMarkupItemParts(item).filter((p) => p.own).map((p) => [p.text, p.dir]);
		expect(dirs({ ...link, attributes: [['href', 'https://a.example/'], ['rel', 'x'], ['alt', 'Rot'], ['Title', 'T']], text: 'hi' }))
			.toEqual([['a', 'ltr'], ['href', 'ltr'], ['https://a.example/', 'ltr'], ['rel', 'ltr'], ['x', 'ltr'], ['alt', 'ltr'], ['Rot', 'auto'],
				['Title', 'ltr'], ['T', 'auto'], ['hi', 'ltr'], ['a', 'ltr']]);
		expect(dirs({ ...style, text: '.a{}' })).toEqual([['style', 'ltr'], ['.a{}', 'ltr'], ['style', 'ltr']]);
		expect(dirs({ ...style, element: 'script', text: 'x()' })).toEqual([['script', 'ltr'], ['x()', 'ltr'], ['script', 'ltr']]);
		expect(dirs({ ...comment, text: 'c' })).toEqual([['c', 'auto']]);
	});

	it('isolates a link target that starts with a right-to-left letter left to right, so it cannot read backwards', () => {
		const href = `//${ch(0x5d0)}.evil.example/${ch(0x5d1)}/bank.example`;
		const value = bulkMarkupItemParts({ ...link, attributes: [['href', href]] }).find((p) => p.text === href);
		expect(value).toEqual({ text: href, own: true, dir: 'ltr' });
	});
});

describe('the text of an element that is not running text', () => {
	const dir = (element: string, text: string): [string, string | null][] =>
		bulkMarkupItemParts({ ...style, element, text }).filter((p) => p.own && p.text !== element).map((p) => [p.text, p.dir]);
	const href = `${ch(0x5d0)}<a href="//${ch(0x5d0)}.evil.example/${ch(0x5d1)}/bank.example">`;

	it('isolates it left to right in every element but title and textarea, also one the engine adds later', () => {
		for (const element of ['script', 'style', 'noscript', 'noembed', 'noframes', 'iframe', 'xmp', 'plaintext', 'some-new-carrier']) {
			expect(dir(element, href), element).toEqual([[href, 'ltr']]);
		}
		for (const element of ['title', 'textarea', 'TITLE']) expect(dir(element, href), element).toEqual([[href, 'auto']]);
	});

	it('marks a soft hyphen between letters in it, where a nested link target could hide it', () => {
		const shy = ch(0xad);
		expect(bulkMarkupItemText({ ...style, element: 'noscript', text: `pay${shy}pal` })).toBe(`<noscript>pay${mark(0xad)}pal</noscript>`);
		expect(bulkMarkupItemText({ ...style, element: 'title', text: `pay${shy}pal` })).toBe(`<title>pay${shy}pal</title>`);
	});

	it('reads the text of a title or textarea outside HTML as code, where it can hold a link', () => {
		const shy = ch(0xad);
		for (const namespace of ['svg', 'mathml', 'other']) {
			for (const element of ['title', 'textarea']) {
				const item: BulkMarkupItem = { ...style, namespace, element, text: href };
				expect(bulkMarkupItemParts(item).filter((p) => p.own && p.text !== element).map((p) => [p.text, p.dir]), `${namespace}:${element}`)
					.toEqual([[href, 'ltr']]);
				expect(bulkMarkupItemText({ ...item, text: `pay${shy}pal` })).toBe(`<${namespace}:${element}>pay${mark(0xad)}pal</${namespace}:${element}>`);
			}
		}
		expect(dir('title', href)).toEqual([[href, 'auto']]);
	});

	it('marks a line break in it, except in script and style, whose layout is the code', () => {
		expect(bulkMarkupItemText({ ...style, element: 'noscript', text: 'a\nb' })).toBe(`<noscript>a${mark(0x0a)}b</noscript>`);
		expect(bulkMarkupItemText({ ...style, element: 'script', text: 'a\nb' })).toBe('<script>a\nb</script>');
		expect(bulkMarkupItemText({ ...style, text: 'a\nb' })).toBe('<style>a\nb</style>');
	});
});

describe('the edge of a comment and layout in other running text', () => {
	it('reads a comment in its frame, so a direction mark before its end shows as it did', () => {
		const rlm = ch(0x200f);
		expect(bulkMarkupItemText({ ...comment, text: `abc${rlm}` })).toBe(`<!--abc${rlm}-->`);
	});

	it('marks a line break in the text of a title or textarea, as in a comment', () => {
		const text = 'x</title>\n<a href="https://evil.example/">';
		expect(bulkMarkupItemText({ ...style, element: 'title', text })).toBe(`<title>x</title>${mark(0x0a)}<a href="https://evil.example/"></title>`);
		expect(bulkMarkupItemText({ ...style, element: 'textarea', text: 'a\tb' })).toBe(`<textarea>a${mark(0x09)}b</textarea>`);
	});
});

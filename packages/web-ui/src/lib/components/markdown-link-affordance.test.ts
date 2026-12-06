// @vitest-environment jsdom
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compile } from 'svelte/compiler';
import { checkedFragment, type UncheckedWords } from '../utils/allowed-targets.js';
import { renderSanitizedMarkdown } from '../utils/markdown-render.js';

/**
 * A link in a chat answer must read as one at a glance.
 *
 * Measured, not read from the source: this file used to assert that the template
 * carried `prose-a:underline` and no `prose-a:no-underline`. Both held, and the
 * rendered link still had the body colour and no underline at all, because the
 * package loads no typography plugin and every `prose-*` class compiles to nothing.
 * A class in the source says nothing about what reaches the screen. So the
 * component's own stylesheet is compiled here, put into a document, and the
 * computed style of a real rendered link is read.
 */
const SOURCE = readFileSync(join(__dirname, 'MarkdownRenderer.svelte'), 'utf-8');
const WORDS: UncheckedWords = {
	link: (text, address) => `${text} (${address}, nicht geprüft)`,
	bare: (address) => `${address} (nicht geprüft)`,
	image: (address) => `(Bild: ${address}, nicht geprüft)`,
};
let scope = '';
let css = '';

beforeAll(() => {
	css = compile(SOURCE, { filename: 'MarkdownRenderer.svelte', css: 'external', generate: 'client' }).css?.code ?? '';
	scope = /div\.(svelte-[a-z0-9]+)/.exec(css)?.[1] ?? '';
	const style = document.createElement('style');
	style.textContent = css;
	document.head.append(style);
});

/** A rendered answer with one known link and one address shown as text, as the chat inserts it. */
function answer(): HTMLElement {
	const root = document.createElement('div');
	root.className = `markdown-root ${scope}`;
	const md = 'Gefunden auf [gold.de](https://www.gold.de/kurse/goldpreis/), dazu [LBMA](https://www.lbma.org.uk).';
	root.append(checkedFragment(renderSanitizedMarkdown(md), { links: 'checked', allowed: new Set(['https://www.gold.de/kurse/goldpreis/']) }, WORDS, document));
	document.body.replaceChildren(root);
	return root;
}

describe('a link in a chat answer', () => {
	it('positive control: the component\'s stylesheet compiled and scopes the root', () => {
		expect(scope).not.toBe('');
		expect(css).toContain('a[href]');
	});

	it('⭐ has the accent colour and an opaque one-pixel underline two pixels below the text, unlike the body text', () => {
		const root = answer();
		const links = root.querySelectorAll('a[href]');
		expect(links).toHaveLength(1);
		const link = getComputedStyle(links[0]!);
		const body = getComputedStyle(root.querySelector('p')!);
		expect(link.color).toBe('var(--color-accent-text)');
		expect(link.textDecorationLine).toBe('underline');
		expect(body.textDecorationLine).not.toBe('underline');
		expect(link.textDecorationThickness).toBe('1px');
		expect(link.textUnderlineOffset).toBe('2px');
	});

	/** The declared rules, where jsdom cannot compute a value (it does not resolve `currentColor` nor apply `:hover`). */
	function linkRule(selector: RegExp): CSSStyleRule {
		const rules = [...document.styleSheets].flatMap((sheet) => [...sheet.cssRules])
			.filter((r): r is CSSStyleRule => r instanceof CSSStyleRule && selector.test(r.selectorText));
		expect(rules).toHaveLength(1);
		return rules[0]!;
	}

	it('draws the underline in the link\'s own colour, opaque', () => {
		expect(linkRule(/a\[href\]$/).style.textDecorationColor.toLowerCase()).toBe('currentcolor');
	});

	it('keeps bold words inside a link in the link\'s colour', () => {
		const root = document.createElement('div');
		root.className = `markdown-root ${scope}`;
		const md = 'Siehe [**gold.de**](https://www.gold.de/kurse/goldpreis/).';
		root.append(checkedFragment(renderSanitizedMarkdown(md), { links: 'checked', allowed: new Set(['https://www.gold.de/kurse/goldpreis/']) }, WORDS, document));
		document.body.replaceChildren(root);
		const strong = root.querySelector('a[href] strong');
		expect(strong).not.toBeNull();
		expect(getComputedStyle(strong!).color).toBe(getComputedStyle(root.querySelector('a[href]')!).color);
		expect(getComputedStyle(strong!).color).toBe('var(--color-accent-text)');
	});

	it('thickens the underline to two pixels on hover', () => {
		expect(linkRule(/a\[href\]:hover$/).style.textDecorationThickness).toBe('2px');
	});

	it('the "not checked" note beside it is plain text: no link, no underline', () => {
		const root = answer();
		expect(root.textContent).toContain('LBMA (lbma.org.uk, nicht geprüft)');
		expect(getComputedStyle(root.querySelector('p')!).textDecorationLine).not.toBe('underline');
	});
});

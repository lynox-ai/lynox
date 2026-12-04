// @vitest-environment jsdom
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compile } from 'svelte/compiler';
import { checkedFragment, type UncheckedWords } from '../utils/allowed-targets.js';
import { renderPromptMarkdown } from '../utils/prompt-markdown.js';

/**
 * A link in the permission prompt must read as a link, the same as in a chat answer.
 *
 * Measured, not read from the source: the prompt's container styles its content with Tailwind
 * arbitrary variants, and none of them gave an `a` a colour or an underline, so a link had the
 * muted text colour and nothing else. The component's own stylesheet is compiled here, put into a
 * document, and the computed style of a link rendered through the prompt's real pipeline is read.
 */
const SOURCE = readFileSync(join(__dirname, 'ChatView.svelte'), 'utf-8');
const WORDS: UncheckedWords = {
	link: (text, address) => `${text} (${address}, nicht geprüft)`,
	bare: (address) => `${address} (nicht geprüft)`,
	image: (address) => `(Bild: ${address}, nicht geprüft)`,
};
const KNOWN = 'https://www.gold.de/kurse/goldpreis/';
let scope = '';
let css = '';

beforeAll(() => {
	css = compile(SOURCE, { filename: 'ChatView.svelte', css: 'external', generate: 'client' }).css?.code ?? '';
	scope = /div\[data-prompt-markdown\]\.(svelte-[a-z0-9]+)/.exec(css)?.[1] ?? '';
	const style = document.createElement('style');
	// The container's own Tailwind class `[&_strong]:text-text` lives in the utilities layer, not in
	// the component's stylesheet; a stand-in with the same specificity puts that pressure on `strong`.
	style.textContent = `[data-prompt-markdown] strong { color: rgb(1, 2, 3); }\n${css}`;
	document.head.append(style);
});

/** The prompt's container as ChatView fills it: rendered prompt markdown, links checked on the inserted nodes. */
function prompt(md: string): HTMLElement {
	const box = document.createElement('div');
	box.setAttribute('data-prompt-markdown', '');
	box.className = scope;
	box.append(checkedFragment(renderPromptMarkdown(md), { links: 'checked', allowed: new Set([KNOWN]) }, WORDS, document));
	document.body.replaceChildren(box);
	return box;
}

function rule(selector: RegExp): CSSStyleRule {
	const rules = [...document.styleSheets].flatMap((sheet) => [...sheet.cssRules])
		.filter((r): r is CSSStyleRule => r instanceof CSSStyleRule && selector.test(r.selectorText));
	expect(rules).toHaveLength(1);
	return rules[0]!;
}

describe('a link in the permission prompt', () => {
	it('positive control: the component\'s stylesheet compiled and scopes the prompt container', () => {
		expect(scope).not.toBe('');
	});

	it('⭐ has the accent colour and an opaque one-pixel underline two pixels below the text', () => {
		const box = prompt(`Öffne [gold.de](${KNOWN}) und [LBMA](https://www.lbma.org.uk).`);
		const links = box.querySelectorAll('a[href]');
		expect(links).toHaveLength(1);
		const link = getComputedStyle(links[0]!);
		expect(link.color).toBe('var(--color-accent-text)');
		expect(link.textDecorationLine).toBe('underline');
		expect(link.textDecorationThickness).toBe('1px');
		expect(link.textUnderlineOffset).toBe('2px');
	});

	it('draws the underline in the link\'s own colour, opaque', () => {
		expect(rule(/data-prompt-markdown\][^ ]* a\[href\]$/).style.textDecorationColor.toLowerCase()).toBe('currentcolor');
	});

	it('thickens the underline to two pixels on hover', () => {
		expect(rule(/data-prompt-markdown\][^ ]* a\[href\]:hover$/).style.textDecorationThickness).toBe('2px');
	});

	it('keeps bold words inside a link in the link\'s colour', () => {
		const box = prompt(`Siehe [**gold.de**](${KNOWN}).`);
		const strong = box.querySelector('a[href] strong');
		expect(strong).not.toBeNull();
		expect(getComputedStyle(strong!).color).toBe('var(--color-accent-text)');
	});

	it('control: bold words outside a link take the container\'s bold colour', () => {
		const box = prompt('Ein **fettes** Wort.');
		expect(getComputedStyle(box.querySelector('strong')!).color).toBe('rgb(1, 2, 3)');
	});

	it('the "not checked" note beside it is plain text, not a link', () => {
		const box = prompt(`Öffne [gold.de](${KNOWN}) und [LBMA](https://www.lbma.org.uk).`);
		expect(box.textContent).toContain('LBMA (lbma.org.uk, nicht geprüft)');
		expect([...box.querySelectorAll('a')].map((a) => a.textContent)).toEqual(['gold.de']);
	});
});

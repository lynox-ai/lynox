// @vitest-environment jsdom
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compile } from 'svelte/compiler';
import { checkedFragment, type UncheckedWords } from '../utils/allowed-targets.js';
import { renderPromptMarkdown } from '../utils/prompt-markdown.js';

/**
 * A link that passed the check in the opened text of an answered question reads as a link, as on the
 * card. The card's rule is scoped to ChatView's own elements, so AnsweredLine carries its own: its
 * stylesheet is compiled here and the computed style of a link rendered through the real pipeline read.
 */
const SOURCE = readFileSync(join(__dirname, 'AnsweredLine.svelte'), 'utf-8');
const WORDS: UncheckedWords = {
	link: (text, address) => `${text} (${address}, nicht geprüft)`,
	bare: (address) => `${address} (nicht geprüft)`,
	image: (address) => `(Bild: ${address}, nicht geprüft)`,
};
const KNOWN = 'https://www.gold.de/kurse/goldpreis/';
let scope = '';

beforeAll(() => {
	const css = compile(SOURCE, { filename: 'AnsweredLine.svelte', css: 'external', generate: 'client' }).css?.code ?? '';
	scope = /div\[data-answered-whole\]\.(svelte-[a-z0-9]+)/.exec(css)?.[1] ?? '';
	const style = document.createElement('style');
	style.textContent = `[data-answered-whole] strong { color: rgb(1, 2, 3); }\n${css}`;
	document.head.append(style);
});

function opened(md: string): HTMLElement {
	const box = document.createElement('div');
	box.setAttribute('data-answered-whole', '');
	box.className = scope;
	box.append(checkedFragment(renderPromptMarkdown(md), { links: 'checked', allowed: new Set([KNOWN]) }, WORDS, document));
	document.body.replaceChildren(box);
	return box;
}

describe('a link in the opened text of an answered question', () => {
	it('positive control: the component\'s stylesheet compiled and scopes the opened text', () => {
		expect(scope).not.toBe('');
	});

	it('has the card\'s accent colour and one-pixel underline two pixels below the text; an unchecked one stays text', () => {
		const box = opened(`Öffne [gold.de](${KNOWN}) und [LBMA](https://www.lbma.org.uk).`);
		const links = box.querySelectorAll('a[href]');
		expect(links).toHaveLength(1);
		const link = getComputedStyle(links[0]!);
		expect(link.color).toBe('var(--color-accent-text)');
		expect(link.textDecorationLine).toBe('underline');
		expect(link.textDecorationThickness).toBe('1px');
		expect(link.textUnderlineOffset).toBe('2px');
	});

	it('keeps bold words inside a link in the link\'s colour; CONTROL: bold outside a link keeps its own', () => {
		const box = opened(`Siehe [**gold.de**](${KNOWN}) und **fett**.`);
		expect(getComputedStyle(box.querySelector('a[href] strong')!).color).toBe('var(--color-accent-text)');
		expect(getComputedStyle(box.querySelector(':scope > p > strong')!).color).toBe('rgb(1, 2, 3)');
	});
});

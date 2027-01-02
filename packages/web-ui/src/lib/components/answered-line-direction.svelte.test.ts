import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

// `svelte` resolves to its server entry under node, where `mount` throws; the component is mounted
// with the client entry, loaded by path (as in prompt-anchor-plain.svelte.test.ts).
const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;
const { default: AnsweredLine } = await import('./AnsweredLine.svelte');
const i18n = await import('../i18n.svelte.js');

let host: HTMLElement;
let app: Record<string, unknown> | null = null;

beforeEach(() => {
	document.body.innerHTML = '';
	host = document.createElement('div');
	document.body.appendChild(host);
});
afterEach(() => {
	if (app !== null) unmount(app);
	app = null;
});

describe('the line of an answered question', () => {
	it('reads a right-to-left name of two words right to left in its box, and an address led by a right-to-left letter left to right', async () => {
		const name = '\u05e9\u05dc\u05d5\u05dd \u05e2\u05d5\u05dc\u05dd';
		const address = '\u05d0@com.paypal.attacker.io';
		app = mount(AnsweredLine, { target: host, props: {
			question: `Send to ${name} from ${address}?`,
			segments: [{ kind: 'frame', text: 'Send to ' }, { kind: 'value', text: name }, { kind: 'frame', text: ' from ' }, { kind: 'value', text: address }, { kind: 'frame', text: '?' }],
			state: 'allowed',
		} });
		flushSync();
		await tick();
		const boxes = [...host.querySelectorAll('[data-foreign-value]')];
		expect(boxes.length).toBeGreaterThan(0);
		expect(boxes.map((b) => [b.textContent, b.getAttribute('dir')])).toContainEqual([`⟦${name}⟧`, 'rtl']);
		expect(boxes.map((b) => [b.textContent, b.getAttribute('dir')])).toContainEqual([`⟦${address}⟧`, 'ltr']);
	});
});

describe('a line break inside a value of the folded line', () => {
	const mountValue = async (value: string): Promise<Element | null> => {
		app = mount(AnsweredLine, { target: host, props: {
			question: `Befehl „${value}“ ausführen?`,
			segments: [{ kind: 'frame', text: '⚠ Befehl „' }, { kind: 'value', text: value }, { kind: 'frame', text: '“ ausführen?' }],
			state: 'allowed',
		} });
		flushSync();
		await tick();
		return host.querySelector('[data-answered-about]');
	};

	it('shows as a drawn sign, not as a character of the value, read aloud as an image named line break with a space on either side', async () => {
		const about = await mountValue('rm -rf a\nrm -rf b');
		const sign = about?.querySelector('[data-value-break]');
		expect(sign, 'positive control: the sign is there').not.toBeNull();
		// A drawing, not text: no character a value could hold is it, and a copy does not carry it.
		expect(sign?.tagName.toLowerCase()).toBe('svg');
		expect(sign?.textContent).toBe('');
		expect(sign?.getAttribute('role')).toBe('img');
		expect(sign?.getAttribute('aria-label')).toBe('Zeilenumbruch');
		expect(sign?.getAttribute('class')).toContain('text-accent-text');
		// A space on either side, for a screen reader only, so the name never runs into the value's words.
		expect(sign?.previousElementSibling?.className).toBe('sr-only');
		expect(sign?.previousElementSibling?.textContent).toBe(' ');
		expect(sign?.nextElementSibling?.className).toBe('sr-only');
		expect(sign?.nextElementSibling?.textContent).toBe(' ');
		expect(about?.textContent).toContain('rm -rf a  rm -rf b');
		const whole = host.querySelector('[data-answered-whole]');
		expect(whole?.querySelector('[data-value-break]')).toBeNull();
		expect(whole?.textContent).toContain('rm -rf a⟧\n⟦rm -rf b');
	});

	it('a value that holds the sign itself shows it as its code point, never as the break', async () => {
		const about = await mountValue('rm -rf a\u21B5rm -rf b');
		expect(about?.querySelector('[data-value-break]')).toBeNull();
		expect(about?.querySelector('[data-value-codepoint]')?.textContent).toBe('\u27E8U+21B5\u27E9');
		expect(about?.textContent).not.toContain('\u21B5');
	});
});

describe('the opened text wraps as the card does', () => {
	it('a question mark after a value stands with the value\'s box in one row, as on the card', async () => {
		app = mount(AnsweredLine, { target: host, props: {
			question: 'Seite auf „docs.example.ch“ lesen?\nEin Ja gilt nur für dieses eine Lesen.',
			segments: [{ kind: 'frame', text: 'Seite auf ' }, { kind: 'value', text: 'docs.example.ch' }, { kind: 'frame', text: '? Ein Ja gilt nur für dieses eine Lesen.\nNoch eine Zeile.' }],
			state: 'allowed',
		} });
		flushSync();
		await tick();
		const whole = host.querySelector('[data-answered-whole]');
		const tail = whole?.querySelector('[data-value-tail]');
		expect(tail, 'positive control: the value and its tail are one unit').not.toBeNull();
		expect(tail?.querySelector('[data-prompt-value]')?.textContent).toBe('⟦docs.example.ch⟧');
		expect(tail?.textContent).toBe('⟦docs.example.ch⟧?');
		// The value breaks only between its pieces, as on the card.
		expect(whole?.querySelector('[data-prompt-value] wbr')).not.toBeNull();
	});

	it('a question without segments that ends on a line break shows no empty last row', async () => {
		app = mount(AnsweredLine, { target: host, props: { question: 'Weiter?\n', state: 'allowed' } });
		flushSync();
		await tick();
		const whole = host.querySelector('[data-answered-whole]');
		expect(whole?.textContent).toBe('Weiter?');
		expect(whole?.querySelector('br')).toBeNull();
	});
});

describe('the opened text and the value box', () => {
	it('the opened text is a region named by the answer, reached by the keyboard, and a value stands in its box', async () => {
		app = mount(AnsweredLine, { target: host, props: {
			question: 'Send to a@x.test?',
			segments: [{ kind: 'frame', text: 'Send to ' }, { kind: 'value', text: 'a@x.test' }, { kind: 'frame', text: '?' }],
			state: 'denied',
		} });
		flushSync();
		await tick();
		const state = host.querySelector('[data-answered]')?.textContent ?? '';
		expect(state, 'positive control: the answer is named').not.toBe('');
		const whole = host.querySelector('[data-answered-whole]');
		// It scrolls, so it takes the focus: without a pointer it could not be read to its end.
		expect(whole?.getAttribute('role')).toBe('region');
		expect(whole?.getAttribute('tabindex')).toBe('0');
		expect(whole?.getAttribute('aria-label')).toBe(state);
		// A value has an edge of its own in both readings, so lynox's words and the value never run together.
		const boxes = [...host.querySelectorAll('[data-foreign-value]')];
		expect(boxes.length, 'positive control: the value in the line and in the opened text').toBe(2);
		for (const box of boxes) {
			expect(box.textContent).toBe('⟦a@x.test⟧');
			expect(box.classList.contains('border')).toBe(true);
			expect(box.classList.contains('font-mono')).toBe(true);
		}
	});
});

describe('the opened text of an answered question with segments', () => {
	it('is drawn as the open card drew it: no markdown marks, bold as bold, a quote as a quote, a value outside the quote in its box', async () => {
		app = mount(AnsweredLine, { target: host, props: {
			question: '**Send email?**\n\n**To:** a@x.test\n\n> Hello Anna',
			segments: [{ kind: 'frame', text: '**Send email?**\n\n**To:** ' }, { kind: 'value', text: 'a@x.test' }, { kind: 'frame', text: '\n\n> ' }, { kind: 'value', text: 'Hello Anna' }],
			state: 'allowed',
			markdown: true,
		} });
		flushSync();
		await tick();
		const whole = host.querySelector('[data-answered-whole]');
		expect(whole, 'positive control: the opened text is there').not.toBeNull();
		expect(whole?.textContent).not.toContain('**');
		expect(whole?.textContent).not.toMatch(/^>|\n>/u);
		expect(whole?.querySelector('strong')?.textContent).toBe('Send email?');
		expect(whole?.querySelector('blockquote')?.textContent).toContain('Hello Anna');
		// As on the card: a value outside a quote stands in its box; a value inside one is set apart by the quote.
		const boxes = [...(whole?.querySelectorAll('[data-foreign-value]') ?? [])].map((b) => b.textContent);
		expect(boxes).toEqual(['⟦a@x.test⟧']);
		// A link that passes the check looks as on the card: accent colour, one-pixel underline two pixels below.
		const cls = whole?.getAttribute('class')?.split(/\s+/u) ?? [];
		expect(cls).toEqual(expect.arrayContaining(['[&_a[href]]:text-accent-text', '[&_a[href]]:underline', '[&_a[href]]:decoration-1', '[&_a[href]]:underline-offset-2']));
		// Still the region the keyboard reaches, named by the answer.
		expect(whole?.getAttribute('role')).toBe('region');
		expect(whole?.getAttribute('tabindex')).toBe('0');
	});

	it('a link it does not know is noted as unchecked in the language the card was asked in, not the page\'s', async () => {
		const before = i18n.getLocale();
		i18n.setLocale('de');
		try {
			app = mount(AnsweredLine, { target: host, props: {
				question: 'Read [the page](https://unknown.example/x) for a@x.test?',
				segments: [{ kind: 'frame', text: 'Read [the page](https://unknown.example/x) for ' }, { kind: 'value', text: 'a@x.test' }, { kind: 'frame', text: '?' }],
				state: 'allowed', markdown: true, lang: 'en',
			} });
			flushSync();
			await tick();
			const text = host.querySelector('[data-answered-whole]')?.textContent ?? '';
			expect(text, 'positive control: the link is drawn as text with its note').toContain('the page (');
			expect(text).toContain('not checked)');
			expect(text).not.toContain('nicht geprüft');
		} finally {
			i18n.setLocale(before);
		}
	});

	it('the engine\'s own confirmation (no markdown) opens as written, every value boxed, as its card drew it', async () => {
		app = mount(AnsweredLine, { target: host, props: {
			question: '**Run** a@x.test',
			segments: [{ kind: 'frame', text: '**Run** ' }, { kind: 'value', text: 'a@x.test' }],
			state: 'allowed',
		} });
		flushSync();
		await tick();
		const whole = host.querySelector('[data-answered-whole]');
		expect(whole?.textContent).toBe('**Run** ⟦a@x.test⟧');
		expect(whole?.querySelector('strong')).toBeNull();
		expect([...(whole?.querySelectorAll('[data-foreign-value]') ?? [])].map((b) => b.textContent)).toEqual(['⟦a@x.test⟧']);
	});

	it('CONTROL: a question without segments stays as written (the web UI cannot tell a mark from a name)', async () => {
		app = mount(AnsweredLine, { target: host, props: { question: 'Delete __init__.py?', segments: [], state: 'allowed' } });
		flushSync();
		await tick();
		expect(host.querySelector('[data-answered-whole]')?.textContent).toBe('Delete __init__.py?');
	});
});

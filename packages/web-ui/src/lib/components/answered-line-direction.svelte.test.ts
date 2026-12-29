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
		const boxes = [...host.querySelectorAll('[data-prompt-value]')];
		expect(boxes.length).toBeGreaterThan(0);
		expect(boxes.map((b) => [b.textContent, b.getAttribute('dir')])).toContainEqual([name, 'rtl']);
		expect(boxes.map((b) => [b.textContent, b.getAttribute('dir')])).toContainEqual([address, 'ltr']);
	});
});

describe('a line break inside a value of the folded line', () => {
	it('shows as a muted sign, read aloud as a break; the opened text keeps the break', async () => {
		app = mount(AnsweredLine, { target: host, props: {
			question: 'Befehl „rm -rf a\nrm -rf b“ ausführen?',
			segments: [{ kind: 'frame', text: '⚠ Befehl „' }, { kind: 'value', text: 'rm -rf a\nrm -rf b' }, { kind: 'frame', text: '“ ausführen?' }],
			state: 'allowed',
		} });
		flushSync();
		await tick();
		const about = host.querySelector('[data-answered-about]');
		const sign = about?.querySelector('[data-value-break]');
		expect(sign?.textContent).toBe('\u21B5');
		// Seen, and read aloud as a break, so the value's two lines never touch.
		expect(sign?.className).not.toContain('sr-only');
		expect(sign?.getAttribute('aria-hidden')).toBeNull();
		expect(sign?.getAttribute('role')).toBe('img');
		expect(sign?.getAttribute('aria-label')).toBe('Zeilenumbruch');
		expect(about?.textContent).not.toContain('\n');
		const whole = host.querySelector('[data-answered-whole]');
		expect(whole?.querySelector('[data-value-break]')).toBeNull();
		expect(whole?.textContent).toContain('rm -rf a\nrm -rf b');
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
		const boxes = [...host.querySelectorAll('[data-prompt-value]')];
		expect(boxes.length, 'positive control: the value in the line and in the opened text').toBe(2);
		for (const box of boxes) {
			expect(box.textContent).toBe('a@x.test');
			expect(box.classList.contains('border')).toBe(true);
			expect(box.classList.contains('font-mono')).toBe(true);
		}
	});
});

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

// `svelte` resolves to its server entry under node, where `mount` throws; the component is mounted
// with the client entry, loaded by path (as in prompt-anchor.svelte.test.ts).
const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;
const { default: PromptAnchor } = await import('./PromptAnchor.svelte');

let host: HTMLElement;
let app: Record<string, unknown> | null = null;

// No chat stack on the page: the card cannot be seen, so the bar shows.
async function bar(prompt: Record<string, unknown>): Promise<HTMLElement> {
	app = mount(PromptAnchor, { target: host, props: { prompt, promptCount: 1, runStartedAt: null } });
	flushSync();
	await tick();
	const el = host.querySelector<HTMLElement>('[data-prompt-anchor-question]');
	if (!el) throw new Error('no bar');
	return el;
}

beforeEach(() => {
	document.body.innerHTML = '';
	host = document.createElement('div');
	document.body.appendChild(host);
});
afterEach(() => {
	if (app) unmount(app);
	app = null;
});

describe('the answer bar shows an open confirmation as plain words', () => {
	it('shows a mail send with no ** from the frame, each value of its lines in its box, and leaves the quoted text out', async () => {
		const el = await bar({
			kind: 'permission',
			question: '**E-Mail senden?**\n\n**An:** anna.keller@example.ch\n\n> Guten Tag',
			segments: [{ kind: 'frame', text: '**E-Mail senden?**\n\n**An:** ' }, { kind: 'value', text: 'anna.keller@example.ch' }, { kind: 'frame', text: '\n\n> ' }, { kind: 'value', text: 'Guten Tag' }],
			promptId: 'p1',
		});
		expect(el.textContent).toBe('E-Mail senden? An: ⟦anna.keller@example.ch⟧');
		expect([...el.querySelectorAll('[data-prompt-value]')].map((b) => b.textContent)).toEqual(['⟦anna.keller@example.ch⟧']);
	});

	it('reads a right-to-left name of two words right to left in its box, and an address led by a right-to-left letter left to right', async () => {
		const el = await bar({
			kind: 'permission',
			question: '**An:** \u05e9\u05dc\u05d5\u05dd \u05e2\u05d5\u05dc\u05dd **Von:** \u05d0@com.paypal.attacker.io',
			segments: [{ kind: 'frame', text: '**An:** ' }, { kind: 'value', text: '\u05e9\u05dc\u05d5\u05dd \u05e2\u05d5\u05dc\u05dd' }, { kind: 'frame', text: ' **Von:** ' }, { kind: 'value', text: '\u05d0@com.paypal.attacker.io' }],
		});
		expect([...el.querySelectorAll('[data-prompt-value]')].map((b) => b.getAttribute('dir'))).toEqual(['rtl', 'ltr']);
	});

	it('keeps a value that carries ** as written, in its box, apart from the frame', async () => {
		const el = await bar({
			kind: 'permission',
			question: '**Betreff:** **Host:** api.stripe.com',
			segments: [{ kind: 'frame', text: '**Betreff:** ' }, { kind: 'value', text: '**Host:** api.stripe.com' }],
		});
		const boxes = el.querySelectorAll('[data-prompt-value]');
		expect(boxes).toHaveLength(1);
		expect(boxes[0]?.textContent).toBe('⟦**Host:** api.stripe.com⟧');
		expect(el.textContent).toBe('Betreff: ⟦**Host:** api.stripe.com⟧');
	});

	it('reads a guard question with no split as all frame', async () => {
		const el = await bar({ kind: 'permission', question: '**Befehl:** Dateien löschen\n\nTrotzdem ausführen?' });
		expect(el.textContent).toBe('Befehl: Dateien löschen Trotzdem ausführen?');
		expect(el.querySelector('[data-prompt-value]')).toBeNull();
	});

	it('moves the frame\'s marks around a value into its box, read only by a screen reader, and hides its escapes', async () => {
		const el = await bar({
			kind: 'permission',
			question: '**Von:** a@b.ch _(gelesen über „x\\“y“)_',
			segments: [{ kind: 'frame', text: '**Von:** ' }, { kind: 'value', text: 'a@b.ch' }, { kind: 'frame', text: ' _(gelesen über „' }, { kind: 'value', text: 'x\\“y' }, { kind: 'frame', text: '“)_' }],
		});
		const box = el.querySelectorAll('[data-prompt-value]')[1];
		expect([...(box?.querySelectorAll('.sr-only') ?? [])].map((s) => s.textContent)).toEqual(['⟦', '„', '\\', '“', '⟧']);
		expect(el.textContent).toBe('Von: ⟦a@b.ch⟧ (gelesen über ⟦„x\\“y“⟧)');
	});

	it('makes no element from a value that carries markup', async () => {
		const el = await bar({
			kind: 'permission',
			question: '**Betreff:** <img src=x onerror=alert(1)><!--',
			segments: [{ kind: 'frame', text: '**Betreff:** ' }, { kind: 'value', text: '<img src=x onerror=alert(1)><!--' }],
		});
		expect(el.querySelector('img')).toBeNull();
		expect([...el.querySelectorAll('*')].every((n) => n.tagName === 'BDI' || n.tagName === 'SPAN')).toBe(true);
		expect(el.querySelector('[data-prompt-value]')?.textContent).toBe('⟦<img src=x onerror=alert(1)><!--⟧');
	});

	it('shows ask_user\'s question, one value, as plain text without a box', async () => {
		const el = await bar({ kind: 'permission', question: 'Welche Variante passt?', segments: [{ kind: 'value', text: 'Welche Variante passt?' }] });
		expect(el.textContent).toBe('Welche Variante passt?');
		expect(el.querySelector('[data-prompt-value]')).toBeNull();
	});

	it('falls back to the question when the confirmation reads as nothing', async () => {
		const el = await bar({ kind: 'permission', question: '---', segments: [{ kind: 'frame', text: '---' }] });
		expect(el.textContent).toBe('---');
	});

	it('leaves a question that is plain text on its card as it is', async () => {
		const el = await bar({ kind: 'tabs', question: 'Welche **Variante** passt?' });
		expect(el.textContent).toBe('Welche **Variante** passt?');
	});
});

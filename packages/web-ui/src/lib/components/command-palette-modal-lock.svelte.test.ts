import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Ctrl/Cmd+K does not open the command palette while a modal stands open: a modal asks to be
// finished first. This covers which dialogs count as modal, not how each real overlay is drawn.
// jsdom has no stylesheet, so an overlay's own layer is given inline here, as the classes give it
// in the app.

const CLIENT_ENTRY = vi.hoisted(() => {
	const { createRequire: req } = require('node:module') as typeof import('node:module');
	const { dirname: dir, join: jn } = require('node:path') as typeof import('node:path');
	return jn(dir(req(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
});
// The palette registers its key listener in onMount, so its `svelte` import must be the client build.
vi.mock('svelte', async () => import(/* @vite-ignore */ CLIENT_ENTRY));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
};
let svelte: SvelteClient;
let target: HTMLElement;
let palette: Record<string, unknown> | undefined;
let extra: HTMLElement[] = [];

beforeEach(async () => {
	svelte = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;
	target = document.createElement('div');
	document.body.appendChild(target);
	const { default: CommandPalette } = await import('./CommandPalette.svelte');
	palette = svelte.mount(CommandPalette, { target, props: {} });
	svelte.flushSync();
});

afterEach(() => {
	if (palette) svelte.unmount(palette);
	palette = undefined;
	target.remove();
	for (const el of extra) el.remove();
	extra = [];
});

/** Adds markup to the page, as an open overlay or prompt would stand there. */
function place(html: string): void {
	const host = document.createElement('div');
	host.innerHTML = html;
	document.body.appendChild(host);
	extra.push(host);
}

function pressCtrlK(): void {
	document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
	svelte.flushSync();
}

const isOpen = (): boolean => document.querySelector('input[role="combobox"]') !== null;

describe('the command palette and an open modal', () => {
	it('control: with nothing open, Ctrl+K opens it', () => {
		pressCtrlK();
		expect(isOpen()).toBe(true);
	});

	it('does not open over a dialog marked modal outside a window-wide overlay with a layer', () => {
		// Not inside a window-wide overlay with a layer: only the mark decides here.
		place('<div class="fixed"><div role="dialog" aria-modal="true"></div></div>');
		pressCtrlK();
		expect(isOpen()).toBe(false);
	});

	it('does not open over an unmarked dialog inside a window-wide overlay with a layer of its own', () => {
		place('<div class="fixed inset-0" style="z-index: 60"><div role="dialog" aria-label="Setup"></div></div>');
		pressCtrlK();
		expect(isOpen()).toBe(false);
	});

	it('opens beside a dialog that stands in the page, inside the window-wide app root without a layer', () => {
		place('<div class="fixed inset-0"><div role="dialog" aria-label="Answer a question"></div></div>');
		pressCtrlK();
		expect(isOpen()).toBe(true);
	});

	it('still closes when it is open and a modal comes up behind it', () => {
		pressCtrlK();
		expect(isOpen()).toBe(true);
		place('<div class="fixed inset-0" style="z-index: 9998"><div role="dialog" aria-modal="true"></div></div>');
		pressCtrlK();
		expect(isOpen()).toBe(false);
	});
});

/** Lets the page's mutation observers run, then renders what they changed. */
async function settle(): Promise<void> {
	await Promise.resolve();
	svelte.flushSync();
}

describe('a modal that comes up while the palette is open', () => {
	it('closes the palette when a dialog marked modal is added', async () => {
		pressCtrlK();
		expect(isOpen()).toBe(true);
		place('<div class="fixed"><div role="dialog" aria-modal="true"></div></div>');
		await settle();
		expect(isOpen()).toBe(false);
	});

	it('closes the palette when a dialog already on the page becomes modal', async () => {
		place('<div class="fixed"><div role="dialog" id="late"></div></div>');
		pressCtrlK();
		expect(isOpen()).toBe(true);
		document.getElementById('late')?.setAttribute('aria-modal', 'true');
		await settle();
		expect(isOpen()).toBe(false);
	});

	it('closes the palette when an unmarked dialog comes up in a window-wide overlay with a layer', async () => {
		pressCtrlK();
		expect(isOpen()).toBe(true);
		place('<div class="fixed inset-0" style="z-index: 60"><div role="dialog" aria-label="Setup"></div></div>');
		await settle();
		expect(isOpen()).toBe(false);
	});

	it('closes the palette when an overlay around a dialog gets its layer later', async () => {
		place('<div class="fixed inset-0" id="overlay"><div role="dialog" aria-label="Setup"></div></div>');
		pressCtrlK();
		expect(isOpen()).toBe(true);
		document.getElementById('overlay')?.setAttribute('style', 'z-index: 60');
		await settle();
		expect(isOpen()).toBe(false);
	});

	it('closes the palette when an element around a dialog becomes a window-wide overlay with a layer', async () => {
		place('<div class="fixed" id="overlay" style="z-index: 60"><div role="dialog" aria-label="Setup"></div></div>');
		pressCtrlK();
		expect(isOpen()).toBe(true);
		document.getElementById('overlay')?.classList.add('inset-0');
		await settle();
		expect(isOpen()).toBe(false);
	});

	it('closes the palette when a modal is drawn in the same update that opens it', () => {
		// The key press opens the palette; before the page renders, a modal is added.
		document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
		place('<div class="fixed"><div role="dialog" aria-modal="true"></div></div>');
		svelte.flushSync();
		expect(isOpen()).toBe(false);
	});

	it('leaves the palette open when a dialog comes up in the window-wide app root without a layer', async () => {
		pressCtrlK();
		place('<div class="fixed inset-0"><div role="dialog" aria-label="Answer a question"></div></div>');
		await settle();
		expect(isOpen()).toBe(true);
	});
});

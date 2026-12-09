import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The sender address in the inbox context column is a value someone else wrote: it may break
// after a dot or @, never right after a hyphen, the same as in the reading pane.

const CLIENT_ENTRY = vi.hoisted(() => {
	const { createRequire: req } = require('node:module') as typeof import('node:module');
	const { dirname: dir, join: jn } = require('node:path') as typeof import('node:path');
	return jn(dir(req(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
});
vi.mock('svelte', async () => import(/* @vite-ignore */ CLIENT_ENTRY));
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

let target: HTMLElement;
let component: Record<string, unknown> | undefined;

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
});

async function settle(): Promise<void> {
	for (let i = 0; i < 12; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

async function renderSidebar(sender: { address: string; name: string | null }): Promise<void> {
	vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ sender, recentThreads: [], openFollowups: [], outboundHistory: [], reminders: [] }), { status: 200 })));
	const { default: InboxContextSidebar } = await import('./InboxContextSidebar.svelte');
	component = mount(InboxContextSidebar, { target, props: { itemId: 'inb_1', inline: true } });
	await settle();
}

function box(): Element {
	const el = target.querySelector('[data-testid="inbox-context-sender-address"]');
	expect(el).not.toBeNull();
	return el!;
}

function pieces(): (string | null)[] {
	return [...box().querySelectorAll(':scope > span')].map((s) => s.textContent);
}

/** Each hyphen with the character after it, held on one line. */
function glued(): string[] {
	const parts = [...box().querySelectorAll('[data-hyphen-glued]')];
	for (const g of parts) expect(g.classList.contains('whitespace-nowrap'), g.textContent ?? '').toBe(true);
	return parts.map((g) => g.textContent ?? '');
}

describe('the sender address in the context column', () => {
	it('with a name: the address in brackets breaks after @ or a dot, never right after a hyphen', async () => {
		await renderSidebar({ address: 'kunde-service@muster-firma.example', name: 'Kundin Muster' });
		expect(pieces()).toEqual(['<kunde-service@', 'muster-firma.', 'example>']);
		expect(glued()).toEqual(['-s', '-f']);
		expect(target.textContent).toContain('Kundin Muster');
	});

	it('without a name: the bare address breaks after @ or a dot, never right after a hyphen', async () => {
		await renderSidebar({ address: 'kunde-service@muster-firma.example', name: null });
		expect(pieces()).toEqual(['kunde-service@', 'muster-firma.', 'example']);
		expect(glued()).toEqual(['-s', '-f']);
	});
});

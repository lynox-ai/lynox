import { describe, it, expect, vi, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { shownValue } from '../utils/plan-takeover.js';
import { hyphenGlued } from '../utils/value-breaks.js';
import { resetSettingsViewer } from '../stores/settings-viewer.svelte.js';

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = { mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>; unmount: (c: Record<string, unknown>) => void; flushSync: () => void; tick: () => Promise<void> };
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

// A line never ends right after a hyphen in a value or a profile name: a reader takes such a break
// for a hyphenation and joins the parts without it. Each hyphen stands with its neighbours in one
// element that does not wrap; the text itself, and so what a copy takes, is unchanged.

const mounted: Array<{ c: Record<string, unknown>; el: HTMLElement }> = [];
afterEach(() => { for (const m of mounted.splice(0)) { unmount(m.c); m.el.remove(); } vi.unstubAllGlobals(); });
async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) { await new Promise((r) => setTimeout(r, 0)); await tick(); flushSync(); }
}
const VIEWS = {
	value: () => import('./MarkedValue.svelte'),
	whole: () => import('./WholeValue.svelte'),
	line: () => import('./MarkedLine.svelte'),
	store: () => import('./ApiStoreView.svelte'),
} as const;
async function draw(which: keyof typeof VIEWS, props: Record<string, unknown>): Promise<HTMLElement> {
	const { default: View } = await VIEWS[which]();
	const el = document.createElement('div');
	document.body.appendChild(el);
	mounted.push({ c: mount(View, { target: el, props }), el });
	flushSync();
	return el;
}
/** What does not wrap: the text of every glued element under `el`. */
const glued = (el: Element): string[] => [...el.querySelectorAll('[data-hyphen-glued]')].map((g) => g.textContent ?? '');
/** Every hyphen under `el` sits inside a glued element that does not wrap, with a character on each side. */
function everyHyphenHeld(el: Element): boolean {
	const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
	for (let n = walk.nextNode(); n !== null; n = walk.nextNode()) {
		if (!(n.textContent ?? '').includes('-')) continue;
		const g = n.parentElement?.closest('[data-hyphen-glued]');
		if (!g || !g.classList.contains('whitespace-nowrap') || !/^[^\s-]-+[^\s-]$/.test(g.textContent ?? '')) return false;
	}
	return true;
}

describe('a hyphen stays with its neighbours', () => {
	it('cuts a text so each hyphen is glued to the characters on both sides, and the parts join to the text', () => {
		expect(hyphenGlued('acme-store')).toEqual([{ text: 'acm', glued: false }, { text: 'e-s', glued: true }, { text: 'tore', glued: false }]);
		expect(hyphenGlued('a--b-c')).toEqual([{ text: 'a--b', glued: true }, { text: '-c', glued: true }]);
		expect(hyphenGlued('Shop - DE')).toEqual([{ text: 'Shop ', glued: false }, { text: '-', glued: true }, { text: ' DE', glued: false }]);
		expect(hyphenGlued('plain')).toEqual([{ text: 'plain', glued: false }]);
		for (const t of ['acme-store', 'a--b-c', 'Shop - DE', '-lead', 'trail-', 'x']) expect(hyphenGlued(t).map((p) => p.text).join('')).toBe(t);
	});

	it('holds a long hyphenated piece of an account in its box together at each hyphen, its text unchanged', async () => {
		const value = 'zentrale-buchhaltung-und-lohnabrechnung@kunden-crm.example';
		const el = await draw('value', { text: shownValue(value) });
		const box = el.querySelector('bdi[data-foreign-value]')!;
		expect(box.textContent).toBe(value);
		expect([...box.querySelectorAll(':scope > span')].map((s) => s.textContent)).toEqual(['zentrale-buchhaltung-und-lohnabrechnung@', 'kunden-crm.', 'example']);
		expect(glued(box)).toEqual(['e-b', 'g-u', 'd-l', 'n-c']);
		expect(everyHyphenHeld(box)).toBe(true);
	});

	it('holds a host kept whole together at each hyphen, its text unchanged', async () => {
		const el = await draw('whole', { value: 'acme-store-zentrale.myshopify.com' });
		expect(el.textContent).toBe('acme-store-zentrale.myshopify.com');
		expect(glued(el)).toEqual(['e-s', 'e-z']);
		expect(everyHyphenHeld(el)).toBe(true);
	});

	it('leaves a value in a sentence as it was unless asked to hold its hyphens', async () => {
		const plain = await draw('line', { text: `Konto: ${shownValue('acme-store')}` });
		expect(glued(plain)).toEqual([]);
		expect(plain.querySelector('bdi[data-foreign-value]')!.innerHTML.replace(/<!---->/g, '')).toBe('acme-store');
		const held = await draw('line', { text: `Konto: ${shownValue('acme-store')}`, glueHyphens: true });
		expect(held.querySelector('bdi[data-foreign-value]')!.textContent).toBe('acme-store');
		expect(glued(held)).toEqual(['e-s']);
	});
});

describe('a profile name in its card head', () => {
	const P = { base_url: 'https://x.example', description: 'd', auth: { type: 'none' } };
	async function store(profiles: Record<string, unknown>[]): Promise<HTMLElement> {
		resetSettingsViewer();
		vi.stubGlobal('fetch', vi.fn(async (input: string) => {
			const path = new URL(String(input), 'http://localhost').pathname.replace(/^\/api/, '');
			const body = path === '/config' ? { viewer: 'owner', locks: {} } : { profiles, importWaiting: [] };
			return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
		}));
		const el = await draw('store', {});
		await settle();
		return el;
	}

	it('holds the owner\'s own name together at each hyphen, and the name reads as written', async () => {
		const el = await store([{ ...P, id: 'p0', name: 'Shopify acme-store-zentrale Produkte', created_by: 'owner' }]);
		const name = el.querySelector('[data-profile-name]')!;
		expect(name.textContent).toBe('Shopify acme-store-zentrale Produkte');
		// Without the hyphen as a break, a long word breaks inside instead of running out of the card,
		// and lets the name shrink to the row.
		expect(name.classList.contains('[overflow-wrap:anywhere]')).toBe(true);
		expect(glued(name)).toEqual(['e-s', 'e-z']);
		expect(everyHyphenHeld(name)).toBe(true);
	});

	it('holds the name a person with access set up together at each hyphen, in its own box', async () => {
		const el = await store([{ ...P, id: 'p0', name: 'kunden-crm-export', created_by: 'mandate:lena@kanzlei.example' }]);
		const name = el.querySelector('[data-profile-name]')!;
		const box = name.querySelector('bdi[data-foreign-value]');
		expect(box, 'the name in its box').not.toBeNull();
		expect(box!.textContent).toBe('kunden-crm-export');
		expect(glued(box!)).toEqual(['n-c', 'm-e']);
		expect(everyHyphenHeld(name)).toBe(true);
	});
});

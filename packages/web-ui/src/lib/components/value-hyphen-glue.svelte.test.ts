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
	watch: () => import('./WatchAddress.svelte'),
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
/** Every hyphen under `el` sits inside a glued element that does not wrap, with the character after it. */
function everyHyphenHeld(el: Element): boolean {
	const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
	for (let n = walk.nextNode(); n !== null; n = walk.nextNode()) {
		if (!(n.textContent ?? '').includes('-')) continue;
		const g = n.parentElement?.closest('[data-hyphen-glued]');
		if (!g || !g.classList.contains('whitespace-nowrap') || !/^-{1,3}[^\s-]/u.test(g.textContent ?? '')) return false;
	}
	return true;
}

describe('a hyphen stays with its neighbours', () => {
	it('cuts a text so each hyphen is glued to the character after it, and the parts join to the text', () => {
		expect(hyphenGlued('acme-store')).toEqual([{ text: 'acme', glued: false }, { text: '-s', glued: true }, { text: 'tore', glued: false }]);
		expect(hyphenGlued('a--b-c')).toEqual([{ text: 'a', glued: false }, { text: '--b', glued: true }, { text: '-c', glued: true }]);
		expect(hyphenGlued('-lead')).toEqual([{ text: '-l', glued: true }, { text: 'ead', glued: false }]);
		expect(hyphenGlued('plain')).toEqual([{ text: 'plain', glued: false }]);
		for (const t of ['acme-store', 'a--b-c', 'Shop - DE', '-lead', 'trail-', 'x', '', 'a----b']) expect(hyphenGlued(t).map((p) => p.text).join('')).toBe(t);
	});

	it('leaves alone a hyphen before a space or at the end, and a run of more than three, which are no word\'s hyphen', () => {
		expect(hyphenGlued('Shop - DE')).toEqual([{ text: 'Shop - DE', glued: false }]);
		expect(hyphenGlued('trail-')).toEqual([{ text: 'trail-', glued: false }]);
		expect(hyphenGlued('a----b')).toEqual([{ text: 'a----b', glued: false }]);
		expect(hyphenGlued('a---b')).toEqual([{ text: 'a', glued: false }, { text: '---b', glued: true }]);
		// A zero-width space, a word joiner or a soft hyphen after it is a break of its own, like a space.
		for (const cp of [0x200b, 0x2060, 0xad]) {
			const t = `a-${String.fromCodePoint(cp)}b`;
			expect(hyphenGlued(t), cp.toString(16)).toEqual([{ text: t, glued: false }]);
		}
	});


	it('glues a hyphen to a whole character after it: an emoji, a letter with its accent, a joined emoji', () => {
		const cart = String.fromCodePoint(0x1f6d2);
		const accent = `e${String.fromCodePoint(0x301)}`;
		const zwj = String.fromCodePoint(0x200d);
		const family = [0x1f468, 0x1f469, 0x1f467].map((c) => String.fromCodePoint(c)).join(zwj);
		expect(hyphenGlued(`${cart}-Shop`)).toEqual([{ text: cart, glued: false }, { text: '-S', glued: true }, { text: 'hop', glued: false }]);
		expect(hyphenGlued(`x-${cart}`)).toEqual([{ text: 'x', glued: false }, { text: `-${cart}`, glued: true }]);
		expect(hyphenGlued(`Caf${accent}-Bar`)).toEqual([{ text: `Caf${accent}`, glued: false }, { text: '-B', glued: true }, { text: 'ar', glued: false }]);
		expect(hyphenGlued(`x-${accent}t`)).toEqual([{ text: 'x', glued: false }, { text: `-${accent}`, glued: true }, { text: 't', glued: false }]);
		expect(hyphenGlued(`x-${family}y`)).toEqual([{ text: 'x', glued: false }, { text: `-${family}`, glued: true }, { text: 'y', glued: false }]);
		// No part holds half of a character: each part is well-formed text.
		for (const t of [`${cart}-Shop`, `x-${cart}`, `x-${family}y`]) for (const part of hyphenGlued(t)) expect(part.text.isWellFormed(), part.text).toBe(true);
	});

	it('holds a long hyphenated piece of an account in its box together at each hyphen, its text unchanged', async () => {
		const value = 'zentrale-buchhaltung-und-lohnabrechnung@kunden-crm.example';
		const el = await draw('value', { text: shownValue(value) });
		const box = el.querySelector('bdi[data-foreign-value]')!;
		expect(box.textContent).toBe(value);
		expect([...box.querySelectorAll(':scope > span')].map((s) => s.textContent)).toEqual(['zentrale-buchhaltung-und-lohnabrechnung@', 'kunden-crm.', 'example']);
		expect(glued(box)).toEqual(['-b', '-u', '-l', '-c']);
		// A piece of one-letter words joined by hyphens can still break, before a hyphen.
		for (const piece of box.querySelectorAll(':scope > span')) expect(piece.classList.contains('[overflow-wrap:anywhere]')).toBe(true);
		expect(everyHyphenHeld(box)).toBe(true);
	});

	it('holds a host kept whole together at each hyphen, its text unchanged', async () => {
		const el = await draw('whole', { value: 'acme-store-zentrale.myshopify.com' });
		expect(el.textContent).toBe('acme-store-zentrale.myshopify.com');
		expect(glued(el)).toEqual(['-s', '-z']);
		expect(everyHyphenHeld(el)).toBe(true);
		const pieces = el.querySelectorAll('span.inline-block > span.inline-block');
		expect(pieces).toHaveLength(3);
		for (const piece of pieces) expect(piece.classList.contains('[overflow-wrap:anywhere]')).toBe(true);
	});

	it('holds the Unicode hyphen and the minus sign like a hyphen, and leaves the dash between words free', () => {
		const hy = String.fromCodePoint(0x2010);
		const minus = String.fromCodePoint(0x2212);
		const dash = String.fromCodePoint(0x2013);
		expect(hyphenGlued(`Lager${hy}Nord`)).toEqual([{ text: 'Lager', glued: false }, { text: `${hy}N`, glued: true }, { text: 'ord', glued: false }]);
		// At a line's end the minus sign would part the number from its sign.
		expect(hyphenGlued(`Saldo ${minus}120`)).toEqual([{ text: 'Saldo ', glued: false }, { text: `${minus}1`, glued: true }, { text: '20', glued: false }]);
		expect(hyphenGlued(`a-${hy}b`)).toEqual([{ text: 'a', glued: false }, { text: `-${hy}b`, glued: true }]);
		expect(hyphenGlued(`Mo${dash}Fr`)).toEqual([{ text: `Mo${dash}Fr`, glued: false }]);
		// Also beside a hyphen that is held: the dash stays free in the same text.
		expect(hyphenGlued(`x-y Mo${dash}Fr`)).toEqual([{ text: 'x', glued: false }, { text: '-y', glued: true }, { text: ` Mo${dash}Fr`, glued: false }]);
	});

	it('leaves a hyphen free before a character too long to hold in one line, and holds one up to that length', () => {
		const zwj = String.fromCodePoint(0x200d);
		const man = String.fromCodePoint(0x1f468);
		const four = [man, String.fromCodePoint(0x1f469), String.fromCodePoint(0x1f467), String.fromCodePoint(0x1f466)].join(zwj);
		expect(four.length).toBe(11);
		expect(hyphenGlued(`x-${four}`)).toEqual([{ text: 'x', glued: false }, { text: `-${four}`, glued: true }]);
		const twelve = `e${String.fromCodePoint(0x301).repeat(11)}`;
		expect(twelve.length).toBe(12);
		expect(hyphenGlued(`x-${twelve}y`)).toEqual([{ text: 'x', glued: false }, { text: `-${twelve}`, glued: true }, { text: 'y', glued: false }]);
		const marked = `e${String.fromCodePoint(0x301).repeat(12)}`;
		expect(hyphenGlued(`x-${marked}y`)).toEqual([{ text: `x-${marked}y`, glued: false }]);
	});

	it('holds a hyphen in a value of a confirmation together with the letter after it, as text', async () => {
		const { renderPromptSegments } = await import('../utils/prompt-markdown.js');
		const html = renderPromptSegments([{ kind: 'frame', text: 'Send to ' }, { kind: 'value', text: 'kunden-crm.example' }, { kind: 'frame', text: '?' }], 'Value');
		const box = new DOMParser().parseFromString(html, 'text/html').querySelector('bdi[data-foreign-value]')!;
		expect(box.textContent).toBe('⟦kunden-crm.example⟧');
		expect(glued(box)).toEqual(['-c']);
		expect(everyHyphenHeld(box)).toBe(true);
		// What a value carries stays text: markup in it is escaped inside the glued element too.
		const forged = renderPromptSegments([{ kind: 'frame', text: 'Send to ' }, { kind: 'value', text: 'a-<b>x</b>' }, { kind: 'frame', text: '?' }], 'Value');
		const fb = new DOMParser().parseFromString(forged, 'text/html').querySelector('bdi[data-foreign-value]')!;
		expect(fb.textContent).toBe('⟦a-<b>x</b>⟧');
		expect(fb.querySelector('b')).toBeNull();
		expect(glued(fb)).toEqual(['-<']);
		// The glued element holds the escaped text, as every other part of the value.
		expect(forged).toContain('<span data-hyphen-glued class="whitespace-nowrap">-&lt;</span>');
		expect(forged).not.toContain('-<</span>');
	});

	it('holds a hyphen in a watched page\'s address, in its host and its path', async () => {
		const el = await draw('watch', { host: 'https://preise.lieferant-beispiel.ch', rest: '/heiz-oel' });
		expect(el.textContent).toBe('https://preise.lieferant-beispiel.ch/heiz-oel');
		expect(glued(el)).toEqual(['-b', '-o']);
		expect(everyHyphenHeld(el)).toBe(true);
	});

	it('leaves a value in a sentence as it was unless asked to hold its hyphens', async () => {
		const plain = await draw('line', { text: `Konto: ${shownValue('acme-store')}` });
		expect(glued(plain)).toEqual([]);
		expect(plain.querySelector('bdi[data-foreign-value]')!.innerHTML.replace(/<!---->/g, '')).toBe('acme-store');
		const held = await draw('line', { text: `Konto: ${shownValue('acme-store')}`, glueHyphens: true });
		expect(held.querySelector('bdi[data-foreign-value]')!.textContent).toBe('acme-store');
		expect(glued(held)).toEqual(['-s']);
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
		expect(glued(name)).toEqual(['-s', '-z']);
		expect(everyHyphenHeld(name)).toBe(true);
	});

	it('holds the name a person with access set up together at each hyphen, in its own box', async () => {
		const el = await store([{ ...P, id: 'p0', name: 'kunden-crm-export', created_by: 'mandate:lena@kanzlei.example' }]);
		const name = el.querySelector('[data-profile-name]')!;
		const box = name.querySelector('bdi[data-foreign-value]');
		expect(box, 'the name in its box').not.toBeNull();
		expect(box!.textContent).toBe('kunden-crm-export');
		expect(glued(box!)).toEqual(['-c', '-e']);
		expect(everyHyphenHeld(name)).toBe(true);
	});
});

import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { shownValue } from '../utils/plan-takeover.js';
import { valueGlued } from '../utils/value-breaks.js';
import { VALUE_TAIL_CLASS, boxedSegments, boxedTails } from '../utils/value-box.js';
import { renderPromptSegments } from '../utils/prompt-markdown.js';

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = { mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>; unmount: (c: Record<string, unknown>) => void; flushSync: () => void };
const { mount, unmount, flushSync } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

// A piece of an account wider than its line breaks inside. The `@` that ends it stays with the
// character before it in one element that does not wrap, so no line starts with the `@` alone, where
// it reads like a fault (a dot or a slash needs no hold: no line may start with one). And a full stop
// or a question mark of the frame right after a value's box stands with the box in one row, so it
// never stands alone on the next line. The text, and so what a copy takes, is unchanged.

const mounted: Array<{ c: Record<string, unknown>; el: HTMLElement }> = [];
afterEach(() => { for (const m of mounted.splice(0)) { unmount(m.c); m.el.remove(); } });
const VIEWS = {
	value: () => import('./MarkedValue.svelte'),
	whole: () => import('./WholeValue.svelte'),
} as const;
async function draw(which: keyof typeof VIEWS, props: Record<string, unknown>): Promise<HTMLElement> {
	const { default: View } = await VIEWS[which]();
	const el = document.createElement('div');
	document.body.appendChild(el);
	mounted.push({ c: mount(View, { target: el, props }), el });
	flushSync();
	return el;
}
/** The text of every held `@` under `el`, with what it is held with. */
const held = (el: Element): string[] => [...el.querySelectorAll('[data-closer-glued]')].map((g) => `${g.className}:${g.textContent ?? ''}`);
/** Each held `@` is the last thing in its piece: nothing of the piece after it. */
function heldAtEnd(el: Element): boolean {
	return [...el.querySelectorAll('[data-closer-glued]')].every((g) => [...g.parentElement!.childNodes].filter((n) => n.nodeType !== 8 && !(n.nodeType === 3 && n.textContent === '')).at(-1) === g);
}
const frame = (text: string) => ({ kind: 'frame' as const, text });
const value = (text: string) => ({ kind: 'value' as const, text });
const markup = (segments: Array<{ kind: 'frame' | 'value'; text: string }>): Document => new DOMParser().parseFromString(renderPromptSegments(segments, 'Value'), 'text/html');

describe('the @ that ends a piece of an account stays with the character before it', () => {
	it('cuts a piece so its @ is held with the character before it, and the parts join to the piece', () => {
		expect(valueGlued('lohnabrechnung@', true)).toEqual([{ text: 'lohnabrechnun', glue: null }, { text: 'g@', glue: 'closer' }]);
		// A hyphen right before that character is held with it, so no line ends after the hyphen.
		expect(valueGlued('kunden-c@', true)).toEqual([{ text: 'kunden', glue: null }, { text: '-c@', glue: 'closer' }]);
		expect(valueGlued('kunden-crm@', true)).toEqual([{ text: 'kunden', glue: null }, { text: '-c', glue: 'hyphen' }, { text: 'r', glue: null }, { text: 'm@', glue: 'closer' }]);
		expect(valueGlued('a-@', true)).toEqual([{ text: 'a', glue: null }, { text: '-@', glue: 'closer' }]);
		expect(valueGlued('a@', true)).toEqual([{ text: 'a@', glue: 'closer' }]);
		expect(valueGlued('a@@@', true)).toEqual([{ text: 'a@@@', glue: 'closer' }]);
		// A run of hyphens right before the @ is held whole with it, so no line ends after one of them.
		expect(valueGlued('a--@', true)).toEqual([{ text: 'a', glue: null }, { text: '--@', glue: 'closer' }]);
		expect(valueGlued('a---@', true)).toEqual([{ text: 'a', glue: null }, { text: '---@', glue: 'closer' }]);
		expect(valueGlued('a----@', true)).toEqual([{ text: 'a---', glue: null }, { text: '-@', glue: 'closer' }]);
		for (const t of ['lohnabrechnung@', 'kunden-c@', 'a-@', 'a--@', 'a----@', 'a@', 'a@@@@', '@@', 'x', '', 'a @', 'x----b@']) {
			expect(valueGlued(t, true).map((p) => p.text).join(''), t).toBe(t);
		}
	});

	it('leaves an @ alone when there is nothing to hold it with, after a break, or in a run of more than three', () => {
		expect(valueGlued('@@', true)).toEqual([{ text: '@@', glue: null }]);
		expect(valueGlued('a@@@@', true)).toEqual([{ text: 'a@@@@', glue: null }]);
		expect(valueGlued('a @', true)).toEqual([{ text: 'a @', glue: null }]);
		expect(valueGlued(`a${String.fromCodePoint(0x200b)}@`, true)).toEqual([{ text: `a${String.fromCodePoint(0x200b)}@`, glue: null }]);
		// A run of more than three hyphens before the character is left free, as `hyphenGlued` leaves it.
		expect(valueGlued('x----b@', true)).toEqual([{ text: 'x----', glue: null }, { text: 'b@', glue: 'closer' }]);
		// A character too long to hold in one line (a chain of joined emoji) is left free.
		const chain = Array(5).fill(String.fromCodePoint(0x1f468)).join(String.fromCodePoint(0x200d));
		expect(valueGlued(`x${chain}@`, true)).toEqual([{ text: `x${chain}@`, glue: null }]);
		// Only an @ at the end, never a dot or a slash, and without `closing` nothing is held.
		expect(valueGlued('a@b', true)).toEqual([{ text: 'a@b', glue: null }]);
		expect(valueGlued('lohnabrechnung.', true)).toEqual([{ text: 'lohnabrechnung.', glue: null }]);
		expect(valueGlued('preise/', true)).toEqual([{ text: 'preise/', glue: null }]);
		expect(valueGlued('lohnabrechnung@', false)).toEqual([{ text: 'lohnabrechnung@', glue: null }]);
	});

	it('holds the @ of an account in its own box, and nothing else', async () => {
		const account = 'zentrale-buchhaltung-und-lohnabrechnung@kunden-crm.example';
		const el = await draw('value', { text: shownValue(account) });
		const box = el.querySelector('bdi[data-foreign-value]')!;
		expect(box.textContent).toBe(account);
		expect(held(box)).toEqual(['whitespace-nowrap:g@']);
		expect(heldAtEnd(box)).toBe(true);
	});

	it('holds the @ of an account kept whole, and nothing in a host or an address', async () => {
		const account = await draw('whole', { value: 'buero-zentrale@kunden-crm.example', kind: 'account' });
		expect(account.textContent).toBe('buero-zentrale@kunden-crm.example');
		expect(held(account)).toEqual(['whitespace-nowrap:e@']);
		expect(heldAtEnd(account)).toBe(true);
		const host = await draw('whole', { value: 'kraeutermischung-morgenfrisch.myshopify.com' });
		expect(held(host)).toEqual([]);
		const url = await draw('whole', { value: 'https://x.example/buero@', kind: 'url' });
		expect(held(url)).toEqual([]);
	});

	it('leaves the value of a question as it was: it is cut as an address, where no piece ends in an @', () => {
		const box = markup([frame('Daten senden an '), value('buero@kunden-crm.example')]).querySelector('bdi[data-foreign-value]')!;
		expect(box.querySelectorAll('[data-closer-glued]')).toHaveLength(0);
	});
});

describe('a full stop or question mark right after a value\'s box stands with the box', () => {
	it('takes the closing marks right after a value into its tail, and keeps the rest of the frame as it was', () => {
		expect(boxedTails([frame('Daten senden an '), value('x.example'), frame('?')])).toEqual([
			{ seg: frame('Daten senden an '), tail: '' },
			{ seg: value('x.example'), tail: '?' },
		]);
		expect(boxedTails([frame('Copy '), value('a.txt'), frame('. Then stop.')])).toEqual([
			{ seg: frame('Copy '), tail: '' },
			{ seg: value('a.txt'), tail: '.' },
			{ seg: frame(' Then stop.'), tail: '' },
		]);
		expect(boxedTails([frame('Copy '), value('a.txt'), frame(' now?')])).toEqual([
			{ seg: frame('Copy '), tail: '' },
			{ seg: value('a.txt'), tail: '' },
			{ seg: frame(' now?'), tail: '' },
		]);
		// A frame's mark in front of the value is not its tail.
		expect(boxedTails([frame('?'), value('a')]).map((t) => t.tail)).toEqual(['', '']);
	});

	it('draws a box and the question mark right after it in one row, in the markup a question is rendered as', () => {
		const long = 'zentrale-buchhaltung-und-lohnabrechnung.kunden-crm-export.example';
		const doc = markup([frame('Daten senden an '), value(long), frame('?')]);
		const row = doc.querySelector('[data-value-tail]')!;
		expect(row, 'the box and its mark in one row').not.toBeNull();
		expect(row.className).toBe(VALUE_TAIL_CLASS);
		expect(row.firstElementChild!.matches('bdi[data-foreign-value]')).toBe(true);
		expect(row.lastChild!.textContent).toBe('?');
		expect(row.textContent).toBe(`⟦${long}⟧?`);
		expect(doc.body.textContent!.trim()).toBe(`Daten senden an ⟦${long}⟧?`);
	});

	it('keeps a pair of the frame\'s marks in the box and the mark after them in the row', () => {
		const doc = markup([frame('Send to “'), value('x.example'), frame('”? Then stop.')]);
		const row = doc.querySelector('[data-value-tail]')!;
		expect(row.querySelector('bdi')!.textContent).toBe('⟦“x.example”⟧');
		expect(row.lastChild!.textContent).toBe('?');
		expect(row.nextSibling!.textContent).toBe(' Then stop.');
	});

	it('draws the row as a plain inline span, with no display class of its own (the class string is pinned in full by the boundary test)', () => {
		const row = markup([frame('Daten senden an '), value('x.example'), frame('? Danach stoppen.')]).querySelector('[data-value-tail]')!;
		// No display of its own: a plain inline span, and the box in it stays an inline block.
		expect(row.tagName).toBe('SPAN');
		expect(row.className.split(' ').filter((c) => /^(inline-)?(block|flex|grid|table)$|^(contents|hidden)$/.test(c))).toEqual([]);
	});

	it('leaves the opening mark of the next value to that value, in the markup as in the field', () => {
		const segs = [frame('Send “'), value('a.example'), frame('”,“'), value('b.example'), frame('”?')];
		const doc = markup(segs);
		const rows = [...doc.querySelectorAll('[data-value-tail]')];
		expect(rows.map((r) => r.querySelector('bdi')!.textContent)).toEqual(['⟦“a.example”⟧', '⟦“b.example”⟧']);
		expect(rows.map((r) => r.lastChild!.textContent)).toEqual([',', '?']);
		// The field moves the pairs into the boxes first (`boxedSegments`), then takes the tails.
		const field = boxedTails(boxedSegments(segs)).filter((t) => t.seg.kind === 'value');
		expect(field.map((t) => [t.seg.marks?.open, t.seg.text, t.seg.marks?.close, t.tail])).toEqual([['“', 'a.example', '”', ','], ['“', 'b.example', '”', '?']]);
		// And with no pair moved, the tail still leaves the next value's opening mark in the frame.
		expect(boxedTails([value('a'), frame(',“'), value('b')]).map((t) => t.tail)).toEqual([',', '', '']);
		expect(doc.body.textContent!.trim()).toBe('Send ⟦“a.example”⟧,⟦“b.example”⟧?');
		// A frame of nothing but an opening mark before the next value gives no row at all.
		expect(boxedTails([value('a'), frame('“'), value('b')]).map((t) => t.tail)).toEqual(['', '', '']);
		expect(markup([frame('x '), value('a'), frame('“'), value('b'), frame('”')]).querySelectorAll('[data-value-tail]')).toHaveLength(0);
	});

	it('draws no row when no mark follows the box', () => {
		expect(markup([frame('Copy '), value('a.txt'), frame(' now')]).querySelector('[data-value-tail]')).toBeNull();
		expect(markup([frame('Copy '), value('a.txt')]).querySelector('[data-value-tail]')).toBeNull();
	});
});

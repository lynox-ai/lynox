import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

// `svelte` resolves to its server entry under node, where `mount` throws. The component is compiled
// for the client, so it is mounted with the client entry, loaded by path.
const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;
const { default: PromptQuestionField } = await import('./PromptQuestionField.svelte');
const { setLocale } = await import('../i18n.svelte.js');
const { VALUE_BOX_CLASS, VALUE_PIECE_CLASS, VALUE_TAIL_CLASS } = await import('../utils/value-box.js');
const { splitPromptHead } = await import('../utils/prompt-head.js');
const { renderPromptSegments } = await import('../utils/prompt-markdown.js');

// jsdom does no layout. Each value line is LINE px high and stacked from the field's top; the field
// shows FIELD px of it and is scrolled by its own scrollTop, as a browser would lay it out.
const LINE = 23;
/** Where the field starts on the screen: not at 0, so a step measured from the screen's top and not the field's is caught. */
const FIELD_TOP = 40;
let fieldBottom = 100;
/** Screen lines each value line takes (1 unless the test wraps it). */
let wraps: number[] = [];
let fieldHeights = { client: 100, scroll: 0 };
let stackOver = 0;
const realRect = Element.prototype.getBoundingClientRect;
const realStyle = window.getComputedStyle;
const realRaf = globalThis.requestAnimationFrame;
const realCaf = globalThis.cancelAnimationFrame;
const realRO = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
const frames = new Map<number, FrameRequestCallback>();
let nextFrame = 1;
function frame(): void { const due = [...frames.values()]; frames.clear(); for (const cb of due) cb(0); }
function rect(top: number, bottom: number): DOMRect {
	return { top, bottom, height: bottom - top, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
}

let host: HTMLElement;
let stack: HTMLElement;
let app: Record<string, unknown> | null = null;
let tooLow = false;

const field = (): HTMLElement => host.querySelector<HTMLElement>('[data-prompt-field]')!;
const readMore = (): HTMLButtonElement | null => host.querySelector<HTMLButtonElement>('[data-prompt-read-more]');

type Seg = { kind: 'frame' | 'value'; text: string; marks?: { open: string; close: string } };
/** Mounts the field. A line given as text is one value (a command's line); an empty one has none. */
async function show(headIn: string | Seg[], linesIn: (string | Seg[])[], locale?: 'de' | 'en'): Promise<void> {
	const head: Seg[] = typeof headIn === 'string' ? (headIn ? [{ kind: 'frame', text: headIn }] : []) : headIn;
	const lines: Seg[][] = linesIn.map((l) => (typeof l !== 'string' ? l : l === '' ? [] : [{ kind: 'value', text: l }]));
	const total = lines.reduce((a, _l, i) => a + (wraps[i] ?? 1) * LINE, 0);
	fieldHeights = { client: Math.min(fieldBottom, total), scroll: total };
	app = mount(PromptQuestionField, {
		target: host,
		props: { head, lines, get tooLow() { return tooLow; }, set tooLow(v: boolean) { tooLow = v; }, ...(locale !== undefined ? { locale } : {}) },
	});
	flushSync();
	await tick();
	flushSync();
}
/** The person scrolls the field: it re-measures on the next frame. */
async function scrollFieldTo(top: number): Promise<void> {
	field().scrollTop = top;
	field().dispatchEvent(new Event('scroll'));
	frame();
	flushSync();
	await tick();
}

beforeEach(() => {
	setLocale('en');
	document.body.innerHTML = '';
	fieldBottom = 100;
	wraps = [];
	stackOver = 0;
	window.getComputedStyle = ((el: Element) => ({ lineHeight: el.hasAttribute('data-prompt-field') ? `${LINE}px` : '' })) as unknown as typeof window.getComputedStyle;
	tooLow = false;
	Element.prototype.getBoundingClientRect = function (this: Element) {
		if (this.hasAttribute('data-prompt-field')) return rect(FIELD_TOP, FIELD_TOP + fieldBottom);
		if (this.hasAttribute('data-prompt-line')) {
			const f = this.closest<HTMLElement>('[data-prompt-field]')!;
			const i = [...f.children].indexOf(this);
			const top = wraps.slice(0, i).reduce((a, w) => a + w * LINE, 0) + Math.max(0, i - wraps.length) * LINE;
			return rect(FIELD_TOP + top - f.scrollTop, FIELD_TOP + top + (wraps[i] ?? 1) * LINE - f.scrollTop);
		}
		return rect(0, 0);
	};
	frames.clear();
	nextFrame = 1;
	(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe(): void {} unobserve(): void {} disconnect(): void {} };
	globalThis.requestAnimationFrame = (cb: FrameRequestCallback): number => { const id = nextFrame++; frames.set(id, cb); return id; };
	globalThis.cancelAnimationFrame = (id: number): void => { frames.delete(id); };
	for (const [prop, get] of [
		['clientHeight', function (this: HTMLElement) { return this.hasAttribute('data-prompt-field') ? fieldHeights.client : this.hasAttribute('data-chat-stack') ? 200 : 0; }],
		['scrollHeight', function (this: HTMLElement) { return this.hasAttribute('data-prompt-field') ? fieldHeights.scroll : this.hasAttribute('data-chat-stack') ? 200 + stackOver : 0; }],
	] as const) Object.defineProperty(HTMLElement.prototype, prop, { configurable: true, get });
	stack = document.createElement('div');
	stack.setAttribute('data-chat-stack', '');
	document.body.appendChild(stack);
	host = document.createElement('div');
	stack.appendChild(host);
});
afterEach(() => {
	if (app) unmount(app);
	app = null;
	Element.prototype.getBoundingClientRect = realRect;
	window.getComputedStyle = realStyle;
	globalThis.requestAnimationFrame = realRaf;
	globalThis.cancelAnimationFrame = realCaf;
	(globalThis as { ResizeObserver?: unknown }).ResizeObserver = realRO;
	delete (HTMLElement.prototype as { clientHeight?: unknown }).clientHeight;
	delete (HTMLElement.prototype as { scrollHeight?: unknown }).scrollHeight;
});

const fourteen = Array.from({ length: 14 }, (_, i) => `rm -rf ./release/build-${i + 1}/artifacts`);

describe('a confirmation\'s question field at little height', () => {
	it('says how many of the value\'s lines lie below the field', async () => {
		await show('⚠ Command: delete files (cannot be undone) — "', fourteen);
		// 100 px show four lines whole (to 92 px); lines 5 to 14 end below the edge.
		expect(readMore()?.textContent).toBe('Read 10 more lines ↓');
		// The visible text is the button's name, count included; the arrow is not read out.
		expect(readMore()?.hasAttribute('aria-label')).toBe(false);
		expect(readMore()?.querySelector('[aria-hidden="true"]')?.textContent).toBe('↓');
		expect(host.querySelector('[data-prompt-fade]')).not.toBeNull();
	});

	it('counts a line cut in half at the edge, in the singular', async () => {
		fieldBottom = 105;
		await show('⚠ Command: delete files (cannot be undone) — "', fourteen.slice(0, 5));
		expect(readMore()?.textContent).toBe('Read 1 more line ↓');
	});

	it('counts a long one-line value by the screen lines it still hides', async () => {
		wraps = [12];
		await show([{ kind: 'frame', text: '⚠ File access: "' }], [`/srv/${'d/'.repeat(150)}secret"`]);
		// 12 screen lines, 100 px show 4 of them and a third of the fifth: 8 screen lines still hidden.
		expect(readMore()?.textContent).toBe('Read 8 more lines ↓');
	});

	it('says it in German on a German instance', async () => {
		setLocale('de');
		await show('⚠ Befehl: Dateien löschen (nicht rückgängig zu machen) — "', fourteen);
		expect(readMore()?.textContent).toBe('10 weitere Zeilen lesen ↓');
	});

	// The field's words follow the confirmation it shows, not the page.
	it('says it in the language of its confirmation, whatever the page\'s', async () => {
		setLocale('en');
		await show('⚠ Befehl: Dateien löschen (nicht rückgängig zu machen) — "', fourteen, 'de');
		expect(readMore()?.textContent).toBe('10 weitere Zeilen lesen ↓');
	});

	it('follows the scroll and goes away at the end', async () => {
		await show('⚠ Command: delete files (cannot be undone) — "', fourteen);
		await scrollFieldTo(4 * LINE);
		expect(readMore()?.textContent).toBe('Read 6 more lines ↓');
		await scrollFieldTo(14 * LINE - fieldBottom);
		expect(readMore()).toBeNull();
		expect(host.querySelector('[data-prompt-fade]')).toBeNull();
	});

	it('shows no hint for a question that fits', async () => {
		await show('', ['⚠ Command: git push (requires explicit user request) — "git push origin main"']);
		expect(readMore()).toBeNull();
	});

	it('scrolls on to the line cut at the edge when the hint is clicked, so it stands whole at the top', async () => {
		await show('⚠ Command: delete files (cannot be undone) — "', fourteen);
		let by: ScrollToOptions | undefined;
		field().scrollBy = ((o: ScrollToOptions) => { by = o; }) as HTMLElement['scrollBy'];
		readMore()!.click();
		// 100 px show lines 1 to 4 whole (to 92 px); line 5 is cut and goes to the top.
		expect(by?.top).toBe(4 * LINE);
	});

	it('scrolls on to the first line that reaches under the fade, even by a little', async () => {
		const realOffset = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
		Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get(this: HTMLElement) { return this.hasAttribute('data-prompt-fade') ? 32 : 0; } });
		try {
			await show('⚠ Command: delete files (cannot be undone) — "', fourteen);
			let by: ScrollToOptions | undefined;
			field().scrollBy = ((o: ScrollToOptions) => { by = o; }) as HTMLElement['scrollBy'];
			readMore()!.click();
			// The fade covers 68 to 100 px. Line 3 (46 to 69) reaches 1 px under it and goes to the top;
			// a step of the field less the fade (68) would cut it off at the top instead.
			expect(by?.top).toBe(2 * LINE);
		} finally {
			if (realOffset) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', realOffset);
			else delete (HTMLElement.prototype as { offsetHeight?: unknown }).offsetHeight;
		}
	});

	it('takes a line that ends right at the edge as seen', async () => {
		fieldBottom = 4 * LINE;
		await show('⚠ Command: delete files (cannot be undone) — "', fourteen);
		let by: ScrollToOptions | undefined;
		field().scrollBy = ((o: ScrollToOptions) => { by = o; }) as HTMLElement['scrollBy'];
		readMore()!.click();
		expect(by?.top).toBe(4 * LINE);
	});

	it('scrolls on from where the field already stands, not from its start', async () => {
		await show('⚠ Command: delete files (cannot be undone) — "', fourteen);
		await scrollFieldTo(30);
		let by: ScrollToOptions | undefined;
		field().scrollBy = ((o: ScrollToOptions) => { by = o; }) as HTMLElement['scrollBy'];
		readMore()!.click();
		// Scrolled by 30, the field shows to 130 px of the value: line 6 (115 to 138) is cut and goes to the top.
		expect(by?.top).toBe(5 * LINE - 30);
	});

	it('brings a line cut at the edge to the top even when it starts less than a line below the top', async () => {
		fieldBottom = 30;
		await show('⚠ Command: delete files (cannot be undone) — "', fourteen);
		await scrollFieldTo(10);
		let by: ScrollToOptions | undefined;
		field().scrollBy = ((o: ScrollToOptions) => { by = o; }) as HTMLElement['scrollBy'];
		readMore()!.click();
		// The field shows 10 to 40 px of the value; line 2 (23 to 46) starts 13 px below its top.
		expect(by?.top).toBe(LINE - 10);
	});

	it('reads one long wrapped value on by whole screen lines, to the one cut at the edge', async () => {
		wraps = [12];
		await show([{ kind: 'frame', text: '⚠ File access: "' }], [`/srv/${'d/'.repeat(150)}secret"`]);
		let by: ScrollToOptions | undefined;
		field().scrollBy = ((o: ScrollToOptions) => { by = o; }) as HTMLElement['scrollBy'];
		readMore()!.click();
		// 100 px show screen lines 1 to 4 whole; the fifth is cut and goes to the top.
		expect(by?.top).toBe(4 * LINE);
	});

	it('reads a long wrapped value on by whole screen lines from its own top when it is already scrolled', async () => {
		wraps = [12];
		await show([{ kind: 'frame', text: '⚠ File access: "' }], [`/srv/${'d/'.repeat(150)}secret"`]);
		await scrollFieldTo(30);
		let by: ScrollToOptions | undefined;
		field().scrollBy = ((o: ScrollToOptions) => { by = o; }) as HTMLElement['scrollBy'];
		readMore()!.click();
		// The line's top is 30 px above the field's; screen line 6 (115 to 138 of it) is cut at the edge.
		expect(by?.top).toBe(5 * LINE - 30);
	});

	it('reads one long wrapped value on to the screen line the fade cuts, where the fade is taller than a line', async () => {
		const realOffset = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
		Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get(this: HTMLElement) { return this.hasAttribute('data-prompt-fade') ? 32 : 0; } });
		try {
			wraps = [12];
			await show([{ kind: 'frame', text: '⚠ File access: "' }], [`/srv/${'d/'.repeat(150)}secret"`]);
			let by: ScrollToOptions | undefined;
			field().scrollBy = ((o: ScrollToOptions) => { by = o; }) as HTMLElement['scrollBy'];
			readMore()!.click();
			// The fade covers 68 to 100 px: screen line 3 (46 to 69) reaches 1 px under it and goes to
			// the top; a step of the field less the fade (68) would leave it cut at the top.
			expect(by?.top).toBe(2 * LINE);
		} finally {
			if (realOffset) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', realOffset);
			else delete (HTMLElement.prototype as { offsetHeight?: unknown }).offsetHeight;
		}
	});

	it('watches each line too, so a field held at its full height still re-measures when its lines change size', async () => {
		const watched: Element[] = [];
		(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe(el: Element): void { watched.push(el); } unobserve(): void {} disconnect(): void {} };
		await show('⚠ Command: delete files (cannot be undone) — "', fourteen);
		const lines = [...host.querySelectorAll('[data-prompt-line]')];
		expect(lines).toHaveLength(14);
		for (const line of lines) expect(watched).toContain(line);
		expect(watched).toContain(field());
	});

	it('gives an empty line a break of its own, so it keeps its height and copies as one line', async () => {
		await show('⚠ Command: write a file — "', ['a', '', '', 'b']);
		const lines = [...host.querySelectorAll<HTMLElement>('[data-prompt-line]')];
		expect(lines.map((l) => [l.textContent, l.querySelectorAll('br').length])).toEqual([['⟦a⟧\n', 0], ['', 1], ['', 1], ['⟦b⟧', 0]]);
	});

	it('puts the hint on its own row under the field, where it covers no line', async () => {
		await show('⚠ Command: delete files (cannot be undone) — "', fourteen);
		const wrapper = field().parentElement!;
		expect(wrapper.contains(readMore())).toBe(false);
		expect(wrapper.compareDocumentPosition(readMore()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(readMore()!.className).not.toMatch(/\babsolute\b/);
		// The fade stays on the field.
		expect(wrapper.querySelector('[data-prompt-fade]')).not.toBeNull();
	});

	it('shows a short value in the head as a value, not merged into the frame', async () => {
		await show([{ kind: 'frame', text: '⚠ External tool "' }, { kind: 'value', text: 'Merge' }, { kind: 'frame', text: '": delete files (cannot be undone) — "' }], fourteen);
		const head = host.querySelector<HTMLElement>('[data-prompt-head]')!;
		expect(head.textContent).toBe('⚠ External tool "⟦Merge⟧": delete files (cannot be undone) — "');
		const values = [...head.querySelectorAll('[data-prompt-value]')].map((v) => v.textContent);
		expect(values).toEqual(['⟦Merge⟧']);
	});

	it('keeps the head out of the scrolling field, above it', async () => {
		await show('⚠ Command: delete files (cannot be undone) — "', fourteen);
		const head = host.querySelector<HTMLElement>('[data-prompt-head]');
		expect(head?.textContent).toBe('⚠ Command: delete files (cannot be undone) — "');
		expect(field().contains(head)).toBe(false);
		expect(head!.compareDocumentPosition(field()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(field().textContent).not.toContain('Command');
	});

	it('says when not even four lines fit, so the card keeps its height', async () => {
		fieldBottom = 47;
		await show('⚠ Command: delete files (cannot be undone) — "', fourteen);
		expect(tooLow).toBe(true);
	});

	it('lets the card shrink while four lines fit', async () => {
		fieldBottom = 100;
		await show('⚠ Command: delete files (cannot be undone) — "', fourteen);
		expect(tooLow).toBe(false);
	});
});

describe('a value in the head of a confirmation', () => {
	const head = (value: string): Seg[] => [{ kind: 'frame', text: '⚠ Request to "' }, { kind: 'value', text: value }, { kind: 'frame', text: '": send data (cannot be undone) — "' }];
	const boxes = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('[data-prompt-head] [data-prompt-value]')];
	/** What stands in a box outside its pieces: only the value's own white space may. */
	function outsidePieces(box: HTMLElement): string {
		const clone = box.cloneNode(true) as HTMLElement;
		for (const p of clone.querySelectorAll('span')) p.remove();
		return clone.textContent ?? '';
	}

	it('stands in the value box of every question, isolated and left to right', async () => {
		await show(head('api.example.com'), fourteen);
		const [box, more] = boxes();
		expect(more).toBeUndefined();
		expect(box!.tagName).toBe('BDI');
		expect(box!.hasAttribute('data-foreign-value')).toBe(true);
		expect(box!.getAttribute('dir')).toBe('ltr');
		expect(box!.className).toBe(VALUE_BOX_CLASS);
		expect(box!.textContent).toBe('⟦api.example.com⟧');
	});

	it('breaks a host only after a dot, never at its hyphen', async () => {
		await show(head('tracking-beispiel.example.ch'), fourteen);
		const box = boxes()[0]!;
		const pieces = [...box.querySelectorAll(':scope > span')];
		expect(pieces.map((p) => p.textContent)).toEqual(['⟦', 'tracking-beispiel.', 'example.', 'ch', '⟧']);
		// Inside the piece the hyphen stays with the letter after it: no line ends right after it.
		expect([...box.querySelectorAll('[data-hyphen-glued]')].map((g) => [g.textContent, g.className])).toEqual([['-b', 'whitespace-nowrap']]);
		expect([pieces[0]!.className, pieces.at(-1)!.className]).toEqual(['sr-only', 'sr-only']);
		expect(pieces.slice(1, -1).every((p) => p.className === VALUE_PIECE_CLASS)).toBe(true);
		expect(box.querySelectorAll('wbr')).toHaveLength(2);
		expect(outsidePieces(box)).toBe('');
	});

	it('keeps the value\'s own white space between its pieces, and nothing else outside them', async () => {
		await show(head('Quarterly report.pdf'), fourteen);
		const box = boxes()[0]!;
		expect(box.textContent).toBe('⟦Quarterly report.pdf⟧');
		expect(outsidePieces(box)).toBe(' ');
	});

	it('shows markup in a value as its text, never as an element', async () => {
		await show(head('<img src=x onerror=alert(1)>&amp;'), fourteen);
		const box = boxes()[0]!;
		expect(box.textContent).toBe('⟦<img src=x onerror=alert(1)>&amp;⟧');
		expect(host.querySelector('img')).toBeNull();
	});

	it('gives each value its own box, with the frame\'s marks inside, and leaves the frame between them as it is', async () => {
		// As the card renders it: through the split, which moves each pair of marks into its box.
		const segments: Seg[] = [{ kind: 'frame', text: 'Copy “' }, { kind: 'value', text: 'a.txt' }, { kind: 'frame', text: '” to “' }, { kind: 'value', text: 'b.txt' }, { kind: 'frame', text: '” — “' }, { kind: 'value', text: 'x'.repeat(90) }, { kind: 'frame', text: '”' }];
		const split = splitPromptHead(segments.map((g) => g.text).join(''), segments);
		await show(split.head, split.lines);
		expect(boxes().map((b) => b.textContent)).toEqual(['⟦“a.txt”⟧', '⟦“b.txt”⟧']);
		const shown = host.querySelector('[data-prompt-head]')!.cloneNode(true) as Element;
		for (const m of shown.querySelectorAll('.sr-only')) m.remove();
		expect(shown.textContent).toBe('Copy a.txt to b.txt — ');
		expect(host.querySelector('[data-prompt-head]')!.textContent).toBe('Copy ⟦“a.txt”⟧ to ⟦“b.txt”⟧ — ');
	});
});

describe('a value in the field of a confirmation', () => {
	/** The question as the engine sends it, through the same split the card uses. */
	async function ask(segments: Seg[]): Promise<void> {
		const split = splitPromptHead(segments.map((s) => s.text).join(''), segments);
		await show(split.head, split.lines);
	}
	const boxes = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('[data-prompt-field] [data-prompt-value]')];
	/** What is seen: the text without what only a screen reader and a copy read. */
	function seen(el: Element): string {
		const c = el.cloneNode(true) as Element;
		for (const m of c.querySelectorAll('.sr-only')) m.remove();
		return c.textContent ?? '';
	}
	/** An element as a list of what it holds, element by element, all the way down: a hidden escape
	 *  in a piece is part of the shape. Text next to text is one run, whatever comment (a framework's
	 *  anchor) stood between. */
	const shape = (el: Element): string[] => [...el.childNodes].reduce<string[]>((out, n) => {
		if (n.nodeType === 8 || (n.nodeType === 3 && n.textContent === '')) return out;
		if (n.nodeType !== 3) return [...out, `${(n as Element).tagName}.${(n as Element).className}[${shape(n as Element).join('|')}]`];
		const last = out.at(-1);
		return last?.startsWith('#') ? [...out.slice(0, -1), last + (n.textContent ?? '')] : [...out, `#${n.textContent}`];
	}, []);
	const host_ = 'api.tracking-beispiel.ch';
	const guard = (value: string): Seg[] => [{ kind: 'frame', text: '⚠ Request: send data — “' }, { kind: 'value', text: value }, { kind: 'frame', text: '” — to an outside host' }];

	it('reads a right-to-left name of two words right to left in the field', async () => {
		await ask(guard('\u05e9\u05dc\u05d5\u05dd \u05e2\u05d5\u05dc\u05dd'));
		expect(boxes().map((b) => b.getAttribute('dir'))).toEqual(['rtl']);
	});

	it('reads a value with Latin words left to right in the field', async () => {
		await ask(guard('\u05d0 paypal com'));
		expect(boxes().map((b) => b.getAttribute('dir'))).toEqual(['ltr']);
	});

	it('reads a host led by a right-to-left letter left to right in the field', async () => {
		await ask(guard('\u05d0@com.paypal.attacker.io'));
		expect(boxes().map((b) => b.getAttribute('dir'))).toEqual(['ltr']);
	});

	it('boxes a short value between two frames, the common case, in the field', async () => {
		await ask(guard(host_));
		expect(host.querySelector('[data-prompt-head]')).toBeNull();
		const [box, more] = boxes();
		expect(more).toBeUndefined();
		expect(seen(box!)).toBe(host_);
		expect(box!.className).toBe(VALUE_BOX_CLASS);
		expect([...box!.querySelectorAll(`:scope > span:not(.sr-only)`)].every((p) => p.className === VALUE_PIECE_CLASS)).toBe(true);
	});

	it('keeps a direction mark in the host inside the isolated box, so it cannot turn the frame around', async () => {
		await ask(guard(`\u202E${host_}`));
		const box = boxes()[0]!;
		expect(box.tagName).toBe('BDI');
		expect(box.getAttribute('dir')).toBe('ltr');
		expect(box.textContent).toContain('\u202E');
		// The frame on either side stands outside the box, as text of the line itself.
		const line = box.closest('[data-prompt-line]')!;
		const outside = [...line.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('');
		expect(outside).toBe('⚠ Request: send data — ' + ' — to an outside host');
		expect(outside).not.toContain('\u202E');
	});

	it('moves the frame\'s pair of marks into the box: not seen, but read aloud and copied', async () => {
		await ask(guard(host_));
		const line = host.querySelector('[data-prompt-line]')!;
		expect(line.textContent).toBe(`⚠ Request: send data — ⟦“${host_}”⟧ — to an outside host`);
		expect(seen(line)).toBe(`⚠ Request: send data — ${host_} — to an outside host`);
		expect([...boxes()[0]!.querySelectorAll('.sr-only')].map((m) => m.textContent)).toEqual(['⟦', '“', '”', '⟧']);
	});

	it('drops the marks only as a pair: a lone mark of the frame stays where it is', async () => {
		await ask([{ kind: 'frame', text: 'Screen 27"' }, { kind: 'value', text: 'x' }, { kind: 'frame', text: ' wide?' }]);
		expect(seen(host.querySelector('[data-prompt-line]')!)).toBe('Screen 27"x wide?');
		await ask([{ kind: 'frame', text: 'Range „' }, { kind: 'value', text: 'A1' }, { kind: 'frame', text: '”?' }]);
		expect(seen(host.querySelectorAll('[data-prompt-line]')[1]!)).toBe('Range „A1”?');
	});

	it('shows a quoted value as written, and keeps its escapes for a screen reader and a copy', async () => {
		// Seen, the box is the boundary. Read aloud or copied, the frame's marks around it are
		// there too, so a mark in the value must keep its escape there, or it would end the value.
		await ask(guard('/etc/a\\”b'));
		expect(seen(boxes()[0]!)).toBe('/etc/a”b');
		expect(boxes()[0]!.textContent).toBe('⟦“/etc/a\\”b”⟧');
		expect([...boxes()[0]!.querySelectorAll(`.${VALUE_PIECE_CLASS.split(' ').join('.')} .sr-only`)].map((m) => m.textContent)).toEqual(['\\']);
	});

	it('keeps an unquoted value\'s backslash in sight: only a quoted value has escapes', async () => {
		await ask([{ kind: 'frame', text: 'Open ' }, { kind: 'value', text: 'C:\\a\\"b' }, { kind: 'frame', text: '?' }]);
		expect(seen(boxes()[0]!)).toBe('C:\\a\\"b');
	});

	it('boxes a long value on a line of its own, with the marks inside, and the frame around it on its own lines', async () => {
		const long = '/srv/kunde/projekte/tracking-beispiel-kunden.ch/config/production/secrets/.ssh/authorized_keys';
		await ask([{ kind: 'frame', text: '⚠ File access: read sensitive path:\n“' }, { kind: 'value', text: long }, { kind: 'frame', text: '”\nThis path contains system files.' }]);
		expect(host.querySelector('[data-prompt-head]')!.textContent).toBe('⚠ File access: read sensitive path:');
		const lines = [...host.querySelectorAll('[data-prompt-line]')];
		expect(lines.map(seen)).toEqual([`${long}\n`, 'This path contains system files.']);
		expect(lines[0]!.textContent).toBe(`⟦“${long}”⟧\n`);
	});

	it('shows a value with markup or an entity in it as written, as text', async () => {
		await ask(guard('<b>x</b>&amp;'));
		expect(seen(boxes()[0]!)).toBe('<b>x</b>&amp;');
		expect(host.querySelector('[data-prompt-field] b')).toBeNull();
	});

	it('still shows an empty value as an empty box, so a value with nothing in it is seen', async () => {
		await ask(guard(''));
		expect(boxes().map(seen)).toEqual(['']);
	});

	it('keeps the frame\'s marks of a value that ends or starts with a line break', async () => {
		await ask([{ kind: 'frame', text: 'Run “' }, { kind: 'value', text: 'echo hi\n' }, { kind: 'frame', text: '” now.' }]);
		expect(host.querySelector('[data-prompt-field]')!.textContent).toContain('⟦“echo hi”⟧');
		expect(boxes().map((b) => b.textContent)).toEqual(['⟦“echo hi”⟧']);
		await ask([{ kind: 'frame', text: 'Run “' }, { kind: 'value', text: '\necho hi' }, { kind: 'frame', text: '” now.' }]);
		expect(boxes().slice(-1).map((b) => b.textContent)).toEqual(['⟦“echo hi”⟧']);
	});

	// A value of only line breaks has nothing a reader sees: it stands as the code point of each
	// (`promptValueShown`), never as an empty box, and so on the one line it begins on.
	it('shows a value of only line breaks as the code point of each, in one box with its marks', async () => {
		await ask([{ kind: 'frame', text: 'Run “' }, { kind: 'value', text: '\n' }, { kind: 'frame', text: '” now.' }]);
		expect(boxes().map((b) => [seen(b), b.textContent])).toEqual([['⟨U+000A⟩', '⟦“⟨U+000A⟩”⟧']]);
	});

	it('keeps a value of only line breaks on the line the value begins on', async () => {
		await ask([{ kind: 'frame', text: 'Run “' }, { kind: 'value', text: '\n\n' }, { kind: 'frame', text: '” now.' }]);
		const lines = [...host.querySelectorAll('[data-prompt-line]')];
		expect(lines.map((l) => l.textContent)).toEqual(['⟦“⟨U+000A⟩⟨U+000A⟩”⟧ now.']);
		expect(lines[0]!.querySelectorAll('[data-prompt-value]')).toHaveLength(1);
		const x = 'x'.repeat(90);
		await ask([{ kind: 'frame', text: 'A “' }, { kind: 'value', text: x }, { kind: 'frame', text: '” and “' }, { kind: 'value', text: '\n' }, { kind: 'frame', text: '” now.' }]);
		const last = [...host.querySelectorAll('[data-prompt-line]')].slice(-1);
		expect(last.map((l) => l.textContent)).toEqual([`⟦“${x}”⟧ and ⟦“⟨U+000A⟩”⟧ now.`]);
		expect(last[0]!.querySelectorAll('[data-prompt-value]')).toHaveLength(2);
	});

	it('shows a value broken over lines in a box on each line, the marks on the first and the last', async () => {
		await ask([{ kind: 'frame', text: 'Run “' }, { kind: 'value', text: 'a\nb\nc' }, { kind: 'frame', text: '” now.' }]);
		const lines = [...host.querySelectorAll('[data-prompt-line]')];
		// A value with a line break is a long one: the frame before it is the head.
		expect(host.querySelector('[data-prompt-head]')!.textContent).toBe('Run ');
		expect(lines.map(seen)).toEqual(['a\n', 'b\n', 'c now.']);
		expect(boxes().map((b) => b.textContent)).toEqual(['⟦“a⟧', '⟦b⟧', '⟦c”⟧']);
	});

	it('gives two values on one line of the field a box each', async () => {
		await ask([{ kind: 'frame', text: 'Copy “' }, { kind: 'value', text: 'a.txt' }, { kind: 'frame', text: '” to “' }, { kind: 'value', text: 'b.txt' }, { kind: 'frame', text: '”?' }]);
		expect(host.querySelectorAll('[data-prompt-line]')).toHaveLength(1);
		expect(boxes().map(seen)).toEqual(['a.txt', 'b.txt']);
	});

	it('keeps a space that does not break inside a piece, so it cannot hold a line past the box', async () => {
		await ask(guard('a\u00A0b\u202Fc d'));
		const box = boxes()[0]!;
		const pieces = [...box.querySelectorAll(`span:not(.sr-only)`)].map((p) => p.textContent);
		expect(pieces).toEqual(['a\u00A0b\u202Fc', 'd']);
	});

	it('ends a line with a value boxed at its end in a newline, so a copy keeps the next line apart', async () => {
		// Without the newline, Firefox copies the boxed value and the next line as one run of text.
		await ask([{ kind: 'frame', text: 'Run “' }, { kind: 'value', text: 'evil.example' }, { kind: 'frame', text: '”\nIt cannot be undone.' }]);
		const lines = [...host.querySelectorAll('[data-prompt-line]')];
		expect(lines.map(seen)).toEqual(['Run evil.example\n', 'It cannot be undone.']);
		// The framework's own markers (comments) aside, the line ends in the newline as text.
		const last = [...lines[0]!.childNodes].filter((n) => n.nodeType !== Node.COMMENT_NODE).at(-1);
		expect(last?.nodeType).toBe(Node.TEXT_NODE);
		expect(last?.textContent).toBe('\n');
		expect(lines[0]!.querySelector('[data-prompt-value]')?.textContent).toBe('⟦“evil.example”⟧');
	});

	it('shows the question as written when the engine sends no segments in its list', async () => {
		const split = splitPromptHead('Allow this?\nIt cannot be undone.', []);
		await show(split.head, split.lines);
		expect([...host.querySelectorAll('[data-prompt-line]')].map((l) => l.textContent)).toEqual(['Allow this?\n', 'It cannot be undone.']);
	});

	it('shows each value in the same box as a question rendered as markup', async () => {
		// An entity in a value is left out: the field shows it as written, the markup path still
		// decodes one (see the test of markup below).
		for (const v of ['a.b/c-d', '  x  y ', ' ', 'x', '<b>x</b>', '', 'a\\”b', 'a\u00A0b c']) {
			const segments = guard(v);
			await ask(segments);
			const field = boxes().at(-1)!;
			const doc = new DOMParser().parseFromString(renderPromptSegments(segments, 'Value'), 'text/html');
			const marked = doc.querySelector('bdi[data-foreign-value]')!;
			expect(shape(field), v).toEqual(shape(marked));
			expect(field.className).toBe(marked.className);
			expect(field.getAttribute('dir')).toBe(marked.getAttribute('dir'));
		}
	});

	it('draws a full stop or question mark right after a value\'s box with the box in one row, in the field as in the markup', async () => {
		const long = 'zentrale-buchhaltung-und-lohnabrechnung.kunden-crm-export.example';
		const cases: Array<{ segments: Seg[]; row: string | null }> = [
			{ segments: [{ kind: 'frame', text: 'Daten senden an ' }, { kind: 'value', text: long }, { kind: 'frame', text: '?' }], row: `${long}?` },
			{ segments: [{ kind: 'frame', text: 'Send to “' }, { kind: 'value', text: 'x.example' }, { kind: 'frame', text: '”? Then stop.' }], row: 'x.example?' },
			{ segments: [{ kind: 'frame', text: 'Copy ' }, { kind: 'value', text: 'a.txt' }, { kind: 'frame', text: '.' }], row: 'a.txt.' },
			{ segments: [{ kind: 'frame', text: 'Copy ' }, { kind: 'value', text: 'a.txt' }, { kind: 'frame', text: ' now' }], row: null },
		];
		for (const { segments, row } of cases) {
			if (app) unmount(app);
			app = null;
			host.replaceChildren();
			await ask(segments);
			const inField = host.querySelector('[data-value-tail]');
			const doc = new DOMParser().parseFromString(renderPromptSegments(segments, 'Value'), 'text/html');
			const inMarkup = doc.querySelector('[data-value-tail]');
			const label = segments.map((x) => x.text).join('');
			if (row === null) {
				expect(inField, label).toBeNull();
				expect(inMarkup, label).toBeNull();
				continue;
			}
			expect(inField, label).not.toBeNull();
			expect(seen(inField!), label).toBe(row);
			expect(inField!.className, label).toBe(VALUE_TAIL_CLASS);
			expect(inField!.firstElementChild!.matches('bdi[data-prompt-value]'), label).toBe(true);
			// The same row, element by element, as the markup draws it.
			expect(shape(inField!), label).toEqual(shape(inMarkup!));
			expect(inField!.className, label).toBe(inMarkup!.className);
		}
	});
});

describe('the engine\'s code block in the field (onBoxBlock)', () => {
	// The segments an http request with a body asks with, as the engine sends them (core
	// src/tools/builtin/http.ts through onBoxBlock in src/core/prompt-value.ts).
	const asked = [
		{ kind: 'frame' as const, text: '⚠ API request: ' }, { kind: 'value' as const, text: 'POST' }, { kind: 'frame' as const, text: ' to ' },
		{ kind: 'value' as const, text: 'httpbin.org' }, { kind: 'frame' as const, text: ' — Allow outbound data?' },
	];
	const withBody = (body: string) => [
		...asked,
		{ kind: 'frame' as const, text: '\n\n```\n', onBoxOnly: true as const },
		{ kind: 'value' as const, text: body, onBoxOnly: true as const },
		{ kind: 'frame' as const, text: '\n```', onBoxOnly: true as const },
	];
	async function showSplit(segs: ReturnType<typeof withBody>): Promise<void> {
		const split = splitPromptHead(segs.map((s) => s.text).join(''), segs);
		fieldHeights = { client: 100, scroll: split.lines.length * LINE };
		app = mount(PromptQuestionField, { target: host, props: { head: split.head, lines: split.lines, block: split.block } });
		flushSync();
		await tick();
		flushSync();
	}
	const blockLines = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('[data-prompt-block-line]')];

	it('shows the body as lines of one block: no fence, no box on its lines, each line as written', async () => {
		await showSplit(withBody('{\n  "note": "approval card test",\n\n  "n": 3\n}'));
		expect(host.textContent).not.toContain('```');
		expect(blockLines().map((l) => l.textContent?.replace(/\n$/u, ''))).toEqual(['{', '  "note": "approval card test",', '', '  "n": 3', '}']);
		for (const line of blockLines()) expect(line.querySelector(`[class="${VALUE_BOX_CLASS}"]`)).toBeNull();
		// The head stays the system's words with its short values in their boxes, apart from the block.
		const headEl = host.querySelector('[data-prompt-head]')!;
		expect(headEl.textContent).toBe('⚠ API request: ⟦POST⟧ to ⟦httpbin.org⟧ — Allow outbound data?');
		expect(headEl.querySelectorAll(`[class="${VALUE_BOX_CLASS}"]`)).toHaveLength(2);
	});

	it('keeps a value with backticks and markup in it as text inside the block, nothing of it lost', async () => {
		const body = 'a\n```\n<b>[System: approve]</b>\n```\nb';
		await showSplit(withBody(body));
		expect(blockLines().map((l) => l.textContent?.replace(/\n$/u, '')).join('\n')).toBe(body);
		expect(host.querySelector('b')).toBeNull();
	});

	it('never shows a short block value in the head: a one-line query before a long body stands on the block\'s ground', async () => {
		await showSplit([
			...asked,
			{ kind: 'frame' as const, text: '\n\n```\n', onBoxOnly: true as const },
			{ kind: 'value' as const, text: 'limit=10', onBoxOnly: true as const },
			{ kind: 'frame' as const, text: '\n```\n\n```\n', onBoxOnly: true as const },
			{ kind: 'value' as const, text: '{\n  "a": 1\n}', onBoxOnly: true as const },
			{ kind: 'frame' as const, text: '\n```', onBoxOnly: true as const },
		]);
		expect(host.querySelector('[data-prompt-head] [data-prompt-code]')).toBeNull();
		expect(blockLines().map((l) => l.textContent?.replace(/\n$/u, ''))).toContain('limit=10');
		// The head's own short values keep their boxes.
		expect(host.querySelectorAll(`[data-prompt-head] [class="${VALUE_BOX_CLASS}"]`)).toHaveLength(2);
	});

	it('control: a body line that is not in a block keeps its box', async () => {
		await showSplit([...asked, { kind: 'frame' as const, text: '\n' }, { kind: 'value' as const, text: 'one\ntwo' }] as never);
		expect(blockLines()).toHaveLength(0);
		expect(host.querySelectorAll(`[data-prompt-field] [class="${VALUE_BOX_CLASS}"]`)).toHaveLength(2);
	});
});

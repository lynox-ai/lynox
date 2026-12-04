import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Whether the line tells its frame that it laid itself out anew (utils/dialog-sticky.ts).
const laidOut = vi.hoisted(() => vi.fn());
vi.mock('../utils/dialog-sticky.js', async (real) => ({ ...(await real<object>()), reviewLayoutChanged: laidOut }));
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

// The status line at the head of the stamp and takeover reviews: every line it shows is a refusal
// that ends in what to do, so it is never cut. It stays in sight while it fits in three lines, and
// a longer one scrolls with the rest. jsdom lays nothing out, so a line's height and line height are
// set here as the browser would report them.

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
const sizes = new Map<string, number>();
let lineHeight = '16px';
const realScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
const realStyle = window.getComputedStyle;

async function settle(): Promise<void> {
	for (let i = 0; i < 5; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

async function show(text: string, height?: number): Promise<void> {
	if (height !== undefined) sizes.set(text, height);
	const { default: DialogStatusLine } = await import('./DialogStatusLine.svelte');
	component = mount(DialogStatusLine, { target, props: { text, testid: 'line' } });
	await settle();
}

const wrap = (): HTMLElement => target.querySelector<HTMLElement>('[data-dialog-status]')!;
const line = (): HTMLElement => target.querySelector<HTMLElement>('[data-testid="line"]')!;
const sticks = (): boolean => wrap().className.split(/\s+/).includes('[@media(min-height:30rem)]:sticky');
const cut = (): boolean => line().className.split(/\s+/).some((c) => c.includes('line-clamp'));

beforeEach(() => {
	laidOut.mockReset();
	sizes.clear();
	lineHeight = '16px';
	Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get(this: HTMLElement) { return sizes.get(this.textContent ?? '') ?? 0; } });
	window.getComputedStyle = ((el: Element) => {
		const style = realStyle(el);
		return el.getAttribute('data-testid') === 'line' ? ({ ...style, lineHeight } as CSSStyleDeclaration) : style;
	}) as typeof window.getComputedStyle;
	target = document.createElement('div');
	document.body.appendChild(target);
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	window.getComputedStyle = realStyle;
	// jsdom defines it on Element.prototype: removing the stub from HTMLElement.prototype restores it.
	if (realScroll) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', realScroll); else Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight');
});

describe('the status line of a review dialog', () => {
	it('a line in three lines stays in sight, is a status, and is whole with nothing to open', async () => {
		await show('Die Schritte haben sich geändert. Prüf sie und bestätige noch einmal.', 48);
		expect(line().getAttribute('role')).toBe('status');
		expect(line().textContent).toBe('Die Schritte haben sich geändert. Prüf sie und bestätige noch einmal.');
		expect(sticks()).toBe(true);
		// Opaque ground and a line below it, so the review scrolling under it does not show through.
		expect(wrap().className).toContain('bg-bg');
		expect(wrap().className).toContain('[@media(min-height:30rem)]:border-b');
		expect(cut()).toBe(false);
		expect(target.querySelector('button')).toBeNull();
	});

	it('a longer line is whole, with what to do at its end, and scrolls with the rest instead of covering the review', async () => {
		const long = 'Wer ausser dir die Fragen dieses Workflows beantworten kann, hat sich geändert. Prüf ihn und bestätige noch einmal.';
		// Four lines of 16: one more than may stay.
		await show(long, 64);
		expect(line().textContent).toBe(long);
		expect(cut()).toBe(false);
		expect(target.querySelector('button')).toBeNull();
		expect(sticks()).toBe(false);
		expect(wrap().className).not.toContain('[@media(min-height:30rem)]:border-b');
	});

	it('another reason is measured again: a short one after a long one stays in sight', async () => {
		const long = 'Ein langer Grund. '.repeat(30);
		const short = 'Ein kurzer Grund.';
		sizes.set(long, 200);
		sizes.set(short, 16);
		const props = $state({ text: long, testid: 'line' });
		const { default: DialogStatusLine } = await import('./DialogStatusLine.svelte');
		component = mount(DialogStatusLine, { target, props });
		await settle();
		expect(sticks()).toBe(false);
		props.text = short;
		await settle();
		expect(line().textContent).toBe(short);
		expect(sticks()).toBe(true);
	});

	it('tells its frame each time it comes to stay in sight or stops, and only then, once laid out so', async () => {
		const long = 'Ein langer Grund. '.repeat(30);
		const other = 'Ein anderer langer Grund. '.repeat(30);
		const short = 'Ein kurzer Grund.';
		sizes.set(long, 200);
		sizes.set(other, 200);
		sizes.set(short, 16);
		const props = $state({ text: short, testid: 'line' });
		const { default: DialogStatusLine } = await import('./DialogStatusLine.svelte');
		component = mount(DialogStatusLine, { target, props });
		await settle();
		expect(laidOut).not.toHaveBeenCalled();
		// What the frame finds when it is told: the line as it stays or scrolls now.
		const seen: boolean[] = [];
		laidOut.mockImplementation(() => { seen.push(sticks()); });
		props.text = long;
		await settle();
		expect(sticks()).toBe(false);
		expect(laidOut).toHaveBeenCalledTimes(1);
		expect(laidOut).toHaveBeenLastCalledWith(target);
		props.text = other;
		await settle();
		expect(laidOut).toHaveBeenCalledTimes(1);
		props.text = short;
		await settle();
		expect(sticks()).toBe(true);
		expect(laidOut).toHaveBeenCalledTimes(2);
		expect(laidOut.mock.calls.every((c) => c.length === 1 && c[0] === target)).toBe(true);
		expect(seen).toEqual([false, true]);
	});

	it('a line whose line height cannot be read counts as short and stays in sight', async () => {
		lineHeight = 'normal';
		await show('Ein langer Grund. '.repeat(30), 200);
		expect(sticks()).toBe(true);
		expect(cut()).toBe(false);
		unmount(component!);
		lineHeight = '0px';
		await show('Ein anderer langer Grund. '.repeat(30), 200);
		expect(sticks()).toBe(true);
		unmount(component!);
		// A factor without a unit is not a height in pixels.
		lineHeight = '1.333';
		await show('Ein dritter langer Grund. '.repeat(30), 200);
		expect(sticks()).toBe(true);
	});
});

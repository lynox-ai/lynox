import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { keepEndInView } from './keep-end-in-view.js';

// The review card opens below the chat once a run ends and takes its height from the message
// list: the end of the answer must not slide under it.

type Callback = () => void;
let observed: Element[];
let callbacks: Callback[];
let disconnected: number;
const RealRO = globalThis.ResizeObserver;

beforeEach(() => {
	observed = [];
	callbacks = [];
	disconnected = 0;
	globalThis.ResizeObserver = class {
		constructor(cb: Callback) { callbacks.push(cb); }
		observe(el: Element): void { observed.push(el); }
		unobserve(): void {}
		disconnect(): void { disconnected++; }
	} as unknown as typeof ResizeObserver;
});
afterEach(() => { globalThis.ResizeObserver = RealRO; });

// Plain objects stand in for the elements: only scrollTop and scrollHeight are read.
function list(): HTMLElement {
	return { scrollTop: 300, scrollHeight: 900 } as unknown as HTMLElement;
}
function panel(): HTMLElement {
	return {} as HTMLElement;
}

describe('keepEndInView', () => {
	it('scrolls the list to its end when the panel appears or changes height, while the reader follows', () => {
		const l = list();
		const p = panel();
		keepEndInView(l, p, () => true);
		expect(observed).toEqual([p]);
		callbacks[0]!();
		expect(l.scrollTop).toBe(900);
	});

	it('leaves a reader who scrolled up where they are', () => {
		const l = list();
		keepEndInView(l, panel(), () => false);
		callbacks[0]!();
		expect(l.scrollTop).toBe(300);
	});

	it('asks whether the reader follows at each change, not once', () => {
		const l = list();
		let following = false;
		keepEndInView(l, panel(), () => following);
		callbacks[0]!();
		expect(l.scrollTop).toBe(300);
		following = true;
		callbacks[0]!();
		expect(l.scrollTop).toBe(900);
	});

	it('stops watching when disconnected', () => {
		const stop = keepEndInView(list(), panel(), () => true);
		stop();
		expect(disconnected).toBe(1);
	});

	it('does nothing where ResizeObserver does not exist', () => {
		vi.stubGlobal('ResizeObserver', undefined);
		const l = list();
		const stop = keepEndInView(l, panel(), () => true);
		stop();
		expect(l.scrollTop).toBe(300);
		vi.unstubAllGlobals();
	});
});

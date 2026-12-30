import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

// `svelte` resolves to its server entry under node, where `mount` throws; mount with the client entry.
const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
};
const { mount, unmount, flushSync } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;
const { default: ThinkingLine } = await import('./ThinkingLine.svelte');

let app: Record<string, unknown> | undefined;
let host: HTMLElement;
const show = (props: { text: string; live: boolean; startedAt?: number }): void => {
	if (app) void unmount(app);
	app = mount(ThinkingLine, { target: host, props });
	flushSync();
};
const line = (sel: string): string | undefined => host.querySelector(sel)?.textContent ?? undefined;
const LONG = `begin ${'middle '.repeat(40)}end`;

beforeEach(() => { vi.useFakeTimers(); host = document.createElement('div'); document.body.append(host); });
afterEach(() => { if (app) void unmount(app); app = undefined; host.remove(); vi.useRealTimers(); });

describe('the line of the model\'s thinking', () => {
	it('while it runs ends in the newest words and counts the seconds on without a new word', () => {
		show({ text: LONG, live: true, startedAt: Date.now() - 83_000 });
		expect(line('[data-thinking-text]')).toMatch(/^….*end$/);
		expect(line('[data-thinking-time]')).toBe('1:23');
		vi.advanceTimersByTime(2000);
		flushSync();
		expect(line('[data-thinking-time]')).toBe('1:25');
	});

	it('once finished shows its start, without a time and without a timer', () => {
		show({ text: LONG, live: false, startedAt: Date.now() });
		expect(line('[data-thinking-text]')).toMatch(/^begin .*…$/);
		expect(line('[data-thinking-time]')).toBeUndefined();
		expect(vi.getTimerCount()).toBe(0);
	});

	it('has the whole text to open', () => {
		show({ text: LONG, live: true, startedAt: Date.now() });
		expect(line('pre')).toBe(LONG);
	});
});

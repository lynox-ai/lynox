import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

// A standing toast sat at the bottom: below `sm` on the whole chat input, from `sm` up on its right
// end (stop, microphone, send). It now sits at the top under the header at every width, newest
// first by DOM order. jsdom has no media queries, so the placement is read from the classes; which
// layer stands above which is measured in a browser (tests/smoke/toast-layer.spec.ts).

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
};
let svelte: SvelteClient;
let target: HTMLElement;
let component: Record<string, unknown> | undefined;

beforeEach(async () => {
	vi.resetModules();
	svelte = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;
	target = document.createElement('div');
	document.body.appendChild(target);
});

afterEach(() => {
	if (component) svelte.unmount(component);
	component = undefined;
	target.remove();
});

async function render(messages: string[]): Promise<HTMLElement> {
	const { addToast } = await import('../stores/toast.svelte.js');
	const { default: ToastContainer } = await import('./ToastContainer.svelte');
	component = svelte.mount(ToastContainer, { target, props: {} });
	for (const m of messages) addToast(m, 'error', null);
	svelte.flushSync();
	return target.querySelector('[data-testid="toast-container"]') as HTMLElement;
}

const classes = (el: Element): string[] => el.className.split(/\s+/);

describe('where a toast stands', () => {
	// 3.5rem is the app header's h-12 (3rem, AppShell) plus a 0.5rem gap, below the safe area.
	it('at every width at the top, at safe area + 3.5rem, and never at the bottom', async () => {
		const c = classes(await render(['a']));
		expect(c).toContain('top-[calc(env(safe-area-inset-top,0px)+3.5rem)]');
		expect(c.filter((k) => /(^|:)(bottom-|top-auto$)/.test(k)), 'no bottom anchor at any width').toEqual([]);
		expect(c).toContain('left-4');
		expect(c).toContain('right-4');
	});

	it('from sm up: on the right, at most max-w-sm wide', async () => {
		const c = classes(await render(['a']));
		expect(c).toContain('sm:left-auto');
		expect(c).toContain('sm:max-w-sm');
	});

	it('the newest stands first in the DOM, so tab order and screen order are the same', async () => {
		const el = await render(['oldest', 'middle', 'newest']);
		const c = classes(el);
		expect(c.filter((k) => k.includes('flex-col-reverse')), 'no reversed column at any width').toEqual([]);
		expect([...el.children].map((n) => n.querySelector('span')?.textContent?.trim())).toEqual(['newest', 'middle', 'oldest']);
		// The order holds after one is dismissed from the middle.
		const { dismissToast, getToasts } = await import('../stores/toast.svelte.js');
		dismissToast(getToasts()[1]!.id);
		svelte.flushSync();
		expect([...el.children].map((n) => n.querySelector('span')?.textContent?.trim())).toEqual(['newest', 'oldest']);
	});

	it('keeps the live region and the alert role', async () => {
		const el = await render(['a']);
		expect(el.getAttribute('aria-live')).toBe('polite');
		expect(el.querySelector('[role="alert"]')?.textContent).toContain('a');
	});
});

describe('one container on every route', () => {
	// The app shell draws its own container inside its root (a stacking context of its own); the
	// root layout's container stands down meanwhile. Whether the palette and the header's menus
	// really stand above a toast is measured in a browser (tests/smoke/toast-layer.spec.ts).
	const containers = (): number => document.querySelectorAll('[data-testid="toast-container"]').length;

	it('the root container alone draws; with the shell container mounted only that one; back to the root when the shell goes, with the same toasts', async () => {
		await render(['standing']);
		expect(containers(), 'outside the shell: the root container').toBe(1);
		const { default: ToastContainer } = await import('./ToastContainer.svelte');
		const shellTarget = document.createElement('div');
		document.body.appendChild(shellTarget);
		const shell = svelte.mount(ToastContainer, { target: shellTarget, props: { inShell: true } });
		svelte.flushSync();
		try {
			expect(containers(), 'inside the shell: one container').toBe(1);
			expect(shellTarget.querySelector('[data-testid="toast-container"]')?.textContent, 'the shell draws it, with the toast').toContain('standing');
			const { addToast } = await import('../stores/toast.svelte.js');
			addToast('while in the shell', 'error', null);
			svelte.flushSync();
			expect(containers()).toBe(1);
		} finally {
			svelte.unmount(shell);
			shellTarget.remove();
		}
		svelte.flushSync();
		expect(containers(), 'the shell gone: the root container again').toBe(1);
		const texts = [...target.querySelectorAll('[data-testid="toast-container"] span.flex-1')].map((n) => n.textContent);
		expect(texts, 'nothing lost on the way, newest first').toEqual(['while in the shell', 'standing']);
	});
});

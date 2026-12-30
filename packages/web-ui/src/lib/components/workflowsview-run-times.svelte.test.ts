import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const pageHolder = vi.hoisted(() => ({ set: (_url: URL): void => {} }));
vi.mock('$app/stores', async () => {
	const { writable } = await import('svelte/store');
	const page = writable({ url: new URL('http://localhost/app/activity?tab=workflows') });
	pageHolder.set = (url) => { page.set({ url }); };
	return { page };
});
const nav = vi.hoisted(() => ({ goto: vi.fn() }));
vi.mock('$app/navigation', () => nav);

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

import { setLocale, t } from '../i18n.svelte.js';

// The engine stores a run's start and end in UTC without a zone mark. The run view shows them in
// the reader's own time, not the stored UTC read as if it were local.

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
const savedTz = process.env['TZ'];

const RUN = {
	id: 'r-time', manifest_name: 'Weekly report', status: 'completed', total_duration_ms: 90_000, total_cost_usd: 0.0035, step_count: 1,
	error: null, started_at: '2026-12-29 13:04:00',
};

beforeAll(() => { process.env['TZ'] = 'Europe/Zurich'; });
afterAll(() => { if (savedTz === undefined) delete process.env['TZ']; else process.env['TZ'] = savedTz; });

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	Element.prototype.scrollIntoView = vi.fn();
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const m = /\/workflows\/([^/?]+)(\/steps)?$/.exec(String(url));
		if (!m) return new Response(JSON.stringify({ runs: [RUN] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
		const body = m[2] ? { steps: [] } : { ...RUN, manifest_json: '{}', total_tokens_in: 10, total_tokens_out: 10, parent_run_id: null, completed_at: '2026-12-29 13:05:30' };
		return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
});

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

async function render(locale: 'de' | 'en'): Promise<void> {
	setLocale(locale);
	const { default: WorkflowsView } = await import('./WorkflowsView.svelte');
	pageHolder.set(new URL('http://localhost/app/activity?tab=workflows&run=r-time'));
	component = mount(WorkflowsView, { target });
	await settle();
}

const line = (key: 'workflow.started' | 'workflow.completed'): string | undefined =>
	[...target.querySelectorAll('span')].map((s) => s.textContent ?? '').find((s) => s.startsWith(`${t(key)}: `));

describe('a workflow run\'s start and end', () => {
	it.each([
		['de', '29.12.2026, 14:04', '29.12.2026, 14:05'],
		['en', '12/29/2026, 02:04', '12/29/2026, 02:05'],
	] as const)('%s: show a zone-less stored UTC time in the reader\'s time', async (locale, started, completed) => {
		await render(locale);
		expect(line('workflow.started')).toContain(started);
		expect(line('workflow.completed')).toContain(completed);
		// Not the stored UTC hour read as local time.
		expect(line('workflow.started')).not.toMatch(/\b(13|01):04\b/);
	});

	it('keeps a gap between start and end and lets them wrap, so on a narrow screen they do not read as one time', async () => {
		await render('en');
		const row = target.querySelector<HTMLElement>('[data-run-times]');
		expect(row?.className).toContain('flex-wrap');
		expect(row?.className).toContain('gap-x-3');
		expect(row?.children.length).toBe(2);
	});
});

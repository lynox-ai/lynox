import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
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

// A link from a plan whose run failed (`?run=<id>`) opens that run in the run list with its error,
// also a run older than the list holds.

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let listed: Record<string, unknown>[];
let known: Record<string, unknown>[];
/** While set, the run list answers only once it resolves; the run's own detail answers at once. */
let holdList: Promise<void> | null;

const run = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
	id, manifest_name: `wf ${id}`, status: 'completed', total_duration_ms: 1000, total_cost_usd: 0.01, step_count: 1,
	error: null, started_at: '2026-10-30T08:00:00.000Z', ...over,
});

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	Element.prototype.scrollIntoView = vi.fn();
	listed = [run('r-1'), run('r-2', { status: 'failed', error: 'Step fetch failed: 502' })];
	known = [...listed, run('r-old', { status: 'failed', error: 'Step write failed: quota' })];
	holdList = null;
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		const m = /\/workflows\/([^/?]+)(\/steps)?$/.exec(u);
		if (!m) {
			if (holdList) await holdList;
			return new Response(JSON.stringify({ runs: listed }), { status: 200, headers: { 'Content-Type': 'application/json' } });
		}
		const r = known.find((x) => x['id'] === decodeURIComponent(m[1]!));
		if (!r) return new Response('{}', { status: 404 });
		const body = m[2] ? { steps: [] } : { ...r, manifest_json: '{}', total_tokens_in: 1, total_tokens_out: 1, parent_run_id: null, completed_at: null };
		return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
	nav.goto.mockClear();
});

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

async function render(search: string): Promise<void> {
	const { default: WorkflowsView } = await import('./WorkflowsView.svelte');
	pageHolder.set(new URL(`http://localhost/app/activity?tab=workflows${search}`));
	component = mount(WorkflowsView, { target });
	await settle();
}

const rowOf = (id: string): HTMLElement | null => target.querySelector<HTMLElement>(`[data-run-id="${id}"]`);

describe('a link to one workflow run', () => {
	it('opens that run with its error', async () => {
		await render('&run=r-2');
		expect(rowOf('r-2')!.textContent).toContain('Step fetch failed: 502');
		expect(rowOf('r-1')!.textContent).not.toContain('Step');
		expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
		// The link leaves the address once it opened its run: back on this tab, the run is not opened again.
		expect(nav.goto).toHaveBeenLastCalledWith('/app/activity?tab=workflows', expect.objectContaining({ replaceState: true }));
	});

	it('asks for the linked run by its id as one path segment', async () => {
		known.push(run('a/b?c', { status: 'failed', error: 'Step x failed' }));
		await render('&run=a%2Fb%3Fc');
		const urls = (fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => String(c[0]));
		expect(urls).toContain('/api/workflows/a%2Fb%3Fc');
		expect(urls).toContain('/api/workflows/a%2Fb%3Fc/steps');
		expect(rowOf('a/b?c')!.textContent).toContain('Step x failed');
	});

	it('puts a run older than the list on top and opens it', async () => {
		await render('&run=r-old');
		const rows = [...target.querySelectorAll<HTMLElement>('[data-run-id]')].map((r) => r.dataset['runId']);
		expect(rows).toEqual(['r-old', 'r-1', 'r-2']);
		expect(rowOf('r-old')!.textContent).toContain('Step write failed: quota');
	});

	it('waits for the list before it opens the run, so a slow list does not drop it', async () => {
		let release!: () => void;
		holdList = new Promise<void>((r) => { release = r; });
		await render('&run=r-old');
		expect(target.querySelectorAll('[data-run-id]').length, 'positive control: the list has not come yet').toBe(0);
		release();
		await settle();
		const rows = [...target.querySelectorAll<HTMLElement>('[data-run-id]')].map((r) => r.dataset['runId']);
		expect(rows).toEqual(['r-old', 'r-1', 'r-2']);
		expect(rowOf('r-old')!.textContent).toContain('Step write failed: quota');
	});

	it('opens nothing without a link, and nothing for a run that is not there', async () => {
		await render('');
		expect(target.textContent, 'positive control: the list is shown').toContain('wf r-2');
		expect(target.textContent).not.toContain('Step fetch failed');
		if (component) unmount(component);
		component = undefined;
		await render('&run=r-gone');
		expect(target.querySelectorAll('[data-run-id]').length).toBe(2);
		expect(target.textContent).not.toContain('Step fetch failed');
	});
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const pageHolder = vi.hoisted(() => ({ set: (_url: URL): void => {} }));
vi.mock('$app/stores', async () => {
	const { writable } = await import('svelte/store');
	const page = writable({ url: new URL('http://localhost/app/activity?tab=history') });
	pageHolder.set = (url) => { page.set({ url }); };
	return { page };
});
const nav = vi.hoisted(() => ({ goto: vi.fn() }));
vi.mock('$app/navigation', () => nav);

// The real renderer does not parse in this project's transform; the answer is shown as text.
vi.mock('./MarkdownRenderer.svelte', () => ({
	default: (anchor: Comment, props: { content: string }) => {
		const el = document.createElement('div');
		el.className = 'answer';
		el.textContent = props.content;
		anchor.before(el);
	},
}));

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

// A link from a plan whose agent's or watch's run failed (`?run=<id>`) opens the model run it made in
// the run history, in its chat's group, with its answer; also a run older than the list holds, read
// by its id through the run's own route.

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let listed: Record<string, unknown>[];
let known: Record<string, unknown>[];
let pages: Map<number, Record<string, unknown>[]> | undefined;
let held: Promise<void> | undefined;

const run = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
	id, session_id: 'th-plan', task_text: `task ${id}`, response_text: `answer of ${id}`, status: 'completed', cost_usd: 0.01,
	duration_ms: 1000, model_id: 'm', tokens_in: 1, tokens_out: 1, tokens_cache_read: 0, tokens_cache_write: 0,
	user_wait_ms: 0, created_at: '2026-12-30 08:00:00', ...over,
});

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	Element.prototype.scrollIntoView = vi.fn();
	listed = [run('r-1'), run('r-2', { status: 'failed', response_text: 'The provider refused the key.' })];
	known = [...listed, run('r-old', { session_id: 'th-old', status: 'failed', response_text: 'Rate limit reached.' })];
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		if (u.includes('/history/runs?')) {
			const offset = Number(new URL(u, 'http://localhost').searchParams.get('offset') ?? '0');
			return json({ runs: pages ? (pages.get(offset) ?? []) : listed });
		}
		if (u.includes('/history/stats')) return json({ total_runs: 2, total_cost_usd: 0.02, total_tokens_in: 2, total_tokens_out: 2, avg_duration_ms: 1000 });
		if (u.includes('/threads?')) return json({ threads: [] });
		const m = /\/history\/runs\/([^/?]+)(\/tool-calls)?$/.exec(u);
		if (!m) return json({});
		if (held && !m[2]) await held;
		const r = known.find((x) => x['id'] === decodeURIComponent(m[1]!));
		if (!r) return json({ error: 'Run not found' }, 404);
		return json(m[2] ? { toolCalls: [] } : r);
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
	pages = undefined;
	held = undefined;
	nav.goto.mockClear();
});

async function settle(): Promise<void> {
	for (let i = 0; i < 12; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

async function render(search: string): Promise<void> {
	const { default: HistoryView } = await import('./HistoryView.svelte');
	pageHolder.set(new URL(`http://localhost/app/activity?tab=history${search}`));
	component = mount(HistoryView, { target });
	await settle();
}

const entryOf = (id: string): HTMLElement | null => document.getElementById(`run-${id}`);
const urls = (): string[] => (fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => String(c[0]));

describe('a link to one run in the run history', () => {
	it('opens that run in its group with its answer, and takes the link out of the address', async () => {
		await render('&run=r-2');
		expect(entryOf('r-2')!.textContent).toContain('The provider refused the key.');
		expect(entryOf('r-1')!.textContent).not.toContain('answer of r-1');
		expect(urls()).toContain('/api/history/runs/r-2/tool-calls');
		expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
		expect(nav.goto).toHaveBeenLastCalledWith('/app/activity?tab=history', expect.objectContaining({ replaceState: true }));
	});

	it('reads a run the list does not hold by its id as one path segment, puts it on top and opens it', async () => {
		known.push(run('a/b?c', { session_id: 'th-odd', status: 'failed', response_text: 'Odd id.' }));
		await render('&run=a%2Fb%3Fc');
		expect(urls()).toContain('/api/history/runs/a%2Fb%3Fc');
		expect(urls()).toContain('/api/history/runs/a%2Fb%3Fc/tool-calls');
		expect(entryOf('a/b?c')!.textContent).toContain('Odd id.');
		if (component) unmount(component);
		component = undefined;
		await render('&run=r-old');
		const entries = [...target.querySelectorAll<HTMLElement>('[id^="run-"]')].map((e) => e.id);
		expect(entries[0]).toBe('run-r-old');
		// On top: its chat's group comes before the groups of the runs the list holds.
		const groups = [...target.querySelectorAll<HTMLElement>('[id^="group-"]')].map((e) => e.id);
		expect(groups).toEqual(['group-th-old', 'group-th-plan']);
		expect(entryOf('r-old')!.textContent).toContain('Rate limit reached.');
	});

	it('opens nothing without a link, and nothing for a run its route does not give', async () => {
		await render('');
		expect(document.getElementById('group-th-plan'), 'positive control: the list is shown').not.toBeNull();
		expect(target.textContent).not.toContain('The provider refused the key.');
		if (component) unmount(component);
		component = undefined;
		await render('&run=r-gone');
		expect(urls()).toContain('/api/history/runs/r-gone');
		expect(entryOf('r-gone')).toBeNull();
		expect(target.textContent).not.toContain('The provider refused the key.');
	});

	it('keeps paging after a run read on its own: the next page starts after the pages, and the run is not listed twice', async () => {
		const first = Array.from({ length: 50 }, (_, i) => run(`p-${i}`));
		const second = [run('r-old', { session_id: 'th-old', status: 'failed', response_text: 'Rate limit reached.' }), run('p-50')];
		// A page asked one run too far on starts one run late and misses p-50.
		pages = new Map([[0, first], [50, second], [51, [run('p-51')]]]);
		await render('&run=r-old');
		expect(entryOf('r-old')!.textContent).toContain('Rate limit reached.');
		const more = [...target.querySelectorAll('button')].find((b) => /Mehr laden|Load more/.test(b.textContent ?? ''));
		expect(more, 'positive control: a full page offers more').toBeDefined();
		more!.click();
		await settle();
		document.querySelector<HTMLButtonElement>('#group-th-plan button')!.click();
		await settle();
		expect(urls().filter((u) => u.includes('/history/runs?')).map((u) => new URL(u, 'http://localhost').searchParams.get('offset'))).toEqual(['0', '50']);
		const ids = [...target.querySelectorAll<HTMLElement>('[id^="run-"]')].map((e) => e.id);
		expect(ids.filter((id) => id === 'run-r-old')).toHaveLength(1);
		expect(ids).toContain('run-p-50');
		expect(ids).not.toContain('run-p-51');
	});

	it('lists a linked run once when the next page brings it while it is still being read on its own', async () => {
		const first = Array.from({ length: 50 }, (_, i) => run(`p-${i}`));
		pages = new Map([[0, first], [50, [run('r-old', { session_id: 'th-old', status: 'failed', response_text: 'Rate limit reached.' })]]]);
		let release = (): void => {};
		held = new Promise((r) => { release = r; });
		await render('&run=r-old');
		expect(urls(), 'positive control: the run is being read on its own').toContain('/api/history/runs/r-old');
		const more = [...target.querySelectorAll('button')].find((b) => /Mehr laden|Load more/.test(b.textContent ?? ''));
		more!.click();
		await settle();
		expect(document.getElementById('group-th-old'), 'the page listed it first').not.toBeNull();
		release();
		await settle();
		const ids = [...target.querySelectorAll<HTMLElement>('[id^="run-"]')].map((e) => e.id);
		expect(ids.filter((id) => id === 'run-r-old')).toHaveLength(1);
		expect(entryOf('r-old')!.textContent).toContain('Rate limit reached.');
	});
});

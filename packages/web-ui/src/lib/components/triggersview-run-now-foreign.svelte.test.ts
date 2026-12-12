import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setLocale, getLocale } from '../i18n.svelte.js';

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

// A person with access starts by hand only a plan of their own: the server refuses any other. The
// list flags such a plan (`owner_switches_on`), and the row offers no "Run now" on it (U-594). Their
// own plan keeps it, and the owner, for whom the list flags none, keeps it on every plan.

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let rows: Record<string, unknown>[] = [];
let viewer: 'owner' | 'mandate' = 'mandate';
const before = getLocale();

const PLAN = { title: 'Wochenreport', status: 'open', effect: 'notify', source: 'cron', schedule_cron: '0 9 * * 1', enabled: 1, confirmed_at: '2026-01-01T00:00:00.000Z' };

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		if (u.endsWith('/triggers')) return json(200, { triggers: rows, viewer });
		if (u.endsWith('/triggers/paused-count')) return json(200, { viewer, count: 0 });
		if (u.endsWith('/secrets/status')) return json(200, { managed: 'managed' });
		return json(200, {});
	}));
	target = document.createElement('div');
	document.body.appendChild(target);
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
	setLocale(before);
	viewer = 'mandate';
});

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

async function render(as: 'owner' | 'mandate', plans: Record<string, unknown>[]): Promise<void> {
	setLocale('de');
	viewer = as;
	rows = plans.map((p) => ({ ...PLAN, ...p }));
	const { default: TriggersView } = await import('./TriggersView.svelte');
	component = mount(TriggersView, { target });
	await settle();
}

/** The rows that render, by title, in list order. */
const shown = (): string[] => [...target.querySelectorAll('[data-trigger-title]')].map((e) => e.textContent?.trim() ?? '');
/** The titles of the rows that offer "Run now", in list order. */
const runNowOn = (): string[] => [...target.querySelectorAll('[data-trigger-title]')]
	.filter((e) => e.closest('.group')?.querySelector('[data-trigger-run-now]') != null)
	.map((e) => e.textContent?.trim() ?? '');

describe('"Run now" on a plan someone else set up', () => {
	it('a person with access sees none on such a plan, and sees it on a plan of their own', async () => {
		await render('mandate', [{ id: 'p-foreign', title: 'Fremd', owner_switches_on: true }, { id: 'p-own', title: 'Eigen' }]);
		expect(shown(), 'positive control: both rows render').toEqual(['Fremd', 'Eigen']);
		expect(runNowOn()).toEqual(['Eigen']);
	});

	it('the owner sees it on every plan', async () => {
		await render('owner', [{ id: 'p-a', title: 'Eigen' }, { id: 'p-b', title: 'Fremd', created_by: 'mandate:ida@example.invalid' }]);
		expect(shown(), 'positive control: both rows render').toEqual(['Eigen', 'Fremd']);
		expect(runNowOn()).toEqual(['Eigen', 'Fremd']);
	});
});

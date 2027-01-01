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

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let rows: Record<string, unknown>[] = [];
const before = getLocale();

const PLAN = { id: 't-1', title: 'Preise', status: 'open', effect: 'run_workflow', source: 'cron', schedule_cron: '0 9 * * *', confirmed_at: '2026-01-01T00:00:00.000Z', last_run_at: '2026-12-08T09:00:00.000Z', last_run_status: 'failed', last_run_link: 'run-7' };

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		if (u.endsWith('/triggers')) return json(200, { triggers: rows, viewer: 'owner' });
		if (u.endsWith('/triggers/paused-count')) return json(200, { viewer: 'owner', count: 0 });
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
});

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

async function render(locale: 'de' | 'en', over: Record<string, unknown> = {}): Promise<HTMLElement | null> {
	setLocale(locale);
	rows = [{ ...PLAN, ...over }];
	const { default: TriggersView } = await import('./TriggersView.svelte');
	component = mount(TriggersView, { target });
	await settle();
	expect(target.querySelector('[data-run-status]'), 'positive control: the card shows its last run').not.toBeNull();
	return target.querySelector<HTMLElement>('[data-failed-run-link]');
}

// A workflow plan whose run failed says that the run shows the error, and links to that run.
describe('a workflow plan whose last run failed', () => {
	for (const [locale, sentence, label] of [['de', 'Den Fehler zeigt der Lauf.', 'Lauf öffnen'], ['en', 'The run shows the error.', 'Open run']] as const) {
		it(`says the run shows the error and links to that run, ${locale}`, async () => {
			const line = await render(locale);
			expect(line!.textContent).toBe(`${sentence} ${label}`);
			const a = line!.querySelector('a')!;
			expect(a.textContent).toBe(label);
			expect(a.getAttribute('href')).toBe('/app/activity?tab=workflows&run=run-7');
		});
	}

	it('keeps the link next to a line about the plan\'s watch', async () => {
		const line = await render('de', { blocked_reason: { kind: 'watch_allow_list', host: 'shop.example' } });
		expect(target.querySelector('[data-blocked-reason]'), 'positive control: the watch line is shown').not.toBeNull();
		expect(line!.querySelector('a')!.getAttribute('href')).toBe('/app/activity?tab=workflows&run=run-7');
	});

	it('has no line where the engine named no run or the run did not fail', async () => {
		for (const over of [{ last_run_link: undefined }, { last_run_status: 'success' }, { blocked_reason: { kind: 'not_run', cause: { kind: 'hook' }, managed: false, selfHosted: true }, last_run_status: 'not_run' }]) {
			const line = await render('de', over);
			expect(line, JSON.stringify(over)).toBeNull();
			if (component) unmount(component);
			component = undefined;
		}
	});
});

// An agent's or a watch's plan whose run failed links to the model run it made, in the run history.
describe('an agent\'s or a watch\'s plan whose last run failed', () => {
	for (const [name, over] of [['agent', { effect: 'run_agent' }], ['watch', { effect: 'run_agent', source: 'watch', schedule_cron: undefined, watch_config: JSON.stringify({ url: 'https://shop.example/news', interval_minutes: 60 }) }]] as const) {
		for (const [locale, sentence, label] of [['de', 'Den Fehler zeigt der Lauf.', 'Lauf öffnen'], ['en', 'The run shows the error.', 'Open run']] as const) {
			it(`says the run shows the error and links to that run in the run history, ${name}, ${locale}`, async () => {
				const line = await render(locale, { ...over, last_run_link: 'run-a9' });
				expect(line!.textContent).toBe(`${sentence} ${label}`);
				expect(line!.querySelector('a')!.getAttribute('href')).toBe('/app/activity?tab=history&run=run-a9');
			});
		}
	}

	it('has no line where the engine named no run or the run did not fail', async () => {
		for (const over of [{ effect: 'run_agent', last_run_link: undefined }, { effect: 'run_agent', last_run_status: 'success' }]) {
			const line = await render('de', over);
			expect(line, JSON.stringify(over)).toBeNull();
			if (component) unmount(component);
			component = undefined;
		}
	});
});

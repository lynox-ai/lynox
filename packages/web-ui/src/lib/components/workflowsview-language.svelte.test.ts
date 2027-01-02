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
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

import { setLocale, getLocale } from '../i18n.svelte.js';

// A workflow run's steps, amount and tokens read in the page's language, in the same forms as the
// run history and the footer.

const NB = '\u00a0';
const ONE = { id: 'r-one', manifest_name: 'Report', status: 'completed', total_duration_ms: 1000, total_cost_usd: 0.0035, step_count: 1, error: null, started_at: '2027-01-01 10:00:00' };
const MANY = { ...ONE, id: 'r-many', manifest_name: 'Sync', status: 'failed', total_duration_ms: 61_000, total_cost_usd: 1.5, step_count: 12 };
const STEP = { step_id: 'read', status: 'completed', duration_ms: 7_625, cost_usd: 0.01, tokens_in: 12_345, tokens_out: 6_789, result: null, error: null };
// A step its condition skipped.
const SKIPPED = { ...STEP, step_id: 'notify', status: 'skipped', duration_ms: 0, cost_usd: 0, tokens_in: 0, tokens_out: 0 };

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
const locale = getLocale();

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	Element.prototype.scrollIntoView = vi.fn();
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const m = /\/workflows\/([^/?]+)(\/steps)?$/.exec(String(url));
		const body = !m ? { runs: [ONE, MANY] }
			: m[2] ? { steps: [STEP, SKIPPED] }
			: { ...MANY, manifest_json: '{}', total_tokens_in: 57_701, total_tokens_out: 1_234, parent_run_id: null, completed_at: null };
		return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
	setLocale(locale);
});

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) { await new Promise((r) => setTimeout(r, 0)); await tick(); flushSync(); }
}
async function render(lang: 'de' | 'en'): Promise<void> {
	setLocale(lang);
	const { default: WorkflowsView } = await import('./WorkflowsView.svelte');
	pageHolder.set(new URL('http://localhost/app/activity?tab=workflows&run=r-many'));
	component = mount(WorkflowsView, { target });
	await settle();
}
const runRow = (id: string): HTMLElement => target.querySelector<HTMLElement>(`[data-run-id="${id}"]`)!;
const text = (sel: string, root: ParentNode = target): string | undefined => root.querySelector(sel)?.textContent?.trim();
async function openStep(id: string): Promise<HTMLElement> {
	const button = [...target.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.querySelector('.truncate')?.textContent?.trim() === id)!;
	button.click();
	await settle();
	return button.parentElement!;
}
const labelsOf = (sel: string): string[] => [...target.querySelectorAll(sel)].map((e) => e.previousElementSibling?.textContent?.trim() ?? '');

describe('a workflow run in German', () => {
	it('counts one step in the singular and many in the plural, with amounts in the footer\'s form', async () => {
		await render('de');
		expect(text('[data-run-steps]', runRow('r-one'))).toBe('1 Schritt');
		expect(text('[data-run-steps]', runRow('r-many'))).toBe('12 Schritte');
		expect(text('[data-run-cost]', runRow('r-one'))).toBe(`0,0035${NB}$`);
		expect(text('[data-run-cost]', runRow('r-many'))).toBe(`1,50${NB}$`);
	});

	it('says each run\'s status and duration in German', async () => {
		await render('de');
		expect(text('[data-run-status]', runRow('r-one'))).toBe('Abgeschlossen');
		expect(text('[data-run-status]', runRow('r-many'))).toBe('Fehlgeschlagen');
		expect(text('[data-run-duration]', runRow('r-one'))).toBe('1,0 s');
		expect(text('[data-run-duration]', runRow('r-many'))).toBe('1,0 min');
	});

	it('names and counts the tokens in German', async () => {
		await render('de');
		expect(text('[data-run-cost-total]')).toBe(`1,50${NB}$`);
		expect(text('[data-run-tokens-in]')).toBe('57.701');
		expect(text('[data-run-tokens-out]')).toBe('1.234');
		expect(labelsOf('[data-run-tokens-in], [data-run-tokens-out]')).toEqual(['Input-Tokens', 'Output-Tokens']);
	});

	it('says a step\'s status, a skipped one included, and its share of the run in German', async () => {
		await render('de');
		const read = await openStep('read');
		expect(text('[data-step-status]', read)).toBe('Abgeschlossen');
		expect(text('[data-step-duration]', read)).toBe(`7,6 s (13${NB}%)`);
		expect(text('[data-step-status]', await openStep('notify'))).toBe('Übersprungen');
	});
});

describe('a workflow run in English', () => {
	it('counts one step in the singular and many in the plural, with amounts in the footer\'s form', async () => {
		await render('en');
		expect(text('[data-run-steps]', runRow('r-one'))).toBe('1 step');
		expect(text('[data-run-steps]', runRow('r-many'))).toBe('12 steps');
		expect(text('[data-run-cost]', runRow('r-one'))).toBe('$0.0035');
		expect(text('[data-run-cost]', runRow('r-many'))).toBe('$1.50');
	});

	it('says each run\'s status and duration in English', async () => {
		await render('en');
		expect(text('[data-run-status]', runRow('r-one'))).toBe('Completed');
		expect(text('[data-run-status]', runRow('r-many'))).toBe('Failed');
		expect(text('[data-run-duration]', runRow('r-one'))).toBe('1.0 s');
		expect(text('[data-run-duration]', runRow('r-many'))).toBe('1.0 min');
	});

	it('names and counts the tokens in English', async () => {
		await render('en');
		expect(text('[data-run-tokens-in]')).toBe('57,701');
		expect(text('[data-run-tokens-out]')).toBe('1,234');
		expect(labelsOf('[data-run-tokens-in], [data-run-tokens-out]')).toEqual(['Input tokens', 'Output tokens']);
	});

	it('says a step\'s status, a skipped one included, and its share of the run in English', async () => {
		await render('en');
		const read = await openStep('read');
		expect(text('[data-step-status]', read)).toBe('Completed');
		expect(text('[data-step-duration]', read)).toBe('7.6 s (13%)');
		expect(text('[data-step-status]', await openStep('notify'))).toBe('Skipped');
	});
});

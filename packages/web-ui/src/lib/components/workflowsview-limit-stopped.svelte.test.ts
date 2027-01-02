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

import { setLocale, t } from '../i18n.svelte.js';

// A run a spending limit stopped after some of its steps shows as its own state, amber and in
// words, and its steps under the heading "result up to step n", not as a failed run with the
// limit's English sentence.

let target: HTMLElement;
let component: Record<string, unknown> | undefined;

const RUN_LIMIT = 'Stopped at the limit per run: the next step would have gone over it. The steps before it keep their results.';
const STOPPED = {
	id: 'r-lim', manifest_name: 'Weekly report', status: 'limit_stopped', total_duration_ms: 1000, total_cost_usd: 0.0035, step_count: 2,
	error: RUN_LIMIT, started_at: '2026-10-30T08:00:00.000Z',
};
const row = (id: number, step_id: string, status: string, error: string | null = null) => ({
	id, pipeline_run_id: 'r-lim', step_id, status, result: status === 'completed' ? 'Im Winter ist es kalt.' : '', error, duration_ms: 900, tokens_in: 10, tokens_out: 10, cost_usd: 0.0035,
});
let steps: ReturnType<typeof row>[];
let manifestJson: string;

beforeEach(() => {
	steps = [row(1, 'eins', 'completed'), row(2, 'zwei', 'failed', RUN_LIMIT)];
	manifestJson = '{}';
	target = document.createElement('div');
	document.body.appendChild(target);
	Element.prototype.scrollIntoView = vi.fn();
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		const m = /\/workflows\/([^/?]+)(\/steps)?$/.exec(u);
		if (!m) return new Response(JSON.stringify({ runs: [STOPPED] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
		const body = m[2] ? { steps } : { ...STOPPED, manifest_json: manifestJson, total_tokens_in: 10, total_tokens_out: 10, parent_run_id: null, completed_at: null };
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
	pageHolder.set(new URL('http://localhost/app/activity?tab=workflows&run=r-lim'));
	component = mount(WorkflowsView, { target });
	await settle();
}
const heading = (): string | undefined => target.querySelector('[data-step-results-heading]')?.textContent?.trim();

describe('a workflow run a spending limit stopped', () => {
	it.each([
		['de', 'am Limit angehalten', 'Ergebnis bis Schritt 1'],
		['en', 'stopped at the limit', 'Result up to step 1'],
	] as const)('%s: says its state in words and heads its steps with the result up to the last one done', async (locale, word, head) => {
		await render(locale);
		const badge = target.querySelector<HTMLElement>('[data-run-status="limit_stopped"]');
		expect(badge?.textContent?.trim()).toBe(word);
		expect(badge?.className).toContain('text-warning');
		expect(heading()).toBe(head);
		// Not the red error box with the engine's English sentence, and no "fix in chat" for a failure.
		expect(target.textContent).not.toContain('Stopped at the limit per run');
		expect(target.textContent).not.toContain(t('workflows.fix_in_chat'));
	});

	it.each([
		['de', 'Nicht gestartet: Dieser Schritt hätte die Grenze pro Lauf überschritten. Die Schritte davor behalten ihr Ergebnis.'],
		['en', 'Not started: this step would have gone over the limit per run. The steps before it keep their results.'],
	] as const)('%s: the stopped step says why in the reader\'s language, not in the engine\'s English', async (locale, sentence) => {
		await render(locale);
		const button = [...target.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('zwei'));
		button!.click();
		await settle();
		expect(target.querySelector('[data-step-limit-error]')?.textContent?.trim()).toBe(sentence);
		expect(target.textContent).not.toContain(RUN_LIMIT);
	});

	it.each([
		['de', 'am Limit angehalten', 'Fehler'],
		['en', 'stopped at the limit', 'Error'],
	] as const)('%s: the stopped step reads as the run does, the warning mark and the word, with no error label', async (locale, word, label) => {
		await render(locale);
		expect(t('workflow.error')).toBe(label);
		const button = (id: string): HTMLButtonElement => [...target.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.querySelector('.truncate')?.textContent?.trim() === id)!;
		expect(button('zwei').querySelector('[data-step-icon]')?.getAttribute('data-step-icon')).toBe('limit_stopped');
		expect(button('zwei').querySelector('[data-step-icon]')?.textContent?.trim()).toBe('\u26A0');
		expect(button('zwei').querySelector('[data-step-icon]')?.className).toContain('text-warning');
		button('zwei').click();
		await settle();
		const badge = target.querySelector<HTMLElement>('[data-step-status]');
		expect(badge?.textContent?.trim()).toBe(word);
		expect(badge?.className).toContain('text-warning');
		expect(target.querySelector('[data-step-error-label]')).toBeNull();
		expect(target.querySelector('[data-step-limit-error]')).not.toBeNull();
		expect(target.querySelector('.bg-danger\\/60')).toBeNull();
		expect(target.querySelector('.text-danger')).toBeNull();
	});

	it('an ordinary failed step keeps its failed mark, status and error label', async () => {
		steps = [row(1, 'eins', 'completed'), row(2, 'zwei', 'failed', 'The shop answered 500.')];
		await render('en');
		const button = [...target.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.querySelector('.truncate')?.textContent?.trim() === 'zwei')!;
		expect(button.querySelector('[data-step-icon]')?.getAttribute('data-step-icon')).toBe('failed');
		expect(button.querySelector('[data-step-icon]')?.textContent?.trim()).toBe('\u2717');
		button.click();
		await settle();
		expect(target.querySelector('[data-step-status]')?.textContent?.trim()).toBe('Failed');
		expect(target.querySelector('[data-step-error-label]')?.textContent?.trim()).toBe('Error');
		expect(target.querySelector('[data-step-limit-error]')).toBeNull();
		expect(target.querySelector('.bg-danger\\/60')).not.toBeNull();
	});

	it('counts each top-level step once, as the engine does: a for_each step\'s rows and a nested run\'s are one step or none', async () => {
		manifestJson = JSON.stringify({ agents: [{ id: 'eins', task: 't' }, { id: 'zwei', task: 't' }, { id: 'drei', task: 't' }] });
		steps = [row(1, 'eins', 'completed'), row(2, 'eins', 'completed'), row(3, 'eins', 'completed'), row(4, 'inner', 'completed'), row(5, 'zwei', 'failed', RUN_LIMIT)];
		await render('en');
		expect(heading()).toBe('Result up to step 1');
	});

	it('heads nothing as "up to step 0" when no step ran', async () => {
		steps = [row(1, 'eins', 'failed', RUN_LIMIT)];
		await render('en');
		expect(heading()).toBe(t('workflow.step_results'));
		expect(heading()).not.toContain('0');
	});
});

describe('the step sentences say the engine\'s fixed sentences, one each', () => {
	it('names every sentence a limit stop records', async () => {
		const { LIMIT_STOP_ERRORS } = await import('../../../../../src/types/orchestration.js');
		const { readFileSync } = await import('node:fs');
		const src = readFileSync(join(dirname(new URL(import.meta.url).pathname), 'WorkflowsView.svelte'), 'utf8');
		for (const sentence of Object.values(LIMIT_STOP_ERRORS)) expect(src).toContain(`'${sentence}'`);
	});
});

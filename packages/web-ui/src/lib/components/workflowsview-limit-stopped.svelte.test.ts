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

const STOPPED = {
	id: 'r-lim', manifest_name: 'Weekly report', status: 'limit_stopped', total_duration_ms: 1000, total_cost_usd: 0.0035, step_count: 2,
	error: 'Stopped at the limit per run: the next step would have gone over it. The steps before it keep their results.', started_at: '2026-10-30T08:00:00.000Z',
};
const STEPS = [
	{ id: 1, pipeline_run_id: 'r-lim', step_id: 'eins', status: 'completed', result: 'Im Winter ist es kalt.', error: null, duration_ms: 900, tokens_in: 10, tokens_out: 10, cost_usd: 0.0035 },
	{ id: 2, pipeline_run_id: 'r-lim', step_id: 'zwei', status: 'failed', result: '', error: STOPPED.error, duration_ms: 0, tokens_in: 0, tokens_out: 0, cost_usd: 0 },
];

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	Element.prototype.scrollIntoView = vi.fn();
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		const m = /\/workflows\/([^/?]+)(\/steps)?$/.exec(u);
		if (!m) return new Response(JSON.stringify({ runs: [STOPPED] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
		const body = m[2] ? { steps: STEPS } : { ...STOPPED, manifest_json: '{}', total_tokens_in: 10, total_tokens_out: 10, parent_run_id: null, completed_at: null };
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

describe('a workflow run a spending limit stopped', () => {
	it.each([
		['de', 'am Limit angehalten', 'Ergebnis bis Schritt 1'],
		['en', 'stopped at the limit', 'Result up to step 1'],
	] as const)('%s: says its state in words and heads its steps with the result up to the last one done', async (locale, word, heading) => {
		setLocale(locale);
		const { default: WorkflowsView } = await import('./WorkflowsView.svelte');
		pageHolder.set(new URL('http://localhost/app/activity?tab=workflows&run=r-lim'));
		component = mount(WorkflowsView, { target });
		await settle();
		const badge = target.querySelector<HTMLElement>('[data-run-status="limit_stopped"]');
		expect(badge?.textContent?.trim()).toBe(word);
		expect(badge?.className).toContain('text-warning');
		expect(target.querySelector('[data-step-results-heading]')?.textContent?.trim()).toBe(heading);
		// Not the red error box with the engine's English sentence, and no "fix in chat" for a failure.
		expect(target.textContent).not.toContain('Stopped at the limit per run');
		expect(target.textContent).not.toContain(t('workflows.fix_in_chat'));
	});
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setLocale, getLocale } from '../i18n.svelte.js';

// The run history lists no workflow step, so a sub-agent of a step that ran for no chat stood among
// the ungrouped runs, and its parent button pointed at the step, which is not on the page. The
// server names the workflow run such a sub-agent ran in; the history lists it under that run's
// name, and the parent button leads to an entry that is there, or is not shown.

vi.mock('./MarkdownRenderer.svelte', () => ({ default: () => {} }));

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;
const HistoryView = (await import('./HistoryView.svelte')).default;

const GOLD = { id: 'wfr-gold', name: 'Goldpreis-Bericht' };
const WEEK = { id: 'wfr-week', name: 'Wochenbericht-Ablauf' };

function run(id: string, task: string, extra: Record<string, unknown>): Record<string, unknown> {
	return {
		id, session_id: '', task_text: task, response_text: '', status: 'completed', cost_usd: 0.01,
		duration_ms: 1000, model_id: 'm', tokens_in: 1, tokens_out: 1, tokens_cache_read: 0, tokens_cache_write: 0,
		user_wait_ms: 0, created_at: '2026-12-23 10:00:00', run_type: 'single', ...extra,
	};
}

const RUNS = [
	// A sub-agent of a step of a run with no chat, and a sub-agent it spawned.
	run('sub-step', 'Preise lesen', { spawn_parent_id: 'step-hidden', spawn_depth: 1, workflow_run: GOLD }),
	run('sub-sub', 'Einen Preis prüfen', { spawn_parent_id: 'sub-step', spawn_depth: 2, workflow_run: GOLD }),
	// A sub-agent of a step of a run from a chat: it stays in the chat.
	run('sub-chat', 'Woche summieren', { session_id: 'th-1', spawn_parent_id: 'step-other', spawn_depth: 1, workflow_run: WEEK }),
	run('chat-run', 'Frage im Chat', { session_id: 'th-1' }),
	// A sub-agent in the chat that a sub-agent of the workflow run spawned: its parent is in another group.
	run('sub-in-chat', 'Nachfrage im Chat', { session_id: 'th-1', spawn_parent_id: 'sub-step', spawn_depth: 2, workflow_run: GOLD }),
	// A sub-agent whose run the server does not name (not readable, or no row).
	run('sub-lost', 'Verlorener Auftrag', { spawn_parent_id: 'step-gone', spawn_depth: 1 }),
];

let target: HTMLDivElement;
let component: Record<string, unknown> | undefined;
let runs: Array<Record<string, unknown>> = RUNS;
const locale = getLocale();

beforeEach(() => {
	setLocale('de');
	runs = RUNS;
	target = document.createElement('div');
	document.body.appendChild(target);
	Element.prototype.scrollIntoView = vi.fn();
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		const body = u.includes('/tool-calls') ? { toolCalls: [] }
			: u.includes('/history/runs?') ? { runs }
			: u.includes('/history/stats') ? { total_runs: 5, total_cost_usd: 0.05, avg_duration_ms: 1000 }
			: u.includes('/threads?') ? { threads: [{ id: 'th-1', title: 'Wochenchat', is_archived: 0, updated_at: '2026-12-23 10:00:00' }] }
			: {};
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

async function settle(n = 10): Promise<void> {
	for (let i = 0; i < n; i++) { await new Promise((r) => setTimeout(r, 0)); await tick(); flushSync(); }
}
async function render(): Promise<void> {
	component = mount(HistoryView, { target });
	await settle();
}
const group = (key: string): HTMLElement | null => target.querySelector(`[id="group-${key}"]`);
const runEl = (id: string): HTMLElement | null => target.querySelector(`[id="run-${id}"]`);
async function open(key: string): Promise<void> {
	(group(key)!.querySelector('button') as HTMLButtonElement).click();
	await settle(3);
}
async function expandRun(id: string): Promise<void> {
	(runEl(id)!.querySelector('button') as HTMLButtonElement).click();
	await settle();
}
const buttonOf = (id: string, text: string): HTMLButtonElement | undefined =>
	[...runEl(id)!.querySelectorAll('button')].find((b) => b.textContent?.includes(text));

describe('a sub-agent of a workflow step in the run history', () => {
	it('is listed with its workflow run, under that run\'s name, not among the ungrouped runs', async () => {
		await render();
		const head = group(`workflow:${GOLD.id}`);
		expect(head?.textContent).toContain('Goldpreis-Bericht');
		expect(head?.textContent).toContain('Workflow-Lauf');
		expect(head?.textContent).toContain('2 Läufe');
		await open(`workflow:${GOLD.id}`);
		expect([runEl('sub-step') !== null, runEl('sub-sub') !== null]).toEqual([true, true]);
		await open('_orphan');
		expect(group('_orphan')?.textContent).toContain('Verlorener Auftrag');
		expect(group('_orphan')?.textContent).not.toContain('Preise lesen');
	});

	it('its parent button leads to its workflow run\'s group, as the step is not listed', async () => {
		await render();
		await open(`workflow:${GOLD.id}`);
		await expandRun('sub-step');
		expect(buttonOf('sub-step', 'Zum übergeordneten Lauf')).toBeUndefined();
		buttonOf('sub-step', 'Zum Workflow-Lauf')!.click();
		await settle(3);
		expect(group(`workflow:${GOLD.id}`)?.classList.contains('outline-accent')).toBe(true);
	});

	it('a sub-agent it spawned leads to it', async () => {
		await render();
		await open(`workflow:${GOLD.id}`);
		await expandRun('sub-sub');
		expect(buttonOf('sub-sub', 'Zum Workflow-Lauf')).toBeUndefined();
		buttonOf('sub-sub', 'Zum übergeordneten Lauf')!.click();
		await settle(3);
		expect(runEl('sub-step')?.classList.contains('outline-accent')).toBe(true);
	});

	it('a parent run in a closed group is opened, then shown', async () => {
		await render();
		await open('th-1');
		expect(runEl('sub-step')).toBeNull();
		await expandRun('sub-in-chat');
		buttonOf('sub-in-chat', 'Zum übergeordneten Lauf')!.click();
		await settle(3);
		expect(runEl('sub-step')?.classList.contains('outline-accent')).toBe(true);
	});

	it('in a chat it stays there, names its workflow run, and shows no parent button that would lead nowhere', async () => {
		await render();
		await open('th-1');
		expect(runEl('sub-chat')?.textContent).toContain('Workflow: Wochenbericht-Ablauf');
		expect(runEl('chat-run')?.textContent).not.toContain('Workflow:');
		await expandRun('sub-chat');
		expect(buttonOf('sub-chat', 'Zum')).toBeUndefined();
	});

	it('one whose run is not named shows no parent button either', async () => {
		await render();
		await open('_orphan');
		await expandRun('sub-lost');
		expect(buttonOf('sub-lost', 'Zum')).toBeUndefined();
	});

	it('in English', async () => {
		setLocale('en');
		await render();
		expect(group(`workflow:${GOLD.id}`)?.textContent).toContain('Workflow run');
		await open(`workflow:${GOLD.id}`);
		await expandRun('sub-step');
		expect(buttonOf('sub-step', 'Go to workflow run')).toBeDefined();
	});
});

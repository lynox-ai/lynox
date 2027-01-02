import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setLocale, getLocale } from '../i18n.svelte.js';

// The run history reads in the page's language: words, run statuses, counts, amounts and seconds.
// Amounts take the footer's form (DE `0,06 $`), counts the language's digit groups (DE `57.701`).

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

const NB = '\u00a0';

function run(id: string, extra: Record<string, unknown>): Record<string, unknown> {
	return {
		id, session_id: '', task_text: `Auftrag ${id}`, response_text: '', status: 'completed', cost_usd: 0.01,
		duration_ms: 1000, model_id: 'm', tokens_in: 1, tokens_out: 1, tokens_cache_read: 0, tokens_cache_write: 0,
		user_wait_ms: 0, created_at: '2027-01-01 10:00:00', run_type: 'single', ...extra,
	};
}

const RUNS = [
	// Alone in its chat: the group says one run.
	run('r-one', { session_id: 'th-1', status: 'failed', cost_usd: 0.02, duration_ms: 2400, tokens_in: 57_000, tokens_out: 701 }),
	// Three without a chat.
	run('r-a', { cost_usd: 0.0042, tokens_in: 1, tokens_out: 1, tokens_cache_read: 2 }),
	run('r-b', { status: 'running' }),
	run('r-c', { status: 'aborted', duration_ms: 3500, user_wait_ms: 1000 }),
];

const STATS = {
	total_runs: 7, user_turn_runs: 1, total_cost_usd: 0.05, avg_duration_ms: 2400,
	cost_by_model: [
		{ model_id: 'claude-opus-5-5', cost_usd: 0.03, run_count: 1, tokens_in: 1, tokens_out: 1, tokens_cache_read: 0, tokens_cache_write: 0 },
		{ model_id: 'm2', cost_usd: 0.01, run_count: 2, tokens_in: 1, tokens_out: 1, tokens_cache_read: 0, tokens_cache_write: 0 },
	],
};
const DAYS = [{ day: '2027-01-02', cost_usd: 0.02, run_count: 3 }, { day: '2027-01-01', cost_usd: 0.06, run_count: 1 }];
const TOOL_CALLS = [
	{ tool_name: 'read', input_json: 'x'.repeat(1234), duration_ms: 5 },
	{ tool_name: 'write', input_json: '{}', duration_ms: 5 },
];

let target: HTMLDivElement;
let component: Record<string, unknown> | undefined;
let stats: Record<string, unknown> = STATS;
const locale = getLocale();

beforeEach(() => {
	stats = STATS;
	target = document.createElement('div');
	document.body.appendChild(target);
	Element.prototype.scrollIntoView = vi.fn();
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		const body = u.includes('/tool-calls') ? { toolCalls: TOOL_CALLS }
			: u.includes('/history/runs?') ? { runs: RUNS }
			: u.includes('/history/stats') ? stats
			: u.includes('/history/cost/daily') ? DAYS
			: u.includes('/threads?') ? { threads: [{ id: 'th-1', title: 'Ein Chat', is_archived: 0, updated_at: '2027-01-01 10:00:00' }] }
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
async function render(lang: 'de' | 'en'): Promise<void> {
	setLocale(lang);
	component = mount(HistoryView, { target });
	await settle();
}
const el = (sel: string, root: ParentNode = target): HTMLElement => {
	const found = root.querySelector<HTMLElement>(sel);
	if (!found) throw new Error(`not found: ${sel}`);
	return found;
};
const texts = (sel: string, root: ParentNode = target): string[] =>
	[...root.querySelectorAll<HTMLElement>(sel)].map((e) => e.textContent?.trim() ?? '');
const group = (key: string): HTMLElement => el(`[id="group-${key}"]`);
const runEl = (id: string): HTMLElement => el(`[id="run-${id}"]`);
async function open(key: string): Promise<void> {
	(group(key).querySelector('button') as HTMLButtonElement).click();
	await settle(3);
}
async function openAll(): Promise<void> {
	await open('th-1');
	await open('_orphan');
}
const button = (text: string): HTMLButtonElement =>
	[...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)!;

describe('the run history in German', () => {
	it('says the header figures in German, one run in the singular', async () => {
		await render('de');
		const figures = texts('[data-history-figures] > span:not([aria-hidden])');
		expect(figures[0]).toBe('1 Lauf');
		expect(figures[1]).toBe(`0,05${NB}$ gesamt`);
		expect(figures[2]).toBe('Ø 2,4 s');
		expect(el('[data-history-figures] > span').getAttribute('title')).toBe('7 beendete Läufe, mit Sprach- und Unterläufen. Laufende zählen erst am Ende mit.');
	});

	it('counts many runs in the plural, grouped the German way', async () => {
		stats = { ...STATS, user_turn_runs: 1234, total_runs: 1 };
		await render('de');
		expect(texts('[data-history-figures] > span:not([aria-hidden])')[0]).toBe('1.234 Läufe');
		expect(el('[data-history-figures] > span').getAttribute('title')).toBe('1 beendeter Lauf, mit Sprach- und Unterläufen. Laufende zählen erst am Ende mit.');
	});

	it('names the groups and counts their runs', async () => {
		await render('de');
		expect(el('[data-group-count]', group('th-1')).textContent).toBe('1 Lauf');
		expect(el('[data-group-count]', group('_orphan')).textContent).toBe('3 Läufe');
		expect(el('.font-medium', group('_orphan')).textContent).toBe('Einzelne Läufe');
		expect(el('[data-group-cost]', group('th-1')).textContent).toBe(`0,02${NB}$`);
	});

	it('says each run status in German', async () => {
		await render('de');
		await openAll();
		expect(el('[data-run-status]', runEl('r-one')).textContent).toBe('Fehlgeschlagen');
		expect(el('[data-run-status]', runEl('r-a')).textContent).toBe('Abgeschlossen');
		expect(el('[data-run-status]', runEl('r-b')).textContent).toBe('Läuft');
		expect(el('[data-run-status]', runEl('r-c')).textContent).toBe('Abgebrochen');
	});

	it('says a run\'s amount, seconds, tokens and cache share in German', async () => {
		await render('de');
		await openAll();
		expect(el('[data-run-cost]', runEl('r-one')).textContent).toBe(`0,02${NB}$`);
		expect(el('[data-run-cost]', runEl('r-a')).textContent).toBe(`0,0042${NB}$`);
		expect(el('[data-run-seconds]', runEl('r-one')).textContent).toBe('2,4 s');
		expect(el('[data-run-tokens]', runEl('r-one')).textContent).toBe('57.701 Tokens');
		expect(el('[data-run-tokens]', runEl('r-a')).textContent).toBe('4 Tokens');
		expect(el('[data-run-cache]', runEl('r-a')).textContent).toBe(`67${NB}% aus dem Cache`);
		expect(el('[data-run-seconds]', runEl('r-c')).textContent).toBe('2,5 s KI');
		expect(el('[data-run-seconds]', runEl('r-c')).getAttribute('title')).toBe('KI: 2,5 s / gesamt: 3,5 s');
	});

	it('names the filters, the search and the export in German, and marks the date fields German', async () => {
		await render('de');
		expect(texts('#history-filter-status option')).toEqual(['Alle Status', 'Abgeschlossen', 'Fehlgeschlagen', 'Läuft', 'Abgebrochen']);
		expect(el('input[type="text"]').getAttribute('placeholder')).toBe('Läufe durchsuchen …');
		expect(el('[data-export-csv]').textContent?.trim()).toBe('CSV exportieren');
		expect(el('#history-filter-from').getAttribute('lang')).toBe('de');
		expect(el('#history-filter-to').getAttribute('lang')).toBe('de');
	});

	it('heads a run\'s tool calls and their longer input in German', async () => {
		await render('de');
		await open('th-1');
		(runEl('r-one').querySelector('button') as HTMLButtonElement).click();
		await settle();
		expect(el('[data-tool-calls-head]').textContent?.trim()).toBe('Werkzeugaufrufe (2)');
		expect(button('Mehr anzeigen (1.234 Zeichen)')).toBeDefined();
	});

	it('counts the runs by model and by day, and their shares, in German', async () => {
		await render('de');
		button('Modelle').click();
		await settle(3);
		expect(texts('[data-model-runs]')).toEqual(['1 Lauf', '2 Läufe']);
		expect(texts('[data-model-share]')).toEqual([`75,0${NB}%`, `25,0${NB}%`]);
		button('Kosten (30 Tage)').click();
		await settle();
		expect(texts('[data-day-runs]')).toEqual(['1 Lauf', '3 Läufe']);
		expect(texts('[data-day-date]')).toEqual(['1.1.2027', '2.1.2027']);
		expect(el('[data-chart-from]').textContent).toBe('1.1.2027');
		expect(el('[data-chart-to]').textContent).toBe('2.1.2027');
	});
});

describe('the run history in English', () => {
	it('says the header figures in English, one run in the singular', async () => {
		await render('en');
		const figures = texts('[data-history-figures] > span:not([aria-hidden])');
		expect(figures[0]).toBe('1 run');
		expect(figures[1]).toBe('$0.05 total');
		expect(figures[2]).toBe('avg 2.4 s');
		expect(el('[data-history-figures] > span').getAttribute('title')).toBe('7 finished runs, incl. voice and sub-runs. Running ones count once they end.');
	});

	it('counts many runs in the plural', async () => {
		stats = { ...STATS, user_turn_runs: 1234, total_runs: 1 };
		await render('en');
		expect(texts('[data-history-figures] > span:not([aria-hidden])')[0]).toBe('1,234 runs');
		expect(el('[data-history-figures] > span').getAttribute('title')).toBe('1 finished run, incl. voice and sub-runs. Running ones count once they end.');
	});

	it('names the groups, the statuses and a run\'s figures in English', async () => {
		await render('en');
		await openAll();
		expect(el('[data-group-count]', group('th-1')).textContent).toBe('1 run');
		expect(el('[data-group-count]', group('_orphan')).textContent).toBe('3 runs');
		expect(el('.font-medium', group('_orphan')).textContent).toBe('Ungrouped runs');
		expect(texts('[data-run-status]')).toEqual(['Failed', 'Completed', 'Running', 'Aborted']);
		expect(el('[data-run-cost]', runEl('r-a')).textContent).toBe('$0.0042');
		expect(el('[data-run-seconds]', runEl('r-one')).textContent).toBe('2.4 s');
		expect(el('[data-run-tokens]', runEl('r-one')).textContent).toBe('57,701 tokens');
		expect(el('[data-run-cache]', runEl('r-a')).textContent).toBe('67% from cache');
		expect(el('[data-run-seconds]', runEl('r-c')).textContent).toBe('2.5 s AI');
		expect(el('[data-run-seconds]', runEl('r-c')).getAttribute('title')).toBe('AI: 2.5 s / Total: 3.5 s');
	});

	it('names the filters, the search, the export, the tool calls and the breakdowns in English', async () => {
		await render('en');
		expect(texts('#history-filter-status option')).toEqual(['All statuses', 'Completed', 'Failed', 'Running', 'Aborted']);
		expect(el('input[type="text"]').getAttribute('placeholder')).toBe('Search runs…');
		expect(el('[data-export-csv]').textContent?.trim()).toBe('Export CSV');
		expect(el('#history-filter-from').getAttribute('lang')).toBe('en');
		button('Models').click();
		await settle(3);
		expect(texts('[data-model-runs]')).toEqual(['1 run', '2 runs']);
		expect(texts('[data-model-share]')).toEqual(['75.0%', '25.0%']);
		button('Cost (30 days)').click();
		await settle();
		expect(texts('[data-day-runs]')).toEqual(['1 run', '3 runs']);
		expect(texts('[data-day-date]')).toEqual(['1/1/2027', '1/2/2027']);
		expect(el('[data-chart-to]').textContent).toBe('1/2/2027');
		await open('th-1');
		(runEl('r-one').querySelector('button') as HTMLButtonElement).click();
		await settle();
		expect(el('[data-tool-calls-head]').textContent?.trim()).toBe('Tool calls (2)');
		expect(button('Show more (1,234 characters)')).toBeDefined();
	});
});

describe('the run history header on a narrow screen', () => {
	it('wraps its figures and buttons instead of running past the edge', async () => {
		await render('de');
		for (const sel of ['[data-history-head]', '[data-history-figures]']) expect(el(sel).className).toContain('flex-wrap');
		expect(el('[data-export-csv]').parentElement!.className).toContain('flex-wrap');
	});
});

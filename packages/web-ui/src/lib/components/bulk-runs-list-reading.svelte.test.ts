import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readable } from 'svelte/store';
import { setLocale, getLocale } from '../i18n.svelte.js';
import type { BulkRun } from './bulk-runs.js';

// While a run reads its list nothing is counted yet: the runs list names its size „–“, as the
// run's own page does, and not „0 Ziele“, which reads as a run that is done with nothing.

vi.mock('$app/stores', () => ({ page: readable({ url: new URL('http://localhost/app/activity?tab=bulk') }) }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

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

function makeRun(o: Partial<BulkRun>): BulkRun {
	return {
		id: 'r1', createdAt: '2026-11-18T00:00:00Z', targetSystem: 'http:demo.myshopify.com', phase: 'planned', total: 0,
		changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 0 }, applied: 0, failed: 0, conflicts: 0, sentUnknown: 0, undone: 0,
		kind: 'apply', atomic: false, sourceRunId: null, writeMethod: null, probeConfirmed: false, writeForm: 'measured', haltReason: null, haltKey: null,
		costUsd: 0, costCapUsd: null, judge: null, maxTargets: null, failedOnce: null, failureLimit: 0, resumeOpen: 0, resumeTries: 0, resumeSends: 0, deselected: 0,
		list: null,
		...o,
	} as BulkRun;
}

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let runs: BulkRun[];
let locale: ReturnType<typeof getLocale>;

beforeEach(() => {
	locale = getLocale();
	setLocale('de');
	target = document.createElement('div');
	document.body.appendChild(target);
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
		if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
		if (u.endsWith('/bulk/runs')) return reply({ runs });
		if (u.endsWith('/merges')) return reply({ merges: [] });
		return reply({});
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	setLocale(locale);
	vi.unstubAllGlobals();
});

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

/** Each run's title and count in the list, in order. */
async function rows(): Promise<{ title: string; count: string }[]> {
	const { default: BulkRunsView } = await import('./BulkRunsView.svelte');
	component = mount(BulkRunsView, { target });
	await settle();
	return [...target.querySelectorAll('tbody tr')].filter((tr) => tr.querySelector('[data-testid="bulk-run-count"]')).map((tr) => ({
		title: tr.querySelector('td button')!.textContent!.trim(),
		count: tr.querySelector('[data-testid="bulk-run-count"]')!.textContent!.trim(),
	}));
}

describe('the runs list while a run reads its list', () => {
	it('names „–“ for the run that reads its list and the numbers for every other', async () => {
		runs = [
			makeRun({ id: 'reading', list: { state: 'pending' } }),
			makeRun({ id: 'read', list: { state: 'done' }, total: 12 }),
			makeRun({ id: 'plain', total: 3, phase: 'previewed' }),
			// Halted while reading, after it found targets: the engine is not reading now, and the list counts what it found.
			makeRun({ id: 'halted', list: { state: 'pending' }, total: 40, haltKey: 'unavailable', haltReason: 'engine English' }),
			// An older engine sends no list at all.
			makeRun({ id: 'old', total: 1, list: undefined }),
		];
		expect(await rows()).toEqual([
			{ title: '– Ziele', count: '–' },
			{ title: '12 Ziele', count: '0/12' },
			{ title: '3 Ziele', count: '0/3' },
			{ title: '40 Ziele', count: '0/40' },
			{ title: '1 Ziel', count: '0/1' },
		]);
	});
});

describe('the runs list for a run whose list is not read yet', () => {
	it('names the list not read yet, with no count, while it waits for its start and when the read halted before a target', async () => {
		runs = [
			makeRun({ id: 'waits', list: { state: 'pending' }, haltKey: 'awaitingStart', haltReason: 'awaitingStart' }),
			makeRun({ id: 'halted', list: { state: 'pending' }, haltKey: 'unavailable', haltReason: 'engine English' }),
			// Halted on a cause it has to be planned again for: its list is not read, without „yet“.
			makeRun({ id: 'replan', list: { state: 'pending' }, haltKey: 'listTooLarge', haltReason: 'engine English' }),
			// Ended before its list was read: it never reads it, so it only counts.
			makeRun({ id: 'ended', phase: 'aborted', list: { state: 'pending' }, haltKey: 'mandateEnded', haltReason: 'mandateEnded' }),
		];
		expect(await rows()).toEqual([
			{ title: 'Liste noch nicht gelesen', count: '' },
			{ title: 'Liste noch nicht gelesen', count: '' },
			{ title: 'Liste nicht gelesen', count: '' },
			{ title: '0 Ziele', count: '0/0' },
		]);
	});

	it('says it in English too', async () => {
		setLocale('en');
		runs = [
			makeRun({ id: 'waits', list: { state: 'pending' }, haltKey: 'awaitingStart', haltReason: 'awaitingStart' }),
			makeRun({ id: 'replan', list: { state: 'pending' }, haltKey: 'listNotAList', haltReason: 'engine English' }),
		];
		expect(await rows()).toEqual([{ title: 'List not read yet', count: '' }, { title: 'List not read', count: '' }]);
	});
});

// The row names its host once (U-338): below sm in the date line, from sm in the target column. The
// title is the size alone, an undo says so in front, and a run that spent nothing shows „–“.
describe('the runs list names a run\'s host once', () => {
	async function mountList(): Promise<HTMLTableRowElement[]> {
		const { default: BulkRunsView } = await import('./BulkRunsView.svelte');
		component = mount(BulkRunsView, { target });
		await settle();
		return [...target.querySelectorAll<HTMLTableRowElement>('tbody tr')].filter((tr) => tr.querySelector('[data-testid="bulk-run-count"]'));
	}

	it('keeps the host out of the title and puts it once in each width\'s place, in DE and EN', async () => {
		runs = [
			makeRun({ id: 'two', total: 2 }),
			makeRun({ id: 'one', total: 1 }),
			makeRun({ id: 'undo2', total: 2, kind: 'undo', sourceRunId: 'two' }),
			makeRun({ id: 'undo1', total: 1, kind: 'undo', sourceRunId: 'one' }),
		];
		const titleOf = (tr: HTMLTableRowElement): string => tr.querySelector('td button')!.textContent!.trim();
		const placesOnce = (list: HTMLTableRowElement[]): void => { for (const tr of list) {
			// Each place carries the host once, and the two places never show at the same width.
			expect(tr.textContent!.split('demo.myshopify.com').length - 1).toBe(2);
			const narrow = tr.querySelector('[data-testid="bulk-run-host-narrow"]')!;
			const wide = tr.querySelector('[data-testid="bulk-run-host"]')!;
			expect(narrow.textContent).toBe(' · demo.myshopify.com');
			expect(narrow.classList.contains('sm:hidden')).toBe(true);
			expect(wide.textContent).toBe('demo.myshopify.com');
			expect(wide.classList.contains('hidden') && wide.classList.contains('sm:table-cell')).toBe(true);
		} };
		const de = await mountList();
		expect(de.map(titleOf)).toEqual(['2 Ziele', '1 Ziel', 'Rücknahme · 2 Ziele', 'Rücknahme · 1 Ziel']);
		placesOnce(de);
		unmount(component!);
		component = undefined;
		setLocale('en');
		const en = await mountList();
		expect(en.map(titleOf)).toEqual(['2 targets', '1 target', 'Undo · 2 targets', 'Undo · 1 target']);
		placesOnce(en);
	});

	it('shows „–“ in the cost column for a run that spent nothing or sent no cost, and the amount for one that did', async () => {
		// An older engine may send no cost at all.
		runs = [makeRun({ id: 'none', costUsd: 0 }), makeRun({ id: 'unknown', costUsd: null as unknown as number }), makeRun({ id: 'spent', costUsd: 0.25 })];
		const costs = (await mountList()).map((tr) => tr.querySelector('[data-testid="bulk-run-cost"]')!.textContent);
		expect(costs).toEqual(['–', '–', '0.25\u00a0USD']);
	});
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, setLocale, getLocale } from '../i18n.svelte.js';
import { resetSettingsViewer } from '../stores/settings-viewer.svelte.js';
import { BULK_KEY_PARTS_MAX, type BulkMerge, type BulkRunDetailData, type BulkTarget } from './bulk-runs.js';

// Keys, field names, list filter values and merge names are names: what the owner approves must
// show the very sequence the engine compares (U-610). A key and a field name stand in storage order,
// left to right, even with letters written right to left; a filter value and a merge name mark every
// hidden character, also the ones running text keeps in place, and stand isolated from the words
// around them, so two names written right to left cannot swap sides.

const FSI = '\u2068';
const PDI = '\u2069';
const ZWNJ = '\u200C';
const HEB = '\u05D0\u05D1'; // two Hebrew letters
const HEB2 = '\u05D2\u05D3';
// `svelte` resolves to its server entry under node, where `mount` throws. The component is compiled
// for the client, so it is mounted with the client entry, loaded by path.
const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

function makeRun(o: Partial<BulkRunDetailData> = {}): BulkRunDetailData {
	return {
		id: 'r1', createdAt: '2026-10-28T00:00:00Z', targetSystem: 'http:demo.myshopify.com', phase: 'previewed', total: 1,
		changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 0 }, applied: 0, failed: 0, conflicts: 0, sentUnknown: 0, undone: 0,
		kind: 'apply', atomic: false, sourceRunId: null, writeMethod: null, probeConfirmed: true, writeForm: 'measured', haltReason: null, haltKey: null,
		costUsd: 0, costCapUsd: null, judge: null, maxTargets: null, failedOnce: null, failureLimit: 0, resumeOpen: 0, resumeTries: 0, resumeSends: 0, deselected: 0,
		checksum: 'c1', writeFormNote: null, writeFormConfirmation: null, judgeModel: null, resumesAt: null, probe: null, undoable: 0,
		listFirstPage: null, listStartChecksum: null, listNote: null, listFilters: null, judgeRule: null, judgeRuleHash: null, judgeServedBy: null, judgeOwnKey: false,
		...o,
	};
}
const TARGETS: BulkTarget[] = [
	{ seq: 1, key: 'gid://shopify/Product/1', change: 'update', diff: { kind: 'fields', fields: [{ field: 'title', before: 'Alt', after: 'Neu' }] } as BulkTarget['diff'], error: null, deselected: false },
];
const MERGE: BulkMerge = {
	id: 'm1', createdAt: '2026-10-28T00:00:00Z', dupName: `${HEB}${ZWNJ}${HEB2}`, canonicalName: `${HEB2}-2`,
	applied: true, inEffect: true, superseded: false, dataStoreRows: 1, threadRows: 0,
};

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let run: BulkRunDetailData;
let viewer: 'owner' | 'mandate' | 'none' | null;
let shownTargets: BulkTarget[];

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	resetSettingsViewer();
	run = makeRun();
	viewer = 'owner';
	shownTargets = TARGETS;
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
		if (u.endsWith('/config')) return viewer === null ? new Response('', { status: 502 }) : reply({ managed: true, viewer });
		if (u.endsWith('/bulk/runs')) return reply({ runs: [run] });
		if (u.endsWith('/merges')) return reply({ merges: [MERGE] });
		// `changed=1`: as the engine serves it, the changed targets, the written ones first.
		const page = /\/targets\?offset=(\d+)&limit=(\d+)(&changed=1)?$/.exec(u);
		if (page) return reply({ targets: (page[3] ? shownTargets.filter((x) => x.change !== 'unchanged').sort((a, b) => Number(b.written === true) - Number(a.written === true) || a.seq - b.seq) : shownTargets).slice(Number(page[1]), Number(page[1]) + Number(page[2])) });
		return reply(run);
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	resetSettingsViewer();
	vi.unstubAllGlobals();
});

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

async function renderDetail(): Promise<void> {
	const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
	component = mount(BulkRunDetail, { target, props: { runId: 'r1', onBack: () => {}, onOpen: () => {} } });
	await settle();
}

async function renderList(): Promise<void> {
	const { default: BulkRunsView } = await import('./BulkRunsView.svelte');
	component = mount(BulkRunsView, { target });
	await settle();
}

const buttonByText = (text: string): HTMLButtonElement | undefined =>
	[...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);

async function inLocale(locale: 'de' | 'en', fn: () => Promise<void>): Promise<void> {
	const before = getLocale();
	setLocale(locale);
	try { await fn(); } finally { setLocale(before); }
}

describe('a target key and a field name as the engine compares them', () => {
	it('shows a key written right to left with digits and a hyphen in storage order, left to right', async () => {
		const key = `https://shop.example.com/p/${HEB}-12-${HEB2}`;
		shownTargets = [{ ...TARGETS[0]!, key }];
		await renderDetail();
		const shown = target.querySelector('[data-testid="bulk-target-key"]') as HTMLElement;
		expect(shown.textContent).toBe(key);
		expect(shown.getAttribute('dir')).toBe('ltr');
		expect(shown.className).toContain('[unicode-bidi:isolate-override]');
		// A host is no name the engine compares: its box keeps the page's order.
		const host = target.querySelector('[data-testid="bulk-host"]') as HTMLElement;
		expect(host.getAttribute('dir')).toBeNull();
		expect(host.className).not.toContain('isolate-override');
	});

	it('marks a joiner between letters of a key: a key is a name, not running text', async () => {
		shownTargets = [{ ...TARGETS[0]!, key: `https://shop.example.com/p/${HEB}\u200C${HEB2}` }];
		await renderDetail();
		expect(target.querySelector('[data-testid="bulk-target-key"]')?.textContent).toBe(`https://shop.example.com/p/${HEB}\u27E8U+200C\u27E9${HEB2}`);
	});

	it('shows a field name without a label in storage order, each of its parts as well', async () => {
		const field = `${HEB}_12-${HEB2}`;
		shownTargets = [{ ...TARGETS[0]!, diff: { kind: 'fields', fields: [{ field, before: 'a', after: 'b' }] } as BulkTarget['diff'] }];
		await renderDetail();
		const box = target.querySelector('[data-testid="bulk-field-own-name"]') as HTMLElement;
		expect(box.textContent).toBe(field);
		expect(box.getAttribute('dir')).toBe('ltr');
		expect(box.className).toContain('[unicode-bidi:isolate-override]');
		const parts = [...box.children].filter((c) => c.tagName === 'SPAN');
		expect(parts.length).toBe(2);
		for (const part of parts) expect(part.className).toContain('[unicode-bidi:isolate-override] [direction:ltr]');
	});

	it('cuts a key at its separators by its stored length, however long its marks make it', async () => {
		// Stored: within the bound. Shown: every zero-width space as an eight-character mark, past it.
		const hidden = '\u200B'.repeat(40);
		const key = `https://shop.example.com/${'a'.repeat(BULK_KEY_PARTS_MAX - 80)}-${hidden}b`;
		expect(key.length).toBeLessThanOrEqual(BULK_KEY_PARTS_MAX);
		shownTargets = [{ ...TARGETS[0]!, key }];
		await renderDetail();
		const shown = target.querySelector('[data-testid="bulk-target-key"]') as HTMLElement;
		expect(shown.textContent!.length).toBeGreaterThan(BULK_KEY_PARTS_MAX);
		expect(shown.textContent).toContain('\u27E8U+200B\u27E9');
		expect(shown.querySelectorAll('wbr').length).toBeGreaterThan(0);
	});
});

describe('a merge\'s names as the owner takes one back', () => {
	it('marks every hidden character of both names and isolates each, in the table and the question', async () => {
		await inLocale('de', async () => {
			await renderList();
			const dup = target.querySelector('[data-testid="bulk-merge-dup"]') as HTMLElement;
			const canonical = target.querySelector('[data-testid="bulk-merge-canonical"]') as HTMLElement;
			expect(dup.tagName).toBe('BDI');
			expect(canonical.tagName).toBe('BDI');
			expect(dup.textContent).toBe(`${HEB}\u27E8U+200C\u27E9${HEB2}`);
			expect(canonical.textContent).toBe(`${HEB2}-2`);
			buttonByText(t('bulk.merges.take_back'))!.click();
			await settle();
			const question = [...target.querySelectorAll('p')].map((p) => p.textContent ?? '').find((x) => x.includes(`${HEB2}-2`)) ?? '';
			expect(question).toContain(`${FSI}${HEB}\u27E8U+200C\u27E9${HEB2}${PDI}`);
			expect(question).toContain(`${FSI}${HEB2}-2${PDI}`);
		});
	});
});

describe('a list filter\'s value where the run is approved', () => {
	it('marks a hidden character between letters and isolates the value', async () => {
		await inLocale('en', async () => {
			run = makeRun({ listFilters: { vendor: `Ac${ZWNJ}me` } });
			await renderDetail();
			expect(target.textContent).toContain(`${FSI}Ac\u27E8U+200C\u27E9me${PDI}`);
		});
	});
});

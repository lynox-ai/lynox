import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setLocale, t, tf } from '../i18n.svelte.js';
import type { BulkRunDetailData, BulkTarget } from './bulk-runs.js';

// An approval draws its rows as they come near the screen: the first at once, the others as a
// name, their fields and a grey bar, with their values hidden as plain text for the browser's find. A row
// not drawn carries no seen mark, and the line over the button counts what the page has not shown yet.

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
		id: 'r1', createdAt: '2026-11-12T07:50:00Z', targetSystem: 'http:demo.myshopify.com', phase: 'undone', total: 2,
		changes: { update: 2, create: 0, delete: 0, unchanged: 0, invalid: 0 }, applied: 2, failed: 0, conflicts: 0, sentUnknown: 0, undone: 2,
		kind: 'apply', atomic: false, sourceRunId: null, writeMethod: null, probeConfirmed: true, writeForm: 'unmeasured', haltReason: null, haltKey: null,
		costUsd: 0, costCapUsd: null, judge: null, maxTargets: 2, failedOnce: 0, failureLimit: 0, resumeOpen: 0, resumeTries: 0, resumeSends: 0, deselected: 0,
		checksum: null, writeFormNote: null, writeFormConfirmation: null, judgeModel: null, resumesAt: null, probe: null, undoable: 0,
		listFirstPage: null, listStartChecksum: null, listNote: null, listFilters: null, judgeRule: null, judgeRuleHash: null, judgeServedBy: null, judgeOwnKey: false,
		undoneBy: { runId: 'u1', at: '2026-11-12T08:00:30.000Z' },
		...o,
	};
}
const translated = (seq: number, field: string, original: { text: string | null; locale?: string } | null, before: string | null, after: string): BulkTarget =>
	({ seq, key: `gid://shopify/Product/${seq}#fr/${field.slice(3)}`, title: 'Olivenöl', change: 'update', diff: { kind: 'fields', fields: [{ field, before, after }] }, error: null,
		deselected: false, written: false, undone: false, ...(original === null ? {} : { originals: [{ field, ...original }] }) }) as BulkTarget;
const waiting = (...list: BulkTarget[]): void => {
	targets = list;
	run = makeRun({ phase: 'previewed', undone: 0, undoneBy: null, applied: 0, total: list.length, changes: { update: list.length, create: 0, delete: 0, unchanged: 0, invalid: 0 }, checksum: 'c' });
};

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let run: BulkRunDetailData;
let targets: BulkTarget[];
let seen: number[];

beforeEach(() => {
	setLocale('de');
	target = document.createElement('div');
	document.body.appendChild(target);
	run = makeRun();
	targets = [];
	seen = [];
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		const u = String(url);
		const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
		if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
		const toggle = /\/targets\/(\d+)\/(deselect|reselect)$/.exec(u);
		if (toggle) {
			const out = toggle[2] === 'deselect';
			targets = targets.map((x) => (x.seq === Number(toggle[1]) ? { ...x, deselected: out } : x));
			run = { ...run, checksum: `${run.checksum!}+`, deselected: run.deselected + (out ? 1 : -1) };
			return reply({ checksum: run.checksum });
		}
		if (u.endsWith('/seen')) {
			const { seqs } = JSON.parse(String(init!.body)) as { seqs: number[] };
			seen.push(...seqs);
			return reply({ marked: seqs.length, seen: seen.length, judged: targets.length, confirmed: false, confirmable: true, capped: true, sample: { ...run.judgeSample, seen: 1 } });
		}
		const page = /\/targets\?offset=(\d+)&limit=(\d+)(?:&changed=1)?$/.exec(u);
		if (page) {
			return reply({ targets: targets.slice(Number(page[1]), Number(page[1]) + Number(page[2])) });
		}
		return reply(run);
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
	setLocale('de');
});

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}
async function render(): Promise<void> {
	const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
	component = mount(BulkRunDetail, { target, props: { runId: 'r1', onBack: () => {}, onOpen: () => {} } });
	await settle();
}
const at = (id: string): HTMLElement | null => target.querySelector(`[data-testid="${id}"]`);
const text = (id: string): string => (at(id)?.textContent ?? '').replace(/\s+/g, ' ').trim();

/** A stand-in for the browser's observers: the one that watches seen marks, and the one that watches rows
 *  not drawn yet for coming near the screen (it alone has a margin). The test says what came on screen. */
type Entry = { target: Element; isIntersecting: boolean };
type Watch = { report: (entries: Entry[]) => void; margin: string | undefined; root: Element | null | undefined; watched: Element[] };
let watches: Watch[];
const seenWatch = (): Watch => watches.find((w) => w.margin === undefined)!;
const nearWatch = (): Watch => watches.find((w) => w.margin !== undefined)!;
beforeEach(() => {
	watches = [];
	vi.stubGlobal('IntersectionObserver', class {
		w: Watch;
		constructor(cb: (entries: Entry[]) => void, opts?: { rootMargin?: string; root?: Element | null }) { this.w = { report: cb, margin: opts?.rootMargin, root: opts?.root, watched: [] }; watches.push(this.w); }
		observe(el: Element): void { this.w.watched.push(el); }
		unobserve(el: Element): void { this.w.watched = this.w.watched.filter((x) => x !== el); }
		disconnect(): void { this.w.watched = []; }
	});
});

/** A judged run waiting for its approval, of `n` translation targets. */
function judgedRun(n: number): void {
	waiting(...Array.from({ length: n }, (_, i) => translated(i + 1, 'tr_title', { text: `Tee ${i + 1}`, locale: 'de' }, 'Ancien', `Thé ${i + 1}`)));
	run = { ...run, judge: { tier: 'balanced', unjudged: 0, judged: n } as BulkRunDetailData['judge'], judgeSeen: { seen: 0, judged: n, firstRunMax: 50, capped: true, confirmable: true } };
}
const seqsOf = (id: string): number[] => [...target.querySelectorAll(`[data-testid="${id}"]`)].map((r) => Number(r.getAttribute('data-seq')));
const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);
/** Reports every watched element of `w` as on screen, or those of the given rows. */
const onScreen = (w: Watch, seqs?: number[]): void => w.report(w.watched.filter((e) => seqs === undefined || seqs.includes(Number((e as HTMLElement).dataset['seq']))).map((e) => ({ target: e, isIntersecting: true })));
async function frames(): Promise<void> {
	for (let i = 0; i < 4; i++) {
		await new Promise((r) => requestAnimationFrame(() => r(null)));
		await settle();
	}
}
async function reported(): Promise<void> {
	await new Promise((r) => setTimeout(r, 450));
	await settle();
}

describe('an approval with more targets than it draws at once', () => {
	it('draws the first twenty and stands the others as name, fields and a grey bar, without a seen mark', async () => {
		judgedRun(30);
		await render();
		expect(seqsOf('bulk-target-row')).toEqual(range(1, 20));
		expect(seqsOf('bulk-target-placeholder')).toEqual(range(21, 30));
		const row = target.querySelector('[data-testid="bulk-target-placeholder"][data-seq="25"]')!;
		expect(row.querySelector('[data-testid="bulk-target-title"]')?.textContent).toContain('Olivenöl');
		expect(row.querySelector('[data-testid="bulk-placeholder-field"]')?.textContent).toBe(`${t('bulk.field.shopify.tr_title')}:`);
		expect(row.querySelectorAll('[data-testid="bulk-placeholder-bar"]')).toHaveLength(1);
		expect(row.querySelector('[data-testid="bulk-seen-mark"]')).toBeNull();
		expect(row.querySelector('[data-testid="bulk-translated"], [data-testid="bulk-after"]')).toBeNull();
		// Outside the hidden copy, nothing of its values stands in the row.
		const shown = row.cloneNode(true) as Element;
		shown.querySelector('[data-testid="bulk-placeholder-text"]')!.remove();
		expect(shown.textContent).not.toContain('Thé 25');
		expect(shown.textContent).not.toContain('Ancien');
		const hidden = row.querySelector<HTMLElement>('[data-testid="bulk-placeholder-text"]')!;
		expect([hidden.getAttribute('hidden'), hidden.getAttribute('aria-hidden'), hidden.textContent]).toEqual(['until-found', 'true', 'Tee 25\nAncien\nThé 25']);
		expect(text('bulk-approve-not-shown')).toBe('Diese Seite hat 10 der 30 Ziele noch nicht gezeigt.');
		// The line stands directly over the button, in its block.
		const button = [...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === t('bulk.approve.approve'))!;
		expect(at('bulk-approve-not-shown')!.nextElementSibling!.contains(button)).toBe(true);
	});

	it('puts a value into a row not drawn as text, never as markup', async () => {
		judgedRun(21);
		targets = targets.map((x) => (x.seq === 21 ? translated(21, 'tr_body_html', { text: '<img src=x onerror=alert(1)><b>Öl</b>', locale: 'de' }, null, '<p>Huile</p>') : x));
		await render();
		const hidden = target.querySelector<HTMLElement>('[data-testid="bulk-placeholder-text"][data-seq="21"]')!;
		expect(hidden.querySelector('img, b, p')).toBeNull();
		expect(hidden.textContent).toBe('<img src=x onerror=alert(1)><b>Öl</b>\n<p>Huile</p>');
	});

	it('never counts a target it has not drawn as seen, and counts it once drawn and on screen', async () => {
		judgedRun(30);
		await render();
		// The page watches no mark of a row not drawn; every mark it watches comes on screen.
		expect(seenWatch().watched.length).toBeGreaterThan(0);
		expect(seenWatch().watched.every((e) => Number((e as HTMLElement).dataset['seq']) <= 20)).toBe(true);
		onScreen(seenWatch());
		await reported();
		expect([...seen].sort((a, b) => a - b)).toEqual(range(1, 20));
		// Near the screen, the rest are drawn, a few a frame, and only then counted.
		onScreen(nearWatch());
		await frames();
		expect(seqsOf('bulk-target-placeholder')).toEqual([]);
		expect(at('bulk-approve-not-shown')).toBeNull();
		onScreen(seenWatch(), range(21, 30));
		await reported();
		expect([...seen].sort((a, b) => a - b)).toEqual(range(1, 30));
	});

	it('draws a few rows a frame, those still near the screen', async () => {
		judgedRun(40);
		await render();
		onScreen(nearWatch());
		nearWatch().report(nearWatch().watched.filter((e) => Number((e as HTMLElement).dataset['seq']) > 36).map((e) => ({ target: e, isIntersecting: false })));
		await new Promise((r) => requestAnimationFrame(() => r(null)));
		flushSync();
		expect(seqsOf('bulk-target-row')).toEqual(range(1, 28));
		await frames();
		expect(seqsOf('bulk-target-placeholder')).toEqual(range(37, 40));
		expect(text('bulk-approve-not-shown')).toBe('Diese Seite hat 4 der 40 Ziele noch nicht gezeigt.');
	});

	it('keeps a row drawn that leaves the screen again, so the count only falls', async () => {
		judgedRun(22);
		await render();
		onScreen(nearWatch(), [21]);
		await frames();
		expect(seqsOf('bulk-target-placeholder')).toEqual([22]);
		const near = nearWatch();
		near.report([...target.querySelectorAll('[data-testid="bulk-target-row"][data-seq="21"]')].map((e) => ({ target: e, isIntersecting: false })));
		await frames();
		expect(seqsOf('bulk-target-placeholder')).toEqual([22]);
		expect(text('bulk-approve-not-shown')).toBe('Diese Seite hat 1 der 22 Ziele noch nicht gezeigt.');
	});

	it('draws a row once the browser\'s find lands in its hidden values', async () => {
		judgedRun(23);
		await render();
		target.querySelector('[data-testid="bulk-placeholder-text"][data-seq="22"]')!.dispatchEvent(new Event('beforematch'));
		await settle();
		expect(seqsOf('bulk-target-placeholder')).toEqual([21, 23]);
		const row = target.querySelector('[data-testid="bulk-target-row"][data-seq="22"]')!;
		expect(row.textContent).toContain('Thé 22');
		// Drawn, the row carries its value once: the hidden copy is gone with the stand-in.
		expect(target.querySelectorAll('[data-testid="bulk-placeholder-text"][data-seq="22"]')).toHaveLength(0);
		expect(text('bulk-approve-not-shown')).toBe('Diese Seite hat 2 der 23 Ziele noch nicht gezeigt.');
	});

	it('does not count a row as drawn that a filter took off the page while it waited', async () => {
		judgedRun(40);
		run = { ...run, judgeOutliers: { decided: 40, measured: true, flagged: [], spread: [{ kind: 'link', count: 3, hosts: ['a.example'], seqs: [1, 2, 3] }] } } as BulkRunDetailData;
		await render();
		expect(seqsOf('bulk-target-placeholder')).toEqual(range(21, 40));
		// All twenty come near the screen, and before a frame draws any, the table shows one line's verdicts alone.
		onScreen(nearWatch());
		target.querySelector<HTMLButtonElement>('[data-testid="bulk-outlier-spread-show"]')!.click();
		flushSync();
		await frames();
		expect(seqsOf('bulk-target-row')).toEqual([1, 2, 3]);
		target.querySelector<HTMLButtonElement>('[data-testid="bulk-outlier-filtered-all"]')!.click();
		await settle();
		expect(seqsOf('bulk-target-placeholder')).toEqual(range(21, 40));
		expect(text('bulk-approve-not-shown')).toBe('Diese Seite hat 20 der 40 Ziele noch nicht gezeigt.');
	});

	it('starts afresh for another run, whose targets share the numbers', async () => {
		judgedRun(23);
		const props = $state({ runId: 'r1', onBack: () => {}, onOpen: () => {} });
		const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
		component = mount(BulkRunDetail, { target, props });
		await settle();
		target.querySelector('[data-testid="bulk-placeholder-text"][data-seq="22"]')!.dispatchEvent(new Event('beforematch'));
		await settle();
		expect(seqsOf('bulk-target-placeholder')).toEqual([21, 23]);
		const watchedOf = (seq: number): Element | undefined => nearWatch().watched.find((e) => (e as HTMLElement).dataset['seq'] === String(seq));
		const before = [watchedOf(21), watchedOf(23)];
		run = { ...run, id: 'r2' };
		props.runId = 'r2';
		await settle();
		expect(seqsOf('bulk-target-placeholder')).toEqual([21, 22, 23]);
		// The rows both runs share are new rows, watched afresh: a row the observer already saw on screen
		// would not be reported again.
		const after = [watchedOf(21), watchedOf(23)];
		expect(after.every((e) => e !== undefined && e.isConnected)).toBe(true);
		expect(after.map((e, i) => e === before[i])).toEqual([false, false]);
		expect(text('bulk-approve-not-shown')).toBe('Diese Seite hat 3 der 23 Ziele noch nicht gezeigt.');
	});

	it('marks a target taken out in its stand-in as in its drawn row', async () => {
		judgedRun(22);
		targets = targets.map((x) => (x.seq === 22 ? { ...x, deselected: true } : x));
		run = { ...run, deselected: 1 };
		await render();
		const row = target.querySelector('[data-testid="bulk-target-placeholder"][data-seq="22"]')!;
		expect(row.className).toContain('opacity-60');
		expect(row.querySelector('[data-testid="bulk-placeholder-taken-out"]')?.textContent).toBe(t('bulk.deselect.taken_out'));
		expect(target.querySelector('[data-testid="bulk-placeholder-taken-out"]')?.closest('[data-seq]')?.getAttribute('data-seq')).toBe('22');
		expect(row.querySelector('button')).toBeNull();
	});

	it('says the line in English, one not shown in its own words', async () => {
		setLocale('en');
		judgedRun(21);
		await render();
		expect(text('bulk-approve-not-shown')).toBe('This page has not shown 1 of the 21 targets yet.');
	});

	it('draws every row at once where the run has no more than twenty, and says nothing', async () => {
		judgedRun(20);
		await render();
		expect(seqsOf('bulk-target-row')).toEqual(range(1, 20));
		expect(seqsOf('bulk-target-placeholder')).toEqual([]);
		expect(at('bulk-approve-not-shown')).toBeNull();
		expect(watches.some((w) => w.margin !== undefined)).toBe(false);
	});

	it('draws every row at once outside an approval', async () => {
		judgedRun(30);
		run = { ...run, phase: 'done', applied: 30 };
		await render();
		[...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === tf('bulk.preview.show_all', { n: '30' }))!.click();
		await settle();
		expect(seqsOf('bulk-target-row')).toEqual(range(1, 30));
		expect(seqsOf('bulk-target-placeholder')).toEqual([]);
		expect(watches.some((w) => w.margin !== undefined)).toBe(false);
	});

	it('watches for rows near the box that scrolls them, past a box that only could', async () => {
		// The page scrolls in a box of the app, not the window; the box it is mounted in could scroll but holds it all.
		const scroller = document.createElement('div');
		scroller.style.overflowY = 'auto';
		Object.defineProperty(scroller, 'scrollHeight', { value: 4000 });
		Object.defineProperty(scroller, 'clientHeight', { value: 900 });
		target.style.overflowY = 'auto';
		document.body.appendChild(scroller);
		scroller.appendChild(target);
		judgedRun(30);
		await render();
		expect(nearWatch().root).toBe(scroller);
		scroller.remove();
	});

	it('draws every row at once where the browser cannot say what is near the screen', async () => {
		vi.stubGlobal('IntersectionObserver', undefined);
		judgedRun(30);
		await render();
		expect(seqsOf('bulk-target-row')).toEqual(range(1, 30));
		expect(seqsOf('bulk-target-placeholder')).toEqual([]);
		expect(at('bulk-approve-not-shown')).toBeNull();
	});
});

describe('the count of targets not shown', () => {
	it('groups thousands as the page counts numbers', async () => {
		const { bulkNotShownText, bulkNumberLocale } = await import('./bulk-runs.js');
		const view = { t, tf };
		setLocale('de');
		const de = new Intl.NumberFormat('de-CH');
		expect(de.format(5000)).not.toBe('5000');
		expect(bulkNotShownText(5000, 4980, bulkNumberLocale('de'), view)).toBe(`Diese Seite hat ${de.format(4980)} der ${de.format(5000)} Ziele noch nicht gezeigt.`);
		setLocale('en');
		expect(bulkNotShownText(5000, 1, bulkNumberLocale('en'), view)).toBe('This page has not shown 1 of the 5,000 targets yet.');
	});
});

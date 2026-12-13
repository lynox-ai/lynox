import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { BulkRunDetailData, BulkTarget } from './bulk-runs.js';
import { BULK_FOLLOW_MS, BULK_FOLLOW_MAX_MS, bulkWorkingStep, bulkWorkingLine, bulkHeadCounts, bulkConflictsText, bulkPhaseKey, type BulkHeads } from './bulk-runs.js';
import { t, tf, getLocale, setLocale } from '../i18n.svelte.js';

// While the engine moves a run on by itself, a line names the step it works on, with the run's
// numbers where the engine counts them, and the head takes the counts of each ask. Before, nothing
// showed that anything was happening: a walk saw „0 Ziele“ standing while lynox was already
// writing, a running undo looked like a finished one, and after ten minutes the page stopped
// asking without a word. While the list is read, the title and the head show a dash; until the
// run writes, the head names only the number of targets, not a written count that reads as done.
// A sentence says when the page has stopped asking.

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
		id: 'r1', createdAt: '2026-11-13T12:34:00Z', targetSystem: 'http:demo.myshopify.com', phase: 'planned', total: 0,
		changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 0 }, applied: 0, failed: 0, conflicts: 0, sentUnknown: 0, undone: 0,
		kind: 'apply', atomic: false, sourceRunId: null, writeMethod: null, probeConfirmed: false, writeForm: 'unmeasured', haltReason: null, haltKey: null,
		costUsd: 0, costCapUsd: null, judge: null, maxTargets: null, failedOnce: 0, failureLimit: 0, resumeOpen: 0, resumeTries: 0, resumeSends: 0, deselected: 0,
		checksum: null, writeFormNote: null, writeFormConfirmation: null, judgeModel: null, resumesAt: null, probe: null, undoable: 0,
		listFirstPage: null, listStartChecksum: null, listNote: null, listFilters: null, judgeRule: null, judgeRuleHash: null, judgeServedBy: null, judgeOwnKey: false,
		undoneBy: null,
		...o,
	};
}

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let run: BulkRunDetailData;
let runAsks: number;
let targetAsks: number;
let posts: string[];
// What the next ask for the run is answered with: 200 with the run, or a refusal.
let runStatus: number;
let retryAfter: string | null;
// Statuses for the next asks, one each, before `runStatus` applies again.
let nextStatuses: number[];
// Statuses for the next asks for targets, one each, before 200 applies again; and each ask's limit.
let targetStatuses: number[];
let targetLimits: number[];
// The run's targets as the engine serves them, page by page.
let allTargets: BulkTarget[];
let r1Fails = false;
// While set, the run's answer arrives but its body is read only once this settles.
let holdBody: Promise<void> | null = null;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
	target = document.createElement('div');
	document.body.appendChild(target);
	run = makeRun();
	runAsks = 0;
	targetAsks = 0;
	posts = [];
	runStatus = 200;
	retryAfter = null;
	nextStatuses = [];
	targetStatuses = [];
	targetLimits = [];
	allTargets = [];
	r1Fails = false;
	holdBody = null;
	Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		const u = String(url);
		const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
		if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
		if (init?.method === 'POST') { posts.push(u); return reply({}); }
		if (/\/targets\?/.test(u)) {
			targetAsks++;
			targetLimits.push(Number(/limit=(\d+)/.exec(u)?.[1]));
			const ts = targetStatuses.shift() ?? 200;
			if (ts !== 200) return new Response('{}', { status: ts, headers: { 'Content-Type': 'application/json', ...(retryAfter !== null ? { 'Retry-After': retryAfter } : {}) } });
			const off = Number(/offset=(\d+)/.exec(u)?.[1]);
			return reply({ targets: allTargets.slice(off, off + targetLimits.at(-1)!) });
		}
		runAsks++;
		const status = nextStatuses.shift() ?? runStatus;
		if (status !== 200) return new Response(JSON.stringify({ error: 'Too many requests' }), { status, headers: { 'Content-Type': 'application/json', ...(retryAfter !== null ? { 'Retry-After': retryAfter } : {}) } });
		const res = reply(run);
		if (holdBody !== null) {
			const hold = holdBody;
			const snap = run;
			res.json = async () => { await hold; return snap; };
		}
		return res;
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await vi.advanceTimersByTimeAsync(0);
		await tick();
		flushSync();
	}
}

async function render(): Promise<void> {
	const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
	component = mount(BulkRunDetail, { target, props: { runId: 'r1', onBack: () => {}, onOpen: () => {} } });
	await settle();
}

/** Let `ms` pass, with the page's answers handled after each ask. */
async function pass(ms: number): Promise<void> {
	await vi.advanceTimersByTimeAsync(ms);
	await settle();
}

const shown = (): string => target.textContent ?? '';


const HOST = 'demo.myshopify.com';
const line = (): string | null => target.querySelector('[data-testid="bulk-working"]')?.textContent ?? null;
const counts = (): string | null => target.querySelector('[data-testid="bulk-counts"]')?.textContent ?? null;
const title = (): string | null => target.querySelector('[data-testid="bulk-title"]')?.textContent ?? null;
const stopped = (): string | null => target.querySelector('[data-testid="bulk-follow-stopped"]')?.textContent ?? null;
const UPDATES = (n: number) => ({ update: n, create: 0, delete: 0, unchanged: 0, invalid: 0 });

describe('the step the engine works on', () => {
	it('is the list while its first page is set, the targets without a judge, the judging with one, the writing once approved, and the taking back for an undo', () => {
		const base = { haltKey: null, haltReason: null, listFirstPage: null, judge: null, kind: 'apply' as const };
		expect(bulkWorkingStep({ ...base, phase: 'planned', listFirstPage: `https://${HOST}/admin/api/2026-10/graphql.json` })).toBe('list');
		expect(bulkWorkingStep({ ...base, phase: 'planned', listFirstPage: 'x', judge: { tier: 'standard', unjudged: 3 } })).toBe('list');
		expect(bulkWorkingStep({ ...base, phase: 'planned' })).toBe('read');
		expect(bulkWorkingStep({ ...base, phase: 'planned', judge: { tier: 'standard', unjudged: 3 } })).toBe('judge');
		expect(bulkWorkingStep({ ...base, phase: 'approved' })).toBe('write');
		expect(bulkWorkingStep({ ...base, phase: 'writing', judge: { tier: 'standard', unjudged: 0 } })).toBe('write');
		expect(bulkWorkingStep({ ...base, phase: 'writing', kind: 'undo' })).toBe('undo');
		expect(bulkWorkingStep({ ...base, phase: 'approved', kind: 'undo' })).toBe('undo');
		expect(bulkWorkingStep({ ...base, phase: 'writing', haltKey: 'unavailable', haltReason: 'unavailable' })).toBeNull();
		expect(bulkWorkingStep({ ...base, phase: 'writing', kind: 'undo', haltKey: 'unavailable', haltReason: 'unavailable' })).toBeNull();
		expect(bulkWorkingStep({ ...base, phase: 'planned', haltKey: 'awaitingStart', haltReason: 'awaitingStart' })).toBeNull();
		expect(bulkWorkingStep({ ...base, phase: 'previewed' })).toBeNull();
		expect(bulkWorkingStep({ ...base, phase: 'done' })).toBeNull();
	});

	it('counts the verdicts out of what the judge reads, and the written targets out of every target the run plans to write', () => {
		const r = { applied: 2, changes: { ...UPDATES(3), create: 1, delete: 1, unchanged: 4, invalid: 2 }, judge: { tier: 'fast', unjudged: 3, judged: 4 } };
		expect(bulkWorkingLine('judge', r)).toEqual({ key: 'bulk.working.judge', params: { k: '4', n: '7' } });
		expect(bulkWorkingLine('judge', { ...r, judge: { tier: 'fast', unjudged: 3 } })).toEqual({ key: 'bulk.working.judge_open', params: {} });
		expect(bulkWorkingLine('write', r)).toEqual({ key: 'bulk.working.write', params: { a: '2', n: '5' } });
		// Targets found as planned count as applied without taking from an approval's maximum: the
		// count stays within the targets the run plans, never above them.
		expect(bulkWorkingLine('write', { ...r, applied: 5 })).toEqual({ key: 'bulk.working.write', params: { a: '5', n: '5' } });
		expect(bulkWorkingLine('undo', r)).toEqual({ key: 'bulk.working.undo', params: { a: '2', n: '5' } });
		expect(bulkWorkingLine('list', r)).toEqual({ key: 'bulk.working.list', params: {} });
		expect(bulkWorkingLine('read', r)).toEqual({ key: 'bulk.working.read', params: {} });
	});
});

describe('a run the engine works on', () => {
	it('says lynox reads the list, with a dash for the counts and the title, and the stopped sentence after the follow limit', async () => {
		run = makeRun({ total: 0, changes: UPDATES(0), listFirstPage: `https://${HOST}/admin/api/2026-10/graphql.json` });
		await render();
		expect(line()).toBe('lynox liest die Liste …');
		expect(counts()).toBe('–');
		expect(title()).toMatch(/^– Ziele · /);
		await pass(BULK_FOLLOW_MAX_MS + BULK_FOLLOW_MS);
		expect(stopped()).toBe('Die Seite fragt nicht mehr nach; lade sie neu, um den Stand zu sehen.');
	});

	it('says lynox reads the targets, with their number in the head and the title but no written count that reads as done', async () => {
		run = makeRun({ total: 4, changes: UPDATES(4) });
		await render();
		expect(line()).toBe(`lynox liest die Ziele bei ${HOST}\u00a0…`);
		expect(counts()).toBe('4\u00a0Ziele');
		expect(title()).toMatch(/^4 Ziele · /);
		// Either space: the head joins the word and the number with a no-break space.
		expect(shown()).not.toMatch(/geschrieben\s0/);
	});

	it('says lynox judges, with the verdicts so far out of the targets it reads, moves with each ask, and the head names only the targets', async () => {
		run = makeRun({ total: 5, judge: { tier: 'standard', unjudged: 4, judged: 1 } });
		await render();
		expect(line()).toBe('lynox beurteilt die Ziele … 1 von 5');
		run = { ...run, judge: { tier: 'standard', unjudged: 1, judged: 4 } };
		await pass(BULK_FOLLOW_MS);
		expect(line()).toBe('lynox beurteilt die Ziele … 4 von 5');
		expect(counts()).toBe('5\u00a0Ziele');
		expect(title()).toMatch(/^5 Ziele · /);
	});

	it('says lynox judges without numbers where the engine does not count the verdicts', async () => {
		run = makeRun({ judge: { tier: 'standard', unjudged: 4 } });
		await render();
		expect(line()).toBe('lynox beurteilt die Ziele …');
	});

	it('says lynox writes, with the targets done out of those it writes, approved and while writing, and the head moves too', async () => {
		run = makeRun({ phase: 'approved', total: 4, changes: { ...UPDATES(3), unchanged: 1 } });
		await render();
		expect(line()).toBe('lynox schreibt … 0 von 3 erledigt');
		run = { ...run, phase: 'writing', applied: 2 };
		await pass(BULK_FOLLOW_MS);
		expect(line()).toBe('lynox schreibt … 2 von 3 erledigt');
		expect(counts()).toBe(tf('bulk.head.counts', { n: '4', a: '2', c: '0', f: '0' }));
	});

	it('says lynox takes back an undo with its numbers, so a running undo does not look finished, and the head counts what it took back', async () => {
		run = makeRun({ kind: 'undo', sourceRunId: 'r0', phase: 'writing', total: 3, changes: UPDATES(3), applied: 1 });
		await render();
		expect(line()).toBe('lynox nimmt zurück … 1 von 3 erledigt');
		expect(counts()).toBe('3 · zurückgenommen\u00a01 · Konflikte\u00a00 · fehlgeschlagen\u00a00');
		run = { ...run, applied: 2 };
		await pass(BULK_FOLLOW_MS);
		expect(line()).toBe('lynox nimmt zurück … 2 von 3 erledigt');
		expect(counts()).toBe('3 · zurückgenommen\u00a02 · Konflikte\u00a00 · fehlgeschlagen\u00a00');
	});

	it('takes the whole run once it is done, and shows no line then', async () => {
		run = makeRun({ phase: 'writing', total: 3, changes: UPDATES(3) });
		await render();
		run = { ...run, phase: 'done', applied: 3 };
		await pass(BULK_FOLLOW_MS);
		expect(counts()).toBe(tf('bulk.head.counts', { n: '3', a: '3', c: '0', f: '0' }));
		expect(line()).toBeNull();
		expect(stopped()).toBeNull();
	});

	it('loads the run anew when it moves on from reading the list, and then judges with its numbers', async () => {
		run = makeRun({ listFirstPage: `https://${HOST}/admin/api/2026-10/graphql.json` });
		await render();
		expect(line()).toBe('lynox liest die Liste …');
		const asks = targetAsks;
		run = { ...run, listFirstPage: null, total: 4, changes: UPDATES(4), judge: { tier: 'standard', unjudged: 3, judged: 1 } };
		await pass(BULK_FOLLOW_MS);
		expect(line()).toBe('lynox beurteilt die Ziele … 1 von 4');
		expect(counts()).toBe('4\u00a0Ziele');
		// Loaded anew, its targets with it.
		expect(targetAsks).toBeGreaterThan(asks);
	});

	it('loads the run anew when it jumps to writing between two asks, so the line counts its planned targets', async () => {
		run = makeRun({ total: 3, judge: { tier: 'standard', unjudged: 3, judged: 0 } });
		await render();
		run = { ...run, phase: 'writing', changes: UPDATES(3), applied: 1, judge: { tier: 'standard', unjudged: 0, judged: 3 } };
		await pass(BULK_FOLLOW_MS);
		expect(line()).toBe('lynox schreibt … 1 von 3 erledigt');
	});

	it('drops an answer that arrives after the page is gone, and loads nothing for it', async () => {
		run = makeRun({ total: 3, judge: { tier: 'standard', unjudged: 3, judged: 0 } });
		await render();
		let release!: () => void;
		holdBody = new Promise((r) => { release = r; });
		// The answer names another step, which would load the run anew.
		run = { ...run, phase: 'writing', changes: UPDATES(3), applied: 1, judge: { tier: 'standard', unjudged: 0, judged: 3 } };
		await pass(BULK_FOLLOW_MS);
		const asks = runAsks;
		const tAsks = targetAsks;
		expect(asks).toBeGreaterThan(1);
		if (component) unmount(component);
		component = undefined;
		holdBody = null;
		release();
		await pass(BULK_FOLLOW_MS);
		expect(runAsks).toBe(asks);
		expect(targetAsks).toBe(tAsks);
	});

	it('takes the cost and a pause with each ask while the run works', async () => {
		run = makeRun({ total: 4, costUsd: 0.1, costCapUsd: 1, judge: { tier: 'standard', unjudged: 3, judged: 1 } });
		await render();
		expect(shown()).toContain('0.10\u00a0USD / 1.00\u00a0USD');
		run = { ...run, costUsd: 0.4, judge: { tier: 'standard', unjudged: 2, judged: 2 } };
		await pass(BULK_FOLLOW_MS);
		expect(shown()).toContain('0.40\u00a0USD / 1.00\u00a0USD');
		run = { ...run, resumesAt: '2026-11-14T12:00:00.000Z' };
		await pass(BULK_FOLLOW_MS);
		expect(line()).toBeNull();
		expect(shown()).toContain('Unterbrochen. lynox setzt den Lauf ab');
	});

	it('says it in English too', async () => {
		const { setLocale } = await import('../i18n.svelte.js');
		setLocale('en');
		try {
			run = makeRun({ kind: 'undo', sourceRunId: 'r0', phase: 'writing', total: 3, changes: UPDATES(3), applied: 1 });
			await render();
			expect(line()).toBe('lynox is undoing … 1 of 3 done');
		} finally { setLocale('de'); }
	});

	it('stays as it is on a 429, with its line and without an error', async () => {
		run = makeRun({ phase: 'writing', total: 3, changes: UPDATES(3) });
		await render();
		nextStatuses = [429, 429];
		retryAfter = '4';
		await pass(BULK_FOLLOW_MS);
		await pass(10_000);
		expect(line()).toBe('lynox schreibt … 0 von 3 erledigt');
		expect(shown()).not.toContain(t('common.load_failed'));
	});

	it('says the page stopped asking after the follow limit, in place of the line, and asks no more', async () => {
		run = makeRun({ phase: 'writing', total: 3 });
		await render();
		await pass(BULK_FOLLOW_MAX_MS + BULK_FOLLOW_MS);
		expect(stopped()).toBe('Die Seite fragt nicht mehr nach; lade sie neu, um den Stand zu sehen.');
		expect(line()).toBeNull();
		const asks = runAsks;
		await pass(10 * BULK_FOLLOW_MS);
		expect(runAsks).toBe(asks);
	});

	it('shows no working line on an interrupted run, only the line that it resumes later', async () => {
		run = makeRun({ phase: 'writing', total: 3, resumesAt: '2026-11-14T12:00:00.000Z' });
		await render();
		expect(line()).toBeNull();
		expect(shown()).toContain('Unterbrochen. lynox setzt den Lauf ab');
	});

	it('shows no line on a run that waits for the owner, has halted, or is done, and its counts once it has written', async () => {
		for (const o of [
			{ haltKey: 'awaitingStart', haltReason: 'awaitingStart' },
			{ phase: 'writing' as const, haltKey: 'unavailable', haltReason: 'unavailable' },
			{ phase: 'writing' as const, kind: 'undo' as const, haltKey: 'unavailable', haltReason: 'unavailable' },
			{ phase: 'previewed' as const },
			{ phase: 'done' as const },
		]) {
			// A preview loads every target to be approved; this one has none to load.
			const n = 'phase' in o && o.phase === 'previewed' ? 0 : 2;
			run = makeRun({ total: n, ...o });
			await render();
			expect(line(), JSON.stringify(o)).toBeNull();
			expect(stopped(), JSON.stringify(o)).toBeNull();
			// Before the run writes (waiting to start, previewed), only the number of targets stands.
			const wrote = 'phase' in o && o.phase !== 'previewed';
			expect(counts(), JSON.stringify(o)).toBe(wrote ? tf('kind' in o ? 'bulk.head.counts_undo' : 'bulk.head.counts', { n: String(n), a: '0', c: '0', f: '0' }) : tf('bulk.heads.total', { n: String(n) }));
			if (component) unmount(component);
			component = undefined;
		}
	});

	it('names only the targets in the head until the run writes, at the approval too, and the counts once one failed, conflicts or is written before', async () => {
		run = makeRun({ phase: 'approved', total: 3, changes: UPDATES(3), haltKey: 'awaitingStart', haltReason: 'awaitingStart' });
		await render();
		expect(counts()).toBe('3\u00a0Ziele');
		if (component) unmount(component);
		component = undefined;
		// A target failed while the run was still approved: the counts stand, it has begun to write.
		run = makeRun({ phase: 'approved', total: 3, changes: UPDATES(3), failed: 1, haltKey: 'unavailable', haltReason: 'unavailable' });
		await render();
		expect(counts()).toBe(tf('bulk.head.counts', { n: '3', a: '0', c: '0', f: '1' }));
		// Each count on its own opens the counts: a conflict the read found, a target written.
		const i18n = { t, tf };
		const before = { kind: 'apply' as const, phase: 'planned' as const, total: 3, applied: 0, conflicts: 0, failed: 0, haltKey: null, probe: null, haltReason: null };
		expect(bulkHeadCounts(null, before, i18n)).toBe('3\u00a0Ziele');
		expect(bulkHeadCounts(null, { ...before, conflicts: 1 }, i18n)).toBe(tf('bulk.head.counts', { n: '3', a: '0', c: '1', f: '0' }));
		expect(bulkHeadCounts(null, { ...before, phase: 'approved', applied: 1 }, i18n)).toBe(tf('bulk.head.counts', { n: '3', a: '1', c: '0', f: '0' }));
	});
});

describe('a run whose list is not read yet', () => {
	const LIST = { state: 'pending' };
	it('says so in its title while it waits for its start, with no status line, in DE and EN', async () => {
		run = makeRun({ total: 0, list: LIST, haltKey: 'awaitingStart', haltReason: 'awaitingStart' });
		await render();
		expect(title()).toBe(`Liste noch nicht gelesen · ${HOST}`);
		expect(counts()).toBeNull();
		expect(line()).toBeNull();
		unmount(component!);
		component = undefined;
		const before = getLocale();
		setLocale('en');
		onTestFinished(() => setLocale(before));
		await render();
		expect(title()).toBe(`List not read yet · ${HOST}`);
		expect(counts()).toBeNull();
	});

	it('says so in its title when the read halted before it found a target, and keeps the halt\'s own sentence', async () => {
		run = makeRun({ total: 0, list: LIST, haltKey: 'unavailable', haltReason: 'engine English' });
		await render();
		expect(title()).toBe(`Liste noch nicht gelesen · ${HOST}`);
		expect(counts()).toBeNull();
		// The halt says why where it always does, in its own sentence.
		expect(shown()).toContain('Angehalten');
		expect(shown()).toContain('Der Lauf kam nicht weiter.');
	});

	it('names the titles before the halt of a run that listed more than five products of them, and no filter line for a group run (U-676)', async () => {
		run = makeRun({ total: 0, list: LIST, haltKey: 'listTooLarge', haltReason: 'engine English', listForm: 'shopify_filtered', listFilters: { title: 'Gift Card' } });
		await render();
		const cause = target.querySelector('[data-testid="bulk-halt-cause"]')!;
		const text = cause.textContent?.replace(/[\u2068\u2069]/g, '') ?? '';
		expect(cause.querySelector('p')?.textContent?.replace(/[\u2068\u2069]/g, '')).toBe('Gelesen werden nur die Produkte mit dem Titel „Gift Card“.');
		expect(text.indexOf('Gift Card')).toBeLessThan(text.indexOf('Liste gelesen: Mehr als fünf Produkte'));
		unmount(component!);
		component = undefined;
		run = makeRun({ total: 0, list: LIST, haltKey: 'listTooLarge', haltReason: 'engine English', listForm: 'shopify_filtered', listFilters: { product_type: 'Tee' } });
		await render();
		expect(target.querySelector('[data-testid="bulk-halt-cause"] p')).toBeNull();
	});

	it('shows the titles once on a run named by title that waits for its start, and not before a halt that does not speak of them', async () => {
		const filterLines = (): number => [...target.querySelectorAll('p')].filter((p) => p.textContent?.includes('Gelesen werden nur die Produkte mit dem Titel')).length;
		run = makeRun({ total: 0, list: LIST, listFirstPage: `https://${HOST}/admin/api/2026-10/graphql.json`, haltKey: 'awaitingStart', haltReason: 'engine English', listForm: 'shopify_filtered', listFilters: { title: 'Gift Card' } });
		await render();
		expect(target.querySelector('[data-testid="bulk-halt-cause"] p')).toBeNull();
		expect(filterLines()).toBe(1);
		unmount(component!);
		component = undefined;
		run = makeRun({ total: 0, list: LIST, haltKey: 'timeBudget', haltReason: 'engine English', listForm: 'shopify_filtered', listFilters: { title: 'Gift Card' } });
		await render();
		expect(target.querySelector('[data-testid="bulk-halt-cause"] p')).toBeNull();
	});

	it('says the list was not read, without „yet“, when the run halted on a cause it has to be planned again for, in DE and EN', async () => {
		run = makeRun({ total: 0, list: LIST, haltKey: 'listTooLarge', haltReason: 'engine English' });
		await render();
		expect(title()).toBe(`Liste nicht gelesen · ${HOST}`);
		expect(counts()).toBeNull();
		expect(shown()).toContain('Angehalten');
		unmount(component!);
		component = undefined;
		const before = getLocale();
		setLocale('en');
		onTestFinished(() => setLocale(before));
		await render();
		expect(title()).toBe(`List not read · ${HOST}`);
		expect(counts()).toBeNull();
	});

	it('counts the targets of a read that halted part-way, shows the dash while the list is read, and counts a run that ended before it read its list', async () => {
		run = makeRun({ total: 40, changes: UPDATES(40), list: LIST, haltKey: 'unavailable', haltReason: 'engine English' });
		await render();
		expect(title()).toBe(`40 Ziele · ${HOST}`);
		expect(counts()).toBe('40\u00a0Ziele');
		unmount(component!);
		component = undefined;
		run = makeRun({ total: 0, list: LIST, listFirstPage: `https://${HOST}/admin/api/2026-10/graphql.json` });
		await render();
		expect(title()).toBe(`– Ziele · ${HOST}`);
		expect(counts()).toBe('–');
		unmount(component!);
		component = undefined;
		run = makeRun({ phase: 'aborted', total: 0, list: LIST, haltKey: 'mandateEnded', haltReason: 'mandateEnded' });
		await render();
		expect(title()).toBe(`0 Ziele · ${HOST}`);
		expect(counts()).not.toBeNull();
	});
});

describe('the head names every target once', () => {
	const NONE: BulkHeads = { deselected: 0, invalid: 0, unchanged: 0, takenBack: 0, written: 0, conflict: 0, unclear: 0, failed: 0, settled: 0, open: 0 };
	const i18n = { t, tf };
	const done = (total: number, heads: Partial<BulkHeads>, kind: 'apply' | 'undo' = 'apply', phase: BulkRunDetailData['phase'] = 'done') =>
		bulkHeadCounts(null, { kind, phase, total, applied: 0, conflicts: 0, failed: 0, haltKey: null, probe: null, haltReason: null, heads: { ...NONE, ...heads } }, i18n);
	const label = (): string | null => target.querySelector('[data-testid="bulk-counts"]')?.previousElementSibling?.textContent ?? null;

	it('names the status of a halted run in classes that add up to its targets, in DE and EN', async () => {
		const before = getLocale();
		onTestFinished(() => setLocale(before));
		setLocale('de');
		run = makeRun({
			phase: 'writing', total: 16, changes: UPDATES(11), deselected: 2, applied: 9, failed: 1, haltKey: 'unavailable', haltReason: 'unavailable',
			heads: { ...NONE, deselected: 2, unchanged: 3, written: 9, failed: 1, open: 1 },
		});
		await render();
		expect(label()).toBe('Stand');
		expect(counts()).toBe('16\u00a0Ziele: 2\u00a0herausgenommen · 3\u00a0unverändert · 9\u00a0geschrieben · 0\u00a0Konflikte · 1\u00a0fehlgeschlagen · 1\u00a0ausstehend');
		if (component) unmount(component);
		component = undefined;
		setLocale('en');
		await render();
		expect(label()).toBe('Status');
		expect(counts()).toBe('16\u00a0targets: 2\u00a0taken\u00a0out · 3\u00a0unchanged · 9\u00a0written · 0\u00a0conflicts · 1\u00a0failed · 1\u00a0pending');
	});

	it('a run halted because the store\'s access ended reads halted in its head, counts its targets, and names connecting again as the step before continuing, in DE and EN', async () => {
		const before = getLocale();
		onTestFinished(() => setLocale(before));
		setLocale('de');
		run = makeRun({
			phase: 'writing', total: 6, changes: UPDATES(6), applied: 2, haltKey: 'storeAccessEnded', haltReason: 'engine English',
			probeConfirmed: true, writeForm: 'measured', checksum: 'c1', resumeOpen: 4, resumeTries: 4,
			heads: { ...NONE, written: 2, open: 4 },
		});
		const dts = (): string[] => [...target.querySelectorAll('dt')].map((d) => d.textContent?.trim() ?? '');
		await render();
		expect(dts()).toContain('Angehalten');
		expect(dts()).not.toContain('Abgebrochen');
		expect(label()).toBe('Stand');
		expect(counts()).toBe('6\u00a0Ziele: 2\u00a0geschrieben · 0\u00a0Konflikte · 0\u00a0fehlgeschlagen · 4\u00a0ausstehend');
		expect(shown()).not.toContain('engine English');
		expect(shown()).toContain(tf('bulk.halt.storeAccessEnded', { provider: HOST }));
		expect(shown()).toContain('Bitte lynox im Chat, den Shop neu zu verbinden. Danach kannst du den Lauf hier fortsetzen.');
		if (component) unmount(component);
		component = undefined;
		setLocale('en');
		await render();
		expect(dts()).toContain('Halted');
		expect(dts()).not.toContain('Aborted');
		expect(shown()).not.toContain('engine English');
		expect(counts()).toBe('6\u00a0targets: 2\u00a0written · 0\u00a0conflicts · 0\u00a0failed · 4\u00a0pending');
		expect(shown()).toContain(tf('bulk.halt.storeAccessEnded', { provider: HOST }));
		expect(shown()).toContain('Ask lynox in the chat to connect the store again. Then you can continue the run here.');
	});

	it('names each class in the engine\'s order, a target taken back unwritten as before, apart from the ones taken back', () => {
		const one = { deselected: 1, invalid: 1, unchanged: 1, takenBack: 1, written: 1, conflict: 1, unclear: 1, failed: 1, settled: 1, open: 1 };
		expect(done(10, one, 'apply', 'writing')).toBe('10\u00a0Ziele: 1\u00a0herausgenommen · 1\u00a0ausgelassen · 1\u00a0unverändert · 1\u00a0geschrieben · 1\u00a0zurückgenommen · 1\u00a0wie\u00a0vorher · 1\u00a0Konflikt · 1\u00a0unklar,\u00a0ob\u00a0angekommen · 1\u00a0fehlgeschlagen · 1\u00a0ausstehend');
		expect(done(2, { settled: 1, conflict: 1 })).toBe('2\u00a0Ziele: 0\u00a0geschrieben · 1\u00a0wie\u00a0vorher · 1\u00a0Konflikt · 0\u00a0fehlgeschlagen');
		expect(done(3, { written: 1, conflict: 2 })).toBe('3\u00a0Ziele: 1\u00a0geschrieben · 2\u00a0Konflikte · 0\u00a0fehlgeschlagen');
	});

	it('keeps written, conflicts and failed at zero and leaves out every other empty class', () => {
		expect(done(2, { open: 2 }, 'apply', 'writing')).toBe('2\u00a0Ziele: 0\u00a0geschrieben · 0\u00a0Konflikte · 0\u00a0fehlgeschlagen · 2\u00a0ausstehend');
		expect(done(2, { unclear: 2 })).toBe('2\u00a0Ziele: 0\u00a0geschrieben · 0\u00a0Konflikte · 2\u00a0unklar,\u00a0ob\u00a0angekommen · 0\u00a0fehlgeschlagen');
	});

	it('calls the rest pending while the run may still write it, and with no result once it has ended, never not written', () => {
		expect(done(3, { written: 1, open: 2 }, 'apply', 'writing')).toBe('3\u00a0Ziele: 1\u00a0geschrieben · 0\u00a0Konflikte · 0\u00a0fehlgeschlagen · 2\u00a0ausstehend');
		for (const phase of ['done', 'aborted', 'undone'] as const) {
			expect(done(3, { written: 1, open: 2 }, 'apply', phase), phase).toBe('3\u00a0Ziele: 1\u00a0geschrieben · 0\u00a0Konflikte · 0\u00a0fehlgeschlagen · 2\u00a0ohne\u00a0Ergebnis');
		}
		// A run that ended before it wrote anything: the three zeros and the rest, with no result.
		expect(bulkHeadCounts(null, { kind: 'apply', phase: 'aborted', total: 4, applied: 0, conflicts: 0, failed: 0, haltKey: null, probe: null, haltReason: null, heads: { ...NONE, open: 4 } }, i18n))
			.toBe('4\u00a0Ziele: 0\u00a0geschrieben · 0\u00a0Konflikte · 0\u00a0fehlgeschlagen · 4\u00a0ohne\u00a0Ergebnis');
	});

	it('says a target taken back and one settled unwritten as two parts in EN too, each part one unit, and the parts add up to the targets', () => {
		const before = getLocale();
		onTestFinished(() => setLocale(before));
		setLocale('en');
		expect(done(3, { written: 1, takenBack: 1, settled: 1 })).toBe('3\u00a0targets: 1\u00a0written · 1\u00a0taken\u00a0back · 1\u00a0as\u00a0before · 0\u00a0conflicts · 0\u00a0failed');
		expect(done(3, { written: 1, takenBack: 1, settled: 1 }, 'undo')).toBe('3\u00a0targets: 1\u00a0taken\u00a0back · 1\u00a0restored · 1\u00a0as\u00a0before · 0\u00a0conflicts · 0\u00a0failed');
		const sum = (line: string): number => [...line.split(': ')[1]!.matchAll(/(\d+)\u00a0/g)].reduce((a, m) => a + Number(m[1]), 0);
		expect(sum(done(3, { written: 1, takenBack: 1, settled: 1 }))).toBe(3);
		// Each part is one unit: the line breaks only at „ · “, never inside a part.
		for (const part of done(3, { written: 1, takenBack: 1, settled: 1, unclear: 1 }).split(': ')[1]!.split(' · ')) expect(part).not.toContain(' ');
	});

	it('says arrival unclear in the singular and arrivals unclear in the plural in EN', () => {
		const before = getLocale();
		onTestFinished(() => setLocale(before));
		setLocale('en');
		expect(done(1, { unclear: 1 }, 'apply', 'writing')).toBe('1\u00a0target: 0\u00a0written · 0\u00a0conflicts · 1\u00a0arrival\u00a0unclear · 0\u00a0failed');
		expect(done(3, { unclear: 3 }, 'apply', 'writing')).toBe('3\u00a0targets: 0\u00a0written · 0\u00a0conflicts · 3\u00a0arrivals\u00a0unclear · 0\u00a0failed');
	});

	it('the conflicts paragraph counts the head\'s conflicts: a written target two loops raced on is not one lynox left as it was', () => {
		expect(bulkConflictsText({ conflicts: 1, heads: { ...NONE, written: 1 } }, i18n)).toBeNull();
		expect(bulkConflictsText({ conflicts: 1, heads: { ...NONE, conflict: 1 } }, i18n)).toBe(t('bulk.conflicts_one'));
		expect(bulkConflictsText({ conflicts: 2 }, i18n)).toBe(tf('bulk.conflicts', { n: '2' }));
	});

	it('an atomic run rolled back counts the failed target as before, apart from the ones taken back, and the page still says why it stopped', async () => {
		run = makeRun({
			phase: 'aborted', atomic: true, total: 10, changes: UPDATES(10), applied: 6, failed: 1, undone: 6, haltKey: 'atomicRolledBack', haltReason: 'atomicRolledBack',
			heads: { ...NONE, takenBack: 6, settled: 1, open: 3 },
		});
		await render();
		expect(counts()).toBe('10\u00a0Ziele: 0\u00a0geschrieben · 6\u00a0zurückgenommen · 1\u00a0wie\u00a0vorher · 0\u00a0Konflikte · 0\u00a0fehlgeschlagen · 3\u00a0ohne\u00a0Ergebnis');
		expect(shown()).toContain(t('bulk.halt.atomicRolledBack'));
	});

	it('an undo run names its writes as taken back, what was taken back from it as restored, and what it settled unwritten as before', () => {
		expect(done(3, { written: 2, takenBack: 1 }, 'undo')).toBe('3\u00a0Ziele: 2\u00a0zurückgenommen · 1\u00a0wiederhergestellt · 0\u00a0Konflikte · 0\u00a0fehlgeschlagen');
		expect(done(3, { written: 1, takenBack: 1, settled: 1 }, 'undo')).toBe('3\u00a0Ziele: 1\u00a0zurückgenommen · 1\u00a0wiederhergestellt · 1\u00a0wie\u00a0vorher · 0\u00a0Konflikte · 0\u00a0fehlgeschlagen');
		expect(done(3, { written: 3 }, 'undo')).toBe('3\u00a0Ziele: 3\u00a0zurückgenommen · 0\u00a0Konflikte · 0\u00a0fehlgeschlagen');
	});

	it('says one target in the singular', () => {
		expect(done(1, { written: 1 })).toBe('1\u00a0Ziel: 1\u00a0geschrieben · 0\u00a0Konflikte · 0\u00a0fehlgeschlagen');
		expect(bulkHeadCounts(null, { kind: 'apply', phase: 'previewed', total: 1, applied: 0, conflicts: 0, failed: 0, haltKey: null, probe: null, haltReason: null, heads: { ...NONE, open: 1 } }, i18n)).toBe('1\u00a0Ziel');
	});

	it('names only the targets before the run writes, the classes notwithstanding', () => {
		expect(bulkHeadCounts(null, { kind: 'apply', phase: 'previewed', total: 3, applied: 0, conflicts: 0, failed: 0, haltKey: null, probe: null, haltReason: null, heads: { ...NONE, deselected: 1, open: 2 } }, i18n)).toBe('3\u00a0Ziele');
	});

	it('moves the classes with each ask while the run writes', async () => {
		run = makeRun({ phase: 'writing', total: 3, changes: UPDATES(3), applied: 1, heads: { ...NONE, written: 1, open: 2 } });
		await render();
		expect(counts()).toBe('3\u00a0Ziele: 1\u00a0geschrieben · 0\u00a0Konflikte · 0\u00a0fehlgeschlagen · 2\u00a0ausstehend');
		run = { ...run, applied: 2, heads: { ...NONE, written: 2, open: 1 } };
		await pass(BULK_FOLLOW_MS);
		expect(counts()).toBe('3\u00a0Ziele: 2\u00a0geschrieben · 0\u00a0Konflikte · 0\u00a0fehlgeschlagen · 1\u00a0ausstehend');
	});

	it('moves the warning about an unclear send with the head while the run writes', async () => {
		run = makeRun({ phase: 'writing', total: 3, changes: UPDATES(3), heads: { ...NONE, open: 3 } });
		await render();
		expect(shown()).not.toContain(t('bulk.sent_unknown.one'));
		run = { ...run, failed: 1, sentUnknown: 1, heads: { ...NONE, unclear: 1, open: 2 } };
		await pass(BULK_FOLLOW_MS);
		expect(counts()).toBe('3\u00a0Ziele: 0\u00a0geschrieben · 0\u00a0Konflikte · 1\u00a0unklar,\u00a0ob\u00a0angekommen · 0\u00a0fehlgeschlagen · 2\u00a0ausstehend');
		expect(shown()).toContain(t('bulk.sent_unknown.one'));
	});
});

describe('a run taken back reads the same word everywhere', () => {
	it('names an undone run „taken back“ in EN, in its phase and in the head an older engine is counted by, each part one unit', async () => {
		const before = getLocale();
		setLocale('en');
		onTestFinished(() => setLocale(before));
		expect(t(bulkPhaseKey({ phase: 'undone', haltKey: null }))).toBe('taken back');
		run = makeRun({ kind: 'undo', sourceRunId: 'r0', phase: 'writing', total: 3, changes: UPDATES(3), applied: 1 });
		await render();
		expect(counts()).toBe('3 · taken\u00a0back\u00a01 · conflicts\u00a00 · failed\u00a00');
	});

	it('says taken back in EN wherever a sentence names the state a run or a target is in, and keeps each part of the older heads one unit', () => {
		const before = getLocale();
		setLocale('en');
		onTestFinished(() => setLocale(before));
		expect(t('bulk.halt.consentOutdated_more_undo')).toBe('lynox undoes nothing more in this run; what is already taken back stays as it is. This Shopify connection does not yet let lynox change {field}. Reconnect Shopify ({path}).');
		expect(t('bulk.halt.consentOutdated_more_undo_mandate')).toBe('lynox undoes nothing more in this run; what is already taken back stays as it is. This Shopify connection does not yet let lynox change {field}. This only changes when the owner of this instance reconnects Shopify; ask the owner to do so. The owner can then start the undo again.');
		expect(t('bulk.resume.kept_undo')).toBe('What is already taken back stays as it is. lynox undoes all remaining targets. Targets whose earlier content lynox may not send are left out, and so are targets where it is unclear whether an earlier send arrived.');
		expect(t('bulk.resume.kept_undo_capped')).toBe('What is already taken back stays as it is. lynox undoes the remaining targets up to the approved maximum. Targets whose earlier content lynox may not send are left out, and so are targets where it is unclear whether an earlier send arrived.');
		expect(t('bulk.resume.kept_undo_none')).toBe('No target is confirmed as taken back yet. lynox now undoes the remaining targets. Targets whose earlier content lynox may not send are left out, and so are targets where it is unclear whether an earlier send arrived.');
		expect(t('bulk.resume.kept_undo_none_capped')).toBe('No target is confirmed as taken back yet. lynox now undoes the remaining targets up to the approved maximum. Targets whose earlier content lynox may not send are left out, and so are targets where it is unclear whether an earlier send arrived.');
		expect(t('bulk.undone.sentence')).toBe('{n} targets have their previous value back. Taken back on {date} at {time}.');
		expect(t('bulk.undone.sentence_one')).toBe('1 target has its previous value back. Taken back on {date} at {time}.');
		expect(t('bulk.head.counts')).toBe('{n} · written\u00a0{a} · conflicts\u00a0{c} · failed\u00a0{f}');
		expect(t('bulk.head.counts_taken_out')).toBe('{n} · written\u00a0{a} · taken\u00a0out\u00a0{d} · conflicts\u00a0{c} · failed\u00a0{f}');
		setLocale('de');
		expect(t('bulk.head.counts')).toBe('{n} · geschrieben\u00a0{a} · Konflikte\u00a0{c} · fehlgeschlagen\u00a0{f}');
	});

	it('keeps the number and the word of the targets together before the parts and alone, in DE and EN', () => {
		const before = getLocale();
		onTestFinished(() => setLocale(before));
		for (const locale of ['de', 'en'] as const) {
			setLocale(locale);
			for (const key of ['bulk.heads.line', 'bulk.heads.line_one', 'bulk.heads.total', 'bulk.heads.total_one']) {
				const lead = t(key).split(':')[0]!;
				expect(lead, `${locale} ${key}`).toMatch(/^\{n}\u00a0/);
				expect(lead, `${locale} ${key}`).not.toContain(' ');
			}
		}
		// After the colon the parts may break, as each part is one unit of its own.
		setLocale('de');
		expect(tf('bulk.heads.line', { n: '16', parts: 'x' })).toBe('16\u00a0Ziele: x');
		setLocale('en');
		expect(tf('bulk.heads.line_one', { n: '1', parts: 'x' })).toBe('1\u00a0target: x');
	});
});

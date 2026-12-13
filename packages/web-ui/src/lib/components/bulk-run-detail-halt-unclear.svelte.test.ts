import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { BulkRunDetailData, BulkTarget, BulkHeads } from './bulk-runs.js';
import { bulkPhaseHasSuffix } from './bulk-runs.js';
import { t, tf, getLocale, setLocale } from '../i18n.svelte.js';

// A halted run's sentences on a target whose send has no clear answer (U-364):
// the halt names unclear targets apart from the ones that could not be written, the step "check
// the targets with an error in the preview" stands only where the preview marks one, an aborted run is
// called aborted, and the rest of a run with no way on has no result rather than being open.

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
			// `changed=1`: as the engine serves it, the changed targets, the written ones first, then
			// the ones with an error from the run (a read that failed in planning among them).
			const erred = (x: BulkTarget): number => Number(x.applied !== true && x.error !== null && (x.change !== 'invalid' || x.error === 'read_failed'));
			const list = /&changed=1$/.test(u)
				? allTargets.filter((x) => x.change !== 'unchanged').sort((a, b) => Number(b.written === true) - Number(a.written === true) || erred(b) - erred(a) || a.seq - b.seq)
				: allTargets;
			return reply({ targets: list.slice(off, off + targetLimits.at(-1)!) });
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


const shown = (): string => target.textContent ?? '';
const counts = (): string | null => target.querySelector('[data-testid="bulk-counts"]')?.textContent ?? null;
const UPDATES = (n: number) => ({ update: n, create: 0, delete: 0, unchanged: 0, invalid: 0 });
const NONE: BulkHeads = { deselected: 0, invalid: 0, unchanged: 0, takenBack: 0, written: 0, conflict: 0, unclear: 0, failed: 0, settled: 0, open: 0 };
const field = (seq: number, error: string | null = null): BulkTarget => ({
	seq, key: `https://demo.myshopify.com/products/${String(seq)}`, change: 'update', error, deselected: false,
	diff: { kind: 'fields', fields: [{ field: 'price', before: '12.00', after: '15' }] },
});
const unread = (seq: number, error: string): BulkTarget => ({ ...field(seq, error), diff: { kind: 'none' } });

/** A write run halted on its failure rate, with `f` targets failed now and `u` sends unclear in this pass. */
function halted(f: number, u: number, o: Partial<BulkRunDetailData> = {}): BulkRunDetailData {
	const total = o.total ?? f + u + 2;
	// A run halted on its failures is loaded whole: the engine serves every target.
	allTargets = Array.from({ length: total }, (_, i) => field(i));
	return makeRun({
		phase: 'writing', total, changes: UPDATES(total), haltKey: 'failureRate', haltReason: 'more than 5 % of the targets failed',
		probeConfirmed: true, maxTargets: total, failed: f + u, failedOnce: f, passUnclear: u, sentUnknown: u, failureLimit: 0,
		resumeOpen: 2 + f, resumeTries: 2 + f, resumeSends: 2 + f, heads: { ...NONE, failed: f, unclear: u, open: 2 }, ...o,
	});
}

describe('the halt on a target whose send is unclear', () => {
	let locale: ReturnType<typeof getLocale>;
	beforeEach(() => { locale = getLocale(); setLocale('de'); });
	afterEach(() => { setLocale(locale); });

	it('names one unclear target as unclear, not as one that could not be written', async () => {
		run = halted(0, 1);
		await render();
		expect(shown()).toContain('In diesem Durchgang blieb bei einem Ziel offen, ob die Änderung angekommen ist.');
		expect(shown()).not.toContain('liess sich ein Ziel nicht schreiben');
	});

	it('names several unclear targets with their number, never the limit', async () => {
		run = halted(0, 3);
		await render();
		expect(shown()).toContain('In diesem Durchgang blieb bei 3 Zielen offen, ob die Änderung angekommen ist.');
		expect(shown()).not.toContain('mehr als');
	});

	it('names failed and unclear targets apart, each in the singular where it is one', async () => {
		const cases: [number, number, string][] = [
			[2, 3, 'In diesem Durchgang liessen sich 2 Ziele nicht schreiben, und bei 3 blieb offen, ob die Änderung angekommen ist.'],
			[1, 3, 'In diesem Durchgang liess sich 1 Ziel nicht schreiben, und bei 3 blieb offen, ob die Änderung angekommen ist.'],
			[2, 1, 'In diesem Durchgang liessen sich 2 Ziele nicht schreiben, und bei 1 Ziel blieb offen, ob die Änderung angekommen ist.'],
			[1, 1, 'In diesem Durchgang liess sich 1 Ziel nicht schreiben, und bei 1 Ziel blieb offen, ob die Änderung angekommen ist.'],
		];
		for (const [f, u, said] of cases) {
			if (component) unmount(component);
			component = undefined;
			run = halted(f, u);
			await render();
			expect(shown(), `${String(f)}/${String(u)}`).toContain(said);
		}
	});

	it('says it in English too', async () => {
		setLocale('en');
		run = halted(0, 1);
		await render();
		expect(shown()).toContain('In this pass, it stayed unclear whether one change arrived.');
		unmount(component!);
		run = halted(2, 3);
		await render();
		expect(shown()).toContain('In this pass, 2 targets could not be written, and for 3 it stayed unclear whether the change arrived.');
	});

	it('counts a target still failed on its secret from an earlier pass as failed in this one (today)', async () => {
		// A resume leaves such a target failed, and the head counts it so: the halt sentence takes
		// the head's count. Pinned as it stands, not as it should be.
		run = halted(1, 1);
		await render();
		expect(shown()).toContain('In diesem Durchgang liess sich 1 Ziel nicht schreiben, und bei 1 Ziel blieb offen, ob die Änderung angekommen ist.');
	});

	it('keeps the sentence on a target that could not be written where no send is unclear, or the engine does not say', async () => {
		run = halted(1, 0);
		await render();
		expect(shown()).toContain(t('bulk.halt.failureRate_write0'));
		unmount(component!);
		run = halted(0, 1, { passUnclear: undefined });
		await render();
		expect(shown()).toContain(t('bulk.halt.failureRate_write0'));
	});
});

describe('the halt on three failures in a row', () => {
	it('keeps its sentence, unclear sends or not', async () => {
		run = halted(0, 3, { haltKey: 'consecutiveFailures', haltReason: 'three consecutive targets failed', failureLimit: 5 });
		await render();
		expect(shown()).toContain('Dreimal hintereinander liess sich ein Ziel nicht schreiben.');
	});
});

describe('the step to check the targets with an error', () => {
	it('stands only where the preview marks a target with a failure, in the singular for one and the plural for more', async () => {
		const step = t('bulk.halt.failures_before_write_one');
		const many = t('bulk.halt.failures_before_write');
		run = halted(1, 0);
		// A target recorded as applied shows no error, whatever a loop that lost its claim left on it.
		allTargets = [{ ...field(0, 'write_failed'), written: true, applied: true }, field(1), field(2)];
		await render();
		expect(shown()).not.toContain(step);
		expect(shown()).not.toContain(many);
		unmount(component!);
		// Two marked targets: the plural.
		allTargets = [unread(0, 'write_failed'), unread(1, 'write_failed'), field(2)];
		await render();
		expect(shown()).toContain(many);
		expect(shown()).not.toContain(step);
		unmount(component!);
		// A target with a diff shows its error under the diff, and is marked.
		allTargets = [{ ...field(0, 'write_failed'), written: true, applied: false }, field(1), field(2)];
		await render();
		expect(shown()).toContain(step);
		unmount(component!);
		allTargets = [unread(0, 'write_failed'), field(1), field(2)];
		await render();
		expect(shown()).toContain(step);
		unmount(component!);
		// A conflict or an unclear send is not a failure.
		allTargets = [unread(0, 'conflict'), unread(1, 'sent_unknown'), field(2)];
		await render();
		expect(shown()).not.toContain(step);
		expect(shown()).not.toContain(many);
	});

	it('counts a target left out after its second failed read, on a planned run halted on three failures in a row', async () => {
		const step = t('bulk.halt.consecutiveFailures_before');
		const planned = (o: Partial<BulkRunDetailData> = {}) => makeRun({
			phase: 'planned', total: 3, changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 3 },
			haltKey: 'consecutiveFailures', haltReason: 'three consecutive targets failed', ...o,
		});
		const leftOut = (seq: number, error: string): BulkTarget => ({ ...unread(seq, error), change: 'invalid' });
		run = planned();
		allTargets = [leftOut(0, 'read_failed'), leftOut(1, 'read_failed'), leftOut(2, 'read_failed')];
		await render();
		expect(shown()).toContain(step);
		unmount(component!);
		// Left out when it was planned, for another reason: not a failure.
		allTargets = [leftOut(0, 'redirect'), leftOut(1, 'redirect'), leftOut(2, 'redirect')];
		await render();
		expect(shown()).not.toContain(step);
		unmount(component!);
		// Loaded whole: the marked ones past the first page count too.
		run = planned({ total: 9, changes: { update: 6, create: 0, delete: 0, unchanged: 0, invalid: 3 } });
		allTargets = [...Array.from({ length: 6 }, (_, i) => field(i)), leftOut(6, 'read_failed'), leftOut(7, 'read_failed'), leftOut(8, 'read_failed')];
		await render();
		expect(shown()).toContain(step);
	});

	it('loads every target of a run halted on its failures, so a marked one past the first page counts', async () => {
		run = halted(1, 0, { total: 12, changes: UPDATES(12), heads: { ...NONE, failed: 1, open: 11 } });
		allTargets = [...Array.from({ length: 10 }, (_, i) => field(i)), unread(10, 'write_failed'), field(11)];
		await render();
		expect(shown()).toContain(t('bulk.halt.failures_before_write_one'));
		expect(target.textContent).toContain('/products/11');
	});

	it('loads every target of an approved run halted on its failures, so a marked one past the first page counts', async () => {
		run = halted(1, 0, { phase: 'approved', total: 12, changes: UPDATES(12), heads: { ...NONE, failed: 1, open: 11 } });
		allTargets = [...Array.from({ length: 10 }, (_, i) => field(i)), unread(10, 'write_failed'), field(11)];
		await render();
		expect(shown()).toContain(t('bulk.halt.failures_before_write_one'));
		expect(target.textContent).toContain('/products/11');
	});

	for (const haltKey of ['failureRate', 'consecutiveFailures'] as const) {
		it(`does not load an aborted run halted on ${haltKey} whole, and opens it on the targets it wrote, then the failed one`, async () => {
			run = halted(1, 0, { phase: 'aborted', haltKey, total: 12, changes: UPDATES(12), applied: 3, heads: { ...NONE, written: 3, failed: 1, open: 8 } });
			const wrote = new Set([7, 8, 11]);
			allTargets = [...Array.from({ length: 10 }, (_, i) => ({ ...field(i), written: wrote.has(i) })), unread(10, 'write_failed'), { ...field(11), written: true }];
			await render();
			const keys = [...target.querySelectorAll('tbody tr, [role="row"]')].map((row) => /\/products\/(\d+)/.exec(row.textContent ?? '')?.[1]).filter((k) => k !== undefined);
			// The failed target past the first page in plan order (10) stands right after the written ones.
			expect(keys.slice(0, 4)).toEqual(['7', '8', '11', '10']);
			expect(target.querySelector('[data-testid="bulk-target-error"]')).not.toBeNull();
			const asked = vi.mocked(fetch).mock.calls.map(([u]) => String(u)).filter((u) => /\/targets\?/.test(u));
			// One first page of the changed targets, the written ones first; never the whole run.
			expect(asked).toHaveLength(1);
			expect(asked[0]).toMatch(/\/bulk\/runs\/r1\/targets\?offset=0&limit=6&changed=1$/);
			expect(target.textContent).not.toContain('/products/9');
			// An ended run offers no step to check its failed targets.
			expect(shown()).not.toContain(t('bulk.halt.failures_before_write'));
			expect(shown()).not.toContain(t('bulk.halt.failures_before_write_one'));
		});
	}
});

describe('an aborted run', () => {
	it('is called aborted over its cause and in the list, not halted', async () => {
		run = makeRun({ phase: 'aborted', total: 4, changes: UPDATES(4), haltKey: 'mandateEnded', haltReason: 'the access that planned this run has ended before it was approved', heads: { ...NONE, open: 4 } });
		await render();
		const dt = [...target.querySelectorAll('dt')].map((d) => d.textContent);
		expect(dt).toContain('Abgebrochen');
		expect(dt).not.toContain('Angehalten');
		// It ended before its approval: no step is marked (U-342).
		expect([...target.querySelectorAll('li[aria-current="step"]')]).toEqual([]);
		expect(bulkPhaseHasSuffix({ phase: 'aborted', haltKey: 'mandateEnded', haltReason: 'x' })).toBe(false);
		expect(bulkPhaseHasSuffix({ phase: 'aborted', haltKey: 'stoppedByOwner', haltReason: 'x' })).toBe(false);
		expect(bulkPhaseHasSuffix({ phase: 'writing', haltKey: 'mandateEnded', haltReason: 'x' })).toBe(true);
		const locale = getLocale();
		setLocale('en');
		try {
			expect(t('bulk.head.aborted')).toBe('Aborted');
			expect(t('bulk.phase.aborted')).toBe('aborted');
		} finally { setLocale(locale); }
	});
});

describe('a run halted with no way on', () => {
	it('gives its rest no result, as an ended run, while a run that can go on keeps it pending', async () => {
		run = makeRun({ phase: 'writing', total: 3, changes: UPDATES(3), applied: 1, haltKey: 'checksum', haltReason: 'the run changed since it was approved', probeConfirmed: true, heads: { ...NONE, written: 1, open: 2 } });
		await render();
		expect(shown()).toContain(t('bulk.resume.none'));
		expect(counts()).toBe('3\u00a0Ziele: 1\u00a0geschrieben · 0\u00a0Konflikte · 0\u00a0fehlgeschlagen · 2\u00a0ohne\u00a0Ergebnis');
		unmount(component!);
		run = { ...run, haltKey: 'unavailable', haltReason: 'unavailable', resumeOpen: 2, resumeTries: 2, resumeSends: 2 };
		await render();
		expect(counts()).toBe('3\u00a0Ziele: 1\u00a0geschrieben · 0\u00a0Konflikte · 0\u00a0fehlgeschlagen · 2\u00a0ausstehend');
	});
});

describe('the halt on a refused write', () => {
	it('loads the run whole after more than a first page was written, so the refused target the halt names stands in the list', async () => {
		// Eight targets written in an earlier pass; the next pass's first write, to target 8, was refused.
		const total = 12;
		allTargets = [...Array.from({ length: 8 }, (_, i) => ({ ...field(i), written: true })), { ...field(8, 'forbidden'), sendUnclear: false }, field(9), field(10), field(11)];
		run = makeRun({
			phase: 'writing', total, changes: UPDATES(total), haltKey: 'forbiddenWrite', haltReason: 'the host refused to let lynox write (HTTP 403) and did not say why',
			probeConfirmed: true, maxTargets: total, applied: 8, failed: 1, failedOnce: 1, failureLimit: 0,
			resumeOpen: 4, resumeTries: 4, resumeSends: 4, heads: { ...NONE, written: 8, failed: 1, open: 3 },
		});
		await render();
		const asked = vi.mocked(fetch).mock.calls.map(([u]) => String(u)).filter((u) => /\/targets\?/.test(u));
		// Every target in one ask from the start, not a first page of six of the changed ones.
		expect(asked).toHaveLength(1);
		expect(asked[0]).toMatch(/\/bulk\/runs\/r1\/targets\?offset=0&limit=\d+$/);
		expect(Number(/limit=(\d+)/.exec(asked[0]!)?.[1])).toBeGreaterThanOrEqual(total);
		expect(target.textContent).toContain('/products/8');
		expect([...target.querySelectorAll('[data-testid="bulk-target-error"]')].map((e) => e.textContent)).toEqual([t('bulk.target_error.forbidden')]);
	});
});

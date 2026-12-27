import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { BulkRunDetailData, BulkTarget, BulkHeads } from './bulk-runs.js';
import { bulkTargetErrorText } from './bulk-runs.js';
import { t, getLocale, setLocale } from '../i18n.svelte.js';

// A target with no diff to show shows its error as a sentence, in German and in English, never
// as the engine's code; a code the page does not know reads as a neutral sentence.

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


const shown = (): string => target.textContent ?? '';
const UPDATES = (n: number) => ({ update: n, create: 0, delete: 0, unchanged: 0, invalid: 0 });
const NONE: BulkHeads = { deselected: 0, invalid: 0, unchanged: 0, takenBack: 0, written: 0, conflict: 0, unclear: 0, failed: 0, settled: 0, open: 0 };
const field = (seq: number, error: string | null = null): BulkTarget => ({
	seq, key: `https://demo.myshopify.com/products/${String(seq)}`, change: 'update', error, deselected: false,
	diff: { kind: 'fields', fields: [{ field: 'price', before: '12.00', after: '15' }] },
});
const unread = (seq: number, error: string): BulkTarget => ({ ...field(seq, error), diff: { kind: 'none' } });

/** A write run halted on its failures: the engine serves every target, the ones given first. */
function writeRun(targets: BulkTarget[]): BulkRunDetailData {
	allTargets = [...targets, field(targets.length)];
	const total = allTargets.length;
	return makeRun({
		phase: 'writing', total, changes: UPDATES(total), haltKey: 'failureRate', haltReason: 'more than 5 % of the targets failed',
		probeConfirmed: true, maxTargets: total, failed: 1, failedOnce: 1, failureLimit: 0,
		resumeOpen: total - 1, resumeTries: total - 1, resumeSends: total - 1, heads: { ...NONE, failed: 1, open: total - 1 },
	});
}

/** A planned run halted while it read, with targets still unread. */
function planningRun(targets: BulkTarget[]): BulkRunDetailData {
	allTargets = [...targets, field(targets.length)];
	const total = allTargets.length;
	return makeRun({
		phase: 'planned', total, changes: UPDATES(total), haltKey: 'consecutiveFailures', haltReason: 'three consecutive targets failed',
	});
}

const errorTexts = (): string[] => [...target.querySelectorAll('[data-testid="bulk-target-error"]')].map((e) => e.textContent ?? '');

const SENTENCES: Record<string, { de: string; en: string }> = {
	read_failed: { de: 'lynox konnte dieses Ziel nicht lesen.', en: 'lynox could not read this target.' },
	write_failed: { de: 'Beim Schreiben dieses Ziels kam ein Fehler zurück. Ob die Änderung trotzdem angekommen ist, ist offen. Sieh beim Anbieter nach.', en: 'Writing this target returned an error. Whether the change arrived anyway is unclear. Check at the provider.' },
	// U-551 N2: a 403 to one target after the pass wrote others; the change did not arrive, whatever a settle did.
	forbidden: { de: 'Der Anbieter hat das Schreiben abgelehnt (HTTP 403) und sagt nicht, warum. Die Änderung ist nicht angekommen.', en: 'The provider refused the write (HTTP 403) and does not say why. The change did not arrive.' },
	path_changed: { de: 'Der Ort dieses Ziels hat sich seit dem Lesen geändert. lynox hat es nicht geschrieben.', en: 'Where this target lives changed since it was read. lynox did not write it.' },
	redirect: { de: 'Der Anbieter hat mit einer Weiterleitung geantwortet. lynox folgt keiner Weiterleitung. Ob die Änderung angekommen ist, ist offen. lynox sendet sie nicht noch einmal. Sieh beim Anbieter nach.', en: 'The provider answered with a redirect. lynox never follows one. Whether the change arrived is unclear. lynox does not send it again. Check at the provider.' },
	secret: { de: 'Die Anfrage hätte etwas enthalten, das wie ein Passwort oder Schlüssel aussieht. lynox hat sie nicht gesendet.', en: 'The request would have carried something that looks like a password or key. lynox did not send it.' },
	conflict: { de: 'Dieses Ziel stand beim Nachsehen anders da als erwartet. lynox hat es so gelassen.', en: 'This target looked different than expected when lynox checked it. lynox left it as it was.' },
	sent_unknown: { de: 'Offen, ob die Änderung angekommen ist. lynox sendet sie nicht noch einmal. Sieh beim Anbieter nach.', en: 'Unclear whether the change arrived. lynox does not send it again. Check at the provider.' },
};
// Where the engine says no send to the target is unclear: the change did not arrive.
const NOT_ARRIVED: Record<string, { de: string; en: string }> = {
	write_failed: { de: 'Das Schreiben dieses Ziels ist gescheitert. Die Änderung ist nicht angekommen.', en: 'Writing this target failed. The change did not arrive.' },
	redirect: { de: 'Der Anbieter hat mit einer Weiterleitung geantwortet. lynox folgt keiner Weiterleitung. Die Änderung ist nicht angekommen.', en: 'The provider answered with a redirect. lynox never follows one. The change did not arrive.' },
};
// A failed write on a local run, where no send is ever refused: it points to the target, not to a provider.
const LOCAL_WRITE_FAILED = { de: 'Beim Schreiben dieses Ziels kam ein Fehler zurück. Ob die Änderung trotzdem gespeichert ist, ist offen. Sieh im Ziel nach.', en: 'Writing this target returned an error. Whether the change was saved anyway is unclear. Check the target.' };
const OTHER = { de: 'Bei diesem Ziel ist etwas schiefgegangen.', en: 'Something went wrong with this target.' };
const WRITE_CODES = ['write_failed', 'forbidden', 'path_changed', 'redirect', 'secret', 'conflict', 'sent_unknown'] as const;

describe('the error of a target, in the preview', () => {
	let locale: ReturnType<typeof getLocale>;
	beforeEach(() => { locale = getLocale(); setLocale('de'); });
	afterEach(() => { setLocale(locale); });

	for (const lang of ['de', 'en'] as const) {
		for (const code of WRITE_CODES) {
			it(`says ${code} on a write run as its own sentence in ${lang}, not as the code`, async () => {
				setLocale(lang);
				run = writeRun([unread(0, code)]);
				await render();
				expect(errorTexts()).toEqual([SENTENCES[code]![lang]]);
				if (code.includes('_')) expect(shown()).not.toContain(code);
				expect(errorTexts()[0]).not.toBe(code);
			});
		}

		it(`says a read that failed in planning as its own sentence in ${lang}, not as the code`, async () => {
			setLocale(lang);
			run = planningRun([unread(0, 'read_failed')]);
			await render();
			expect(errorTexts()).toEqual([SENTENCES['read_failed']![lang]]);
			expect(shown()).not.toContain('read_failed');
		});

		it(`says a code the page does not know as a neutral sentence in ${lang}, never as the code`, async () => {
			setLocale(lang);
			run = writeRun([unread(0, 'quota_exceeded'), unread(1, 'toString'), unread(2, 'other')]);
			await render();
			expect(errorTexts()).toEqual([OTHER[lang], OTHER[lang], OTHER[lang]]);
			expect(shown()).not.toContain('quota_exceeded');
			expect(shown()).not.toContain('toString');
		});
	}

	it('gives every code its own sentence, apart from the neutral one and from each other', () => {
		const i18n = { t };
		for (const lang of ['de', 'en'] as const) {
			setLocale(lang);
			const said = [
				...Object.keys(SENTENCES).map((c) => bulkTargetErrorText({ error: c }, false, i18n)),
				...Object.keys(NOT_ARRIVED).map((c) => bulkTargetErrorText({ error: c, sendUnclear: false }, false, i18n)),
				bulkTargetErrorText({ error: 'write_failed' }, true, i18n),
			];
			expect(new Set(said).size).toBe(said.length);
			expect(said).not.toContain(bulkTargetErrorText({ error: 'quota_exceeded' }, false, i18n));
			expect(said.every((s) => !s.startsWith('bulk.'))).toBe(true);
		}
	});

	for (const lang of ['de', 'en'] as const) {
		it(`says the error of a target with a diff under its diff in ${lang}`, async () => {
			// A diff alone would read as written or still to write (U-424).
			setLocale(lang);
			run = writeRun([field(0, 'write_failed'), field(1, 'conflict'), field(2, 'sent_unknown')]);
			await render();
			expect(errorTexts()).toEqual([SENTENCES['write_failed']![lang], SENTENCES['conflict']![lang], SENTENCES['sent_unknown']![lang]]);
			const row = target.querySelector('tbody tr')!;
			const after = row.querySelector('[data-testid="bulk-after"]')!;
			const said = row.querySelector('[data-testid="bulk-target-error"]')!;
			// Under the diff: the sentence follows the diff's value in the row.
			expect(after.compareDocumentPosition(said) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
			expect(shown()).not.toContain('write_failed');
		});
	}

	for (const lang of ['de', 'en'] as const) {
		for (const code of ['write_failed', 'redirect'] as const) {
			it(`says ${code} as not arrived in ${lang} only where no send to the target is unclear`, async () => {
				setLocale(lang);
				run = writeRun([
					{ ...unread(0, code), sendUnclear: false },
					{ ...unread(1, code), sendUnclear: true },
					{ ...field(2, code), written: true, sendUnclear: false },
					{ ...field(3, code), written: true, sendUnclear: true },
				]);
				await render();
				expect(errorTexts()).toEqual([NOT_ARRIVED[code]![lang], SENTENCES[code]![lang], NOT_ARRIVED[code]![lang], SENTENCES[code]![lang]]);
			});
		}
	}

	for (const lang of ['de', 'en'] as const) {
		it(`says a failed write on a local run as open in ${lang}, pointing to the target, not to a provider, also with no unclear send`, async () => {
			setLocale(lang);
			run = { ...writeRun([
				{ ...unread(0, 'write_failed'), sendUnclear: true },
				unread(1, 'write_failed'),
				{ ...unread(2, 'write_failed'), sendUnclear: false },
				unread(3, 'path_changed'),
			]), targetSystem: 'data_store' };
			await render();
			// A local writer may throw after it wrote, and that send is counted as refused: no unclear
			// send does not mean the change did not arrive there.
			expect(errorTexts()).toEqual([LOCAL_WRITE_FAILED[lang], LOCAL_WRITE_FAILED[lang], LOCAL_WRITE_FAILED[lang], SENTENCES['path_changed']![lang]]);
		});
	}

	// A send left open that a rollback or an undo settled since: the target stands as before,
	// whether the send arrived or not, so the row says so instead of leaving it open (U-424). On
	// a local run as on an external one.
	const SETTLED: Record<string, { de: string; en: string }> = {
		write_failed: {
			de: 'Beim Schreiben dieses Ziels kam ein Fehler zurück. Jetzt steht es wieder wie vor dem Lauf.',
			en: 'Writing this target returned an error. It is now back as it was before the run.',
		},
		redirect: {
			de: 'Der Anbieter hat mit einer Weiterleitung geantwortet, und lynox folgt keiner Weiterleitung. Jetzt steht das Ziel wieder wie vor dem Lauf.',
			en: 'The provider answered with a redirect, and lynox does not follow redirects. The target is now back as it was before the run.',
		},
		sent_unknown: {
			de: 'Offen war, ob die Änderung angekommen ist. Jetzt steht das Ziel wieder wie vor dem Lauf.',
			en: 'It was unclear whether the change arrived. The target is now back as it was before the run.',
		},
	};
	for (const lang of ['de', 'en'] as const) {
		it(`says a target whose open send a rollback settled stands as before the run in ${lang}, not as open`, async () => {
			setLocale(lang);
			run = writeRun([
				{ ...field(0, 'write_failed'), written: true, applied: false, undone: true, sendUnclear: true },
				{ ...unread(1, 'redirect'), applied: false, undone: true, sendUnclear: true },
				{ ...field(2, 'sent_unknown'), written: true, applied: false, undone: true, sendUnclear: true },
				// Not settled: still open.
				{ ...field(3, 'write_failed'), written: true, applied: false, sendUnclear: true },
			]);
			await render();
			expect(errorTexts()).toEqual([SETTLED['write_failed']![lang], SETTLED['redirect']![lang], SETTLED['sent_unknown']![lang], SENTENCES['write_failed']![lang]]);
		});

		it(`says a settled failed write on a local run stands as before the run in ${lang}, not as open in the target`, async () => {
			setLocale(lang);
			run = { ...writeRun([{ ...field(0, 'write_failed'), written: true, applied: false, undone: true, sendUnclear: false }]), targetSystem: 'data_store' };
			await render();
			expect(errorTexts()).toEqual([SETTLED['write_failed']![lang]]);
		});

		// Every send refused, then an undo settled the target: the settled sentence comes before
		// the one that says the change did not arrive.
		it(`says a settled target with no unclear send stands as before the run in ${lang}, not as not arrived`, async () => {
			setLocale(lang);
			run = writeRun([
				{ ...field(0, 'write_failed'), written: true, applied: false, undone: true, sendUnclear: false },
				{ ...unread(1, 'redirect'), applied: false, undone: true, sendUnclear: false },
			]);
			await render();
			expect(errorTexts()).toEqual([SETTLED['write_failed']![lang], SETTLED['redirect']![lang]]);
		});
	}

	// A finished undo found the target as before while the run's own send may still land (U-883):
	// the owner meant the change gone, so the row says how to take it back if it arrives.
	const UNDO_UNCHANGED: Record<string, { de: string; en: string }> = {
		write_failed: {
			de: 'Beim Schreiben dieses Ziels kam ein Fehler zurück. Die Rücknahme fand dort noch den alten Wert. Die Änderung kann aber noch ankommen. Sieh beim Anbieter nach. Steht sie dort, nimm den Lauf noch einmal zurück.',
			en: 'Writing this target returned an error. The undo still found the old value there. The change may still arrive. Check at the provider. If it is there, undo the run again.',
		},
		redirect: {
			de: 'Der Anbieter hat mit einer Weiterleitung geantwortet, und lynox folgt keiner Weiterleitung. Die Rücknahme fand dort noch den alten Wert. Die Änderung kann aber noch ankommen. Sieh beim Anbieter nach. Steht sie dort, nimm den Lauf noch einmal zurück.',
			en: 'The provider answered with a redirect, and lynox does not follow redirects. The undo still found the old value there. The change may still arrive. Check at the provider. If it is there, undo the run again.',
		},
		sent_unknown: {
			de: 'Offen, ob die Änderung angekommen ist. Die Rücknahme fand dort noch den alten Wert. Die Änderung kann aber noch ankommen. Sieh beim Anbieter nach. Steht sie dort, nimm den Lauf noch einmal zurück.',
			en: 'Unclear whether the change arrived. The undo still found the old value there. The change may still arrive. Check at the provider. If it is there, undo the run again.',
		},
	};
	const AFTER_UNDO_BOX = {
		de: 'Bei einem Ziel ist offen, ob die Änderung beim Anbieter angekommen ist. Die Sendung blieb ohne klare Antwort. lynox sendet sie nicht noch einmal, sonst könnte die Änderung doppelt ankommen. Die Rücknahme dieses Laufs ist fertig, die Änderung kann aber noch ankommen. Sieh beim Anbieter nach. Steht sie dort, nimm den Lauf noch einmal zurück.',
		en: 'For one target it is unclear whether the change reached the provider. The send got no clear answer. lynox does not send it again, or the change could arrive twice. The undo of this run has finished, but the change may still arrive. Check at the provider. If it is there, undo the run again.',
	};
	/** A write run after a finished undo that left one target unclear. */
	function undoneRun(targets: BulkTarget[]): BulkRunDetailData {
		allTargets = targets;
		const total = targets.length;
		return makeRun({
			phase: 'done', total, changes: UPDATES(total), applied: total - 1, sentUnknown: 1, undone: total - 1, undoFinished: true,
			probeConfirmed: true, maxTargets: total, heads: { ...NONE, takenBack: total - 1, unclear: 1 },
		});
	}
	for (const lang of ['de', 'en'] as const) {
		it(`says a target a finished undo found unchanged, with a send that may still land, and the way back, in ${lang}`, async () => {
			setLocale(lang);
			run = undoneRun([
				{ ...field(0, 'write_failed'), written: true, applied: false, undone: false, sendUnclear: true, undoFoundBefore: true },
				{ ...unread(1, 'redirect'), applied: false, undone: false, sendUnclear: true, undoFoundBefore: true },
				{ ...field(2, 'sent_unknown'), written: true, applied: false, undone: false, sendUnclear: true, undoFoundBefore: true },
				// Without the mark: the sentence that only leaves it open.
				{ ...field(3, 'write_failed'), written: true, applied: false, undone: false, sendUnclear: true },
				// Taken back since: the settled sentence comes first.
				{ ...field(4, 'write_failed'), written: true, applied: false, undone: true, sendUnclear: true, undoFoundBefore: true },
			]);
			await render();
			expect(errorTexts()).toEqual([UNDO_UNCHANGED['write_failed']![lang], UNDO_UNCHANGED['redirect']![lang], UNDO_UNCHANGED['sent_unknown']![lang], SENTENCES['write_failed']![lang], SETTLED['write_failed']![lang]]);
			// The box over the run says the same way back, not to plan the run again.
			const box = target.querySelector('[data-testid="bulk-sent-unknown"]')!;
			expect(box.textContent).toBe(AFTER_UNDO_BOX[lang]);
			expect(box.textContent).not.toContain(lang === 'de' ? 'neu zu planen' : 'plan the run again');
		});
	}

	it('keeps the open sentence for a marked target on a local run, recorded as applied, or of another code', () => {
		const i18n = { t };
		setLocale('de');
		expect(bulkTargetErrorText({ error: 'write_failed', sendUnclear: true, undoFoundBefore: true }, true, i18n)).toBe(LOCAL_WRITE_FAILED.de);
		expect(bulkTargetErrorText({ error: 'write_failed', sendUnclear: true, applied: true, undoFoundBefore: true }, false, i18n)).toBe(SENTENCES['write_failed']!.de);
		expect(bulkTargetErrorText({ error: 'conflict', undoFoundBefore: true }, false, i18n)).toBe(SENTENCES['conflict']!.de);
		expect(bulkTargetErrorText({ error: 'forbidden', sendUnclear: false, undoFoundBefore: true }, false, i18n)).toBe(SENTENCES['forbidden']!.de);
	});

	it('keeps the sentence of a code a settle does not touch, and of a target recorded as applied', () => {
		const i18n = { t };
		setLocale('de');
		expect(bulkTargetErrorText({ error: 'conflict', undone: true, applied: false }, false, i18n)).toBe(SENTENCES['conflict']!.de);
		// A refused write never arrived: a rollback after it leaves its sentence as it is.
		expect(bulkTargetErrorText({ error: 'forbidden', undone: true, applied: false, sendUnclear: false }, false, i18n)).toBe(SENTENCES['forbidden']!.de);
		expect(bulkTargetErrorText({ error: 'write_failed', undone: true, applied: true, sendUnclear: true }, false, i18n)).toBe(SENTENCES['write_failed']!.de);
	});

	it('says the other codes the same whether or not a send to the target is unclear', async () => {
		const others = ['read_failed', 'forbidden', 'path_changed', 'secret', 'conflict', 'sent_unknown'] as const;
		run = writeRun(others.flatMap((c, i) => [{ ...unread(2 * i, c), sendUnclear: false }, { ...unread(2 * i + 1, c), sendUnclear: true }]));
		await render();
		expect(errorTexts()).toEqual(others.flatMap((c) => [SENTENCES[c]!.de, SENTENCES[c]!.de]));
	});

	it('says the error of a target sent to and not recorded, under its diff', async () => {
		// The engine calls such a target written: the run may have changed it. Its error is its own.
		run = writeRun([{ ...field(0, 'sent_unknown'), written: true, applied: false, sendUnclear: true }, { ...field(1, 'write_failed'), written: true, applied: false, sendUnclear: false }]);
		await render();
		expect(errorTexts()).toEqual([SENTENCES['sent_unknown']!.de, NOT_ARRIVED['write_failed']!.de]);
	});

	it('says no error on a target recorded as applied, where a loop that lost its claim can have left one', async () => {
		run = writeRun([{ ...field(0, 'conflict'), written: true, applied: true }, { ...field(1, 'write_failed'), written: true, applied: true, sendUnclear: false }, { ...field(2, 'write_failed'), applied: false }]);
		await render();
		expect(errorTexts()).toEqual([SENTENCES['write_failed']!.de]);
		expect(shown()).not.toContain(SENTENCES['conflict']!.de);
	});

	it('says the error of a target from an engine that does not say whether it was applied, as possibly arrived', async () => {
		run = writeRun([{ ...field(0, 'write_failed'), written: true }, { ...unread(1, 'redirect') }]);
		await render();
		expect(errorTexts()).toEqual([SENTENCES['write_failed']!.de, SENTENCES['redirect']!.de]);
	});

	it('shows a target left out at planning by its reason, not by this sentence', async () => {
		run = planningRun([{ ...unread(0, 'read_failed'), change: 'invalid' }]);
		await render();
		expect(errorTexts()).toEqual([]);
		expect(shown()).toContain(t('bulk.invalid.read_failed'));
	});
});

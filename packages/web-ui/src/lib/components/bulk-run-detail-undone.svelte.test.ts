import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, tf, getLocale, setLocale } from '../i18n.svelte.js';
import type { BulkRunDetailData, BulkTarget } from './bulk-runs.js';

// The page of a run an undo took back: it reads as the list reads it („zurückgenommen“), says when
// and how many targets have their value back, links the undo, and greys the values that are no
// longer live. Before, the chip said „fertig“ and the after-values stayed green.

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

const fieldsDiff = (before: string, after: string): BulkTarget['diff'] =>
	({ kind: 'fields', fields: [{ field: 'seo_title', before, after }] }) as BulkTarget['diff'];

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
const written = (seq: number, undone: boolean): BulkTarget =>
	({ seq, key: `gid://shopify/Product/${seq}`, change: 'update', diff: fieldsDiff('', `Neu ${seq}`), error: null, deselected: false, written: true, undone }) as BulkTarget;

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let run: BulkRunDetailData;
let targets: BulkTarget[];
let opened: string[];

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	run = makeRun();
	targets = [written(1, true), written(2, true)];
	opened = [];
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
		if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
		// `changed=1`: as the engine serves it, the changed targets, the written ones first.
		const page = /\/targets\?offset=(\d+)&limit=(\d+)(&changed=1)?$/.exec(u);
		if (page) return reply({ targets: (page[3] ? targets.filter((x) => x.change !== 'unchanged').sort((a, b) => Number(b.written === true) - Number(a.written === true) || a.seq - b.seq) : targets).slice(Number(page[1]), Number(page[1]) + Number(page[2])) });
		return reply(run);
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
});

async function render(): Promise<void> {
	const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
	component = mount(BulkRunDetail, { target, props: { runId: 'r1', onBack: () => {}, onOpen: (id: string) => opened.push(id) } });
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

const current = (): string | undefined => target.querySelector('[aria-current="step"]')?.textContent?.trim();
const afters = (): HTMLElement[] => [...target.querySelectorAll<HTMLElement>('[data-testid="bulk-after"]')];

describe('an undone run’s page', () => {
	it('shows the same chip as the list (bulk.phase.undone), not „fertig“', async () => {
		await render();
		// The list renders `bulk.phase.${run.phase}` (BulkRunsView); the detail's current step must say the same.
		expect(current()).toBe(t(`bulk.phase.${run.phase}`));
		expect(current()).not.toBe(t('bulk.step.done'));
	});

	it('a run that is done still reads „fertig“', async () => {
		run = makeRun({ phase: 'done', undone: 0, undoneBy: null });
		targets = [written(1, false), written(2, false)];
		await render();
		expect(current()).toBe(t('bulk.step.done'));
		expect(target.querySelector('[data-testid="bulk-undone"]')).toBeNull();
		expect(afters().every((el) => el.classList.contains('text-success'))).toBe(true);
	});

	it('greys the after-values the undo took back, and only those', async () => {
		targets = [written(1, true), written(2, false)];
		await render();
		const [taken, live] = afters();
		expect(taken!.classList.contains('text-text-subtle')).toBe(true);
		expect(taken!.classList.contains('text-success')).toBe(false);
		expect(live!.classList.contains('text-success')).toBe(true);
	});

	it('greys a target the owner took out before the write: on a run taken back it was never live', async () => {
		const out = { ...written(3, false), written: false, deselected: true } as BulkTarget;
		targets = [written(1, true), out];
		await render();
		const [, never] = afters();
		expect(never!.classList.contains('text-text-subtle')).toBe(true);
		expect(never!.classList.contains('text-success')).toBe(false);
	});

	it('on a run that is only done, a target taken out keeps its colour', async () => {
		run = makeRun({ phase: 'done', undone: 0, undoneBy: null });
		targets = [written(1, false), { ...written(3, false), written: false, deselected: true } as BulkTarget];
		await render();
		expect(afters()[1]!.classList.contains('text-success')).toBe(true);
	});

	it('shows the before-value of a target taken back as the value that holds again, not struck out; a live one tinted, not struck', async () => {
		const back = { ...written(1, true), diff: fieldsDiff('Alt 1', 'Neu 1') } as BulkTarget;
		const live = { ...written(2, false), diff: fieldsDiff('Alt 2', 'Neu 2') } as BulkTarget;
		const text = { ...written(3, true), diff: { kind: 'text', from: 0, removed: ['Alt 3'], added: ['Neu 3'] } } as BulkTarget;
		const liveText = { ...written(4, false), diff: { kind: 'text', from: 0, removed: ['Alt 4'], added: ['Neu 4'] } } as BulkTarget;
		targets = [back, live, text, liveText];
		await render();
		const befores = [...target.querySelectorAll<HTMLElement>('[data-testid="bulk-before"]')];
		expect(befores.map((el) => [el.tagName, el.textContent?.trim()])).toEqual([['SPAN', 'Alt 1'], ['DEL', 'Alt 2'], ['SPAN', 'Alt 3'], ['DEL', '- Alt 4']]);
		expect(['no-underline', 'bg-danger/10', 'dark:bg-danger/20'].every((c) => befores[3]!.classList.contains(c))).toBe(true);
		expect(befores[0]!.classList.contains('text-text')).toBe(true);
		expect(befores[0]!.classList.contains('text-danger')).toBe(false);
		expect(befores[1]!.classList.contains('text-danger')).toBe(true);
		// Marked by a tint, not struck: a line through a „1“ reads as „4“.
		expect(['no-underline', 'bg-danger/10', 'dark:bg-danger/20'].every((c) => befores[1]!.classList.contains(c))).toBe(true);
		expect(befores[2]!.classList.contains('text-text')).toBe(true);
	});

	// A text diff on a target taken back: neither line carries a sign, the line that holds again in
	// the normal colour, the one that no longer holds grey (as a field diff reads, U-228).
	it('shows the lines of a text diff taken back without a sign, and keeps the signs on a live one', async () => {
		const text = { ...written(3, true), diff: { kind: 'text', from: 0, removed: ['Alt 3'], added: ['Neu 3'] } } as BulkTarget;
		const liveText = { ...written(4, false), diff: { kind: 'text', from: 0, removed: ['Alt 4'], added: ['Neu 4'] } } as BulkTarget;
		targets = [text, liveText];
		await render();
		const befores = [...target.querySelectorAll<HTMLElement>('[data-testid="bulk-before"]')];
		const afters = [...target.querySelectorAll<HTMLElement>('[data-testid="bulk-after"]')];
		expect(befores.map((el) => el.textContent)).toEqual(['Alt 3', '- Alt 4']);
		expect(afters.map((el) => el.textContent)).toEqual(['Neu 3', '+ Neu 4']);
		expect(befores[0]!.classList.contains('text-text')).toBe(true);
		expect(afters[0]!.classList.contains('text-text-subtle')).toBe(true);
		expect(afters[1]!.classList.contains('text-success')).toBe(true);
	});

	it('shows a before-value with hidden characters marked, taken back or tinted, in a cell that breaks a long value', async () => {
		const odd = 'Alt\u202Eb\u200Bc\u0007';
		const marked = 'Alt⟨U+202E⟩b⟨U+200B⟩c⟨U+0007⟩';
		const back = { ...written(1, true), diff: fieldsDiff(odd, 'Neu 1') } as BulkTarget;
		const live = { ...written(2, false), diff: fieldsDiff(odd, 'Neu 2') } as BulkTarget;
		const text = { ...written(3, true), diff: { kind: 'text', from: 0, removed: [odd], added: ['Neu 3'] } } as BulkTarget;
		const liveText = { ...written(4, false), diff: { kind: 'text', from: 0, removed: [odd], added: ['Neu 4'] } } as BulkTarget;
		targets = [back, live, text, liveText];
		await render();
		const befores = [...target.querySelectorAll<HTMLElement>('[data-testid="bulk-before"]')];
		expect(befores.map((el) => [el.tagName, el.textContent?.trim()])).toEqual([['SPAN', marked], ['DEL', marked], ['SPAN', marked], ['DEL', `- ${marked}`]]);
		// None of the hidden characters reaches the page as itself.
		for (const el of befores) expect(/[\u202E\u200B\u0007]/.test(el.textContent ?? '')).toBe(false);
		// The field cell and the text block both break a long value inside the cell.
		for (const el of befores) expect(el.closest('div, pre')!.classList.contains('[overflow-wrap:anywhere]')).toBe(true);
	});

	it('greys every mark beside a target taken back, and only there: the whole row is a record', async () => {
		const marks = { seoEntityFields: ['seo_title'], shopAddedMarkup: true } as Partial<BulkTarget>;
		const rewrote = { hostRewrote: true } as Partial<BulkTarget>;
		targets = [{ ...written(1, true), ...marks } as BulkTarget, { ...written(2, false), ...marks } as BulkTarget,
			{ ...written(3, true), ...rewrote } as BulkTarget, { ...written(4, false), ...rewrote } as BulkTarget];
		await render();
		const grey = (el: Element | undefined): boolean => el!.classList.contains('text-text-subtle') && el!.classList.contains('bg-bg-muted');
		for (const id of ['bulk-seo-entity', 'bulk-shop-added-markup', 'bulk-host-rewrote']) {
			const [back, live] = [...target.querySelectorAll(`[data-testid="${id}"]`)];
			expect(grey(back), id).toBe(true);
			expect(grey(live), id).toBe(false);
		}
		const [seoLive] = [...target.querySelectorAll('[data-testid="bulk-seo-entity"]')].slice(1);
		expect(seoLive!.classList.contains('text-warning')).toBe(true);
	});

	it('says when and how many, and opens the undo', async () => {
		const before = getLocale();
		setLocale('de');
		onTestFinished(() => setLocale(before));
		await render();
		const d = new Date('2026-11-12T08:00:30.000Z');
		const date = d.toLocaleDateString('de-CH', { day: '2-digit', month: '2-digit', year: 'numeric' });
		const time = d.toLocaleTimeString('de-CH', { hour: '2-digit', minute: '2-digit' });
		const line = target.querySelector('[data-testid="bulk-undone"]');
		expect(line?.textContent).toContain(tf('bulk.undone.sentence', { date, time, n: '2' }));
		// The count leads and the time closes the sentence, so no line breaks between „09:00:“ and „2“.
		expect(line?.textContent?.trim()).toMatch(new RegExp(`^2 Ziele haben ihren Wert von vorher zurück\\. Zurückgenommen am ${date.replace(/\./g, '\\.')} um ${time}\\.`));
		[...line!.querySelectorAll('button')].find((b) => b.textContent?.trim() === t('bulk.undone.open'))!.click();
		expect(opened).toEqual(['u1']);
	});

	const takenBackMarks = (): (string | undefined)[] => [...target.querySelectorAll('tbody tr, [role="row"]')]
		.filter((row) => row.querySelector('[data-testid="bulk-after"]') !== null)
		.map((row) => row.querySelector('[data-testid="bulk-taken-back"]')?.textContent?.trim());

	for (const locale of ['de', 'en'] as const) {
		it(`marks a target the run wrote and the undo took back as taken back in ${locale}, greyed, and a live one not`, async () => {
			const before = getLocale();
			setLocale(locale);
			onTestFinished(() => setLocale(before));
			targets = [written(1, true), written(2, false)];
			await render();
			expect(takenBackMarks()).toEqual([locale === 'de' ? 'zurückgenommen' : 'taken back', undefined]);
			const mark = target.querySelector('[data-testid="bulk-taken-back"]')!;
			expect(['bg-bg-muted', 'text-text-subtle'].every((c) => mark.classList.contains(c))).toBe(true);
			expect(mark.classList.contains('text-warning')).toBe(false);
		});
	}

	it('does not mark a target the run never wrote that a rollback only settled, and keeps its grey row', async () => {
		run = makeRun({ phase: 'aborted', haltKey: 'atomicRollbackIncomplete', atomic: true, undoneBy: null });
		const settled = { ...written(1, true), written: false } as BulkTarget;
		targets = [settled, written(2, true)];
		await render();
		expect(takenBackMarks()).toEqual([undefined, t('bulk.target.taken_back')]);
		// The settled one keeps the grey row it had.
		expect(afters()[0]!.classList.contains('text-text-subtle')).toBe(true);
	});

	it('keeps „not taken back“ as it was after a rollback that did not complete, and never shows both marks on one target', async () => {
		run = makeRun({ phase: 'aborted', haltKey: 'atomicRollbackIncomplete', atomic: true, undoneBy: null });
		targets = [written(1, false), written(2, true)];
		await render();
		const left = [...target.querySelectorAll('[data-testid="bulk-rollback-left"]')];
		expect(left.map((el) => el.textContent?.trim())).toEqual([t('bulk.target.not_taken_back')]);
		expect(left[0]!.classList.contains('text-warning')).toBe(true);
		expect(takenBackMarks()).toEqual([undefined, t('bulk.target.taken_back')]);
		for (const row of target.querySelectorAll('tbody tr, [role="row"]')) {
			expect(row.querySelector('[data-testid="bulk-rollback-left"]') !== null && row.querySelector('[data-testid="bulk-taken-back"]') !== null).toBe(false);
		}
	});

	it('points the incomplete rollback\'s sentence at the mark „not taken back“ by its name, beside a target marked taken back', async () => {
		const before = getLocale();
		setLocale('de');
		onTestFinished(() => setLocale(before));
		run = makeRun({ phase: 'aborted', haltKey: 'atomicRollbackIncomplete', atomic: true, undoneBy: null, haltReason: 'atomicRollbackIncomplete' });
		targets = [written(1, false), written(2, true)];
		await render();
		expect(target.textContent).toContain('Bei den Zielen mit der Marke „nicht zurückgenommen“ hat lynox die Änderung nicht zurückgenommen.');
		expect(target.textContent).not.toContain('Bei den markierten Zielen');
		// It names the mark by the label the mark itself carries, and that mark stands on the page.
		expect(target.textContent).toContain(`„${t('bulk.target.not_taken_back')}“`);
		expect(target.querySelector('[data-testid="bulk-rollback-left"]')?.textContent?.trim()).toBe(t('bulk.target.not_taken_back'));
		expect(takenBackMarks()).toEqual([undefined, 'zurückgenommen']);
	});

	it('one target reads in the singular', async () => {
		const before = getLocale();
		setLocale('de');
		onTestFinished(() => setLocale(before));
		run = makeRun({ undone: 1, total: 1, applied: 1 });
		targets = [written(1, true)];
		await render();
		expect(target.querySelector('[data-testid="bulk-undone"]')?.textContent).toContain('1 Ziel hat seinen Wert von vorher zurück.');
	});
});

describe('a diff taken back, as a screen reader hears it', () => {
	// The colours tell the eye which value applies again and which no longer does; a screen reader
	// hears a label before each, and the grey value is no inserted text any more.
	for (const [locale, inPlace, takenBack] of [['de', 'gilt wieder:', 'zurückgenommen:'], ['en', 'back in place:', 'taken back:']] as const) {
		it(`names the value that applies again and the one taken back in ${locale}, in a field diff and a text diff, and only where taken back`, async () => {
			const before = getLocale();
			setLocale(locale);
			onTestFinished(() => setLocale(before));
			const back = { ...written(1, true), diff: fieldsDiff('Alt 1', 'Neu 1') } as BulkTarget;
			const live = { ...written(2, false), diff: fieldsDiff('Alt 2', 'Neu 2') } as BulkTarget;
			const text = { ...written(3, true), diff: { kind: 'text', from: 0, removed: ['Alt 3'], added: ['Neu 3'] } } as BulkTarget;
			const liveText = { ...written(4, false), diff: { kind: 'text', from: 0, removed: ['Alt 4'], added: ['Neu 4'] } } as BulkTarget;
			targets = [back, live, text, liveText];
			await render();
			const beforeLabels = [...target.querySelectorAll<HTMLElement>('[data-testid="bulk-before-label"]')];
			const afterLabels = [...target.querySelectorAll<HTMLElement>('[data-testid="bulk-after-label"]')];
			expect(beforeLabels.map((el) => el.textContent)).toEqual([`${inPlace} `, `${inPlace} `]);
			expect(afterLabels.map((el) => el.textContent)).toEqual([`${takenBack} `, `${takenBack} `]);
			// Heard, not seen, and not copied with the value.
			for (const el of [...beforeLabels, ...afterLabels]) expect(['sr-only', 'select-none'].every((c) => el.classList.contains(c))).toBe(true);
			// Each label stands right before the value it names.
			expect(beforeLabels.map((el) => el.nextElementSibling?.textContent)).toEqual(['Alt 1', 'Alt 3']);
			expect(afterLabels.map((el) => el.nextElementSibling?.textContent)).toEqual(['Neu 1', 'Neu 3']);
			// The grey value is in no ins and no del; a live one stays an insertion.
			expect(afters().map((el) => el.tagName)).toEqual(['SPAN', 'INS', 'SPAN', 'INS']);
			for (const el of [afters()[0]!, afters()[2]!]) expect(el.closest('ins, del')).toBeNull();
		});
	}

	it('gives a target taken out before the write no label: never written, it was not taken back, and its mark says so', async () => {
		const before = getLocale();
		setLocale('de');
		onTestFinished(() => setLocale(before));
		const out = { ...written(1, false), written: false, deselected: true, diff: fieldsDiff('Alt 1', 'Neu 1') } as BulkTarget;
		const outText = { ...written(2, false), written: false, deselected: true, diff: { kind: 'text', from: 0, removed: ['Alt 2'], added: ['Neu 2'] } } as BulkTarget;
		targets = [out, outText];
		await render();
		expect(target.querySelectorAll('[data-testid="bulk-before-label"], [data-testid="bulk-after-label"]')).toHaveLength(0);
		// The value before is no deletion either: a span in the normal colour, as on a target taken back.
		const befores = [...target.querySelectorAll<HTMLElement>('[data-testid="bulk-before"]')];
		expect(befores.map((el) => [el.tagName, el.textContent])).toEqual([['SPAN', 'Alt 1'], ['SPAN', 'Alt 2']]);
		for (const el of befores) expect(el.closest('ins, del')).toBeNull();
		// Still grey and no insertion, as before.
		expect(afters().map((el) => el.tagName)).toEqual(['SPAN', 'SPAN']);
		for (const el of afters()) expect(el.closest('ins, del')).toBeNull();
		expect(afters().every((el) => el.classList.contains('text-text-subtle'))).toBe(true);
		// The mark beside each says what happened to it.
		expect(target.textContent!.split(t('bulk.deselect.taken_out')).length - 1).toBe(2);
	});

	it('names the value that applies again where it was empty too', async () => {
		const before = getLocale();
		setLocale('de');
		onTestFinished(() => setLocale(before));
		targets = [written(1, true)];
		await render();
		expect([...target.querySelectorAll('[data-testid="bulk-before-label"]')].map((el) => el.textContent)).toEqual(['gilt wieder: ']);
		expect([...target.querySelectorAll('[data-testid="bulk-before-label"]')][0]!.nextElementSibling?.textContent).toBe(t('bulk.preview.empty_value'));
	});
});

describe('the undo’s explanation', () => {
	it('promises no preview it does not show', () => {
		const before = getLocale();
		onTestFinished(() => setLocale(before));
		setLocale('de');
		expect(t('bulk.undo.explain')).not.toMatch(/Vorschau/);
		expect(t('bulk.undo.explain')).toContain('wie viele Ziele ihren Wert von vorher zurückbekommen');
		setLocale('en');
		expect(t('bulk.undo.explain')).not.toMatch(/preview/i);
		expect(t('bulk.undo.explain')).toContain('how many targets get their previous value back');
	});
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, getLocale, setLocale } from '../i18n.svelte.js';
import { resetSettingsViewer } from '../stores/settings-viewer.svelte.js';
import type { BulkRunDetailData } from './bulk-runs.js';

// A run halted because the lynox team turned bulk runs off for this instance, not the owner. The
// page opens only once bulk runs are on again, so it says why the run halted and that they work
// here again: the owner continues a run that halted, and asks for a new plan for an atomic one
// that rolled back. No support link: the push at the halt named support.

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
		id: 'r1', createdAt: '2026-11-28T08:00:00Z', targetSystem: 'workspace', phase: 'writing', total: 3,
		changes: { update: 3, create: 0, delete: 0, unchanged: 0, invalid: 0 }, applied: 1, failed: 0, conflicts: 0, sentUnknown: 0, undone: 0,
		kind: 'apply', atomic: false, sourceRunId: null, writeMethod: null, probeConfirmed: true, writeForm: 'measured',
		haltReason: 'the lynox team turned off bulk runs for this instance', haltKey: 'bulkRunsOff',
		costUsd: 0, costCapUsd: null, judge: null, maxTargets: 3, failedOnce: 0, failureLimit: 0, resumeOpen: 2, resumeTries: 2, resumeSends: 2, deselected: 0,
		checksum: 'c1', writeFormNote: null, writeFormConfirmation: null, judgeModel: null, resumesAt: null, probe: null, undoable: 0,
		listFirstPage: null, listStartChecksum: null, listNote: null, listFilters: null, judgeRule: null, judgeRuleHash: null, judgeServedBy: null, judgeOwnKey: false,
		undoneBy: null,
		...o,
	};
}

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let run: BulkRunDetailData;
// `null`: the config answers without saying whose session it is (an older engine).
let viewer: 'owner' | 'mandate' | null;
const locale = getLocale();

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	resetSettingsViewer();
	run = makeRun();
	viewer = 'owner';
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		const u = String(url);
		const reply = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
		// Every press is refused as an undo whose run changed since it was planned.
		if (init?.method === 'POST') return reply({ error: 'engine English', code: 'undo_stale' }, 409);
		if (u.endsWith('/config')) return reply(viewer === null ? { managed: true } : { managed: true, viewer });
		if (/\/targets\?offset=/.test(u)) return reply({ targets: [] });
		return reply(run);
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
	setLocale(locale);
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

const cause = (): string | undefined => target.querySelector('[data-testid="bulk-halt-cause"]')?.textContent?.trim();
const supportLinks = (): number => [...target.querySelectorAll('a')].filter((a) => a.getAttribute('href')?.startsWith('mailto:') === true).length;

const SAID = {
	de: {
		first: 'Das lynox-Team hat Massenläufe für diese Instanz ausgeschaltet, darum ist der Lauf angehalten.',
		undoFirst: 'Das lynox-Team hat Massenläufe für diese Instanz ausgeschaltet, darum ist die Rücknahme angehalten.',
		cause: 'Das lynox-Team hat Massenläufe für diese Instanz ausgeschaltet, darum ist der Lauf angehalten. Was er schon geschrieben hat, bleibt so.',
		step: 'Massenläufe laufen hier wieder. Du kannst fortsetzen.',
		atomic: 'Das lynox-Team hat Massenläufe für diese Instanz ausgeschaltet. Weil dieser Lauf nur ganz oder gar nicht gelten soll, hat lynox alles zurückgenommen. Geändert ist nichts. Massenläufe laufen hier wieder. Bitte lynox im Chat, den Lauf neu zu planen.',
		mandate: 'Massenläufe laufen hier wieder.',
		atomicUndo: 'Das lynox-Team hat Massenläufe für diese Instanz ausgeschaltet. Weil diese Rücknahme nur ganz oder gar nicht gelten soll, hat lynox wiederhergestellt, was sie schon zurückgenommen hatte. Geändert ist nichts. Massenläufe laufen hier wieder. Bitte lynox im Chat, die Rücknahme neu zu planen.',
	},
	en: {
		first: 'The lynox team turned off bulk runs for this instance, so the run is halted.',
		undoFirst: 'The lynox team turned off bulk runs for this instance, so the undo is halted.',
		cause: 'The lynox team turned off bulk runs for this instance, so the run is halted. What it already wrote stays as it is.',
		step: 'Bulk runs work here again. You can continue.',
		atomic: 'The lynox team turned off bulk runs for this instance. Because this run is meant to apply completely or not at all, lynox took everything back. Nothing is changed. Bulk runs work here again. Ask lynox in the chat to plan the run again.',
		mandate: 'Bulk runs work here again.',
		atomicUndo: 'The lynox team turned off bulk runs for this instance. Because this undo is meant to apply completely or not at all, lynox restored what it had already taken back. Nothing is changed. Bulk runs work here again. Ask lynox in the chat to plan the undo again.',
	},
} as const;

describe('a run halted because the lynox team turned bulk runs off', () => {
	for (const lang of ['de', 'en'] as const) {
		it(`says the cause and that bulk runs work here again, what stays only once, with the button to continue and no support link, in ${lang}`, async () => {
			setLocale(lang);
			await render();
			// What stays is said once, by the block to write on; the cause leaves it out.
			expect(cause()).toBe(SAID[lang].first);
			expect(target.textContent).toContain(t('bulk.resume.kept_write'));
			expect(target.textContent!.split(lang === 'de' ? 'bleibt' : 'stays').length - 1).toBe(1);
			expect(target.textContent).toContain(SAID[lang].step);
			// The button to continue, as the page labels it, and it can be pressed.
			const button = [...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === t('bulk.resume.write'));
			expect(button, t('bulk.resume.write')).toBeDefined();
			expect(button!.disabled).toBe(false);
			expect(supportLinks()).toBe(0);
			expect(target.textContent).not.toContain(run.haltReason!);
		});

		it(`says an atomic run's rollback with the step after it, and no support link, in ${lang}`, async () => {
			setLocale(lang);
			run = makeRun({ phase: 'aborted', atomic: true, haltKey: 'atomicOffRolledBack', haltReason: 'x', applied: 0 });
			await render();
			expect(cause()).toBe(SAID[lang].atomic);
			expect(supportLinks()).toBe(0);
		});

		it(`says an atomic undo's own cause and step, in ${lang}`, async () => {
			setLocale(lang);
			run = makeRun({ phase: 'aborted', atomic: true, kind: 'undo', sourceRunId: 'r0', haltKey: 'atomicOffRolledBack', haltReason: 'x', applied: 0 });
			await render();
			expect(cause()).toBe(SAID[lang].atomicUndo);
			expect(supportLinks()).toBe(0);
		});

		it(`says what an undo took back only once after writing on is refused as stale, and the cause only its first sentence, in ${lang}`, async () => {
			setLocale(lang);
			run = makeRun({ kind: 'undo', sourceRunId: 'r0', haltKey: 'bulkRunsOff', applied: 2 });
			await render();
			const writeOn = [...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === t('bulk.resume.write_undo'));
			expect(writeOn, t('bulk.resume.write_undo')).toBeDefined();
			writeOn!.click();
			await settle();
			expect(target.querySelector('[data-testid="bulk-resume-hopeless"]')?.textContent?.trim()).toBe(t('bulk.resume.refused.undo_stale'));
			expect(target.querySelector('[data-testid="bulk-resume-kept"]')?.textContent?.trim()).toBe(t('bulk.resume.kept_undo_stays'));
			expect(cause()).toBe(SAID[lang].undoFirst);
			expect(target.textContent!.split(lang === 'de' ? 'bleibt so' : 'stays').length - 1).toBe(1);
		});

		it(`keeps the long cause with only that bulk runs work again, and shows no block to continue, where the owner is not known, in ${lang}`, async () => {
			setLocale(lang);
			viewer = null;
			await render();
			expect(cause()).toBe(`${SAID[lang].cause} ${SAID[lang].mandate}`);
			expect([...target.querySelectorAll('button')].some((b) => b.textContent?.trim() === t('bulk.resume.write'))).toBe(false);
			expect(target.textContent).not.toContain(t('bulk.resume.kept_write'));
		});

		it(`asks no one whose owner is not known to plan an atomic run again, only that bulk runs work here again, in ${lang}`, async () => {
			setLocale(lang);
			viewer = null;
			run = makeRun({ phase: 'aborted', atomic: true, haltKey: 'atomicOffRolledBack', haltReason: 'x', applied: 0 });
			await render();
			expect(cause()).toBe(`${SAID[lang].atomic.slice(0, SAID[lang].atomic.indexOf(lang === 'de' ? ' Massenläufe laufen' : ' Bulk runs work'))} ${SAID[lang].mandate}`);
			expect(target.textContent).not.toMatch(/neu zu planen|plan the run again/);
		});

		it(`tells a mandate only that bulk runs work here again, in ${lang}`, async () => {
			setLocale(lang);
			viewer = 'mandate';
			await render();
			expect(cause()).toBe(`${SAID[lang].cause} ${SAID[lang].mandate}`);
			expect(target.textContent).not.toContain(SAID[lang].step);
			expect(target.textContent).toContain(t('bulk.owner_only_notice'));
		});
	}
});

import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, tf, setLocale } from '../i18n.svelte.js';
import { bulkUndoDroppedText, type BulkI18n, type BulkRunDetailData, type BulkTarget, type BulkUndoDropped } from './bulk-runs.js';

// Planning an undo can delete the oldest unapproved plans to keep at most the engine's cap of them
// waiting; the engine keeps nothing of a deleted plan, so the undo's page is the one place that
// names it, right after the planning (U-552).

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

const i18n: BulkI18n = { t, tf };
const plan = (o: Partial<BulkUndoDropped> = {}): BulkUndoDropped =>
	({ targetSystem: 'http:demo.myshopify.com', createdAt: '2026-12-03 13:05:00', targets: 40, listUnread: false, replaced: false, ...o });

let tz: string | undefined;
beforeEach(() => { tz = process.env['TZ']; process.env['TZ'] = 'Europe/Zurich'; });
afterEach(() => { if (tz === undefined) delete process.env['TZ']; else process.env['TZ'] = tz; });

describe('the note naming the plans an undo deleted', () => {
	it('names one plan in German, by its size, its system and when it was planned', () => {
		setLocale('de');
		expect(bulkUndoDroppedText([plan()], 10, 'de', i18n)).toBe(
			'Höchstens 10 Pläne können auf deine Freigabe warten. Für diese Rücknahme hat lynox darum einen älteren Plan gelöscht: ' +
			'40 Ziele · demo.myshopify.com, geplant am 03.12.2026,\u00a014:05. Von ihm ist nichts mehr da; brauchst du ihn noch, plane ihn neu.');
	});

	it('names several plans in German, in the order the engine gives, and counts them', () => {
		setLocale('de');
		expect(bulkUndoDroppedText([plan(), plan({ targets: 1, createdAt: '2026-12-04 08:00:00' })], 10, 'de', i18n)).toBe(
			'Höchstens 10 Pläne können auf deine Freigabe warten. Für diese Rücknahme hat lynox darum 2 ältere Pläne gelöscht: ' +
			'40 Ziele · demo.myshopify.com, geplant am 03.12.2026,\u00a014:05; 1 Ziel · demo.myshopify.com, geplant am 04.12.2026,\u00a009:00. ' +
			'Von ihnen ist nichts mehr da; brauchst du einen davon noch, plane ihn neu.');
	});

	it('names one plan and several plans in English', () => {
		setLocale('en');
		onTestFinished(() => setLocale('de'));
		expect(bulkUndoDroppedText([plan()], 10, 'en', i18n)).toBe(
			'At most 10 plans can wait for your approval. To make room for this undo, lynox deleted an older plan: ' +
			'40 targets · demo.myshopify.com, planned on 12/03/2026,\u00a002:05\u00a0PM. Nothing of it is left; if you still need it, plan it again.');
		expect(bulkUndoDroppedText([plan(), plan({ targets: 1, createdAt: '2026-12-04 08:00:00' })], 10, 'en', i18n)).toBe(
			'At most 10 plans can wait for your approval. To make room for this undo, lynox deleted 2 older plans: ' +
			'40 targets · demo.myshopify.com, planned on 12/03/2026,\u00a002:05\u00a0PM; 1 target · demo.myshopify.com, planned on 12/04/2026,\u00a009:00\u00a0AM. ' +
			'Nothing of them is left; if you still need one of them, plan it again.');
	});

	it('says the cap the engine sends, not a number of its own', () => {
		setLocale('de');
		expect(bulkUndoDroppedText([plan()], 7, 'de', i18n)).toMatch(/^Höchstens 7 Pläne können/);
	});

	it('names a plan whose list was not read by that, not by a size', () => {
		setLocale('de');
		expect(bulkUndoDroppedText([plan({ listUnread: true, targets: 0 })], 10, 'de', i18n))
			.toContain('gelöscht: Liste nicht gelesen · demo.myshopify.com, geplant am 03.12.2026,\u00a014:05.');
	});

	it('does not name a plan another run had already replaced, nor count it', () => {
		setLocale('de');
		const text = bulkUndoDroppedText([plan({ replaced: true, targets: 3 }), plan()], 10, 'de', i18n);
		expect(text).toContain('einen älteren Plan gelöscht: 40 Ziele · demo.myshopify.com');
		expect(text).not.toContain('3 Ziele');
	});

	it('says nothing when every deleted plan had already been replaced, or none was deleted', () => {
		expect(bulkUndoDroppedText([plan({ replaced: true }), plan({ replaced: true })], 10, 'de', i18n)).toBeNull();
		expect(bulkUndoDroppedText([], 10, 'de', i18n)).toBeNull();
	});
});

function makeRun(o: Partial<BulkRunDetailData> = {}): BulkRunDetailData {
	return {
		id: 'r1', createdAt: '2026-11-12T07:50:00Z', targetSystem: 'http:demo.myshopify.com', phase: 'done', total: 2,
		changes: { update: 2, create: 0, delete: 0, unchanged: 0, invalid: 0 }, applied: 2, failed: 0, conflicts: 0, sentUnknown: 0, undone: 0,
		kind: 'apply', atomic: false, sourceRunId: null, writeMethod: null, probeConfirmed: true, writeForm: 'unmeasured', haltReason: null, haltKey: null,
		costUsd: 0, costCapUsd: null, judge: null, maxTargets: 2, failedOnce: 0, failureLimit: 0, resumeOpen: 0, resumeTries: 0, resumeSends: 0, deselected: 0,
		checksum: null, writeFormNote: null, writeFormConfirmation: null, judgeModel: null, resumesAt: null, probe: null, undoable: 2,
		listFirstPage: null, listStartChecksum: null, listNote: null, listFilters: null, judgeRule: null, judgeRuleHash: null, judgeServedBy: null, judgeOwnKey: false,
		undoneBy: null,
		...o,
	};
}
const written = (seq: number): BulkTarget =>
	({ seq, key: `gid://shopify/Product/${seq}`, change: 'update', diff: { kind: 'fields', fields: [{ field: 'seo_title', before: '', after: `Neu ${seq}` }] }, error: null, deselected: false, written: true, undone: false }) as BulkTarget;

describe('the undo page right after its planning', () => {
	let target: HTMLElement;
	let component: Record<string, unknown> | undefined;
	let undoAnswer: Record<string, unknown>;

	beforeEach(() => {
		target = document.createElement('div');
		document.body.appendChild(target);
		undoAnswer = { id: 'u1', dropped: [plan()], previewCap: 10 };
		vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { method?: string }) => {
			const u = String(url);
			const reply = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
			if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
			if (init?.method === 'POST' && u.endsWith('/bulk/runs/r1/undo')) return reply(undoAnswer, 201);
			const page = /\/targets\?offset=(\d+)&limit=(\d+)(&changed=1)?$/.exec(u);
			if (page) return reply({ targets: [written(1), written(2)].slice(Number(page[1]), Number(page[1]) + Number(page[2])) });
			if (u.includes('/bulk/runs/u1')) return reply(makeRun({ id: 'u1', kind: 'undo', phase: 'previewed', sourceRunId: 'r1', applied: 0, undoable: 0 }));
			return reply(makeRun());
		}));
	});

	afterEach(() => {
		if (component) unmount(component);
		component = undefined;
		target.remove();
		vi.unstubAllGlobals();
	});

	async function settle(): Promise<void> {
		for (let i = 0; i < 10; i++) {
			await new Promise((r) => setTimeout(r, 0));
			await tick();
			flushSync();
		}
	}

	/** The run page as the bulk view holds it: one page whose run changes when a run is opened. The
	 *  move to another run is a navigation (`goto`): it lands after the click's own work, which
	 *  `later` stands for. */
	async function render(later = false): Promise<{ opened: string[]; show: (id: string) => Promise<void> }> {
		const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
		const opened: string[] = [];
		const props = $state({
			runId: 'r1', onBack: () => {},
			onOpen: (id: string) => { opened.push(id); if (later) setTimeout(() => { props.runId = id; }, 0); else props.runId = id; },
		});
		component = mount(BulkRunDetail, { target, props });
		await settle();
		return { opened, show: async (id: string) => { props.runId = id; await settle(); } };
	}

	const note = (): string | undefined => target.querySelector('[data-testid="bulk-undo-dropped"]')?.textContent?.trim();
	const press = async (label: string): Promise<void> => {
		const button = [...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
		expect(button, label).toBeDefined();
		button!.click();
		await settle();
	};

	it('names the deleted plan on the undo it opens', async () => {
		setLocale('de');
		const { opened } = await render();
		expect(note()).toBeUndefined();
		await press(t('bulk.undo.prepare'));
		expect(opened).toEqual(['u1']);
		expect(note()).toBe(bulkUndoDroppedText([plan()], 10, 'de', i18n));
	});

	it('waits for the undo to open when the move there lands later', async () => {
		setLocale('de');
		const { opened } = await render(true);
		await press(t('bulk.undo.prepare'));
		expect(opened).toEqual(['u1']);
		expect(note()).toBe(bulkUndoDroppedText([plan()], 10, 'de', i18n));
	});

	it('is gone once the page moves on: not on the run the undo came from, and not when the undo is opened again', async () => {
		setLocale('de');
		const { show } = await render();
		await press(t('bulk.undo.prepare'));
		expect(note()).toBeDefined();
		await show('r1');
		expect(note()).toBeUndefined();
		await show('u1');
		expect(note()).toBeUndefined();
	});

	it('is gone when the page moves to another run before the undo opens, and stays gone there', async () => {
		setLocale('de');
		const { show } = await render(true);
		const button = [...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === t('bulk.undo.prepare'));
		button!.click();
		// The answer is in, the move to the undo has not landed: the owner opens another run first.
		for (let i = 0; i < 3; i++) await tick();
		await show('rX');
		expect(note()).toBeUndefined();
		await show('u1');
		expect(note()).toBeUndefined();
	});

	it('shows no note when the planning deleted no plan, or only replaced ones', async () => {
		setLocale('de');
		for (const dropped of [[], [plan({ replaced: true })]]) {
			undoAnswer = { id: 'u1', dropped, previewCap: 10 };
			const { opened } = await render();
			await press(t('bulk.undo.prepare'));
			expect(opened, JSON.stringify(dropped)).toEqual(['u1']);
			expect(target.querySelector('[data-testid="bulk-undo-dropped"]'), JSON.stringify(dropped)).toBeNull();
			unmount(component!);
			component = undefined;
		}
	});

	it('shows no note from an engine that does not send the cap', async () => {
		setLocale('de');
		undoAnswer = { id: 'u1', dropped: [plan()] };
		await render();
		await press(t('bulk.undo.prepare'));
		expect(note()).toBeUndefined();
	});
});

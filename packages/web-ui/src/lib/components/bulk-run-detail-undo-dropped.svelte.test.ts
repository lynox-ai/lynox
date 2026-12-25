import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, tf, setLocale } from '../i18n.svelte.js';
import { bulkUndoDroppedNote, type BulkI18n, type BulkRunDetailData, type BulkTarget, type BulkUndoDropped, type BulkUndoDroppedNote, type BulkUndoDroppedPart } from './bulk-runs.js';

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

const words = (parts: BulkUndoDroppedPart[]): string => parts.map((p) => ('text' in p ? p.text : `[${p.host}${p.after}]`)).join('');
/** The note as text, a host and the mark bound to it shown as [host,]: one sentence, or head | each line | tail. */
const read = (n: BulkUndoDroppedNote | null): string | null =>
	n === null ? null : 'one' in n ? words(n.one) : [n.head, ...n.items.map(words), n.tail].join(' | ');

describe('the note naming the plans an undo deleted', () => {
	it('names one plan in German in one sentence, its host in a box with the comma after it', () => {
		setLocale('de');
		expect(read(bulkUndoDroppedNote([plan()], 10, 'de', i18n))).toBe(
			'Höchstens 10 Pläne können auf deine Freigabe warten. Für diese Rücknahme hat lynox darum einen älteren Plan gelöscht: ' +
			'40 Ziele · [demo.myshopify.com,] geplant am 03.12.2026,\u00a014:05. Von ihm ist nichts mehr da; brauchst du ihn noch, plane ihn neu.');
	});

	it('names several plans in German as a head, one line each in the order the engine gives, and a closing sentence', () => {
		setLocale('de');
		expect(read(bulkUndoDroppedNote([plan(), plan({ targets: 1, createdAt: '2026-12-04 08:00:00' })], 10, 'de', i18n))).toBe(
			'Höchstens 10 Pläne können auf deine Freigabe warten. Für diese Rücknahme hat lynox darum 2 ältere Pläne gelöscht: | ' +
			'40 Ziele · [demo.myshopify.com,] geplant am 03.12.2026,\u00a014:05 | 1 Ziel · [demo.myshopify.com,] geplant am 04.12.2026,\u00a009:00 | ' +
			'Von ihnen ist nichts mehr da; brauchst du einen davon noch, plane ihn neu.');
	});

	it('names one plan and several plans in English', () => {
		setLocale('en');
		onTestFinished(() => setLocale('de'));
		expect(read(bulkUndoDroppedNote([plan()], 10, 'en', i18n))).toBe(
			'At most 10 plans can wait for your approval. To make room for this undo, lynox deleted an older plan: ' +
			'40 targets · [demo.myshopify.com,] planned on 12/03/2026,\u00a002:05\u00a0PM. Nothing of it is left; if you still need it, plan it again.');
		expect(read(bulkUndoDroppedNote([plan(), plan({ targets: 1, createdAt: '2026-12-04 08:00:00' })], 10, 'en', i18n))).toBe(
			'At most 10 plans can wait for your approval. To make room for this undo, lynox deleted 2 older plans: | ' +
			'40 targets · [demo.myshopify.com,] planned on 12/03/2026,\u00a002:05\u00a0PM | 1 target · [demo.myshopify.com,] planned on 12/04/2026,\u00a009:00\u00a0AM | ' +
			'Nothing of them is left; if you still need one of them, plan it again.');
	});

	it('keeps the comma after a host with its box, in one sentence and in each line', () => {
		setLocale('de');
		const one = bulkUndoDroppedNote([plan()], 10, 'de', i18n)!;
		const many = bulkUndoDroppedNote([plan(), plan()], 10, 'de', i18n)!;
		const hosts = [...('one' in one ? one.one : []), ...('items' in many ? many.items.flat() : [])].filter((p) => 'host' in p);
		expect(hosts).toEqual([1, 2, 3].map(() => ({ host: 'demo.myshopify.com', after: ',' })));
	});

	it('says the cap the engine sends, not a number of its own', () => {
		setLocale('de');
		expect(read(bulkUndoDroppedNote([plan()], 7, 'de', i18n))).toMatch(/^Höchstens 7 Pläne können/);
		expect(read(bulkUndoDroppedNote([plan(), plan()], 7, 'de', i18n))).toMatch(/^Höchstens 7 Pläne können/);
	});

	it('names a plan whose list was not read by that, not by a size', () => {
		setLocale('de');
		expect(read(bulkUndoDroppedNote([plan({ listUnread: true, targets: 0 })], 10, 'de', i18n)))
			.toContain('gelöscht: Liste nicht gelesen · [demo.myshopify.com,] geplant am 03.12.2026,\u00a014:05.');
	});

	it('names a plan on a system lynox names as text, without a box', () => {
		setLocale('de');
		const text = read(bulkUndoDroppedNote([plan({ targetSystem: 'workspace', targets: 2 })], 10, 'de', i18n));
		expect(text).toContain('gelöscht: 2 Ziele · Dateien, geplant am 03.12.2026,\u00a014:05.');
		expect(text).not.toContain('[');
	});

	it('does not name a plan another run had already replaced, nor count it', () => {
		setLocale('de');
		const text = read(bulkUndoDroppedNote([plan({ replaced: true, targets: 3 }), plan()], 10, 'de', i18n));
		expect(text).toContain('einen älteren Plan gelöscht: 40 Ziele · [demo.myshopify.com,]');
		expect(text).not.toContain('3 Ziele');
	});

	it('says nothing when every deleted plan had already been replaced, or none was deleted', () => {
		expect(bulkUndoDroppedNote([plan({ replaced: true }), plan({ replaced: true })], 10, 'de', i18n)).toBeNull();
		expect(bulkUndoDroppedNote([], 10, 'de', i18n)).toBeNull();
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
	 *  move to another run is a navigation (`goto`) that lands after the click's own work: with `held`,
	 *  it lands only when the test calls `land()`, so the test decides what comes first. */
	async function render(held = false): Promise<{ opened: string[]; show: (id: string) => Promise<void>; land: () => Promise<void> }> {
		const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
		const opened: string[] = [];
		const props = $state({ runId: 'r1', onBack: () => {}, onOpen: (id: string) => { opened.push(id); if (!held) props.runId = id; } });
		component = mount(BulkRunDetail, { target, props });
		await settle();
		const show = async (id: string): Promise<void> => { props.runId = id; await settle(); };
		return { opened, show, land: async () => show(opened[opened.length - 1]!) };
	}

	const note = (): string | undefined => target.querySelector('[data-testid="bulk-undo-dropped"]')?.textContent?.trim();
	const press = async (label: string): Promise<void> => {
		const button = [...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
		expect(button, label).toBeDefined();
		button!.click();
		await settle();
	};

	const noteText = (id: string): string[] => [...target.querySelectorAll(`[data-testid="${id}"]`)].map((el) => el.textContent ?? '');

	it('names one deleted plan on the undo it opens, in one sentence with the host boxed', async () => {
		setLocale('de');
		const { opened } = await render();
		expect(note()).toBeUndefined();
		await press(t('bulk.undo.prepare'));
		expect(opened).toEqual(['u1']);
		expect(note()).toBe('Höchstens 10 Pläne können auf deine Freigabe warten. Für diese Rücknahme hat lynox darum einen älteren Plan gelöscht: ' +
			'40 Ziele · demo.myshopify.com, geplant am 03.12.2026,\u00a014:05. Von ihm ist nichts mehr da; brauchst du ihn noch, plane ihn neu.');
		expect(noteText('bulk-undo-dropped-host')).toEqual(['demo.myshopify.com']);
		// The comma after the box is one group with it, so it cannot start a line of its own.
		expect(noteText('bulk-undo-dropped-host-group')).toEqual(['demo.myshopify.com,']);
		expect(target.querySelector('[data-testid="bulk-undo-dropped-host-group"] > code[data-testid="bulk-undo-dropped-host"]')).not.toBeNull();
		// Its layout (checked in the 390 px shots with a long host): the box shrinks to leave the mark
		// its room, and the mark stands after the box's last line.
		const group = target.querySelector('[data-testid="bulk-undo-dropped-host-group"]')!;
		expect(['inline-flex', 'items-end', '[&>code]:min-w-0'].filter((c) => !group.classList.contains(c))).toEqual([]);
		expect(target.querySelector('[data-testid="bulk-undo-dropped"] ul')).toBeNull();
	});

	it('names several deleted plans as a list between a head and a closing sentence, in German and English', async () => {
		for (const [lang, head, items, tail] of [
			['de', 'Höchstens 10 Pläne können auf deine Freigabe warten. Für diese Rücknahme hat lynox darum 2 ältere Pläne gelöscht:',
				['40 Ziele · demo.myshopify.com, geplant am 03.12.2026,\u00a014:05', 'Liste nicht gelesen · shop.example.invalid, geplant am 04.12.2026,\u00a009:00'],
				'Von ihnen ist nichts mehr da; brauchst du einen davon noch, plane ihn neu.'],
			['en', 'At most 10 plans can wait for your approval. To make room for this undo, lynox deleted 2 older plans:',
				['40 targets · demo.myshopify.com, planned on 12/03/2026,\u00a002:05\u00a0PM', 'List not read · shop.example.invalid, planned on 12/04/2026,\u00a009:00\u00a0AM'],
				'Nothing of them is left; if you still need one of them, plan it again.'],
		] as const) {
			setLocale(lang);
			undoAnswer = { id: 'u1', dropped: [plan(), plan({ targetSystem: 'http:shop.example.invalid', targets: 0, listUnread: true, createdAt: '2026-12-04 08:00:00' })], previewCap: 10 };
			await render();
			await press(t('bulk.undo.prepare'));
			expect(noteText('bulk-undo-dropped-head'), lang).toEqual([head]);
			expect(noteText('bulk-undo-dropped-item'), lang).toEqual([...items]);
			expect(noteText('bulk-undo-dropped-tail'), lang).toEqual([tail]);
			expect(noteText('bulk-undo-dropped-host'), lang).toEqual(['demo.myshopify.com', 'shop.example.invalid']);
			unmount(component!);
			component = undefined;
		}
		setLocale('de');
	});

	it('waits on the run it was planned from until the undo opens', async () => {
		setLocale('de');
		const { opened, land } = await render(true);
		await press(t('bulk.undo.prepare'));
		// The answer is in: the move to the undo was asked for and has not landed.
		expect(opened).toEqual(['u1']);
		expect(note()).toBeUndefined();
		await land();
		expect(note()).toMatch(/^Höchstens 10 Pläne/);
	});

	it('is gone once the page moves on: not on the run the undo came from, and not when the undo is opened again', async () => {
		setLocale('de');
		const { show } = await render();
		await press(t('bulk.undo.prepare'));
		expect(note()).toMatch(/^Höchstens 10 Pläne/);
		await show('r1');
		expect(note()).toBeUndefined();
		await show('u1');
		expect(note()).toBeUndefined();
	});

	it('is gone when the page moves to another run before the undo opens, and stays gone there', async () => {
		setLocale('de');
		const { opened, show } = await render(true);
		await press(t('bulk.undo.prepare'));
		// The answer is in before the owner moves: otherwise this would test nothing.
		expect(opened).toEqual(['u1']);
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

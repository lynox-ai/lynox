import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readable } from 'svelte/store';
import { getLocale, setLocale, t, tf } from '../i18n.svelte.js';
import { resetSettingsViewer } from '../stores/settings-viewer.svelte.js';
import { bulkChangedColumns, bulkNothingToApprove, bulkSharedInvalid, bulkSharedInvalidText, bulkStep, bulkTableOf, bulkUndoDroppedNote, type BulkRunDetailData, type BulkTarget } from './bulk-runs.js';

// A run on a data-store table names the table, in the list and in its head, and the head names the
// columns its targets change. A preview with nothing to approve reads so in the list and marks no
// step after the preview. A reason every target shares stands once over the table, not in each row.

vi.mock('$app/stores', () => ({ page: readable({ url: new URL('http://localhost/app/hub?section=bulk') }) }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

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
		id: 'r1', createdAt: '2026-11-18T00:00:00Z', targetSystem: 'http:demo.myshopify.com', phase: 'approved', total: 3,
		changes: { update: 3, create: 0, delete: 0, unchanged: 0, invalid: 0 }, applied: 0, failed: 0, conflicts: 0, sentUnknown: 0, undone: 0,
		kind: 'apply', atomic: false, sourceRunId: null, writeMethod: null, probeConfirmed: true, writeForm: 'measured', haltReason: null, haltKey: null,
		costUsd: 0, costCapUsd: null, judge: null, maxTargets: null, failedOnce: null, failureLimit: 0, resumeOpen: 0, resumeTries: 0, resumeSends: 0, deselected: 0,
		checksum: 'c1', writeFormNote: null, writeFormConfirmation: null, judgeModel: null, resumesAt: null, probe: null, undoable: 0,
		listFirstPage: null, listStartChecksum: null, listNote: null, listFilters: null, judgeRule: null, judgeRuleHash: null, judgeServedBy: null, judgeOwnKey: false,
		...o,
	};
}

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let run: BulkRunDetailData;
let runTargets: BulkTarget[] = [];
let listRuns: BulkRunDetailData[] = [];
let locale: ReturnType<typeof getLocale>;

beforeEach(() => {
	locale = getLocale();
	setLocale('de');
	target = document.createElement('div');
	document.body.appendChild(target);
	resetSettingsViewer();
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
		if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
		if (u.endsWith('/bulk/runs')) return reply({ runs: listRuns });
		if (u.endsWith('/merges')) return reply({ merges: [] });
		const page = /\/targets\?offset=(\d+)&limit=(\d+)(&changed=1)?$/.exec(u);
		if (page) return reply({ targets: runTargets.slice(Number(page[1]), Number(page[1]) + Number(page[2])) });
		return reply(run);
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	resetSettingsViewer();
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

const KEYS = ['B01', 'B02', 'B03'];
const price = (key: string, i: number): BulkTarget => ({
	seq: i + 1, key, change: 'update', error: null, deselected: false,
	diff: { kind: 'fields', fields: [{ field: 'preis_chf', before: 4.5, after: 4.8 }] },
});
const badValue = (key: string, i: number): BulkTarget => ({ seq: i + 1, key, change: 'invalid', error: 'bad_value', deselected: false, diff: { kind: 'none' } });
const valid = { targetSystem: 'data_store', targetCollection: 'sortiment', phase: 'previewed' as const, total: 3, probeConfirmed: false };
const hopeless = { ...valid, changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 3 } };

async function detail(o: Partial<BulkRunDetailData>, targets: BulkTarget[]): Promise<void> {
	run = makeRun(o);
	runTargets = targets;
	const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
	component = mount(BulkRunDetail, { target, props: { runId: 'r1', onBack: () => {}, onOpen: () => {} } });
	await settle();
}

const text = (sel: string): string => target.querySelector(sel)?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
const marked = (): string | null => target.querySelector('li[aria-current="step"]')?.textContent?.trim() ?? null;

describe('a data-store run names its table', () => {
	it('the list tells a run with nothing to approve from one ready to approve, and names the table of both', async () => {
		listRuns = [
			makeRun({ ...hopeless, id: 'c8', createdAt: '2026-11-18T01:00:00Z' }),
			makeRun({ ...valid, id: '11', createdAt: '2026-11-18T02:00:00Z' }),
			// Every target taken out by the owner: it can be taken back in, so it is still a preview to approve.
			makeRun({ ...valid, id: 'd3', createdAt: '2026-11-18T03:00:00Z', changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 0 }, deselected: 3 }),
		];
		const { default: BulkRunsView } = await import('./BulkRunsView.svelte');
		component = mount(BulkRunsView, { target });
		await settle();
		const rows = [...target.querySelectorAll('tbody tr')];
		expect(rows).toHaveLength(3);
		const chips = rows.map((tr) => tr.querySelector('[data-testid="bulk-run-phase"]')?.textContent?.trim());
		expect(chips).toEqual(['Nichts freizugeben', 'Vorschau bereit', 'Vorschau bereit']);
		for (const tr of rows) {
			expect(tr.querySelector('[data-testid="bulk-run-host"]')?.textContent?.replace(/\s+/g, ' ').trim()).toBe('Tabelle sortiment');
			expect(tr.querySelector('[data-testid="bulk-run-host"] [data-testid="bulk-run-table"]')?.textContent).toBe('sortiment');
		}
	});

	it('the head names the table in the title and as the target, and the column its targets change', async () => {
		await detail(valid, KEYS.map(price));
		expect(text('[data-testid="bulk-title"]')).toBe('3 Ziele · Tabelle sortiment');
		expect(target.querySelector('[data-testid="bulk-title"] [data-testid="bulk-table"]')?.textContent).toBe('sortiment');
		const dts = [...target.querySelectorAll('dt')].map((d) => d.textContent?.trim());
		expect(dts).toContain('Spalte');
		expect(text('[data-testid="bulk-columns"]')).toBe('preis_chf');
		expect(target.querySelector('dd [data-testid="bulk-table"]')?.textContent).toBe('sortiment');
		expect(marked()).toBe('Freigabe');
	});

	it('a run the engine names no table for reads „Datenspeicher“, as before', async () => {
		await detail({ ...valid, targetCollection: null }, KEYS.map(price));
		expect(text('[data-testid="bulk-title"]')).toBe('3 Ziele · Datenspeicher');
		expect(target.querySelector('[data-testid="bulk-table"]')).toBeNull();
	});

	it('a run with nothing to approve marks no step after its preview, and says the shared reason once over the table, for all its rows', async () => {
		await detail(hopeless, KEYS.map(badValue));
		expect(marked()).toBe('Vorschau');
		const shared = target.querySelectorAll('[data-testid="bulk-invalid-shared"]');
		expect(shared).toHaveLength(1);
		expect(shared[0]?.textContent).toBe('Der neue Wert passt in allen 3 Zeilen nicht zum Typ der Spalte, etwa Text in einer Zahlenspalte. lynox ändert keine der Zeilen. Bitte lynox im Chat, den Lauf neu zu planen.');
		expect(target.querySelectorAll('[data-testid="bulk-invalid-text"]')).toHaveLength(0);
	});

	it('says the shared reason for all rows in English too', async () => {
		setLocale('en');
		await detail(hopeless, KEYS.map(badValue));
		expect(text('[data-testid="bulk-invalid-shared"]')).toBe('In all 3 rows the new value does not fit the column\'s type, such as text in a number column. lynox changes none of the rows. Ask lynox in the chat to plan the run again.');
	});

	it('a run whose targets are all taken out by the owner still stands at its approval', async () => {
		await detail({ ...valid, changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 0 }, deselected: 3 }, KEYS.map((k, i) => ({ ...price(k, i), deselected: true })));
		expect(marked()).toBe('Freigabe');
	});

	it('names no column a left-out target names, and none from a first page alone', async () => {
		const ghost: BulkTarget = { ...badValue('B03', 2), change: 'invalid', error: 'unknown_column', diff: { kind: 'fields', fields: [{ field: 'preis_eur', before: null, after: 4.8 }] } };
		await detail({ ...valid, changes: { update: 2, create: 0, delete: 0, unchanged: 0, invalid: 1 } }, [price('B01', 0), price('B02', 1), ghost]);
		expect(text('[data-testid="bulk-columns"]')).toBe('preis_chf');
		if (component) unmount(component);
		component = undefined;
		target.innerHTML = '';
		const eight = Array.from({ length: 8 }, (_, i) => price(`B0${String(i)}`, i));
		await detail({ ...valid, phase: 'done', total: 8, applied: 8, changes: { update: 8, create: 0, delete: 0, unchanged: 0, invalid: 0 } }, eight);
		expect(target.querySelectorAll('[data-testid="bulk-target-key"], tbody tr').length, 'the done run shows only its first page').toBeLessThan(8 * 2);
		expect(target.querySelector('[data-testid="bulk-columns"]')).toBeNull();
	});

	it('names the table and the bulk run by the page\'s words in the reasons of a data-store run', () => {
		setLocale('de');
		expect(t('bulk.invalid.unknown_column')).toMatch(/^Diese Tabelle hat die Spalte nicht/);
		expect(t('bulk.invalid_all.unknown_column')).toMatch(/^Diese Tabelle hat die Spalte nicht/);
		expect(t('bulk.invalid.subject_column')).toContain('Das tut ein Massenlauf nicht.');
		expect(t('bulk.invalid_all.subject_column')).toContain('Das tut ein Massenlauf nicht.');
		setLocale('en');
		expect(t('bulk.invalid.unknown_column')).toMatch(/^This table does not have the column/);
		expect(t('bulk.invalid_all.unknown_column')).toMatch(/^This table does not have the column/);
	});

	it('reasons that differ stay in their rows, and the approval sends the owner to each target for them', async () => {
		const mixed = [badValue('B01', 0), badValue('B02', 1), { ...badValue('B03', 2), error: 'unknown_column' }];
		await detail(hopeless, mixed);
		expect(target.querySelector('[data-testid="bulk-invalid-shared"]')).toBeNull();
		expect(target.querySelectorAll('[data-testid="bulk-invalid-text"]')).toHaveLength(3);
		// The heading says there is nothing to approve; the line sends the owner to each target and asks to plan again,
		// as each row does for its own reason.
		expect(target.querySelector('#bulk-approve-nothing')?.textContent).toBe('lynox lässt alle 3 Ziele aus. Die Gründe stehen bei jedem Ziel. Bitte lynox im Chat, den Lauf neu zu planen, wenn du die Ursache behoben hast.');
	});

	it('with the shared reason over the table, the approval neither sends the owner to each target nor repeats the call to plan again', async () => {
		await detail(hopeless, KEYS.map(badValue));
		expect(target.querySelector('#bulk-approve-nothing')?.textContent).toBe('lynox lässt alle 3 Ziele aus.');
		// The call to plan again stands once, in the shared reason over the table.
		expect(target.textContent?.split('Bitte lynox im Chat').length).toBe(2);
		expect(target.textContent).not.toContain('Die Gründe stehen bei jedem Ziel');
		if (component) unmount(component);
		component = undefined;
		target.innerHTML = '';
		setLocale('en');
		await detail(hopeless, KEYS.map(badValue));
		expect(target.querySelector('#bulk-approve-nothing')?.textContent).toBe('lynox skips all 3 targets.');
		expect(target.textContent?.split('Ask lynox in the chat').length).toBe(2);
		expect(target.textContent).not.toContain('The reason is shown on each target');
	});
});

describe('the helpers', () => {
	const changes = (o: Partial<BulkRunDetailData['changes']>): BulkRunDetailData['changes'] => ({ update: 0, create: 0, delete: 0, unchanged: 0, invalid: 0, ...o });

	it('only a data-store run has a table, and only a named one', () => {
		expect(bulkTableOf({ targetSystem: 'data_store', targetCollection: 'sortiment' })).toBe('sortiment');
		expect(bulkTableOf({ targetSystem: 'data_store', targetCollection: '' })).toBeNull();
		expect(bulkTableOf({ targetSystem: 'data_store' })).toBeNull();
		expect(bulkTableOf({ targetSystem: 'workspace', targetCollection: 'sortiment' })).toBeNull();
	});

	it('nothing to approve holds for a preview with no write, not for one that writes, one the owner took targets out of, or a run past its preview', () => {
		expect(bulkNothingToApprove({ phase: 'previewed', changes: changes({ invalid: 3 }) })).toBe(true);
		expect(bulkNothingToApprove({ phase: 'previewed', changes: changes({ invalid: 2 }), deselected: 1 })).toBe(false);
		expect(bulkStep(makeRun({ phase: 'previewed', changes: changes({ invalid: 2 }), deselected: 1 }))).toBe('approval');
		expect(bulkNothingToApprove({ phase: 'previewed', changes: changes({ update: 1, invalid: 2 }) })).toBe(false);
		expect(bulkNothingToApprove({ phase: 'done', changes: changes({ invalid: 3 }) })).toBe(false);
		expect(bulkStep(makeRun({ phase: 'previewed', changes: changes({ invalid: 3 }) }))).toBe('preview');
		expect(bulkStep(makeRun({ phase: 'previewed', changes: changes({ update: 1 }) }))).toBe('approval');
	});

	it('a shared reason needs every target, two at least, and a sentence that names no target', () => {
		const all = { total: 3, changes: changes({ invalid: 3 }) };
		expect(bulkSharedInvalid(all, KEYS.map(badValue))).toBe('bad_value');
		expect(bulkSharedInvalid(all, KEYS.slice(0, 2).map(badValue))).toBeNull();
		expect(bulkSharedInvalid({ total: 1, changes: changes({ invalid: 1 }) }, [badValue('B01', 0)])).toBeNull();
		expect(bulkSharedInvalid({ total: 3, changes: changes({ invalid: 2, update: 1 }) }, [badValue('B01', 0), badValue('B02', 1), price('B03', 2)])).toBeNull();
		expect(bulkSharedInvalid(all, KEYS.map((k, i) => ({ ...badValue(k, i), error: 'new_link_domain' })))).toBeNull();
	});

	it('a shared reason says products where the line above the targets does, and only where its sentence has that form', () => {
		const key = { t: (k: string) => k, tf: (k: string, v: Record<string, string>) => `${k} n=${v['n'] ?? ''}` };
		expect(bulkSharedInvalidText('target_too_large', 2, key, true)).toBe('bulk.invalid_all.target_too_large_products n=2');
		expect(bulkSharedInvalidText('target_too_large', 2, key, false)).toBe('bulk.invalid_all.target_too_large n=2');
		expect(bulkSharedInvalidText('target_too_large', 2, key)).toBe('bulk.invalid_all.target_too_large n=2');
		expect(bulkSharedInvalidText('bad_value', 3, key, true)).toBe('bulk.invalid_all.bad_value n=3');
	});

	it('the changed columns come once each, in the order they first come, only of targets the run writes', () => {
		const two: BulkTarget = { ...price('B02', 1), diff: { kind: 'fields', fields: [{ field: 'artikel', before: 'a', after: 'b' }, { field: 'preis_chf', before: 1, after: 2 }] } };
		const left: BulkTarget = { ...badValue('B03', 2), diff: { kind: 'fields', fields: [{ field: 'preis_eur', before: null, after: 1 }] } };
		const out: BulkTarget = { ...price('B04', 3), deselected: true, diff: { kind: 'fields', fields: [{ field: 'menge', before: 1, after: 2 }] } };
		expect(bulkChangedColumns([price('B01', 0), two, left, out])).toEqual(['preis_chf', 'artikel']);
	});

	it('a deleted data-store plan is named by its table in the note over an undo', () => {
		const i18n = { t, tf };
		const note = bulkUndoDroppedNote([{ targetSystem: 'data_store', targetCollection: 'sortiment', createdAt: '2026-11-18 01:00:00', targets: 3, listUnread: false, replaced: false }], 10, 'de', i18n);
		const parts = note !== null && 'one' in note ? note.one : [];
		const hosts = parts.filter((x) => 'host' in x);
		expect(hosts).toEqual([expect.objectContaining({ host: 'sortiment' })]);
		const before = parts.slice(0, parts.indexOf(hosts[0]!)).map((x) => ('text' in x ? x.text : '')).join('');
		expect(before.endsWith('Tabelle ')).toBe(true);
	});
});

describe('a data-store run names its rows and what it could not write on them', () => {
	const ROW = { 'B01': 'Apéro-Brot', 'B02': 'Zopf gross', 'B03': 'Ruchbrot' } as Record<string, string>;
	const named = (t: BulkTarget): BulkTarget => ({ ...t, title: ROW[t.key]! });
	const refused = (key: string, i: number, rejected: { field: string; value?: unknown } = { field: 'preis_chf', value: 'plus 0.30' }): BulkTarget => ({
		...badValue(key, i), title: ROW[key]!,
		before: { absent: false, value: { sku: key, artikel: ROW[key], preis_chf: 4.5 } },
		rejected,
	});
	const keys = (): string[] => [...target.querySelectorAll('[data-testid="bulk-target-key"]')].map((x) => x.textContent?.trim() ?? '');
	const titles = (): string[] => [...target.querySelectorAll('tbody [data-testid="bulk-target-title"]')].map((x) => x.textContent?.replace(/\s+/g, ' ').trim() ?? '');

	it('names each row by its name, with the key it is found by below', async () => {
		await detail(valid, KEYS.map(price).map(named));
		expect(titles()).toEqual(['Apéro-Brot', 'Zopf gross', 'Ruchbrot']);
		expect(keys()).toEqual(['B01', 'B02', 'B03']);
	});

	it('rows of one name are told apart by the key below each, with no handle or number beside the name', async () => {
		// A handle on the rows, which the engine never sends for a data-store row: the page would show
		// it beside a shared name anywhere else, so here it shows that this branch shows none.
		await detail(valid, KEYS.map(price).map((t) => ({ ...t, title: 'Apéro-Brot', titleShared: true as const, handle: `apero-brot-${t.key}` })));
		expect(titles()).toEqual(['Apéro-Brot', 'Apéro-Brot', 'Apéro-Brot']);
		expect(keys()).toEqual(['B01', 'B02', 'B03']);
		expect(target.querySelector('[data-testid="bulk-target-second"]')).toBeNull();
	});

	it('a row without a name keeps its key alone, as before', async () => {
		await detail(valid, KEYS.map(price));
		expect(titles()).toEqual([]);
		expect(keys()).toEqual(['B01', 'B02', 'B03']);
	});

	it('a name on a row of a run that is not on a data-store table stays as that run shows it', async () => {
		await detail({ ...valid, targetSystem: 'workspace', targetCollection: null }, KEYS.map(price).map(named));
		expect(titles()).toEqual([]);
	});

	it('says on each refused row the column, the value it holds now and the value not written, struck', async () => {
		await detail(hopeless, KEYS.map((k, i) => refused(k, i)));
		const lines = [...target.querySelectorAll('[data-testid="bulk-rejected"]')];
		expect(lines).toHaveLength(3);
		expect(lines[0]!.textContent?.replace(/\s+/g, ' ').trim()).toBe('preis_chf: 4.5 → plus 0.30 nicht geschrieben');
		expect(lines[0]!.querySelector('s[data-testid="bulk-rejected-value"]')?.textContent).toBe('plus 0.30');
		expect(lines[0]!.querySelector('[data-testid="bulk-rejected-now"]')?.textContent).toBe('4.5');
		// The reason they share stands once above, the rows keep only what is theirs.
		expect(target.querySelectorAll('[data-testid="bulk-invalid-shared"]')).toHaveLength(1);
	});

	it('names the column the plan could not write in the head of a run whose every row is refused', async () => {
		await detail(hopeless, KEYS.map((k, i) => refused(k, i)));
		expect(text('[data-testid="bulk-columns"]')).toBe('preis_chf');
	});

	it('shows no planned value that looked like a secret, and says so; a column the table lacks shows no value it holds now', async () => {
		const withheld = refused('B01', 0, { field: 'preis_chf' });
		const unknown: BulkTarget = { ...refused('B02', 1, { field: 'rabatt', value: 5 }), error: 'unknown_column' };
		await detail({ ...hopeless, total: 2 }, [withheld, unknown]);
		const [first, second] = [...target.querySelectorAll('[data-testid="bulk-rejected"]')];
		expect(first!.querySelector('[data-testid="bulk-rejected-value"]')).toBeNull();
		expect(first!.querySelector('[data-testid="bulk-rejected-withheld"]')?.textContent).toBe(t('bulk.rejected.withheld'));
		expect(second!.querySelector('[data-testid="bulk-rejected-now"]')).toBeNull();
		expect(second!.textContent?.replace(/\s+/g, ' ').trim()).toBe('rabatt: 5 nicht geschrieben');
	});

	it('says it in English too', async () => {
		setLocale('en');
		await detail(hopeless, KEYS.map((k, i) => refused(k, i)));
		expect(target.querySelector('[data-testid="bulk-rejected"]')?.textContent?.replace(/\s+/g, ' ').trim()).toBe('preis_chf: 4.5 → plus 0.30 not written');
	});
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, setLocale } from '../i18n.svelte.js';
import type { BulkRunDetailData, BulkTarget } from './bulk-runs.js';

// A target the write found already holding its planned value was not written: the head counts it
// unchanged, and its row said "(empty) → new value" all the same, a change lynox did not make. Its
// row now says it was so already, and the undo offer says it stays. An undo's row whose value to
// go back to is empty shows "(empty)", not nothing.

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

const SHOP = 'http:demo.myshopify.com';
function makeRun(o: Partial<BulkRunDetailData> = {}): BulkRunDetailData {
	return {
		id: 'r1', createdAt: '2026-12-15T15:50:00Z', targetSystem: SHOP, phase: 'done', total: 2,
		changes: { update: 2, create: 0, delete: 0, unchanged: 0, invalid: 0 }, applied: 2, failed: 0, conflicts: 0, sentUnknown: 0, undone: 0,
		kind: 'apply', atomic: false, sourceRunId: null, writeMethod: null, probeConfirmed: true, writeForm: 'unmeasured', haltReason: null, haltKey: null,
		costUsd: 0, costCapUsd: null, judge: null, maxTargets: 2, failedOnce: 0, failureLimit: 0, resumeOpen: 0, resumeTries: 0, resumeSends: 0, deselected: 0,
		checksum: null, writeFormNote: null, writeFormConfirmation: null, judgeModel: null, resumesAt: null, probe: null, undoable: 1,
		undoableParts: { written: 1, open: 0 }, foundAsPlanned: 1,
		heads: { deselected: 0, invalid: 0, unchanged: 1, takenBack: 0, written: 1, settled: 0, conflict: 0, unclear: 0, failed: 0, open: 0 },
		listFirstPage: null, listStartChecksum: null, listNote: null, listFilters: null, judgeRule: null, judgeRuleHash: null, judgeServedBy: null, judgeOwnKey: false,
		undoneBy: null,
		...o,
	};
}
const fields = (before: string | null, after: string | null): BulkTarget['diff'] =>
	({ kind: 'fields', fields: [{ field: 'seo_title', before, after }] }) as BulkTarget['diff'];
const targetAt = (seq: number, diff: BulkTarget['diff'], o: Partial<BulkTarget> = {}): BulkTarget =>
	({ seq, key: `gid://shopify/Product/${seq}`, title: `Produkt ${seq}`, change: 'update', diff, error: null, deselected: false, written: false, undone: false, ...o }) as BulkTarget;

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let run: BulkRunDetailData;
let targets: BulkTarget[];

beforeEach(() => {
	setLocale('de');
	target = document.createElement('div');
	document.body.appendChild(target);
	run = makeRun();
	targets = [];
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
		if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
		if (u.includes('/targets?')) return reply({ targets });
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
	component = mount(BulkRunDetail, { target, props: { runId: 'r1', onBack: () => {}, onOpen: () => {} } });
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}
const cells = (): HTMLElement[] => [...target.querySelectorAll<HTMLElement>('[data-testid="bulk-values-cell"]')];
const inCell = (cell: HTMLElement, id: string): HTMLElement | null => cell.querySelector(`[data-testid="${id}"]`);

describe('a target the write found already holding its planned value', () => {
	it('says on its row that it was so already and shows the value it holds, not a change', async () => {
		targets = [
			targetAt(0, fields(null, 'LX Probe SEO-Titel 2'), { written: true, sentUnchanged: ['seo_description'] }),
			targetAt(1, fields(null, 'LX Probe SEO-Titel 2'), { found: true, sentUnchanged: ['seo_description'] }),
		];
		await render();
		const [written, found] = cells();
		expect(written).toBeDefined();
		expect(found).toBeDefined();
		// The written one keeps its change, before and after.
		expect(inCell(written!, 'bulk-after')?.textContent).toBe('LX Probe SEO-Titel 2');
		expect(inCell(written!, 'bulk-target-found')).toBeNull();
		expect(inCell(written!, 'bulk-sent-unchanged')).not.toBeNull();
		// The found one: the sentence, the value it holds, and no pair of values.
		expect(inCell(found!, 'bulk-target-found')?.textContent).toBe(t('bulk.target.found'));
		expect(inCell(found!, 'bulk-found-value')?.textContent).toBe('LX Probe SEO-Titel 2');
		expect(inCell(found!, 'bulk-after')).toBeNull();
		expect(found!.textContent).not.toContain('→');
		expect(found!.textContent).not.toContain(t('bulk.preview.empty_value'));
		expect(inCell(found!, 'bulk-values-label')).toBeNull();
		// Nothing was sent to it, so no field went along unchanged either.
		expect(inCell(found!, 'bulk-sent-unchanged')).toBeNull();
	});

	it('shows "(leer)" as the value a found target holds where its planned value is empty', async () => {
		targets = [targetAt(0, fields('Alt', ''), { found: true })];
		await render();
		const [cell] = cells();
		expect(inCell(cell!, 'bulk-found-value')?.textContent).toBe(t('bulk.preview.empty_value'));
	});

	it('says a found entry to delete was removed already and shows no field under it, while a found update keeps its "(leer)"', async () => {
		run = makeRun({ total: 2, changes: { update: 1, create: 0, delete: 1, unchanged: 0, invalid: 0 } });
		targets = [
			targetAt(0, { kind: 'fields', fields: [{ field: '', before: 'Inhalt', after: null }] } as BulkTarget['diff'], { change: 'delete', found: true }),
			targetAt(1, fields('Alt', ''), { found: true }),
		];
		await render();
		const [gone, emptied] = cells();
		expect(inCell(gone!, 'bulk-target-found')?.textContent).toBe(t('bulk.target.found_delete'));
		expect(inCell(gone!, 'bulk-found-value')).toBeNull();
		expect(inCell(gone!, 'bulk-field-name')).toBeNull();
		expect(gone!.textContent).not.toContain(t('bulk.preview.empty_value'));
		expect(inCell(emptied!, 'bulk-target-found')?.textContent).toBe(t('bulk.target.found'));
		expect(inCell(emptied!, 'bulk-found-value')?.textContent).toBe(t('bulk.preview.empty_value'));
	});

	it('links a found entry to delete to nothing, and keeps the link of a found update and of a written delete', async () => {
		run = makeRun({ total: 3, changes: { update: 1, create: 0, delete: 2, unchanged: 0, invalid: 0 } });
		const del = { kind: 'fields', fields: [{ field: '', before: 'Inhalt', after: null }] } as BulkTarget['diff'];
		targets = [
			targetAt(0, del, { change: 'delete', found: true }),
			targetAt(1, fields('Alt', 'Neu'), { found: true }),
			targetAt(2, del, { change: 'delete', written: true }),
		];
		await render();
		const names = [...target.querySelectorAll<HTMLElement>('[data-testid="bulk-values-cell"]')].map((c) => c.previousElementSibling as HTMLElement);
		expect(names[0]?.textContent).toContain('Produkt 0');
		expect(names[0]?.querySelector('[data-testid="bulk-target-admin"]')).toBeNull();
		expect(names[0]?.querySelector('a')).toBeNull();
		expect(names[1]?.querySelector('[data-testid="bulk-target-admin"]')).not.toBeNull();
		expect(names[2]?.querySelector('[data-testid="bulk-target-admin"]')).not.toBeNull();
	});

	it('names a found entry to delete without a title by its number, unlinked', async () => {
		targets = [targetAt(0, { kind: 'fields', fields: [{ field: '', before: 'Inhalt', after: null }] } as BulkTarget['diff'], { change: 'delete', found: true, title: undefined })];
		await render();
		const name = cells()[0]?.previousElementSibling as HTMLElement;
		expect(name.querySelector('[data-testid="bulk-target-gone"]')?.textContent).toBe(t('bulk.target.product').replace('{n}', '0'));
		expect(name.querySelector('a')).toBeNull();
	});

	it('says in the undo offer of a run with an entry to delete that found targets were already as planned', async () => {
		run = makeRun({ total: 2, foundAsPlanned: 1, changes: { update: 1, create: 0, delete: 1, unchanged: 0, invalid: 0 } });
		targets = [targetAt(0, fields(null, 'X'), { written: true }), targetAt(1, { kind: 'fields', fields: [{ field: '', before: 'Inhalt', after: null }] } as BulkTarget['diff'], { change: 'delete', found: true })];
		await render();
		expect(target.querySelector('[data-testid="bulk-undo-explain"]')?.textContent).toContain('1\u00a0Ziel war schon im geplanten Stand und bleibt, wie es ist.');
	});

	it('words a found entry to delete in English too', async () => {
		setLocale('en');
		targets = [targetAt(0, { kind: 'fields', fields: [{ field: '', before: 'Inhalt', after: null }] } as BulkTarget['diff'], { change: 'delete', found: true })];
		await render();
		const [cell] = cells();
		expect(inCell(cell!, 'bulk-target-found')?.textContent).toBe('Already removed. lynox deleted nothing here.');
		expect(cell!.textContent).not.toContain('(empty)');
	});

	it('lists no markup change on a found target, and does on a written one', async () => {
		const link = { kind: 'element' as const, namespace: 'html', element: 'a', attributes: [['href', 'https://x.example/']] as [string, string][], text: null, inTemplate: false };
		const markup = [{ field: 'body_html', added: [link], removed: [], addsOutsideAllowlist: true }];
		targets = [
			targetAt(0, fields('Alt', '<a href="https://x.example/">Neu</a>'), { written: true, markupChanges: markup } as unknown as Partial<BulkTarget>),
			targetAt(1, fields('Alt', '<a href="https://x.example/">Neu</a>'), { found: true, markupChanges: markup } as unknown as Partial<BulkTarget>),
		];
		await render();
		const [written, found] = cells();
		expect(inCell(written!, 'bulk-markup')).not.toBeNull();
		expect(inCell(found!, 'bulk-markup')).toBeNull();
	});

	it('shows no line of a description diff on a found description target, only the sentence', async () => {
		targets = [targetAt(0, { kind: 'text', removed: ['alt'], added: ['neu'] } as BulkTarget['diff'], { found: true })];
		await render();
		const [cell] = cells();
		expect(inCell(cell!, 'bulk-target-found')?.textContent).toBe(t('bulk.target.found'));
		expect(cell!.querySelector('pre')).toBeNull();
	});

	it('says in the undo offer that the found target stays', async () => {
		targets = [targetAt(0, fields(null, 'X'), { written: true }), targetAt(1, fields(null, 'X'), { found: true })];
		await render();
		expect(target.querySelector('[data-testid="bulk-undo-explain"]')?.textContent).toContain('1\u00a0Ziel hatte den geplanten Wert schon und bleibt, wie es ist.');
	});
});

describe('nothing on the right of the arrow', () => {
	it('leaves the right of the arrow of a value to delete blank, not "(leer)": it goes, it is not emptied', async () => {
		run = makeRun({ phase: 'previewed', total: 1, applied: 0, foundAsPlanned: 0, undoable: 0, undoableParts: { written: 0, open: 0 },
			changes: { update: 0, create: 0, delete: 1, unchanged: 0, invalid: 0 },
			heads: { deselected: 0, invalid: 0, unchanged: 0, takenBack: 0, written: 0, settled: 0, conflict: 0, unclear: 0, failed: 0, open: 1 } });
		targets = [targetAt(0, { kind: 'fields', fields: [{ field: '', before: 'Inhalt', after: null }] } as BulkTarget['diff'], { change: 'delete' })];
		await render();
		const [cell] = cells();
		expect(inCell(cell!, 'bulk-after')).not.toBeNull();
		expect(inCell(cell!, 'bulk-after')?.textContent).toBe('');
	});

	it('shows "(leer)" in an undo whose value to go back to is empty, not nothing', async () => {
		run = makeRun({ kind: 'undo', phase: 'previewed', sourceRunId: 's1', applied: 0, foundAsPlanned: 0, undoable: 0, undoableParts: { written: 0, open: 0 },
			heads: { deselected: 0, invalid: 0, unchanged: 0, takenBack: 0, written: 0, settled: 0, conflict: 0, unclear: 0, failed: 0, open: 2 } });
		targets = [targetAt(0, fields('LX Probe SEO-Titel 2', null)), targetAt(1, fields('LX Probe SEO-Titel 2', 'LX Probe SEO-Titel'))];
		await render();
		const [empty, valued] = cells();
		expect(inCell(empty!, 'bulk-after')?.textContent).toBe(t('bulk.preview.empty_value'));
		expect(inCell(valued!, 'bulk-after')?.textContent).toBe('LX Probe SEO-Titel');
		expect(inCell(empty!, 'bulk-before')?.textContent).toBe('LX Probe SEO-Titel 2');
	});
});

describe('a translated target', () => {
	const translatedAt = (seq: number, before: string | null, after: string, o: Partial<BulkTarget> = {}): BulkTarget =>
		targetAt(seq, { kind: 'fields', fields: [{ field: 'tr_title', before, after }] } as BulkTarget['diff'],
			{ key: `gid://shopify/Product/${seq}#fr/title`, originals: [{ field: 'tr_title', text: 'Olivenöl kalt gepresst', locale: 'de' }], ...o } as Partial<BulkTarget>);

	it('shows only the value a found translation target holds, not the original beside it', async () => {
		targets = [translatedAt(0, 'Ancien', 'Huile d’olive', { found: true })];
		await render();
		const [cell] = cells();
		expect(inCell(cell!, 'bulk-target-found')?.textContent).toBe(t('bulk.target.found'));
		expect(inCell(cell!, 'bulk-found-value')?.textContent).toBe('Huile d’olive');
		expect(inCell(cell!, 'bulk-translated')).toBeNull();
		expect(inCell(cell!, 'bulk-after')).toBeNull();
	});
});

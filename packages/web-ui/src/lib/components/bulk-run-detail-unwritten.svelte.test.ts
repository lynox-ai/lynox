import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, tf, setLocale } from '../i18n.svelte.js';
import type { BulkRunDetailData, BulkTarget } from './bulk-runs.js';

// A judged target whose verdict left a field unwritten says so by the target, field by field with
// why (U-785), and an unchanged one of them stands with the changes, counted on its own in the head
// line: the owner sees why lynox wrote nothing there instead of finding it folded away.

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
const SHOP = 'http:demo.myshopify.com';
type Unwritten = NonNullable<BulkTarget['unwritten']>;
const writtenAt = (seq: number, unwritten?: Unwritten): BulkTarget =>
	({ seq, key: `gid://shopify/Product/${seq}`, change: 'update', diff: fieldsDiff('', `Neu ${seq}`), error: null, deselected: false, written: true, undone: false, ...(unwritten ? { unwritten } : {}) }) as BulkTarget;
const unchangedAt = (seq: number, unwritten?: Unwritten): BulkTarget =>
	({ seq, key: `gid://shopify/Product/${seq}`, change: 'unchanged', diff: { kind: 'none' }, error: null, deselected: false, written: false, undone: false, ...(unwritten ? { unwritten } : {}) }) as unknown as BulkTarget;

/** A done run of four: one written, one unchanged with a value lynox could not read the source of, two plainly unchanged. */
function doneRun(): void {
	run = makeRun({ phase: 'done', undone: 0, undoneBy: null, targetSystem: SHOP, total: 4, applied: 1,
		changes: { update: 1, create: 0, delete: 0, unchanged: 3, invalid: 0 },
		judge: { tier: 'standard', unjudged: 0, judged: 4, sourceUnread: 1 },
		heads: { deselected: 0, invalid: 0, noNewValue: 1, unchanged: 2, takenBack: 0, written: 1, settled: 0, conflict: 0, unclear: 0, failed: 0, open: 0 } });
	targets = [writtenAt(1), unchangedAt(2, [{ field: 'seo_title', reason: 'source_unread' }]), unchangedAt(3), unchangedAt(4)];
}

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
		const page = /\/targets\?offset=(\d+)&limit=(\d+)(&changed=1)?$/.exec(u);
		if (page) {
			// As the engine serves it: the changed targets and the unchanged ones with a field left
			// unwritten, the written ones first; otherwise plan order.
			const from = page[3]
				? targets.filter((x) => x.change !== 'unchanged' || (x.unwritten?.length ?? 0) > 0).sort((a, b) => Number(b.written === true) - Number(a.written === true) || a.seq - b.seq)
				: targets;
			return reply({ targets: from.slice(Number(page[1]), Number(page[1]) + Number(page[2])) });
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

async function render(): Promise<void> {
	const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
	component = mount(BulkRunDetail, { target, props: { runId: 'r1', onBack: () => {}, onOpen: () => {} } });
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}
const rows = (): string[] => [...target.querySelectorAll<HTMLAnchorElement>('[data-testid="bulk-target-admin"]')].map((a) => a.getAttribute('href')!.replace(/.*\//, ''));
const button = (text: string): HTMLButtonElement | undefined => [...target.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text);
const counts = (): string => target.querySelector('[data-testid="bulk-counts"]')?.textContent ?? '';
const hints = (): { reason: string | null; text: string }[] =>
	[...target.querySelectorAll<HTMLElement>('[data-testid="bulk-unwritten-field"]')].map((li) => ({ reason: li.dataset['reason'] ?? null, text: li.textContent?.trim() ?? '' }));

describe('a target the verdict left a field unwritten on', () => {
	it('stands with the changes, says why under its head, and counts apart from the unchanged ones', async () => {
		doneRun();
		await render();
		expect(rows()).toEqual(['1', '2']);
		const box = target.querySelector('[data-testid="bulk-unwritten"]');
		expect(box?.textContent).toContain('Nicht geschrieben, der bisherige Wert bleibt:');
		expect(hints()).toEqual([{ reason: 'source_unread', text: expect.stringMatching(/ — steht nur in formatiertem Text oder einem zusammengesetzten Feld wie Masse oder Attributen, das lynox hier nicht liest$/u) }]);
		expect(counts()).toContain('1\u00a0ohne\u00a0neuen\u00a0Wert');
		expect(counts()).toContain('2\u00a0unverändert');
		// The fold counts only the plainly unchanged ones: the other one is already on the page.
		expect(button(tf('bulk.preview.show_unchanged', { n: '2' }))).toBeDefined();
	});

	it('names each field with its reason, in English too', async () => {
		run = makeRun({ phase: 'previewed', undone: 0, undoneBy: null, targetSystem: SHOP, total: 3, applied: 0,
			changes: { update: 1, create: 0, delete: 0, unchanged: 2, invalid: 0 }, judge: { tier: 'standard', unjudged: 0, judged: 3, sourceUnread: 1 } });
		targets = [
			writtenAt(1, [{ field: 'seo_description', reason: 'omitted' }]),
			unchangedAt(2, [{ field: 'seo_title', reason: 'not_found' }, { field: 'seo_description', reason: 'source_unread' }]),
			unchangedAt(3),
		];
		targets[0] = { ...targets[0]!, written: false };
		setLocale('en');
		await render();
		expect(hints().map((h) => [h.reason, h.text.replace(/^.* — /u, '')])).toEqual([
			['omitted', 'lynox proposed no value'],
			['not_found', 'not found word for word in the product data'],
			['source_unread', 'appears only in formatted text or a compound field such as dimensions or attributes, which lynox does not read here'],
		]);
		expect(target.textContent).toContain('Not written, the current value stays:');
		// Each line names its field by the label the page gives it elsewhere.
		expect(hints()[1]!.text.startsWith(`${t('bulk.field.shopify.seo_title')} — `)).toBe(true);
	});

	it('says a value not found of the row\'s data on a table run', async () => {
		run = makeRun({ phase: 'previewed', undone: 0, undoneBy: null, targetSystem: 'data_store', targetCollection: 'produkte', total: 1, applied: 0,
			changes: { update: 0, create: 0, delete: 0, unchanged: 1, invalid: 0 }, judge: { tier: 'standard', unjudged: 0, judged: 1, sourceUnread: 0 } });
		targets = [{ ...unchangedAt(1, [{ field: 'material', reason: 'not_found' }, { field: 'pflege', reason: 'source_unread' }]), key: 'A-1' } as BulkTarget];
		await render();
		expect(hints().map((h) => [h.reason, h.text.replace(/^.* — /u, '')])).toEqual([
			['not_found', 'steht nicht wörtlich in den Daten dieser Zeile'],
			['source_unread', t('bulk.preview.unwritten.source_unread')],
		]);
		setLocale('en');
		flushSync();
		await tick();
		expect(hints()[0]!.text.endsWith("not found word for word in this row's data")).toBe(true);
	});

	it('shows nothing of it where no field was left unwritten', async () => {
		run = makeRun({ phase: 'done', undone: 0, undoneBy: null, targetSystem: SHOP, total: 1, applied: 1,
			changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 0 },
			heads: { deselected: 0, invalid: 0, noNewValue: 0, unchanged: 0, takenBack: 0, written: 1, settled: 0, conflict: 0, unclear: 0, failed: 0, open: 0 } });
		targets = [writtenAt(1)];
		await render();
		expect(target.querySelector('[data-testid="bulk-unwritten"]')).toBeNull();
		expect(counts()).not.toContain('ohne\u00a0neuen\u00a0Wert');
	});
});

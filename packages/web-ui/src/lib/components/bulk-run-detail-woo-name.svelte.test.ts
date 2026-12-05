import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { tf } from '../i18n.svelte.js';
import type { BulkRunDetailData, BulkTarget } from './bulk-runs.js';
import { bulkTargetLabel, bulkVisibleText } from './bulk-runs.js';

// A WooCommerce target has no admin link and was named in sentences by its API address only. Where
// the store's read answered a name, the sentence names the product by it; without one, the address
// stays. The name is the store's text: shown as text, its control and bidi characters made visible.

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

const HOST = 'shop.example.com';
const KEY = `https://${HOST}/wp-json/wc/v3/products/11`;
const i18nStub = { tf: (k: string, v: Record<string, string>) => `${k}:${Object.values(v).join(',')}` };

function makeRun(o: Partial<BulkRunDetailData> = {}): BulkRunDetailData {
	return {
		id: 'r1', createdAt: '2026-12-05T18:00:00Z', targetSystem: `http:${HOST}`, phase: 'writing', total: 20,
		changes: { update: 20, create: 0, delete: 0, unchanged: 0, invalid: 0 }, applied: 1, failed: 0, conflicts: 0, sentUnknown: 0, undone: 0,
		kind: 'apply', atomic: false, sourceRunId: null, writeMethod: null, probeConfirmed: false, writeForm: 'measured', haltReason: 'probeRequired', haltKey: 'probeRequired',
		costUsd: 0, costCapUsd: null, judge: null, maxTargets: 20, failedOnce: 0, failureLimit: 0, resumeOpen: 0, resumeTries: 0, resumeSends: 0, deselected: 0,
		checksum: null, writeFormNote: null, writeFormConfirmation: null, judgeModel: null, resumesAt: null, probe: { key: KEY, fields: ['regular_price'] }, undoable: 0,
		listFirstPage: null, listStartChecksum: null, listNote: null, listFilters: null, judgeRule: null, judgeRuleHash: null, judgeServedBy: null, judgeOwnKey: false,
		...o,
	};
}
const wooTarget = (title: string | undefined): BulkTarget => ({
	seq: 1, key: KEY, change: 'update', error: null, deselected: false, written: true,
	diff: { kind: 'fields', fields: [{ field: 'regular_price', before: '13.00', after: '14.00' }] },
	...(title === undefined ? {} : { title }),
}) as BulkTarget;

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let run: BulkRunDetailData;
let targets: BulkTarget[];

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	run = makeRun();
	targets = [wooTarget('Teekanne Gusseisen')];
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
		if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
		const page = /\/targets\?offset=(\d+)&limit=(\d+)(&changed=1)?$/.exec(u);
		if (page) return reply({ targets: targets.slice(Number(page[1]), Number(page[1]) + Number(page[2])) });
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

const probeSentence = (): string | null | undefined => target.querySelector('[data-testid="bulk-probe-explain"]')?.textContent;

describe('a WooCommerce target named in a sentence', () => {
	it('bulkTargetLabel takes the title the store answered before the number or the key', () => {
		expect(bulkTargetLabel(`http:${HOST}`, { key: KEY, title: 'Teekanne' }, i18nStub)).toBe('Teekanne');
		expect(bulkTargetLabel(`http:${HOST}`, { key: KEY }, i18nStub)).toBe(KEY);
		expect(bulkTargetLabel(`http:${HOST}`, { key: KEY, title: '  ' }, i18nStub)).toBe(KEY);
		expect(bulkTargetLabel('http:demo.myshopify.com', { key: 'gid://shopify/Product/42', title: 'Kanne' }, i18nStub)).toBe('Kanne');
		expect(bulkTargetLabel('http:demo.myshopify.com', { key: 'gid://shopify/Product/42' }, i18nStub)).toBe('bulk.target.product:42');
	});

	it('names the probe\'s product by its name in the probe sentence, not by its address', async () => {
		await render();
		expect(probeSentence()).toBe(tf('bulk.probe.explain', { target: 'Teekanne Gusseisen', provider: HOST, field: 'regular_price' }));
		expect(probeSentence()).not.toContain('/wp-json/');
	});

	it('takes the name of the probe\'s own target, not of another loaded target', async () => {
		const other = { ...wooTarget('Andere Kanne'), seq: 2, key: `https://${HOST}/wp-json/wc/v3/products/12` } as BulkTarget;
		targets = [other, { ...wooTarget('Teekanne Gusseisen'), seq: 3 } as BulkTarget];
		await render();
		expect(probeSentence()).toContain('Teekanne Gusseisen');
		expect(probeSentence()).not.toContain('Andere Kanne');
	});

	it('keeps the address in the probe sentence when the read answered no name', async () => {
		targets = [wooTarget(undefined)];
		await render();
		expect(probeSentence()).toContain(KEY);
	});

	it('shows a name with control and bidi characters as text, the characters made visible', async () => {
		const tricky = 'Kanne\u202Egnirts\u202C\u0007';
		targets = [wooTarget(tricky)];
		await render();
		const sentence = probeSentence() ?? '';
		expect(sentence).toContain(bulkVisibleText(tricky));
		expect(sentence).not.toContain('\u202E');
		expect(sentence).not.toContain('\u0007');
		expect(target.querySelector('[data-testid="bulk-probe-explain"] script, [data-testid="bulk-probe-explain"] a')).toBeNull();
	});
});

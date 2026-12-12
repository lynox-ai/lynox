import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { BulkRunDetailData, BulkTarget } from './bulk-runs.js';

// A field diff reads „old → new“. Two right-to-left values with only the arrow between them form
// one right-to-left run, which puts the new value on the left: each value stands in its own `bdi`.

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

const OLD = 'שלום 12';
const NEW = 'עולם 34';

function makeRun(o: Partial<BulkRunDetailData> = {}): BulkRunDetailData {
	return {
		id: 'r1', createdAt: '2026-11-12T07:50:00Z', targetSystem: 'http:demo.myshopify.com', phase: 'done', total: 1,
		changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 0 }, applied: 1, failed: 0, conflicts: 0, sentUnknown: 0, undone: 0,
		kind: 'apply', atomic: false, sourceRunId: null, writeMethod: null, probeConfirmed: true, writeForm: 'unmeasured', haltReason: null, haltKey: null,
		costUsd: 0, costCapUsd: null, judge: null, maxTargets: 1, failedOnce: 0, failureLimit: 0, resumeOpen: 0, resumeTries: 0, resumeSends: 0, deselected: 0,
		checksum: null, writeFormNote: null, writeFormConfirmation: null, judgeModel: null, resumesAt: null, probe: null, undoable: 0,
		listFirstPage: null, listStartChecksum: null, listNote: null, listFilters: null, judgeRule: null, judgeRuleHash: null, judgeServedBy: null, judgeOwnKey: false,
		undoneBy: null,
		...o,
	};
}
const written = (undone: boolean): BulkTarget =>
	({ seq: 1, key: 'gid://shopify/Product/1', change: 'update', diff: { kind: 'fields', fields: [{ field: 'seo_title', before: OLD, after: NEW }] }, error: null, deselected: false, written: true, undone }) as BulkTarget;

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let run: BulkRunDetailData;
let targets: BulkTarget[];

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	run = makeRun();
	targets = [written(false)];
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

/** The value inside a diff cell, and the element that isolates it. */
function isolated(testid: string): { tag: string | undefined; text: string | undefined } {
	const cell = target.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
	const inner = cell?.firstElementChild ?? null;
	return { tag: inner?.tagName, text: inner?.textContent ?? undefined };
}

describe('a field diff of two right-to-left values', () => {
	it('isolates the old value struck as removed and the new value inserted, each in its own bdi', async () => {
		await render();
		expect(target.querySelector('[data-testid="bulk-before"]')?.tagName).toBe('DEL');
		expect(isolated('bulk-before')).toEqual({ tag: 'BDI', text: OLD });
		expect(target.querySelector('[data-testid="bulk-after"]')?.tagName).toBe('INS');
		expect(isolated('bulk-after')).toEqual({ tag: 'BDI', text: NEW });
	});

	it('isolates the value that holds again and the one taken back on a run an undo took back', async () => {
		run = makeRun({ phase: 'undone', undone: 1, undoneBy: { runId: 'u1', at: '2026-11-12T08:00:30.000Z' } });
		targets = [written(true)];
		await render();
		expect(target.querySelector('[data-testid="bulk-before"]')?.tagName).toBe('SPAN');
		expect(isolated('bulk-before')).toEqual({ tag: 'BDI', text: OLD });
		const after = target.querySelector<HTMLElement>('[data-testid="bulk-after"]')!;
		expect(after.tagName).toBe('SPAN');
		expect(after.classList.contains('text-text-subtle')).toBe(true);
		expect(isolated('bulk-after')).toEqual({ tag: 'BDI', text: NEW });
	});

	it('isolates a new value whose hidden characters are marked, marks and all', async () => {
		targets = [{ ...written(false), diff: { kind: 'fields', fields: [{ field: 'seo_title', before: OLD, after: 'עו\u00adלם 34' }] }, hiddenAdds: [{ field: 'seo_title', codePoints: [0x00ad] }] } as BulkTarget];
		await render();
		const after = target.querySelector<HTMLElement>('[data-testid="bulk-after"]')!;
		expect([...after.children].map((el) => el.tagName)).toEqual(['BDI']);
		expect(after.firstElementChild!.textContent).toBe(after.textContent);
		expect(after.querySelectorAll(':scope > bdi [data-testid="bulk-hidden-mark"]')).toHaveLength(1);
	});

	it('puts the arrow outside both bdi, after the old value and before the new one in the DOM', async () => {
		await render();
		const before = target.querySelector<HTMLElement>('[data-testid="bulk-before"] > bdi')!;
		const after = target.querySelector<HTMLElement>('[data-testid="bulk-after"] > bdi')!;
		const row = before.closest('div')!;
		const text = row.textContent ?? '';
		expect(text.indexOf(OLD)).toBeLessThan(text.indexOf('→'));
		expect(text.indexOf('→')).toBeLessThan(text.indexOf(NEW));
		expect(before.textContent).not.toContain('→');
		expect(after.textContent).not.toContain('→');
	});
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readable } from 'svelte/store';
import { setLocale, t } from '../i18n.svelte.js';
import { resetSettingsViewer } from '../stores/settings-viewer.svelte.js';
import type { BulkRunDetailData, BulkTarget } from './bulk-runs.js';

// The engine answers a burst of requests with 429. A failed load on the bulk pages says so
// (bulk-runs-load-error.svelte.test.ts); an act on a run's page that gets a 429 says it too, not
// the engine's English.

vi.mock('$app/stores', () => ({ page: readable({ url: new URL('http://localhost/app/activity?tab=bulk') }) }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

const PREVIEWED: BulkRunDetailData = {
	id: 'r1', createdAt: '2026-10-28T00:00:00Z', targetSystem: 'http:demo.myshopify.com', phase: 'previewed', total: 1,
	changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 0 }, applied: 0, failed: 0, conflicts: 0, sentUnknown: 0, undone: 0,
	kind: 'apply', atomic: false, sourceRunId: null, writeMethod: null, probeConfirmed: true, writeForm: 'measured', haltReason: null, haltKey: null,
	costUsd: 0, costCapUsd: null, judge: null, maxTargets: null, failedOnce: null, failureLimit: 0, resumeOpen: 0, resumeTries: 0, resumeSends: 0, deselected: 0,
	checksum: 'c1', writeFormNote: null, writeFormConfirmation: null, judgeModel: null, resumesAt: null, probe: null, undoable: 0,
	listFirstPage: null, listStartChecksum: null, listNote: null, listFilters: null, judgeRule: null, judgeRuleHash: null, judgeServedBy: null, judgeOwnKey: false,
};
// A run that waits for its start, whose read the owner starts.
const STARTABLE: BulkRunDetailData = { ...PREVIEWED, phase: 'planned', haltKey: 'awaitingStart', haltReason: 'awaitingStart' };
// A run halted on a cause it can be moved on from, whose read the owner restarts.
const RESTARTABLE: BulkRunDetailData = { ...PREVIEWED, phase: 'planned', haltKey: 'unavailable', haltReason: 'unavailable' };
const TARGET: BulkTarget = { seq: 1, key: 'gid://shopify/Product/1', change: 'update', diff: { kind: 'fields', fields: [{ field: 'title', before: 'Alt', after: 'Neu' }] } as BulkTarget['diff'], error: null, deselected: false };

let target: HTMLElement;
// The run as the page loads it, and whether the loads after an act get the rate limit too.
let shown: BulkRunDetailData;
let reloadLimited: boolean;
let posted: boolean;
// How the run list's load fails, in the list's tests.
let listFails: 'limited' | 'network' | null;
let component: Record<string, unknown> | undefined;

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	resetSettingsViewer();
	shown = PREVIEWED;
	reloadLimited = false;
	posted = false;
	listFails = null;
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		const u = String(url);
		const reply = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
		if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
		const limited = (): Response => new Response(JSON.stringify({ error: 'Too many requests' }), { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '4' } });
		if (listFails === 'network') throw new TypeError('Failed to fetch');
		if (listFails === 'limited') return limited();
		if (posted && reloadLimited) return limited();
		if (init?.method === 'POST') { posted = true; return limited(); }
		const page = /\/targets\?offset=(\d+)&limit=(\d+)/.exec(u);
		if (page) return reply({ targets: [TARGET] });
		if (u.endsWith('/bulk/runs/r1')) return reply(shown);
		return reply({}, 404);
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	resetSettingsViewer();
	vi.unstubAllGlobals();
});

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) { await new Promise((r) => setTimeout(r, 0)); await tick(); flushSync(); }
}

// The list's own failed load, mounted: main's tests cover its sentence key, these the page.
describe('the list of bulk runs', () => {
	for (const [fails, said, notSaid] of [['limited', 'common.rate_limited', 'common.load_failed'], ['network', 'common.load_failed', 'common.rate_limited']] as const) {
		it(`says ${said} on a ${fails} load, and not that there are no runs`, async () => {
			listFails = fails;
			const { default: BulkRunsView } = await import('./BulkRunsView.svelte');
			component = mount(BulkRunsView, { target });
			await settle();
			expect(target.textContent).toContain(t(said));
			expect(target.textContent).not.toContain(t(notSaid));
			expect(target.textContent).not.toContain(t('bulk.empty'));
		});
	}
});

describe('an act on a run\'s page', () => {
	it('words the act\'s rate limit as not carried out, to try again', () => {
		try {
			setLocale('de');
			expect(t('common.rate_limited_action')).toBe('Zu viele Anfragen in kurzer Zeit. lynox hat das nicht ausgeführt. Warte einen Moment und versuch es dann noch einmal.');
			setLocale('en');
			expect(t('common.rate_limited_action')).toBe('Too many requests in a short time. lynox did not carry this out. Wait a moment, then try again.');
		} finally {
			setLocale('de');
		}
	});

	it('says a 429 is too many requests, not the engine\'s English', async () => {
		const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
		component = mount(BulkRunDetail, { target, props: { runId: 'r1', onBack: () => {}, onOpen: () => {} } });
		await settle();
		const off = [...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === t('bulk.deselect.off'));
		expect(off).toBeDefined();
		off!.click();
		await settle();
		expect(target.textContent).toContain(t('common.rate_limited_action'));
		expect(target.textContent).not.toContain(t('common.rate_limited'));
		expect(target.textContent).not.toContain('Too many requests');
	});

	const startIt = async (run: BulkRunDetailData = STARTABLE, button = 'bulk.start.read'): Promise<void> => {
		shown = run;
		const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
		component = mount(BulkRunDetail, { target, props: { runId: 'r1', onBack: () => {}, onOpen: () => {} } });
		await settle();
		const go = [...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === t(button));
		expect(go).toBeDefined();
		go!.click();
		await settle();
	};

	it('says a start refused by the rate limit was not carried out, once the run loads again', async () => {
		await startIt();
		expect(target.textContent).toContain(t('common.rate_limited_action'));
		// The run stands again: no load failure in its place.
		expect(target.textContent).not.toContain(t('common.rate_limited'));
		expect(target.textContent).not.toContain(t('common.load_failed'));
		expect(target.querySelector('[data-testid="bulk-read-explain"]')).not.toBeNull();
	});

	it('in the run\'s place, when its reload gets the rate limit too, asks to reload, not to try the act again', async () => {
		reloadLimited = true;
		await startIt();
		expect(target.textContent).toContain(t('common.rate_limited'));
		expect(target.textContent).not.toContain(t('common.rate_limited_action'));
	});

	it('after a restart refused by the rate limit, in the run\'s place when its reload gets it too, asks to reload', async () => {
		reloadLimited = true;
		await startIt(RESTARTABLE, 'bulk.restart.read');
		expect(target.textContent).toContain(t('common.rate_limited'));
		expect(target.textContent).not.toContain(t('common.rate_limited_action'));
	});
});

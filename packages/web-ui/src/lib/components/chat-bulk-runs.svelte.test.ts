import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { getLocale, setLocale } from '../i18n.svelte.js';
import { resetSettingsViewer } from '../stores/settings-viewer.svelte.js';
import type { BulkRunDetailData, BulkTarget } from './bulk-runs.js';

// A chat that read store data shows the bulk runs planned from it, in a new chat opened from it: a
// card per run with its name and status, and the run's own view folded in. Where the values can come
// from shop data, the approval says, directly above its button, that they become public, can hold
// text from orders or customers, and stay after disconnecting.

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
		id: 'r1', createdAt: '2026-12-16T08:00:00Z', targetSystem: 'http:demo.myshopify.com', phase: 'previewed', total: 1,
		changes: { update: 1, create: 0, delete: 0, unchanged: 0, invalid: 0 }, applied: 0, failed: 0, conflicts: 0, sentUnknown: 0, undone: 0,
		kind: 'apply', atomic: false, sourceRunId: null, writeMethod: null, probeConfirmed: true, writeForm: 'measured', haltReason: null, haltKey: null,
		costUsd: 0, costCapUsd: null, judge: null, maxTargets: null, failedOnce: null, failureLimit: 0, resumeOpen: 0, resumeTries: 0, resumeSends: 0, deselected: 0,
		checksum: 'c1', writeFormNote: null, writeFormConfirmation: null, judgeModel: null, resumesAt: null, probe: null, undoable: 0,
		listFirstPage: null, listStartChecksum: null, listNote: null, listFilters: null, judgeRule: null, judgeRuleHash: null, judgeServedBy: null, judgeOwnKey: false,
		undoneBy: null,
		...o,
	};
}
const TARGET: BulkTarget = {
	seq: 1, key: 'gid://shopify/Product/1', change: 'update', error: null, deselected: false,
	diff: { kind: 'fields', fields: [{ field: 'title', before: 'Alt', after: 'Neu' }] } as BulkTarget['diff'],
};

const TEXTS = {
	de: {
		title: 'Von hier aus geplante Massenläufe',
		sub: 'Geplant in einem neuen Chat, der von diesem Chat aus geöffnet wurde.',
		show: 'Details anzeigen',
		hide: 'Details ausblenden',
		error: 'Die von hier aus geplanten Massenläufe lassen sich gerade nicht laden. Versuch es später noch einmal.',
		notice: [
			'Was du freigibst, steht danach öffentlich in deinem Shop.',
			'Die neuen Werte stammen aus einem Chat, der Shop-Daten gelesen hat. Sie können darum Text aus Bestellungen oder von Kunden enthalten. Prüf jeden Wert, bevor du freigibst.',
			'Trennst du die Verbindung zum Shop, bleiben veröffentlichte Werte dort stehen.',
		],
		approve: 'Freigeben',
	},
	en: {
		title: 'Bulk runs planned from here',
		sub: 'Planned in a new chat opened from this one.',
		show: 'Show details',
		hide: 'Hide details',
		error: 'The bulk runs planned from here cannot be loaded right now. Try again later.',
		notice: [
			'What you approve is then public in your store.',
			'The new values come from a chat that read store data, so they can contain text from orders or from customers. Check each value before you approve.',
			'If you disconnect the store, published values stay there.',
		],
		approve: 'Approve',
	},
} as const;

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let listed: BulkRunDetailData[];
let listStatus: number;
let detail: BulkRunDetailData;
let listCalls: string[];
const locale = getLocale();

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	resetSettingsViewer();
	listed = [makeRun()];
	listStatus = 200;
	detail = makeRun({ valuesFromShopData: true });
	listCalls = [];
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		const reply = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
		if (/\/threads\/[^/]+\/bulk-runs$/.test(u)) { listCalls.push(u); return reply(listStatus === 200 ? { runs: listed } : { error: 'x' }, listStatus); }
		if (u.endsWith('/config')) return reply({ managed: false, viewer: 'owner' });
		if (/\/targets\?offset=/.test(u)) return reply({ targets: [TARGET] });
		return reply(detail);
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
	for (let i = 0; i < 12; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}
async function renderCards(threadId = 'shop-chat'): Promise<void> {
	const { default: ChatBulkRuns } = await import('./ChatBulkRuns.svelte');
	component = mount(ChatBulkRuns, { target, props: { threadId } });
	await settle();
}
async function renderDetail(): Promise<void> {
	const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
	component = mount(BulkRunDetail, { target, props: { runId: 'r1', onBack: () => {}, onOpen: () => {} } });
	await settle();
}
const noticeLines = (): string[] => [...target.querySelectorAll('[data-bulk-shop-data-notice] p')].map((p) => p.textContent?.trim() ?? '');

describe('the bulk runs planned from a chat that read store data', () => {
	for (const lang of ['de', 'en'] as const) {
		it(`shows a card per run with its heading, line and button in ${lang}, and asks for this chat's runs`, async () => {
			setLocale(lang);
			listed = [makeRun({ id: 'r1' }), makeRun({ id: 'r2', phase: 'done', applied: 1 })];
			await renderCards('shop-chat');
			expect(listCalls).toEqual([expect.stringMatching(/\/threads\/shop-chat\/bulk-runs$/)]);
			expect(target.querySelector('#chat-bulk-runs-title')?.textContent?.trim()).toBe(TEXTS[lang].title);
			expect(target.querySelector('[data-chat-bulk-runs] > div > p')?.textContent?.trim()).toBe(TEXTS[lang].sub);
			expect([...target.querySelectorAll('[data-chat-bulk-run]')].map((c) => c.getAttribute('data-chat-bulk-run'))).toEqual(['r1', 'r2']);
			const toggles = [...target.querySelectorAll('[data-chat-bulk-run-toggle]')];
			expect(toggles.map((b) => b.textContent?.trim())).toEqual([TEXTS[lang].show, TEXTS[lang].show]);
			const name = target.querySelector('[data-chat-bulk-run-name]')?.textContent?.trim() ?? '';
			expect(name).not.toBe('');
			expect(toggles[0]!.getAttribute('aria-label')).toBe(`${TEXTS[lang].show}: ${name}`);
			expect(toggles[0]!.getAttribute('aria-expanded')).toBe('false');
		});

		it(`folds the run's own view in and out, with the notice above its approval, in ${lang}`, async () => {
			setLocale(lang);
			await renderCards();
			(target.querySelector('[data-chat-bulk-run-toggle]') as HTMLButtonElement).click();
			await settle();
			const toggle = target.querySelector('[data-chat-bulk-run-toggle]')!;
			expect(toggle.textContent?.trim()).toBe(TEXTS[lang].hide);
			expect(toggle.getAttribute('aria-expanded')).toBe('true');
			expect(target.querySelector('[data-chat-bulk-run-detail]')).not.toBeNull();
			expect(noticeLines()).toEqual([...TEXTS[lang].notice]);
			(toggle as HTMLButtonElement).click();
			await settle();
			expect(target.querySelector('[data-chat-bulk-run-detail]')).toBeNull();
		});

		it(`says in ${lang} when the runs cannot be loaded`, async () => {
			setLocale(lang);
			listStatus = 500;
			await renderCards();
			expect(target.querySelector('[data-chat-bulk-runs-error]')?.textContent?.trim()).toBe(TEXTS[lang].error);
			expect(target.querySelector('[data-chat-bulk-runs]')).toBeNull();
		});
	}

	it('shows no block and throws nothing when the answer holds no list of runs', async () => {
		vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } })));
		await renderCards();
		expect(target.innerHTML.replace(/<!--[\s\S]*?-->/g, '').trim()).toBe('');
		unmount(component!);
		component = undefined;
		vi.stubGlobal('fetch', vi.fn(async () => new Response('nicht json', { status: 200 })));
		await renderCards();
		expect(target.innerHTML.replace(/<!--[\s\S]*?-->/g, '').trim()).toBe('');
	});

	it('shows no block at all without runs, with bulk runs off, or where the chat may not be read', async () => {
		for (const [runs, status] of [[[], 200], [[makeRun()], 404], [[makeRun()], 403]] as const) {
			listed = [...runs];
			listStatus = status;
			await renderCards();
			expect(target.innerHTML.replace(/<!--[\s\S]*?-->/g, '').trim(), String(status)).toBe('');
			unmount(component!);
			component = undefined;
		}
	});
});

describe('the approval of a run whose values can come from shop data', () => {
	for (const lang of ['de', 'en'] as const) {
		it(`says the three sentences directly above the approve button in ${lang}`, async () => {
			setLocale(lang);
			await renderDetail();
			expect(noticeLines()).toEqual([...TEXTS[lang].notice]);
			const notice = target.querySelector('[data-bulk-shop-data-notice]')!;
			const row = notice.nextElementSibling!;
			const approve = [...row.querySelectorAll('button')].find((b) => b.textContent?.trim() === TEXTS[lang].approve);
			expect(approve, 'the approve button follows the notice').toBeDefined();
			expect(approve!.getAttribute('aria-describedby') ?? '').toContain(notice.id);
		});
	}

	it('says nothing of shop data where the values cannot come from it, or the engine does not say', async () => {
		for (const o of [{ valuesFromShopData: false }, {}]) {
			detail = makeRun(o);
			await renderDetail();
			expect(target.querySelector('[data-bulk-shop-data-notice]')).toBeNull();
			unmount(component!);
			component = undefined;
		}
	});

	it('never says lynox checked the values', () => {
		for (const lang of ['de', 'en'] as const) {
			for (const line of TEXTS[lang].notice) expect(line).not.toMatch(/lynox/i);
		}
	});
});

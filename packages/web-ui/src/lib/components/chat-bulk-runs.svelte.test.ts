import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, getLocale, setLocale } from '../i18n.svelte.js';
import { resetSettingsViewer } from '../stores/settings-viewer.svelte.js';
import { bulkPhaseKey, type BulkRunDetailData, type BulkTarget } from './bulk-runs.js';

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
		planner: 'Der Lauf wurde in einem Chat geplant, der aus einem Chat mit Shop-Daten geöffnet wurde. Was in diesen Chat kopiert wurde, kann Text aus Bestellungen oder von Kunden enthalten. Prüf jeden Wert, bevor du freigibst.',
		notice: [
			'Was du freigibst, steht danach öffentlich in deinem Shop.',
			'Die neuen Werte beruhen auf Daten, die aus deinem Shop gelesen wurden. Sie können darum Text aus Bestellungen oder von Kunden enthalten. Prüf jeden Wert, bevor du freigibst.',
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
		planner: 'This run was planned in a chat opened from a chat that read store data. What was copied into it can contain text from orders or from customers. Check each value before you approve.',
		notice: [
			'What you approve is then public in your store.',
			'The new values are based on data read from your store, so they can contain text from orders or from customers. Check each value before you approve.',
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
// A run's own answer by id, where it differs from `detail`.
let byId: Record<string, BulkRunDetailData>;
let listCalls: string[];
const locale = getLocale();

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	resetSettingsViewer();
	listed = [makeRun()];
	listStatus = 200;
	detail = makeRun({ valuesFromShopData: true });
	byId = {};
	listCalls = [];
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		const reply = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
		if (/\/threads\/[^/]+\/bulk-runs$/.test(u)) { listCalls.push(u); return reply(listStatus === 200 ? { runs: listed } : { error: 'x' }, listStatus); }
		if (u.endsWith('/config')) return reply({ managed: false, viewer: 'owner' });
		if (/\/targets\?offset=/.test(u)) return reply({ targets: [TARGET] });
		const id = /\/bulk\/runs\/([^/?]+)$/.exec(u)?.[1];
		return reply(id !== undefined && byId[id] ? byId[id] : detail);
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
	if (component) { unmount(component); component = undefined; }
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
			expect([...target.querySelectorAll('[data-chat-bulk-run-status]')].map((e) => e.textContent?.trim()))
				.toEqual([t(bulkPhaseKey(listed[0]!)), t(bulkPhaseKey(listed[1]!))]);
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
		// What a render throws after the answer comes in reaches neither the test nor the page.
		const thrown: unknown[] = [];
		const onError = (e: ErrorEvent): void => { thrown.push(e.error ?? e.message); };
		const onRejection = (e: unknown): void => { thrown.push(e); };
		window.addEventListener('error', onError);
		process.on('uncaughtException', onRejection);
		process.on('unhandledRejection', onRejection);
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } })));
			await renderCards();
			expect(target.innerHTML.replace(/<!--[\s\S]*?-->/g, '').trim()).toBe('');
			unmount(component!);
			component = undefined;
			vi.stubGlobal('fetch', vi.fn(async () => new Response('nicht json', { status: 200 })));
			await renderCards();
			expect(target.innerHTML.replace(/<!--[\s\S]*?-->/g, '').trim()).toBe('');
			expect(thrown).toEqual([]);
			expect(logged).not.toHaveBeenCalled();
		} finally {
			window.removeEventListener('error', onError);
			process.off('uncaughtException', onRejection);
			process.off('unhandledRejection', onRejection);
			logged.mockRestore();
		}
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
			setLocale(lang);
			for (const key of ['bulk.shop_data.public', 'bulk.shop_data.check', 'bulk.shop_data.check_planner', 'bulk.shop_data.disconnect']) expect(t(key)).not.toMatch(/lynox/i);
		}
	});
});

describe('the second sentence of the notice, by why it stands', () => {
	for (const lang of ['de', 'en'] as const) {
		it(`says in ${lang} that what was copied into the planning chat can hold such text, for a run planned from a shop chat`, async () => {
			setLocale(lang);
			detail = makeRun({ valuesFromShopData: false, plannedFromShopChat: true });
			await renderDetail();
			expect(noticeLines()).toEqual([TEXTS[lang].notice[0], TEXTS[lang].planner, TEXTS[lang].notice[2]]);
		});

		it(`keeps the first sentence in ${lang} where the values can come from shop data, planned from a shop chat or not`, async () => {
			setLocale(lang);
			detail = makeRun({ valuesFromShopData: true, plannedFromShopChat: true });
			await renderDetail();
			expect(noticeLines()).toEqual([...TEXTS[lang].notice]);
		});
	}
});

describe('the notice above every button that writes the values into the store', () => {
	const noticeAbove = (label: string): { notice: Element; button: HTMLButtonElement } => {
		const button = [...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;
		expect(button, label).toBeDefined();
		const notice = button!.parentElement!.previousElementSibling!;
		expect(notice.hasAttribute('data-bulk-shop-data-notice'), label).toBe(true);
		return { notice, button: button! };
	};

	it('stands above writing on past the probe, tied to its button, and only where the run has a reason for it', async () => {
		const probe = { phase: 'writing', haltKey: 'probeRequired', haltReason: 'x', applied: 1, probe: { key: 'gid://shopify/Product/1', fields: ['title'] } } as Partial<BulkRunDetailData>;
		detail = makeRun({ ...probe, plannedFromShopChat: true });
		await renderDetail();
		const { notice, button } = noticeAbove(t('bulk.probe.continue'));
		expect(notice.id).toBe('bulk-probe-shop-data');
		expect((button.getAttribute('aria-describedby') ?? '').split(' ')).toContain('bulk-probe-shop-data');
		detail = makeRun({ ...probe });
		await renderDetail();
		expect(target.querySelector('[data-bulk-shop-data-notice]')).toBeNull();
	});

	const halted = { phase: 'writing', total: 3, changes: { update: 3, create: 0, delete: 0, unchanged: 0, invalid: 0 }, applied: 1, resumeOpen: 2, resumeTries: 2 } as Partial<BulkRunDetailData>;

	it('stands above writing on after a halt, tied to its button', async () => {
		detail = makeRun({ ...halted, haltKey: 'stoppedByOwner', haltReason: 'x', valuesFromShopData: true });
		await renderDetail();
		const notice = target.querySelector('#bulk-resume-shop-data');
		expect(notice?.hasAttribute('data-bulk-shop-data-notice')).toBe(true);
		const button = notice!.nextElementSibling!.querySelector('button')!;
		expect(button.textContent?.trim()).not.toBe(t('bulk.resume.check'));
		expect((button.getAttribute('aria-describedby') ?? '').split(' ')).toContain('bulk-resume-shop-data');
	});

	it('stands not above checking again, which sends nothing, and the button is not tied to it', async () => {
		detail = makeRun({ ...halted, haltKey: 'unavailable', haltReason: 'x', maxTargets: 1, sentUnknown: 1, valuesFromShopData: true, plannedFromShopChat: true });
		await renderDetail();
		const button = [...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === t('bulk.resume.check'));
		expect(button).toBeDefined();
		expect(target.querySelector('[data-bulk-shop-data-notice]')).toBeNull();
		expect((button!.getAttribute('aria-describedby') ?? '').split(' ')).not.toContain('bulk-resume-shop-data');
	});
});

describe('a run its card opens from its own view', () => {
	it('shows in the same card, which stays open, and the toggle closes it', async () => {
		listed = [makeRun({ id: 'r1' })];
		byId = {
			r1: makeRun({ id: 'r1', phase: 'undone', undone: 1, undoneBy: { runId: 'u1', at: '2026-12-16T09:00:00.000Z' } }),
			u1: makeRun({ id: 'u1', kind: 'undo', sourceRunId: 'r1' }),
		};
		await renderCards();
		(target.querySelector('[data-chat-bulk-run-toggle]') as HTMLButtonElement).click();
		await settle();
		expect(target.querySelector('[data-chat-bulk-run-detail]')?.getAttribute('data-chat-bulk-run-detail')).toBe('r1');
		const openUndo = [...target.querySelectorAll('[data-chat-bulk-run-detail] button')].find((b) => b.textContent?.trim() === t('bulk.undone.open')) as HTMLButtonElement | undefined;
		expect(openUndo).toBeDefined();
		openUndo!.click();
		await settle();
		expect(target.querySelector('[data-chat-bulk-run-detail]')?.getAttribute('data-chat-bulk-run-detail')).toBe('u1');
		const toggle = target.querySelector('[data-chat-bulk-run-toggle]')!;
		expect(toggle.getAttribute('aria-expanded')).toBe('true');
		(toggle as HTMLButtonElement).click();
		await settle();
		expect(target.querySelector('[data-chat-bulk-run-detail]')).toBeNull();
	});
});

describe('when the runs are loaded again', () => {
	it('asks again when the page is shown again, and keeps the open run when that answer fails', async () => {
		await renderCards();
		(target.querySelector('[data-chat-bulk-run-toggle]') as HTMLButtonElement).click();
		await settle();
		listStatus = 500;
		document.dispatchEvent(new Event('visibilitychange'));
		await settle();
		expect(listCalls).toHaveLength(2);
		expect(target.querySelector('[data-chat-bulk-runs-error]')).not.toBeNull();
		expect(target.querySelector('[data-chat-bulk-run-detail]')).not.toBeNull();
	});

	it('shows the runs of the chat it is given now, not those of the one before', async () => {
		const { default: ChatBulkRuns } = await import('./ChatBulkRuns.svelte');
		const props = $state({ threadId: 'chat-a' });
		listed = [makeRun({ id: 'ra' })];
		component = mount(ChatBulkRuns, { target, props });
		await settle();
		listed = [makeRun({ id: 'rb' })];
		props.threadId = 'chat-b';
		await settle();
		expect(listCalls.at(-1)).toMatch(/\/threads\/chat-b\/bulk-runs$/);
		expect([...target.querySelectorAll('[data-chat-bulk-run]')].map((c) => c.getAttribute('data-chat-bulk-run'))).toEqual(['rb']);
	});
});


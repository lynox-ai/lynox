import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t } from '../i18n.svelte.js';
import type { BulkRunDetailData, BulkTarget } from './bulk-runs.js';
import { bulkHopelessKey } from './bulk-runs.js';

// An undo refused because the run it takes back changed since it was planned (`undo_stale`): every
// further press meets the same refusal, so writing on and approving go off for it until the page
// loads it again, the cause stands at the button, the sentences that invite to go on are gone, and
// the way on is the page of the run it takes back.

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

// An undo of run r0, halted while writing: one target taken back, one left.
const UNDO: BulkRunDetailData = {
	id: 'r1', createdAt: '2026-12-06T00:00:00Z', targetSystem: 'http:demo.myshopify.com', phase: 'writing', total: 2,
	changes: { update: 2, create: 0, delete: 0, unchanged: 0, invalid: 0 }, applied: 1, failed: 0, conflicts: 0, sentUnknown: 0, undone: 0,
	kind: 'undo', atomic: false, sourceRunId: 'r0', writeMethod: null, probeConfirmed: true, writeForm: 'measured', haltReason: 'engine English', haltKey: 'unavailable',
	costUsd: 0, costCapUsd: null, judge: null, maxTargets: 2, failedOnce: null, failureLimit: 0, resumeOpen: 1, resumeTries: 1, resumeSends: 1, deselected: 0,
	checksum: 'c1', writeFormNote: null, writeFormConfirmation: null, judgeModel: null, resumesAt: null, probe: null, undoable: 0,
	listFirstPage: null, listStartChecksum: null, listNote: null, listFilters: null, judgeRule: null, judgeRuleHash: null, judgeServedBy: null, judgeOwnKey: false,
};
const PREVIEWED: BulkRunDetailData = { ...UNDO, phase: 'previewed', applied: 0, haltReason: null, haltKey: null, resumeOpen: 2, resumeTries: 2, resumeSends: 2 };
const TARGETS: BulkTarget[] = [1, 2].map((seq) => ({
	seq, key: `gid://shopify/Product/${seq}`, change: 'update', error: null, deselected: false,
	diff: { kind: 'fields', fields: [{ field: 'title', before: 'Neu', after: 'Alt' }] } as BulkTarget['diff'],
}));

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let shown: BulkRunDetailData;
let targets: BulkTarget[];
let refuseWith: string;
let posts: number;
let opened: string[];

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	shown = UNDO;
	targets = TARGETS;
	refuseWith = 'undo_stale';
	posts = 0;
	opened = [];
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		const u = String(url);
		const reply = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
		if (init?.method === 'POST') { posts++; return reply({ error: 'engine English', code: refuseWith }, 409); }
		if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
		const page = /\/targets\?offset=(\d+)&limit=(\d+)/.exec(u);
		if (page) return reply({ targets: targets.slice(Number(page[1]), Number(page[1]) + Number(page[2])) });
		return reply(shown);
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

async function render(): Promise<void> {
	const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
	component = mount(BulkRunDetail, { target, props: { runId: 'r1', onBack: () => {}, onOpen: (id: string) => { opened.push(id); } } });
	await settle();
}

const button = (label: string): HTMLButtonElement =>
	[...target.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === label)!;
const shownText = (): string => target.textContent ?? '';
const stale = t('bulk.resume.refused.undo_stale');
const source = t('bulk.undo.open_source');

describe('the sentence of a refusal that turns writing on off', () => {
	it('says an undo refused as stale with its own sentence, and a store cause with the halt\'s', () => {
		expect(bulkHopelessKey('undo_stale')).toBe('bulk.resume.refused.undo_stale');
		expect(bulkHopelessKey('reach_resume_shopifySelfHosted')).toBe('bulk.halt.shopifySelfHosted');
		expect(bulkHopelessKey('shopify_off')).toBeNull();
	});
});

describe('an undo refused because the run it takes back changed', () => {
	it('turns writing on off, says the cause at the button with the way to that run, drops the invitations, and keeps what was taken back', async () => {
		await render();
		const writeOn = (): HTMLButtonElement => button(t('bulk.resume.write_undo'));
		// Before the press the page invites to go on, and says what writing on takes back.
		expect(shownText()).toContain(t('bulk.resume.window_undo'));
		expect(shownText()).toContain(t('bulk.resume.kept_undo'));
		writeOn().click();
		await settle();
		expect(posts).toBe(1);
		expect(writeOn().disabled).toBe(true);
		const reason = target.querySelector('[data-testid="bulk-resume-hopeless"]')!;
		expect(reason.textContent?.trim()).toBe(stale);
		expect(writeOn().getAttribute('aria-describedby')).toBe(reason.id);
		expect(document.activeElement).toBe(reason);
		// The sentences that invite to go on are gone; what was taken back stays, said without the rest.
		expect(shownText()).not.toContain(t('bulk.resume.window_undo'));
		expect(shownText()).not.toContain(t('bulk.resume.kept_undo'));
		expect(target.querySelector('[data-testid="bulk-resume-kept"]')?.textContent?.trim()).toBe(t('bulk.resume.kept_undo_stays'));
		// The way on: the page of the run the undo takes back.
		const link = target.querySelector<HTMLButtonElement>('[data-testid="bulk-stale-source"]')!;
		expect(link.textContent?.trim()).toBe(source);
		link.click();
		expect(opened).toEqual(['r0']);
		// A second press is not possible, so nothing more is sent.
		writeOn().click();
		await settle();
		expect(posts).toBe(1);
	});

	it('says nothing stays when the undo took nothing back yet', async () => {
		shown = { ...UNDO, applied: 0, resumeOpen: 2, resumeTries: 2, resumeSends: 2 };
		await render();
		button(t('bulk.resume.write_undo')).click();
		await settle();
		expect(target.querySelector('[data-testid="bulk-resume-hopeless"]')).not.toBeNull();
		expect(target.querySelector('[data-testid="bulk-resume-kept"]')).toBeNull();
	});

	it('offers writing on again when the page is opened anew', async () => {
		await render();
		button(t('bulk.resume.write_undo')).click();
		await settle();
		expect(button(t('bulk.resume.write_undo')).disabled).toBe(true);
		unmount(component!);
		component = undefined;
		await render();
		expect(button(t('bulk.resume.write_undo')).disabled).toBe(false);
		expect(target.querySelector('[data-testid="bulk-stale-source"]')).toBeNull();
	});

	it('turns approving off the same way, drops the sentence of what comes back, and gives the way to that run at the cause', async () => {
		shown = PREVIEWED;
		await render();
		const approve = (): HTMLButtonElement => button(t('bulk.undo.approve'));
		const explain = (): Element | null => target.querySelector('[data-testid="bulk-undo-approve-explain"]');
		expect(approve().disabled).toBe(false);
		// Before the press the page says which targets get their value back.
		expect(explain()).not.toBeNull();
		approve().click();
		await settle();
		expect(posts).toBe(1);
		expect(approve().disabled).toBe(true);
		const reason = target.querySelector('[data-testid="bulk-approve-hopeless"]')!;
		expect(reason.textContent?.trim()).toBe(stale);
		expect(approve().getAttribute('aria-describedby')).toBe(reason.id);
		expect(document.activeElement).toBe(reason);
		// No value comes back any more: the sentence that says one would is gone, not-now stays.
		expect(explain()).toBeNull();
		expect(button(t('bulk.not_now'))).toBeDefined();
		target.querySelector<HTMLButtonElement>('[data-testid="bulk-stale-source"]')!.click();
		expect(opened).toEqual(['r0']);
	});

	it('drops the entries a stale undo would delete from its approval', async () => {
		// The undo would delete the one entry its run created.
		shown = { ...PREVIEWED, total: 3, changes: { update: 2, create: 0, delete: 1, unchanged: 0, invalid: 0 }, resumeOpen: 3, resumeTries: 3, resumeSends: 3 };
		targets = [...TARGETS, { seq: 3, key: 'gid://shopify/Product/3', change: 'delete', diff: { kind: 'none' }, error: null, deselected: false } as unknown as BulkTarget];
		await render();
		const creates = (): Element | null => target.querySelector('[data-testid="bulk-undo-creates"]');
		expect(creates()?.textContent?.trim()).toBe(t('bulk.undo.creates_one'));
		button(t('bulk.undo.approve')).click();
		await settle();
		expect(target.querySelector('[data-testid="bulk-approve-hopeless"]')?.textContent?.trim()).toBe(stale);
		expect(creates()).toBeNull();
		expect(shownText()).not.toContain(t('bulk.undo.creates_one'));
	});

	it('drops how an atomic stale undo would restore its targets', async () => {
		shown = { ...PREVIEWED, atomic: true };
		await render();
		const atomic = (): Element | null => target.querySelector('[data-testid="bulk-undo-atomic"]');
		expect(atomic()?.textContent?.trim()).toBe(t('bulk.deselect.refused.atomic_undo'));
		button(t('bulk.undo.approve')).click();
		await settle();
		expect(target.querySelector('[data-testid="bulk-approve-hopeless"]')?.textContent?.trim()).toBe(stale);
		expect(atomic()).toBeNull();
	});

	it('offers no more to take a target out of a stale undo or put one back, nor says to under an unchecked field', async () => {
		shown = PREVIEWED;
		// The second target was taken out before: its mark stays, its way back goes.
		targets = TARGETS.map((x) => ({ ...x, hiddenUnchecked: ['title'], deselected: x.seq === 2 }));
		await render();
		const toggles = (): string[] => [...target.querySelectorAll<HTMLButtonElement>('button')].map((b) => b.textContent?.trim() ?? '')
			.filter((l) => l === t('bulk.deselect.off') || l === t('bulk.deselect.on'));
		const notes = (): (string | null)[] => [...target.querySelectorAll('[data-testid="bulk-unchecked"]')].map((e) => e.textContent);
		const takenOut = (): number => shownText().split(t('bulk.deselect.taken_out')).length - 1;
		// Before the press the first target can be taken out, the second put back, and the unchecked field of the first says so.
		expect(toggles()).toEqual([t('bulk.deselect.off'), t('bulk.deselect.on')]);
		expect(notes()).toEqual([t('bulk.unchecked.field_take_out'), t('bulk.unchecked.field')]);
		expect(takenOut()).toBe(1);
		button(t('bulk.undo.approve')).click();
		await settle();
		expect(target.querySelector('[data-testid="bulk-approve-hopeless"]')?.textContent?.trim()).toBe(stale);
		expect(toggles()).toEqual([]);
		// The fields still say they were not checked, without the way out; the target taken out still says so.
		expect(notes()).toEqual([t('bulk.unchecked.field'), t('bulk.unchecked.field')]);
		expect(takenOut()).toBe(1);
	});

	it('keeps any other refusal as the act\'s error, with no way to another run', async () => {
		refuseWith = 'shopify_off';
		await render();
		button(t('bulk.resume.write_undo')).click();
		await settle();
		expect(button(t('bulk.resume.write_undo')).disabled).toBe(false);
		expect(target.querySelector('[data-testid="bulk-stale-source"]')).toBeNull();
		// The act's own error line carries the refusal.
		expect([...target.querySelectorAll('p.text-danger')].map((p) => p.textContent?.trim() ?? '').some((l) => l.startsWith(t('bulk.resume.refused.shopify_off')))).toBe(true);
	});
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, setLocale } from '../i18n.svelte.js';
import type { BulkRunDetailData, BulkTarget } from './bulk-runs.js';
import { bulkHopelessKey, bulkUndoHopeless } from './bulk-runs.js';

// A run refused writing on because an undo of it has finished (`source_undone`): the undo left a
// target unclear or in conflict, so the run still reads as halted, not as undone. Every further
// press meets the same refusal, so writing on goes off and the cause stands at the button.

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

// An apply run, halted while writing: one target written, one left.
const RUN: BulkRunDetailData = {
	id: 'r0', createdAt: '2026-12-06T00:00:00Z', targetSystem: 'http:demo.myshopify.com', phase: 'writing', total: 2,
	changes: { update: 2, create: 0, delete: 0, unchanged: 0, invalid: 0 }, applied: 1, failed: 0, conflicts: 0, sentUnknown: 0, undone: 0,
	kind: 'apply', atomic: false, sourceRunId: null, writeMethod: null, probeConfirmed: true, writeForm: 'measured', haltReason: 'engine English', haltKey: 'unavailable',
	costUsd: 0, costCapUsd: null, judge: null, maxTargets: 2, failedOnce: null, failureLimit: 0, resumeOpen: 1, resumeTries: 1, resumeSends: 1, deselected: 0,
	checksum: 'c1', writeFormNote: null, writeFormConfirmation: null, judgeModel: null, resumesAt: null, probe: null, undoable: 1,
	listFirstPage: null, listStartChecksum: null, listNote: null, listFilters: null, judgeRule: null, judgeRuleHash: null, judgeServedBy: null, judgeOwnKey: false,
};
const TARGETS: BulkTarget[] = [1, 2].map((seq) => ({
	seq, key: `gid://shopify/Product/${seq}`, change: 'update', error: null, deselected: false,
	diff: { kind: 'fields', fields: [{ field: 'title', before: 'Alt', after: 'Neu' }] } as BulkTarget['diff'],
}));

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let posts: number;

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	posts = 0;
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		const u = String(url);
		const reply = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
		if (init?.method === 'POST') { posts++; return reply({ error: 'engine English', code: 'source_undone' }, 409); }
		if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
		const page = /\/targets\?offset=(\d+)&limit=(\d+)/.exec(u);
		if (page) return reply({ targets: TARGETS.slice(Number(page[1]), Number(page[1]) + Number(page[2])) });
		return reply(RUN);
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
	setLocale('de');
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
	component = mount(BulkRunDetail, { target, props: { runId: 'r0', onBack: () => {}, onOpen: () => {} } });
	await settle();
}

const button = (label: string): HTMLButtonElement =>
	[...target.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === label)!;

describe('the sentence of a run refused writing on because an undo of it has finished', () => {
	it('is its own, in both languages, and turns writing on off for good', () => {
		expect(bulkUndoHopeless('source_undone')).toBe(true);
		expect(bulkUndoHopeless('undo_open')).toBe(false);
		expect(bulkHopelessKey('source_undone')).toBe('bulk.resume.refused.source_undone');
		setLocale('de');
		expect(t('bulk.resume.refused.source_undone')).toBe('Für diesen Lauf ist eine Rücknahme gelaufen. Darum schreibt lynox ihn nicht weiter. Willst du seine Änderungen doch, bitte lynox im Chat, sie neu zu planen.');
		setLocale('en');
		expect(t('bulk.resume.refused.source_undone')).toBe('An undo of this run has finished. So lynox does not continue writing this run. If you want its changes after all, ask lynox in the chat to plan them again.');
	});

	it('stands at the writing-on button it turned off, and a second press sends nothing', async () => {
		await render();
		const writeOn = (): HTMLButtonElement => button(t('bulk.resume.write'));
		expect(writeOn().disabled).toBe(false);
		writeOn().click();
		await settle();
		expect(posts).toBe(1);
		expect(writeOn().disabled).toBe(true);
		const reason = target.querySelector('[data-testid="bulk-resume-hopeless"]')!;
		expect(reason.textContent?.trim()).toBe(t('bulk.resume.refused.source_undone'));
		expect(writeOn().getAttribute('aria-describedby')).toBe(reason.id);
		expect(document.activeElement).toBe(reason);
		// Not the stale undo's way to its source: this run is the source.
		expect(target.querySelector('[data-testid="bulk-stale-source"]')).toBeNull();
		writeOn().click();
		await settle();
		expect(posts).toBe(1);
	});
});

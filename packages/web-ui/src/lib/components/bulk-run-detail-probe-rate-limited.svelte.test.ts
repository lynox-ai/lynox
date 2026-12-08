import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, getLocale, setLocale } from '../i18n.svelte.js';
import type { BulkRunDetailData, BulkTarget } from './bulk-runs.js';

// "Confirm the probe and keep writing" sends two requests: the probe's confirmation, then the
// resume. When the confirmation is saved and only the resume meets the rate limit, the page says
// the probe stands and the run is not writing yet — not that nothing was carried out.

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

// Halted at its probe: one target written, waiting for the owner to check it.
const AT_PROBE: BulkRunDetailData = {
	id: 'r1', createdAt: '2026-12-08T00:00:00Z', targetSystem: 'http:demo.myshopify.com', phase: 'writing', total: 2,
	changes: { update: 2, create: 0, delete: 0, unchanged: 0, invalid: 0 }, applied: 1, failed: 0, conflicts: 0, sentUnknown: 0, undone: 0,
	kind: 'apply', atomic: false, sourceRunId: null, writeMethod: null, probeConfirmed: false, writeForm: 'measured', haltReason: 'probeRequired', haltKey: 'probeRequired',
	costUsd: 0, costCapUsd: null, judge: null, maxTargets: null, failedOnce: null, failureLimit: 0, resumeOpen: 1, resumeTries: 1, resumeSends: 1, deselected: 0,
	checksum: 'c1', writeFormNote: null, writeFormConfirmation: null, judgeModel: null, resumesAt: null,
	probe: { key: 'gid://shopify/Product/1', fields: ['title'], found: true }, undoable: 0,
	listFirstPage: null, listStartChecksum: null, listNote: null, listFilters: null, judgeRule: null, judgeRuleHash: null, judgeServedBy: null, judgeOwnKey: false,
};
const TARGETS: BulkTarget[] = [1, 2].map((seq) => ({
	seq, key: `gid://shopify/Product/${seq}`, change: 'update', error: null, deselected: false,
	diff: { kind: 'fields', fields: [{ field: 'title', before: 'Alt', after: 'Neu' }] } as BulkTarget['diff'],
}));

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let confirms: number;
let resumes: number;
/** Which of the two requests the rate limit refuses. */
let limited: 'resume' | 'confirm' | 'none';

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	confirms = 0;
	resumes = 0;
	limited = 'resume';
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		const u = String(url);
		const reply = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
		const tooMany = (): Response => new Response(JSON.stringify({ error: 'Too many requests' }), { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '4' } });
		if (init?.method === 'POST') {
			if (u.endsWith('/confirm-probe')) { confirms++; return limited === 'confirm' ? tooMany() : reply({}); }
			if (u.endsWith('/resume')) { resumes++; return limited === 'resume' ? tooMany() : reply({}); }
			return reply({});
		}
		if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
		const page = /\/targets\?offset=(\d+)&limit=(\d+)/.exec(u);
		if (page) return reply({ targets: TARGETS.slice(Number(page[1]), Number(page[1]) + Number(page[2])) });
		return reply(AT_PROBE);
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

const go = (): HTMLButtonElement =>
	[...target.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === t('bulk.probe.continue'))!;
const errorLines = (): string[] => [...target.querySelectorAll('p.text-danger')].map((p) => p.textContent?.trim() ?? '');

async function confirmAndWriteOn(): Promise<void> {
	const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
	component = mount(BulkRunDetail, { target, props: { runId: 'r1', onBack: () => {}, onOpen: () => {} } });
	await settle();
	target.querySelector<HTMLInputElement>('input[type=checkbox]')!.click();
	await settle();
	go().click();
	await settle();
}

describe('confirming the probe when writing on meets the rate limit', () => {
	it('says the probe is confirmed and the run is not writing yet, in the page\'s language, naming the button', async () => {
		const before = getLocale();
		try {
			setLocale('de');
			await confirmAndWriteOn();
			expect([confirms, resumes]).toEqual([1, 1]);
			expect(errorLines()).toEqual(['Die Probe ist bestätigt, aber der Lauf schreibt noch nicht weiter: zu viele Anfragen in kurzer Zeit. Warte einen Moment und drück dann noch einmal auf „Probe bestätigen und weiterschreiben“.']);
			expect(target.textContent).not.toContain(t('common.rate_limited_action'));
			expect(target.textContent).not.toContain('Too many requests');
		} finally {
			setLocale(before);
		}
	});

	it('says it in English as well', async () => {
		const before = getLocale();
		try {
			setLocale('en');
			await confirmAndWriteOn();
			expect(errorLines()).toEqual(['The probe is confirmed, but the run is not writing yet: too many requests in a short time. Wait a moment, then press “Confirm the probe and keep writing” again.']);
		} finally {
			setLocale(before);
		}
	});

	it('keeps the button, and a second press confirms again and writes on', async () => {
		await confirmAndWriteOn();
		expect(go().disabled).toBe(false);
		// The rate limit has passed: the second press goes through.
		limited = 'none';
		[confirms, resumes] = [0, 0];
		go().click();
		await settle();
		expect([confirms, resumes]).toEqual([1, 1]);
		expect(errorLines()).toEqual([]);
	});

	it('control: a confirmation the rate limit refuses says nothing was carried out, and sends no resume', async () => {
		limited = 'confirm';
		await confirmAndWriteOn();
		expect([confirms, resumes]).toEqual([1, 0]);
		expect(errorLines()).toEqual([t('common.rate_limited_action')]);
		expect(target.textContent).not.toContain(t('bulk.probe.confirmed_rate_limited').split(':')[0]);
	});
});

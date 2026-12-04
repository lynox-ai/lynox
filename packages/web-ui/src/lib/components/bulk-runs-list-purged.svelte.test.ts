import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readable } from 'svelte/store';
import { setLocale, getLocale } from '../i18n.svelte.js';
import type { BulkRun } from './bulk-runs.js';

// The runs list marks an emptied run, without the chip of a write form it no longer has, and says
// under its intro when emptying idle runs is on and has no effect (no vault key).

vi.mock('$app/stores', () => ({ page: readable({ url: new URL('http://localhost/app/activity?tab=bulk') }) }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

function makeRun(o: Partial<BulkRun>): BulkRun {
	return {
		id: 'r1', createdAt: '2026-01-18T00:00:00Z', targetSystem: 'http:demo.myshopify.com', phase: 'done', total: 2,
		changes: { update: 0, create: 0, delete: 0, unchanged: 0, invalid: 0 }, applied: 2, failed: 0, conflicts: 0, sentUnknown: 0, undone: 0,
		kind: 'apply', atomic: false, sourceRunId: null, writeMethod: null, probeConfirmed: false, writeForm: null, haltReason: null, haltKey: null,
		costUsd: 0, costCapUsd: null, judge: null, maxTargets: null, failedOnce: null, failureLimit: 0, resumeOpen: 0, resumeTries: 0, resumeSends: 0, deselected: 0,
		...o,
	} as BulkRun;
}

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let body: { runs: BulkRun[]; retentionBlocked?: string | null };
let locale: ReturnType<typeof getLocale>;

beforeEach(() => {
	locale = getLocale();
	setLocale('de');
	target = document.createElement('div');
	document.body.appendChild(target);
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		const reply = (b: unknown): Response => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } });
		if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
		if (u.endsWith('/bulk/runs')) return reply(body);
		if (u.endsWith('/merges')) return reply({ merges: [] });
		return reply({});
	}));
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	setLocale(locale);
	vi.unstubAllGlobals();
});

async function render(): Promise<void> {
	const { default: BulkRunsView } = await import('./BulkRunsView.svelte');
	component = mount(BulkRunsView, { target });
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

describe('an emptied run in the runs list', () => {
	it('carries the mark and no write-form chip, and an ordinary run carries neither mark', async () => {
		body = { runs: [makeRun({ id: 'gone', purged: true }), makeRun({ id: 'kept', writeForm: 'unmeasured' })] };
		await render();
		const rows = [...target.querySelectorAll('tbody tr')];
		expect(rows).toHaveLength(2);
		expect(rows[0]!.querySelector('[data-testid="bulk-run-purged"]')!.textContent).toBe('Inhalte geleert');
		expect(rows[0]!.textContent).not.toContain('ungeprüfte Art Änderung');
		expect(rows[1]!.textContent).toContain('ungeprüfte Art Änderung');
		expect(rows[1]!.querySelector('[data-testid="bulk-run-purged"]')).toBeNull();
	});
});

describe('the note when emptying has no effect', () => {
	it('stands under the intro without a vault key, in German and in English', async () => {
		body = { runs: [makeRun({})], retentionBlocked: 'no_vault_key' };
		await render();
		expect(target.querySelector('[data-testid="bulk-retention-blocked"]')!.textContent).toBe('Alte Läufe werden nicht nach 90 Tagen geleert: Diese Instanz hat keinen Vault-Schlüssel. Sobald einer gesetzt ist, holt lynox das nach.');
		unmount(component!);
		component = undefined;
		setLocale('en');
		await render();
		expect(target.querySelector('[data-testid="bulk-retention-blocked"]')!.textContent).toBe('Old runs are not cleared after 90 days: this instance has no vault key. Once one is set, lynox catches up.');
	});

	it('stands nowhere when the engine names no reason', async () => {
		body = { runs: [makeRun({})], retentionBlocked: null };
		await render();
		expect(target.querySelector('tbody tr')).not.toBeNull();
		expect(target.querySelector('[data-testid="bulk-retention-blocked"]')).toBeNull();
	});
});

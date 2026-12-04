import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { getLocale, setLocale } from '../i18n.svelte.js';
import type { BulkRunDetailData, BulkTarget } from './bulk-runs.js';

// A run emptied after 90 days without activity: its page says so, lists no target (the engine
// refuses the list) and offers no act. An undoable run names until when it can be taken back.

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

const SENTENCE_DE = 'Dieser Lauf hat 90 Tage lang nichts mehr getan, darum hat lynox seine Inhalte geleert: die Werte vor und nach dem Lauf, die Ziele und die Regel. Was der Lauf geschrieben hat, bleibt, wo es ist. Zurücknehmen oder fortsetzen lässt er sich nicht mehr.';
const SENTENCE_EN = 'This run did nothing for 90 days, so lynox cleared its contents: the values before and after, the targets and the rule. What the run wrote stays where it is. It can no longer be undone or continued.';

function makeRun(o: Partial<BulkRunDetailData> = {}): BulkRunDetailData {
	return {
		id: 'r1', createdAt: '2026-01-12T07:50:00Z', targetSystem: 'workspace', phase: 'done', total: 2,
		changes: { update: 2, create: 0, delete: 0, unchanged: 0, invalid: 0 }, applied: 2, failed: 0, conflicts: 0, sentUnknown: 0, undone: 0,
		kind: 'apply', atomic: false, sourceRunId: null, writeMethod: null, probeConfirmed: true, writeForm: null, haltReason: null, haltKey: null,
		costUsd: 0, costCapUsd: null, judge: null, maxTargets: 2, failedOnce: 0, failureLimit: 0, resumeOpen: 0, resumeTries: 0, resumeSends: 0, deselected: 0,
		checksum: null, writeFormNote: null, writeFormConfirmation: null, judgeModel: null, resumesAt: null, probe: null, undoable: 0,
		listFirstPage: null, listStartChecksum: null, listNote: null, listFilters: null, judgeRule: null, judgeRuleHash: null, judgeServedBy: null, judgeOwnKey: false,
		undoneBy: null, purged: true, undoUntil: null,
		...o,
	};
}
const written = (seq: number): BulkTarget =>
	({ seq, key: `k${seq}`, change: 'update', diff: { kind: 'value', before: 'a', after: 'b' }, error: null, deselected: false, written: true, undone: false }) as unknown as BulkTarget;

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let run: BulkRunDetailData;
let asked: string[];
let locale: ReturnType<typeof getLocale>;

beforeEach(() => {
	target = document.createElement('div');
	document.body.appendChild(target);
	run = makeRun();
	asked = [];
	locale = getLocale();
	setLocale('de');
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		asked.push(u);
		const reply = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
		if (u.endsWith('/config')) return reply({ managed: true, viewer: 'owner' });
		if (/\/targets\?/.test(u)) {
			return run.purged ? reply({ error: SENTENCE_EN, code: 'purged' }, 409) : reply({ targets: [written(1), written(2)] });
		}
		return reply(run);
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
	const { default: BulkRunDetail } = await import('./BulkRunDetail.svelte');
	component = mount(BulkRunDetail, { target, props: { runId: 'r1', onBack: () => {}, onOpen: () => {} } });
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

const purgedBox = (): HTMLElement | null => target.querySelector<HTMLElement>('[data-testid="bulk-purged"]');

describe('an emptied run’s page', () => {
	it('shows the mark and the sentence, asks for no target and offers no undo', async () => {
		await render();
		expect(purgedBox()!.textContent).toContain('Inhalte geleert');
		expect(purgedBox()!.textContent).toContain(SENTENCE_DE);
		expect(asked.some((u) => u.includes('/targets'))).toBe(false);
		expect(target.querySelector('[data-testid="bulk-undo-explain"]')).toBeNull();
		// The page loaded: the counts stand, no error replaces it.
		expect(target.querySelector('[data-testid="bulk-counts"]')).not.toBeNull();
	});

	it('reads in English as approved', async () => {
		setLocale('en');
		await render();
		expect(purgedBox()!.textContent).toContain('Contents cleared');
		expect(purgedBox()!.textContent).toContain(SENTENCE_EN);
	});
});

describe('an undoable run’s deadline', () => {
	it('names the day it can be taken back until under the undo offer, in the viewer’s date format', async () => {
		run = makeRun({ purged: false, undoable: 2, undoableParts: { written: 2, open: 0 }, undoUntil: '2026-06-13T10:00:00.000Z' });
		await render();
		expect(purgedBox()).toBeNull();
		expect(target.querySelector('[data-testid="bulk-undo-until"]')!.textContent).toBe('Zurücknehmen geht bis 13.06.2026.');
	});

	it('reads in English with the English date', async () => {
		setLocale('en');
		run = makeRun({ purged: false, undoable: 2, undoableParts: { written: 2, open: 0 }, undoUntil: '2026-06-13T10:00:00.000Z' });
		await render();
		expect(target.querySelector('[data-testid="bulk-undo-until"]')!.textContent).toBe('You can take it back until 06/13/2026.');
	});

	it('stands nowhere when the engine names no day', async () => {
		run = makeRun({ purged: false, undoable: 2, undoableParts: { written: 2, open: 0 }, undoUntil: null });
		await render();
		// The undo offer stands, so the missing line is the case, not a page that rendered nothing.
		expect(target.querySelector('[data-testid="bulk-undo-explain"]')).not.toBeNull();
		expect(target.querySelector('[data-testid="bulk-undo-until"]')).toBeNull();
	});
});

describe('the note when emptying has no effect', () => {
	it('stands on the run page without a vault key, and not with one', async () => {
		run = makeRun({ purged: false, retentionBlocked: 'no_vault_key' });
		await render();
		expect(target.querySelector('[data-testid="bulk-retention-blocked"]')!.textContent).toBe('Alte Läufe werden nicht nach 90 Tagen geleert: Diese Instanz hat keinen Vault-Schlüssel. Sobald einer gesetzt ist, holt lynox das nach.');
		unmount(component!);
		component = undefined;
		run = makeRun({ purged: false, retentionBlocked: null });
		await render();
		expect(target.querySelector('[data-testid="bulk-counts"]')).not.toBeNull();
		expect(target.querySelector('[data-testid="bulk-retention-blocked"]')).toBeNull();
	});
});

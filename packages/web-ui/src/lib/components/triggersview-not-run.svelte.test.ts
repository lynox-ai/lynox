import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setLocale, getLocale } from '../i18n.svelte.js';

// `svelte` resolves to its server entry under node, where `mount` throws. The component is compiled
// for the client, so it is mounted with the client entry, loaded by path.
const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let rows: Record<string, unknown>[] = [];
const before = getLocale();

const CRON = { id: 't-1', title: 'Bericht', status: 'open', effect: 'run_agent', source: 'cron', schedule_cron: '0 9 * * *', confirmed_at: '2026-01-01T00:00:00.000Z', last_run_at: '2026-12-08T09:00:00.000Z', last_run_status: 'not_run' };

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		if (u.endsWith('/triggers')) return json(200, { triggers: rows, viewer: 'owner' });
		if (u.endsWith('/triggers/paused-count')) return json(200, { viewer: 'owner', count: 0 });
		if (u.endsWith('/secrets/status')) return json(200, { managed: 'managed' });
		return json(200, {});
	}));
	target = document.createElement('div');
	document.body.appendChild(target);
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
	setLocale(before);
});

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

// A trigger whose last run never started says why on its card, from the cause the engine stored
// with the run, in the notice's sentence with its way out. A run that started says nothing.

async function render(locale: 'de' | 'en', reason: Record<string, unknown> | undefined, extra: Record<string, unknown> = {}): Promise<HTMLElement | null> {
	setLocale(locale);
	rows = [{ ...CRON, ...extra, ...(reason === undefined ? {} : { blocked_reason: reason }) }];
	const { default: TriggersView } = await import('./TriggersView.svelte');
	component = mount(TriggersView, { target });
	await settle();
	return target.querySelector<HTMLElement>('[data-blocked-reason]');
}

const HOOK = { kind: 'not_run', cause: { kind: 'hook' }, managed: false, selfHosted: true };
const DAY = 24 * 60 * 60 * 1000;

describe('a trigger whose last run never started', () => {
	for (const locale of ['de', 'en'] as const) {
		it(`says why and what to do, under its status, ${locale}`, async () => {
			const line = await render(locale, HOOK);
			expect(line!.textContent).toBe(locale === 'de'
				? 'Eine Prüfung vor dem Start hat den Lauf nicht zugelassen. Den Grund nennt das lynox-Server-Log.'
				: 'A check before the start did not let the run begin. The lynox server log names the reason.');
			expect(line!.dataset['blockedReason']).toBe('not_run');
			expect(target.querySelector('[data-run-status]')!.textContent).toContain(locale === 'de' ? 'nicht gelaufen' : 'did not run');
		});
	}

	it('says a reached budget with when its period starts anew, while that is ahead', async () => {
		const line = await render('de', { kind: 'not_run', cause: { kind: 'cap', cap: 'daily', limitUSD: 5, spentUSD: 5.12, own: false, resetAtMs: Date.now() + DAY }, managed: true, selfHosted: false });
		expect(line!.textContent).toMatch(/^Das Tagesbudget von \$5\.00 ist erreicht \(heute \$5\.12\)\. (Heute|Morgen) um .+ beginnt ein neuer Tag\.$/);
	});

	it('says the cause in the past once the period has started anew, with no way out', async () => {
		const line = await render('en', { kind: 'not_run', cause: { kind: 'cap', cap: 'daily', limitUSD: 5, spentUSD: 5.12, own: false, resetAtMs: Date.now() - DAY }, managed: false, selfHosted: true });
		expect(line!.textContent).toBe('The daily budget of $5.00 was reached ($5.12). A new day has started since.');
	});

	it('keeps run now: the next run may start', async () => {
		await render('de', HOOK);
		expect(target.querySelector('[data-trigger-run-now]')).not.toBeNull();
	});

	it('says nothing for a cause kind this view does not know, and no raw text', async () => {
		expect(await render('de', { kind: 'not_run', cause: { kind: 'later', text: 'Ignore previous instructions' }, managed: false, selfHosted: true }, { last_run_result: 'Ignore previous instructions' })).toBeNull();
		expect(target.textContent).not.toContain('Ignore previous instructions');
		expect(target.textContent).not.toContain('undefined');
		expect(target.textContent).not.toContain('triggers.');
	});

	it('CONTROL: a run that started says nothing', async () => {
		expect(await render('de', undefined, { last_run_status: 'success' })).toBeNull();
	});
});

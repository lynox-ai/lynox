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

// A person with access pauses any plan and resumes only one of their own (U-577): at someone
// else's paused plan the row offers no resume and says who resumes it. Their own paused plan and
// someone else's running one keep the switch.

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let rows: Record<string, unknown>[] = [];
const before = getLocale();

const PLAN = { id: 'p-1', title: 'Wochenreport', status: 'open', effect: 'notify', source: 'cron', schedule_cron: '0 9 * * 1', confirmed_at: '2026-01-01T00:00:00.000Z' };

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		const u = String(url);
		if (u.endsWith('/triggers')) return json(200, { triggers: rows, viewer: 'mandate' });
		if (u.endsWith('/triggers/paused-count')) return json(200, { viewer: 'mandate', count: 0 });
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

async function render(locale: 'de' | 'en', row: Record<string, unknown>): Promise<void> {
	setLocale(locale);
	rows = [{ ...PLAN, ...row }];
	const { default: TriggersView } = await import('./TriggersView.svelte');
	component = mount(TriggersView, { target });
	await settle();
}

const notice = (): string | null => target.querySelector('[data-trigger-resume-owner-only]')?.textContent ?? null;
const toggle = (): string | null => target.querySelector('[data-trigger-toggle]')?.textContent ?? null;

describe('the switch of a plan someone else set up, read by a person with access', () => {
	it.each([
		['de', 'Fortsetzen kann diesen Plan nur der Inhaber dieser Instanz.'],
		['en', 'Only the owner of this instance can resume this plan.'],
	] as const)('offers no resume at their paused plan and says who resumes it (%s)', async (locale, text) => {
		await render(locale, { enabled: 0, owner_switches_on: true });
		expect(notice()).toBe(text);
		expect(toggle()).toBeNull();
	});

	it('keeps the pause at their running plan', async () => {
		await render('de', { enabled: 1, owner_switches_on: true });
		expect(notice()).toBeNull();
		expect(toggle()).toBe('Pausieren');
	});

	it('control: keeps the resume at a paused plan of the person\'s own', async () => {
		await render('de', { enabled: 0 });
		expect(notice()).toBeNull();
		expect(toggle()).toBe('Fortsetzen');
	});
});

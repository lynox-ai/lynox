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

const PLAN = { id: 't-1', title: 'Offerte nachfassen', status: 'waiting', effect: 'run_agent', source: 'cron', schedule_cron: '0 9 * * 1', confirmed_at: '2026-01-01T00:00:00.000Z', last_run_at: '2026-12-08T09:00:00.000Z', last_run_status: 'completed', running: true, stoppable: true };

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

async function render(locale: 'de' | 'en', over: Record<string, unknown> = {}): Promise<HTMLElement | null> {
	setLocale(locale);
	rows = [{ ...PLAN, ...over }];
	const { default: TriggersView } = await import('./TriggersView.svelte');
	component = mount(TriggersView, { target });
	await settle();
	expect(target.querySelector('[data-trigger-title]'), 'positive control: the card is shown').not.toBeNull();
	return target.querySelector<HTMLElement>('[data-trigger-waiting]');
}

// A plan whose run is parked on a question says so in its head, in place of "Running", and leads to
// the question's chat when the reader may read it.
describe('a plan whose run waits for an answer', () => {
	for (const [locale, label] of [['de', 'Wartet auf eine Antwort'], ['en', 'Waiting for an answer']] as const) {
		it(`is marked and links the question's chat, ${locale}`, async () => {
			const chip = await render(locale, { open_question: { thread_id: 'th-9' } });
			expect(chip!.tagName).toBe('A');
			expect(chip!.textContent).toBe(label);
			expect(chip!.getAttribute('href')).toBe('/app?thread=th-9');
			expect(target.querySelector('[data-trigger-running]')).toBeNull();
		});
	}

	it('is marked without a link where the chat is not linked', async () => {
		const chip = await render('de', { open_question: {} });
		expect(chip!.tagName).toBe('SPAN');
		expect(chip!.textContent).toBe('Wartet auf eine Antwort');
	});

	for (const [locale, named, anon] of [
		['de', 'Wartet auf die Antwort von ida@example.invalid', 'Wartet auf eine Antwort aus einem Testlauf'],
		['en', 'Waiting for ida@example.invalid to answer', 'Waiting for an answer from a test run'],
	] as const) {
		it(`names whose answer a test run by hand waits for, or says it is a test run, ${locale}`, async () => {
			expect((await render(locale, { open_question: { thread_id: 'th-9', hand_test: { who: 'ida@example.invalid' } } }))!.textContent).toBe(named);
			unmount(component!);
			component = undefined;
			expect((await render(locale, { open_question: { hand_test: { who: null } } }))!.textContent).toBe(anon);
		});
	}

	it('control: a run without an open question still shows "Running" and no mark', async () => {
		expect(await render('de')).toBeNull();
		expect(target.querySelector('[data-trigger-running]')?.textContent).toBe('Läuft gerade');
	});
});

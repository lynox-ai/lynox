import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, setLocale, getLocale } from '../i18n.svelte.js';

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

// A plan whose workflow ran from a chat this person cannot read comes without its title
// (`chat_unreadable`, `GET /api/triggers`). The list says so in place of the title, and offers no
// way into a chat about it (U-528).

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let rows: Record<string, unknown>[] = [];

beforeEach(() => {
	rows = [];
	vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ triggers: rows, viewer: 'mandate' }), { status: 200, headers: { 'Content-Type': 'application/json' } })));
	vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
	target = document.createElement('div');
	document.body.appendChild(target);
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

async function render(): Promise<void> {
	const { default: TriggersView } = await import('./TriggersView.svelte');
	component = mount(TriggersView, { target });
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

const BASE = { status: 'open', source: 'cron', effect: 'run_workflow', schedule_cron: '0 9 * * 1', confirmed_at: '2026-10-01T00:00:00.000Z' };

describe('the schedules list and a plan from a chat the person cannot read', () => {
	it('says so in place of the title, subtle and in italics, and offers no chat for it; a plan beside it keeps both', async () => {
		rows = [
			{ ...BASE, id: 'hidden', title: '', chat_unreadable: true },
			{ ...BASE, id: 'whole', title: 'Wochenreport' },
		];
		await render();
		const cards = [...target.querySelectorAll('[data-trigger-title]')].map((e) => e.closest('.group')!);
		expect(cards.length).toBe(2);
		const said = cards[0]!.querySelector('[data-trigger-unreadable]');
		expect(said?.textContent?.trim()).toBe(t('triggers.unreadable_chat_title'));
		expect(said?.classList.contains('italic')).toBe(true);
		expect(said?.classList.contains('text-text-subtle')).toBe(true);
		expect(cards[1]!.querySelector('[data-trigger-title]')?.textContent?.trim()).toBe('Wochenreport');
		expect(cards[1]!.querySelector('[data-trigger-unreadable]')).toBeNull();
		const chat = (card: Element): Element | null => card.querySelector(`button[aria-label="${t('triggers.manage_in_chat')}"]`);
		expect(chat(cards[0]!)).toBeNull();
		expect(chat(cards[1]!)).not.toBeNull();
	});

	it('says so also at a paused plan, where the title would read as someone else\'s value', async () => {
		rows = [{ ...BASE, id: 'paused', title: '', chat_unreadable: true, paused: true }];
		await render();
		const title = target.querySelector('[data-trigger-title]');
		expect(title?.querySelector('[data-trigger-unreadable]')?.textContent?.trim()).toBe(t('triggers.unreadable_chat_title'));
		expect(title?.textContent?.trim()).toBe(t('triggers.unreadable_chat_title'));
	});
});

// A completed plan that keeps its pause. From a chat the person cannot read, two cases would point
// them at a workflow their lynox does not see; those name the owner or a workflow of their own (U-528).
describe('the hint of a completed paused plan from a chat the person cannot read', () => {
	const DONE = { ...BASE, status: 'completed', paused: true };
	const NOT_SAVED = {
		de: 'Ein Zugang endete. Sein Workflow ist nicht in der Workflow-Bibliothek gespeichert, darum lässt sich kein neuer Plan darauf anlegen. Soll der Plan wieder laufen, bitte den Inhaber darum, oder lass lynox im Chat einen eigenen Workflow für diese Aufgabe schreiben.',
		en: 'An access ended. Its workflow is not saved in the workflow library, so no new plan can be created on it. If the plan should run again, ask the owner to, or have lynox write a workflow of your own for this task in chat.',
	};
	const ASKS_MORE = {
		de: 'Ein Zugang endete. Sein Workflow kann beim Laufen nach mehr fragen als nach einer Antwort des Inhabers. Das geht nur im Chat, darum kann ihn kein Plan nach Zeitplan laufen lassen. Soll er wieder laufen, bitte den Inhaber darum, oder lass lynox im Chat einen eigenen Workflow für diese Aufgabe schreiben.',
		en: 'An access ended. Its workflow may ask for more than an answer from the owner while it runs. That only works in chat, so no plan can run it on a schedule. If it should run again, ask the owner to, or have lynox write a workflow of your own for this task in chat.',
	};
	const hints = (): Record<string, string | undefined> => Object.fromEntries([...target.querySelectorAll('[data-trigger-paused-done-hint]')].map((e) => [
		e.closest('.group')?.querySelector('[data-trigger-title]')?.textContent?.trim() === t('triggers.unreadable_chat_title') ? `hidden-${e.getAttribute('data-trigger-paused-done-hint')}` : `whole-${e.getAttribute('data-trigger-paused-done-hint')}`,
		e.textContent?.trim(),
	]));

	for (const lang of ['de', 'en'] as const) {
		it(`names the owner or a workflow of their own where the workflow is not saved or asks for more, and a plan they may read keeps its lines (${lang})`, async () => {
			const before = getLocale();
			setLocale(lang);
			try {
				rows = [
					{ ...DONE, id: 'h-ns', title: '', chat_unreadable: true, paused_done_workflow: { name: null, refused: 'not_saved' } },
					{ ...DONE, id: 'h-am', title: '', chat_unreadable: true, paused_done_workflow: { name: null, refused: 'asks_more' } },
					{ ...DONE, id: 'w-ns', title: 'Wochenreport', paused_done_workflow: { name: null, refused: 'not_saved' } },
					{ ...DONE, id: 'w-am', title: 'Monatsreport', paused_done_workflow: { name: null, refused: 'asks_more' } },
				];
				await render();
				const shown = hints();
				expect(shown['hidden-not_saved']).toBe(NOT_SAVED[lang]);
				expect(shown['hidden-asks_more']).toBe(ASKS_MORE[lang]);
				expect(shown['whole-not_saved']).toBe(t('triggers.paused_done_hint_not_saved_its_workflow'));
				expect(shown['whole-asks_more']).toBe(t('triggers.paused_done_hint_asks_more_its_workflow_helper'));
				expect(shown['whole-not_saved']).not.toBe(NOT_SAVED[lang]);
				expect(shown['whole-asks_more']).not.toBe(ASKS_MORE[lang]);
			} finally {
				setLocale(before);
			}
		});
	}
});

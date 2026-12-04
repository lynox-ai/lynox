import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t } from '../i18n.svelte.js';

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

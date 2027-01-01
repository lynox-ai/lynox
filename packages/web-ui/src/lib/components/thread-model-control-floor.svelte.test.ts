import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// A chat that has read the store runs on Balanced even when Fast is chosen (the engine's floor).
// Choosing Fast there changes nothing: the control must keep showing the tier the chat runs on and
// say that it stays there. Before, the bound value did not change, so the <select> kept showing
// Fast, and the toast announced a model change that did not happen.

// The client entry stands in for `svelte`, so mounting and the component's effects share one instance.
const CLIENT_ENTRY = vi.hoisted(() => {
	const { createRequire: req } = require('node:module') as typeof import('node:module');
	const { dirname: dir, join: jn } = require('node:path') as typeof import('node:path');
	return jn(dir(req(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
});
vi.mock('svelte', async () => import(/* @vite-ignore */ CLIENT_ENTRY));
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const svelte = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;
let t: (key: string) => string;
let target: HTMLElement;
let component: Record<string, unknown> | undefined;
/** `raised`: whether the open chat is contained with a floor tier of Balanced. */
const h = vi.hoisted(() => ({ raised: true, repick: null as unknown as (tier: string) => Promise<{ ok: boolean }> }));

vi.mock('../stores/chat.svelte.js', () => ({
	getSessionId: () => 't1',
	getDisplayTier: () => 'balanced',
	getIsStreaming: () => false,
	repickSessionModel: (tier: string) => h.repick(tier),
	runTierFor: (tier: string) => (h.raised && tier === 'fast' ? 'balanced' : tier),
}));
vi.mock('../utils/tier-config.js', () => ({
	loadTierConfig: async () => ({ maxTier: 'deep', defaultTier: 'balanced', mainChatTiers: { fast: 'Haiku', balanced: 'Sonnet', deep: 'Opus' } }),
}));
vi.mock('../config.svelte.js', () => ({ getDemoMode: () => false }));

const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) { await new Promise((r) => setTimeout(r, 0)); await svelte.tick(); } };

beforeEach(async () => {
	h.raised = true;
	h.repick = vi.fn(async (_tier: string) => ({ ok: true }));
	({ t } = await import('../i18n.svelte.js'));
	target = document.createElement('div');
	document.body.appendChild(target);
});

afterEach(() => {
	if (component) svelte.unmount(component);
	component = undefined;
	target.remove();
});

async function render(): Promise<HTMLSelectElement> {
	const { default: ThreadModelControl } = await import('./ThreadModelControl.svelte');
	component = svelte.mount(ThreadModelControl, { target, props: {} });
	await settle();
	svelte.flushSync();
	const select = target.querySelector('select');
	expect(select, "the control shows").not.toBeNull();
	return select!;
}

async function choose(select: HTMLSelectElement, tier: string): Promise<void> {
	select.value = tier;
	select.dispatchEvent(new Event('change', { bubbles: true }));
	await settle();
	svelte.flushSync();
}

describe('the wording of the chat model control and the note in a raised chat', () => {
	it('says the chat stays on Balanced, why, and where Fast works', async () => {
		const { setLocale } = await import('../i18n.svelte.js');
		setLocale('de');
		expect(t('chat.thread_model.floor_stays')).toBe('Dieser Chat bleibt auf Ausgewogen. Er hat Shop-Daten gelesen, und für Arbeit im Shop ist Schnell nicht zuverlässig genug. Schnell geht in einem neuen Chat.');
		expect(t('chat.note.contained_tier_floor')).toBe('In diesem Chat arbeitet lynox mit Ausgewogen. Für Arbeit im Shop ist Schnell nicht zuverlässig genug. Ausgewogen kostet mehr als Schnell.');
		setLocale('en');
		expect(t('chat.thread_model.floor_stays')).toBe('This chat stays on Balanced. It has read store data, and Fast is not reliable enough for work in the store. Fast works in a new chat.');
		expect(t('chat.note.contained_tier_floor')).toBe('In this chat lynox works on Balanced. Fast is not reliable enough for work in your shop. Balanced costs more than Fast.');
		setLocale('de');
	});
});

describe('the chat model control in a chat raised to Balanced', () => {
	it('keeps showing Balanced when Fast is chosen, sends no change and says the chat stays there', async () => {
		const select = await render();
		expect(select.value).toBe('balanced');
		await choose(select, 'fast');
		expect(h.repick).not.toHaveBeenCalled();
		expect(select.value).toBe('balanced');
		expect(target.textContent).toContain(t('chat.thread_model.floor_stays'));
		expect(target.textContent).not.toContain(t('chat.thread_model.cache_hint'));
	});

	it('changes the model, with the cache hint, where the chat is not raised', async () => {
		h.raised = false;
		const select = await render();
		await choose(select, 'fast');
		expect(h.repick).toHaveBeenCalledWith('fast');
		expect(target.textContent).toContain(t('chat.thread_model.cache_hint'));
		expect(target.textContent).not.toContain(t('chat.thread_model.floor_stays'));
	});

	it('changes the model in a raised chat for any tier other than Fast', async () => {
		const select = await render();
		await choose(select, 'deep');
		expect(h.repick).toHaveBeenCalledWith('deep');
	});
});

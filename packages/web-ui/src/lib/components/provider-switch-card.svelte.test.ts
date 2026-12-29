import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setLocale, getLocale } from '../i18n.svelte.js';
import { noteSettingsViewer, providerSwitchHeld, resetSettingsViewer } from '../stores/settings-viewer.svelte.js';
import ProviderSwitchCard from './ProviderSwitchCard.svelte';

// `svelte` resolves to its server entry under node, where `mount` throws. The component is compiled
// for the client, so it is mounted with the client entry, loaded by path.
const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element; props?: Record<string, unknown> }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
};
const { mount, unmount, flushSync } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

// The instance is held until the owner decides on the switch to Anthropic. The owner reads the card
// with its button and decides there; a person with access reads that the owner decides first.

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let locale: ReturnType<typeof getLocale>;

beforeEach(() => {
	locale = getLocale();
	resetSettingsViewer();
	target = document.createElement('div');
	document.body.appendChild(target);
});

afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	resetSettingsViewer();
	vi.unstubAllGlobals();
	setLocale(locale);
});

async function settle(): Promise<void> {
	for (let i = 0; i < 5; i++) {
		await new Promise((r) => setTimeout(r, 0));
		flushSync();
	}
}

/** The page's config read answers as the store was told; the decision answers `consent`. */
function server(viewer: 'owner' | 'mandate', held: boolean, consent: () => Response): ReturnType<typeof vi.fn> {
	const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
		if (url.endsWith('/config/provider-switch/consent') && init?.method === 'POST') return consent();
		return new Response(JSON.stringify({ viewer, locks: {}, provider_switch_held: held }), { status: 200 });
	});
	vi.stubGlobal('fetch', fetchMock);
	return fetchMock;
}

function show(viewer: 'owner' | 'mandate', held = true): void {
	noteSettingsViewer({ viewer, locks: {}, provider_switch_held: held });
	component = mount(ProviderSwitchCard, { target });
	flushSync();
}

describe('the card for the switch to Anthropic', () => {
	it('shows the owner the card in German, with the DPA section and the button', async () => {
		setLocale('de');
		server('owner', true, () => new Response('{}', { status: 500 }));
		show('owner');
		await settle();
		expect(target.querySelector('h2')?.textContent).toBe('Für Shopify zu Anthropic wechseln?');
		expect(target.textContent).toContain('Anthropic hat seinen Sitz in Irland und gibt Daten in die USA weiter');
		expect(target.querySelector('a')?.getAttribute('href')).toBe('https://lynox.ai/de/avv/');
		expect(target.querySelector('button')?.textContent).toBe('Zu Anthropic wechseln');
		expect(target.textContent).toContain('schreib an support@lynox.ai');
	});

	it('links the English DPA in English', async () => {
		setLocale('en');
		server('owner', true, () => new Response('{}', { status: 500 }));
		show('owner');
		await settle();
		expect(target.querySelector('h2')?.textContent).toBe('Switch to Anthropic for Shopify?');
		expect(target.querySelector('a')?.getAttribute('href')).toBe('https://lynox.ai/dpa');
	});

	it('the owner decides: the server is asked, the card goes, the page hears the provider changed', async () => {
		setLocale('de');
		const fetchMock = server('owner', true, () => new Response('{"ok":true,"held":false}', { status: 200 }));
		const changed = vi.fn();
		window.addEventListener('lynox:provider-changed', changed);
		try {
			show('owner');
			await settle();
			target.querySelector('button')!.click();
			await settle();
			expect(fetchMock.mock.calls.filter(([u, i]) => String(u).endsWith('/config/provider-switch/consent') && (i as RequestInit | undefined)?.method === 'POST')).toHaveLength(1);
			expect(providerSwitchHeld()).toBe(false);
			expect(target.querySelector('[data-provider-switch]')).toBeNull();
			expect(changed).toHaveBeenCalledTimes(1);
		} finally {
			window.removeEventListener('lynox:provider-changed', changed);
		}
	});

	it.each([
		['a refusal', () => new Response('{"error":"no"}', { status: 403 })],
		['an answer that the hold stays', () => new Response('{"ok":true,"held":true}', { status: 200 })],
	] as const)('after %s the card stays, with the way out', async (_name, consent) => {
		setLocale('de');
		server('owner', true, consent);
		show('owner');
		await settle();
		target.querySelector('button')!.click();
		await settle();
		expect(target.querySelector('[data-provider-switch]')).not.toBeNull();
		expect(target.querySelector('[role="alert"]')?.textContent).toBe('Der Wechsel hat nicht geklappt. Versuch es noch einmal. Klappt es wieder nicht, schreib an support@lynox.ai.');
		expect(providerSwitchHeld()).toBe(true);
	});

	it('a person with access reads that the owner decides first, without a button', async () => {
		setLocale('de');
		server('mandate', true, () => new Response('{}', { status: 500 }));
		show('mandate');
		await settle();
		expect(target.textContent).toContain('darüber entscheidet zuerst der Inhaber dieser Instanz');
		expect(target.querySelector('button')).toBeNull();
		expect(target.querySelector('a')).toBeNull();
	});

	it('shows nothing while nothing is held', async () => {
		server('owner', false, () => new Response('{}', { status: 500 }));
		show('owner', false);
		await settle();
		expect(target.querySelector('[data-provider-switch]')).toBeNull();
	});
});

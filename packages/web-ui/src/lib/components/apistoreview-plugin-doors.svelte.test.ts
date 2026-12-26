import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { resetSettingsViewer } from '../stores/settings-viewer.svelte.js';

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

// The plugin doors the owner lets be treated like other writes: a row each, in the owner's
// settings, with the way to take one back. A mandate's session does not show the list.

const DOOR = { host: 'shop.example.com', door: 'rest', name: 'acme-pay/v1', route: 'acme-pay/v1', createdAt: '2026-12-01T00:00:00Z' };

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let doors: unknown[];
let removeStatus: number;
const deleted: string[] = [];

function serve(viewer: 'owner' | 'mandate'): void {
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		const u = String(url);
		if (u.endsWith('/config')) return Response.json({ viewer });
		if (u.endsWith('/connections/records')) return Response.json({ notices: [] });
		if (u.includes('/plugin-door-allows/') && init?.method === 'DELETE') {
			deleted.push(u.slice(u.indexOf('/plugin-door-allows/')));
			if (removeStatus === 200) doors = [];
			return Response.json({}, { status: removeStatus });
		}
		if (u.endsWith('/plugin-door-allows')) return viewer === 'owner' ? Response.json({ allows: doors }) : Response.json({ error: 'owner only' }, { status: 403 });
		return Response.json({ profiles: [] });
	}));
}

beforeEach(async () => {
	(await import('../i18n.svelte.js')).setLocale('de');
	resetSettingsViewer();
	doors = [DOOR];
	removeStatus = 200;
	deleted.length = 0;
	target = document.createElement('div');
	document.body.appendChild(target);
});
afterEach(() => {
	if (component) unmount(component);
	component = undefined;
	target.remove();
	vi.unstubAllGlobals();
});

async function settle(): Promise<void> {
	for (let i = 0; i < 15; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}
async function render(): Promise<void> {
	const { default: ApiStoreView } = await import('./ApiStoreView.svelte');
	component = mount(ApiStoreView, { target });
	await settle();
}
const rows = (): string[] => [...target.querySelectorAll('[data-plugin-door]')].map((r) => (r.textContent ?? '').replace(/\s+/g, ' ').trim());
const removeButton = (): HTMLButtonElement | null => target.querySelector<HTMLButtonElement>('[data-plugin-door] button');

describe('the plugin doors treated like other writes', () => {
	it('the owner sees each door with its route and shop, and takes one back', async () => {
		serve('owner');
		await render();
		expect(rows()).toEqual(['Wie andere Schreibzugriffe behandelt: acme-pay/v1 auf shop.example.com Entfernen']);
		const list = target.querySelector('[data-testid="plugin-door-allows"]')!;
		expect(list.querySelector('h2')?.textContent).toBe('Plugin-Routen');
		expect(list.querySelector('[data-plugin-doors-intro]')?.textContent).toBe('Diese Routen behandelt lynox wie andere Schreibzugriffe. Läufe mit Freigabe dürfen dort ohne Frage schreiben.');
		removeButton()!.click();
		await settle();
		expect(deleted).toEqual(['/plugin-door-allows/shop.example.com/rest/acme-pay%2Fv1']);
		expect(rows()).toEqual([]);
	});

	it('in English', async () => {
		(await import('../i18n.svelte.js')).setLocale('en');
		serve('owner');
		await render();
		expect(rows()).toEqual(['Treated like other writes: acme-pay/v1 on shop.example.com Remove']);
		expect(target.querySelector('[data-testid="plugin-door-allows"] h2')?.textContent).toBe('Plugin routes');
		expect(target.querySelector('[data-plugin-doors-intro]')?.textContent).toBe('lynox treats these routes like other writes. Runs with access can write there without asking.');
	});

	it('a removal the server refuses keeps the row and says so', async () => {
		removeStatus = 503;
		serve('owner');
		await render();
		removeButton()!.click();
		await settle();
		expect(rows()).toHaveLength(1);
		expect(target.querySelector('[data-testid="plugin-door-allows"] [role="alert"]')?.textContent).toBe('Das liess sich gerade nicht entfernen. Nichts wurde geändert.');
	});

	it('a mandate\'s session does not show the list', async () => {
		serve('mandate');
		await render();
		expect(target.querySelector('[data-testid="plugin-door-allows"]')).toBeNull();
		// and does not ask for it: the list is the owner's, and a refusal would only say so.
		const asked = (vi.mocked(fetch).mock.calls as unknown as Array<[string]>).map(([u]) => String(u)).filter((u) => u.includes('/plugin-door-allows'));
		expect(asked).toEqual([]);
	});

	it('a list that cannot be loaded is not shown', async () => {
		serve('owner');
		const served = vi.mocked(fetch).getMockImplementation()!;
		vi.mocked(fetch).mockImplementation(async (url, init) => String(url).endsWith('/plugin-door-allows') ? Response.json({}, { status: 500 }) : served(url, init));
		await render();
		expect(target.querySelector('[data-testid="plugin-door-allows"]')).toBeNull();
	});

	it('with no door, there is no list', async () => {
		doors = [];
		serve('owner');
		await render();
		expect(target.querySelector('[data-testid="plugin-door-allows"]')).toBeNull();
	});
});

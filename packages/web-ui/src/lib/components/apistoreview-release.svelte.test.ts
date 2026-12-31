import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { resetSettingsViewer } from '../stores/settings-viewer.svelte.js';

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

// The owner releases a saved connection for all runs from its row: the page sends the host it
// shows, and says so once the engine has released it. Never offered to a person with access, nor
// on a connection such a person set up.

const HOST = 'api.bexio.com';
const PROFILE = { id: 'bexio', name: 'bexio', base_url: `https://${HOST}`, description: 'Buchhaltung' };

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
let posts: Array<{ path: string; body: unknown }> = [];
let confirms: string[] = [];

/** The page's reads as `viewer`, the list holding `profile`, and the release answered with `status` and `body`. */
function serve(profile: Record<string, unknown>, viewer = 'owner', status = 200, body: unknown = { released: HOST }): void {
	posts = [];
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		const path = String(url).split('?')[0]!;
		const json = (b: unknown, s = 200): Response => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } });
		if (init?.method === 'POST') { posts.push({ path, body: JSON.parse(String(init.body)) }); return json(body, status); }
		if (path.endsWith('/config')) return json({ viewer });
		if (path.endsWith('/api-profiles')) return json({ profiles: [profile] });
		return json({});
	}));
	confirms = [];
	vi.stubGlobal('confirm', (m: string) => { confirms.push(m); return true; });
}

beforeEach(() => {
	resetSettingsViewer();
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
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
}

async function open(): Promise<void> {
	const { default: ApiStoreView } = await import('./ApiStoreView.svelte');
	component = mount(ApiStoreView, { target });
	await settle();
}
const button = (): HTMLButtonElement | null => target.querySelector<HTMLButtonElement>('[data-testid="api-release-for-runs"]');
const releasedLabel = (): Element | null => target.querySelector('[data-testid="api-released-for-runs"]');

describe('releasing a saved connection for all runs', () => {
	it('the owner releases it with the host the page shows, and the row then says it is released', async () => {
		serve(PROFILE);
		await open();
		expect(releasedLabel()).toBeNull();
		const b = button();
		if (b === null) throw new Error('no release button');
		b.click();
		await settle();
		expect(confirms).toEqual([`Danach liest lynox in geplanten Läufen und in Chats von ${HOST}, ohne dich zu fragen, auch nachdem es Inhalt von aussen gelesen hat. Das gilt auch für Chats und Workflows von Personen, denen du Zugang gegeben hast. Zurücknehmen kannst du das, indem du die Verbindung löschst. Erlauben?`]);
		expect(posts).toEqual([{ path: expect.stringMatching(/\/api-profiles\/bexio\/release$/), body: { expect: HOST } }]);
		expect(button()).toBeNull();
		expect(releasedLabel()).not.toBeNull();
	});

	it('a connection released already shows that, and no button', async () => {
		serve({ ...PROFILE, owner_clean_host: HOST });
		await open();
		expect(button()).toBeNull();
		expect(releasedLabel()).not.toBeNull();
	});

	it('a stamp for another host is not a release of this one', async () => {
		serve({ ...PROFILE, owner_clean_host: 'api.old.example' });
		await open();
		expect(releasedLabel()).toBeNull();
		expect(button()).not.toBeNull();
	});

	it.each([
		['a person with access set it up', { created_by: 'mandate:helper@example.invalid' }],
		['a person with access chose its token endpoint', { endpoint_from_mandate: true }],
	])('no button when %s', async (_what, extra) => {
		serve({ ...PROFILE, ...extra });
		await open();
		expect(target.textContent).toContain(`https://${HOST}`);
		expect(button()).toBeNull();
	});

	it('no button for a person with access', async () => {
		serve(PROFILE, 'mandate');
		await open();
		expect(target.textContent).toContain(`https://${HOST}`);
		expect(button()).toBeNull();
	});

	it('an address with a dot at the end is released and shown as released in the form the engine stamps', async () => {
		serve({ ...PROFILE, base_url: `https://${HOST}./v1` });
		await open();
		button()!.click();
		await settle();
		expect(posts).toEqual([{ path: expect.stringMatching(/\/api-profiles\/bexio\/release$/), body: { expect: HOST } }]);
		expect(releasedLabel()).not.toBeNull();
	});

	it('after a reload, a connection whose address ends in a dot shows the release the engine stamped', async () => {
		serve({ ...PROFILE, base_url: `https://${HOST}./v1`, owner_clean_host: HOST });
		await open();
		expect(button()).toBeNull();
		expect(releasedLabel()).not.toBeNull();
	});

	it('any other refusal says allowing did not work, never a text about deleting', async () => {
		serve(PROFILE, 'owner', 409, { code: 'engine_less' });
		await open();
		button()!.click();
		await settle();
		expect(target.textContent).toContain('Erlauben hat nicht geklappt. Nichts wurde geändert. Versuch es noch einmal.');
		expect(target.textContent).not.toContain('löschen');
		expect(releasedLabel()).toBeNull();
	});

	it('when the address changed since the page was read, it says so and shows no release', async () => {
		serve(PROFILE, 'owner', 409, { code: 'host_changed' });
		await open();
		button()!.click();
		await settle();
		expect(target.textContent).toContain('Diese Verbindung liest inzwischen von einer anderen Adresse. Nichts wurde geändert. Lade die Seite neu und prüf sie noch einmal.');
		expect(releasedLabel()).toBeNull();
	});
});

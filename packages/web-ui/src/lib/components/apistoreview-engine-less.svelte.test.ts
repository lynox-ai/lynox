import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { resetSettingsViewer } from '../stores/settings-viewer.svelte.js';
import { getLocale, setLocale } from '../i18n.svelte.js';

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

// An engine that started without engine.db refuses every delete of an API profile with a 409 and the
// code `engine_less`; the page says why in its own language. Any other failure keeps the plain line.
// The sentences are written out here, not read from the table.

const ENGINE_LESS = 'Nicht gelöscht: Die Engine ist ohne engine.db gestartet, und bis sie neu startet und wieder alle ihre Dateien öffnen kann, lässt sich keine API-Verbindung löschen.';
const FAILED = 'Löschen fehlgeschlagen.';

let target: HTMLElement;
let component: Record<string, unknown> | undefined;

const PROFILE = { id: 'bexio', name: 'bexio', base_url: 'https://api.bexio.com', description: 'Buchhaltung' };

/** How often the page has read the list. */
let listReads = 0;

/** The page's reads, and a DELETE answered with `status` and `body`. `reread` answers the list from its second read on. */
function serve(status: number, body: unknown, reread?: () => Response): void {
	listReads = 0;
	vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
		const path = String(url).split('?')[0]!;
		const json = (b: unknown, s = 200): Response => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } });
		if (init?.method === 'DELETE') return json(body, status);
		if (path.endsWith('/config')) return json({ viewer: 'owner' });
		if (path.endsWith('/api-profiles')) {
			listReads++;
			return listReads > 1 && reread !== undefined ? reread() : json({ profiles: [PROFILE] });
		}
		return json({});
	}));
	vi.stubGlobal('confirm', () => true);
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

async function deleteBexio(label = 'Löschen'): Promise<string> {
	const { default: ApiStoreView } = await import('./ApiStoreView.svelte');
	component = mount(ApiStoreView, { target });
	await settle();
	const button = target.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
	if (button === null) throw new Error('fixture: no delete button');
	button.click();
	await settle();
	return target.textContent ?? '';
}

// A start that could not look into the profile directory refuses the delete of a connection whose
// sign-in stored a token, with its own code.
const UNDETERMINED = {
	de: 'Nicht gelöscht: lynox konnte beim Start nicht prüfen, ob eine andere Verbindung dasselbe Token nutzt.',
	en: 'Not deleted: at its start, lynox could not check whether another connection uses the same token.',
};

describe('the API page beside a profile directory the start could not look into', () => {
	const before = getLocale();
	afterEach(() => { setLocale(before); });

	it.each([['de', 'Löschen'], ['en', 'Delete']] as const)('says why a delete was refused when the engine sends the code (%s)', async (lang, button) => {
		setLocale(lang);
		serve(409, { error: 'API profile "bexio" was not deleted.', code: 'import_undetermined' });
		const text = await deleteBexio(button);
		expect(text).toContain(UNDETERMINED[lang]);
		expect(text).not.toContain(FAILED);
		expect(text).toContain('https://api.bexio.com');
	});

	it('reads the list again after that refusal: the notice stands beside the refusal, and the connection held back is gone', async () => {
		serve(409, { error: 'API profile "bexio" was not deleted.', code: 'import_undetermined' },
			() => new Response(JSON.stringify({ profiles: [], importWaiting: [], importUndetermined: true }), { status: 200 }));
		const text = await deleteBexio();
		expect(listReads).toBe(2);
		expect(text).toContain(UNDETERMINED.de);
		expect(target.querySelector('[data-testid="api-import-undetermined"]')).not.toBeNull();
		expect(text).not.toContain('https://api.bexio.com');
	});

	it.each([
		['the engine answers with an error', () => new Response('{}', { status: 500 })],
		['the answer is no JSON', () => new Response('<html>', { status: 200 })],
		['there is no answer', () => { throw new TypeError('no connection'); }],
	] as Array<[string, () => Response]>)('keeps the refusal, the list and a usable delete button when the list cannot be read again (%s)', async (_what, reread) => {
		serve(409, { error: 'API profile "bexio" was not deleted.', code: 'import_undetermined' }, reread);
		const text = await deleteBexio();
		expect(listReads).toBe(2);
		expect(target.querySelector('.text-danger')?.textContent).toBe(UNDETERMINED.de);
		expect(text).toContain('https://api.bexio.com');
		expect(target.querySelector<HTMLButtonElement>('[data-testid="api-delete"]')?.disabled).toBe(false);
	});

	it('does not read the list again after a refusal for another reason', async () => {
		serve(409, { error: 'x', code: 'engine_less' });
		await deleteBexio();
		expect(listReads).toBe(1);
	});

	it('keeps the plain line when a single unreadable file refused it, which carries no code', async () => {
		serve(409, { error: 'API profile "bexio" was not deleted. First delete "old" with api_setup delete, then delete "bexio" again.' });
		const text = await deleteBexio();
		expect(text).toContain(FAILED);
		expect(text).not.toContain(UNDETERMINED.de);
	});
});

describe('the API page on an engine without engine.db', () => {
	it('says why a delete was refused when the engine sends the code', async () => {
		serve(409, { error: 'This engine started without engine.db, so lynox does not remove API connections now.', code: 'engine_less' });
		const text = await deleteBexio();
		expect(text).toContain(ENGINE_LESS);
		expect(text).not.toContain(FAILED);
		// The profile stays listed.
		expect(text).toContain('https://api.bexio.com');
	});

	it('keeps the plain line for a refusal without the code', async () => {
		serve(409, { error: 'Something else.' });
		const text = await deleteBexio();
		expect(text).toContain(FAILED);
		expect(text).not.toContain(ENGINE_LESS);
	});
});

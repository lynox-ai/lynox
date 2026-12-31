import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { resetSettingsViewer } from '../stores/settings-viewer.svelte.js';
import { _resetManagedStatus } from '../stores/integrations/managed.svelte.js';
import { getLocale, setLocale, t } from '../i18n.svelte.js';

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

// The API page shows the files the import of the earlier profiles waits on, as the engine lists
// them (`importWaiting` on `GET /api/api-profiles`): which file, why, and how it is deleted. While
// one is listed, none of those profiles are there, so the page says so where they are missing.

let target: HTMLElement;
let component: Record<string, unknown> | undefined;

/** `body` for the profile list; `/config` says the session is the owner's, whose page lists the files. */
function serve(body: unknown): void {
	vi.stubGlobal('fetch', vi.fn(async (url: string) =>
		new Response(JSON.stringify(String(url).split('?')[0]!.endsWith('/config') ? { viewer: 'owner' } : body), { status: 200, headers: { 'Content-Type': 'application/json' } })));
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

async function render(): Promise<HTMLElement | null> {
	const { default: ApiStoreView } = await import('./ApiStoreView.svelte');
	component = mount(ApiStoreView, { target });
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await tick();
		flushSync();
	}
	return target.querySelector<HTMLElement>('[data-testid="api-import-waiting"]');
}

describe('the API page shows the files the import waits on', () => {
	it('a file listed: the notice, the file name, why, and the id that deletes it', async () => {
		serve({ profiles: [], importWaiting: [{ file: 'shop.json', reason: 'malformed', deleteId: 'shop' }] });
		const box = await render();
		expect(box?.textContent).toContain('Die API-Verbindungen von vor der Umstellung auf engine.db sind noch nicht übernommen');
		expect(box?.textContent).toContain('shop.json ist kein gültiges JSON. Löschen im Chat mit der ID shop.');
	});

	it('a file whose name is no id: removed by hand', async () => {
		serve({ profiles: [], importWaiting: [{ file: 'my shop.json', reason: 'not_a_profile', deleteId: null }] });
		const box = await render();
		expect(box?.textContent).toContain('my shop.json ist keine lesbare API-Verbindung');
		expect(box?.textContent).toContain('Der Dateiname ist keine ID: die Datei von Hand aus dem Ordner entfernen.');
	});

	it('what the cleanup left: its own block with each name and why it stays, no delete hint, and the waiting block keeps only the file the import waits on', async () => {
		serve({ profiles: [], importWaiting: [{ file: 'shop.json', reason: 'malformed', deleteId: 'shop' }], flatFilesLeft: { count: 2, code: 'unrecognised', entries: [{ name: '"old.json"', reason: 'unknown_id' }, { name: '"shop.json"', reason: 'not_json' }], importOpen: true } });
		const waiting = await render();
		const left = target.querySelector<HTMLElement>('[data-testid="api-import-flat-left"]');
		expect(left?.textContent).toContain('Im Ordner der API-Verbindungen liegen 2 Einträge aus einer älteren lynox-Version, die lynox behält.');
		expect(left?.textContent).toContain('old.json nennt eine Verbindung, die in lynox nicht gespeichert ist');
		expect(left?.textContent).not.toContain('Löschen im Chat');
		expect(waiting?.textContent).toContain('shop.json ist kein gültiges JSON. Löschen im Chat mit der ID shop.');
		expect(waiting?.textContent).not.toContain('old.json');
	});

	it('only what the cleanup left: no waiting notice at all', async () => {
		serve({ profiles: [], importWaiting: [], flatFilesLeft: { count: 1, code: 'unrecognised', entries: [{ name: '"old.json"', reason: 'unknown_id' }], importOpen: false } });
		expect(await render()).toBeNull();
		expect(target.querySelector('[data-testid="api-import-flat-left"]')).not.toBeNull();
	});

	for (const lang of ['de', 'en'] as const) {
		it(`the hint to set up a missing connection shows only for an unknown id while no import waits (${lang})`, async () => {
			const before = getLocale();
			setLocale(lang);
			try {
				const hint = async (importOpen: boolean, reason: string): Promise<string | null> => {
					if (component) { unmount(component); component = undefined; }
					serve({ profiles: [], importWaiting: [], flatFilesLeft: { count: 2, code: 'unrecognised', entries: [{ name: '"a.json"', reason }, { name: '"b.json"', reason: 'not_json' }], importOpen } });
					await render();
					expect(target.querySelector('[data-testid="api-import-flat-left"]')).not.toBeNull();
					return target.querySelector('[data-testid="api-flat-missing-hint"]')?.textContent ?? null;
				};
				expect(await hint(false, 'unknown_id')).toBe(t('apis.flat_left_missing_hint'));
				expect(await hint(true, 'unknown_id')).toBeNull();
				expect(await hint(false, 'not_a_profile')).toBeNull();
			} finally { setLocale(before); }
		});

		it(`an entry kept for the lock brings the lock sentence it points to, also when another code won (${lang})`, async () => {
			const before = getLocale();
			setLocale(lang);
			try {
				const lock = async (code: string, reason: string): Promise<string | null> => {
					if (component) { unmount(component); component = undefined; }
					serve({ profiles: [], importWaiting: [], flatFilesLeft: { count: 1, code, entries: [{ name: '"a.json"', reason }], importOpen: false } });
					await render();
					return target.querySelector('[data-testid="api-flat-lock"]')?.textContent ?? null;
				};
				expect(await lock('restore_lock', 'restore_lock')).toBe(t('apis.flat_left_restore_lock'));
				expect(await lock('EIO', 'restore_lock')).toBe(t('apis.flat_left_restore_lock'));
				expect(await lock('unrecognised', 'unknown_id')).toBeNull();
			} finally { setLocale(before); }
		});

		it(`a profile folder that is no folder has its own head, without the discard (${lang})`, async () => {
			const before = getLocale();
			setLocale(lang);
			try {
				serve({ profiles: [], importWaiting: [], flatFilesLeft: { count: 1, code: 'not_a_file', entries: [{ name: '"apis"', reason: 'not_a_file' }], importOpen: false } });
				await render();
				const box = target.querySelector('[data-testid="api-import-flat-left"]');
				expect(box?.textContent).toContain(t('apis.flat_left_not_a_file'));
				expect(box?.textContent).not.toContain(t('apis.flat_left_one'));
				expect(target.querySelector('[data-testid="api-flat-discard"]')).toBeNull();
			} finally { setLocale(before); }
		});
	}

	for (const [lang, phrase] of [['de', 'Damit verwirfst du auch gültige Verbindungsdateien, die noch nicht übernommen sind.'], ['en', 'this also discards valid connection files that are not imported yet.']] as const) {
		it(`the discard asks with the count shown, names the files not yet imported only while the import waits, and sends that count (${lang})`, async () => {
			const before = getLocale();
			setLocale(lang);
			try {
				for (const importOpen of [true, false]) {
					const asked: string[] = [];
					vi.stubGlobal('confirm', (q: string) => { asked.push(q); return true; });
					const posts: unknown[] = [];
					vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
						const path = String(url).split('?')[0]!;
						if (path.endsWith('/config')) return new Response(JSON.stringify({ viewer: 'owner' }), { status: 200 });
						if (path.endsWith('/apis/flat-files/discard')) { posts.push(JSON.parse(String(init?.body))); return new Response(JSON.stringify({ removed: 3 }), { status: 200 }); }
						return new Response(JSON.stringify({ profiles: [], importWaiting: [], flatFilesLeft: { count: 3, code: 'unrecognised', entries: [{ name: '"a.json"', reason: 'unknown_id' }], importOpen } }), { status: 200 });
					}));
					await render();
					target.querySelector<HTMLButtonElement>('[data-testid="api-flat-discard"]')!.click();
					for (let i = 0; i < 10; i++) { await new Promise((r) => setTimeout(r, 0)); await tick(); flushSync(); }
					expect(asked.length).toBe(1);
					expect(asked[0]).toContain(lang === 'de' ? 'Alle 3 Einträge' : 'all 3 entries');
					if (importOpen) expect(asked[0]).toContain(phrase);
					else expect(asked[0]).not.toContain(phrase);
					expect(posts).toEqual([{ count: 3 }]);
					unmount(component!);
					component = undefined;
				}
			} finally { setLocale(before); }
		});
	}

	it('nothing listed, or a server without the field: no notice', async () => {
		serve({ profiles: [], importWaiting: [] });
		expect(await render()).toBeNull();
		unmount(component!);
		component = undefined;
		serve({ profiles: [] });
		expect(await render()).toBeNull();
	});
});

describe('the API page says that the engine could not check for files to take over', () => {
	const FACT = {
		de: 'lynox konnte beim Start nicht prüfen, ob im Ordner der API-Verbindungen noch Dateien zu übernehmen sind. Bis zu einem Start, bei dem das gelingt, funktionieren Verbindungen mit Zugangsdaten nicht und fehlen in dieser Liste, und neue lassen sich nicht speichern. lynox hat nichts gelöscht.',
		en: 'At its start, lynox could not check whether the API connections folder still holds files to take over. Until a start at which it can, connections with credentials do not work and are missing from this list, and new ones cannot be saved. lynox deleted nothing.',
	};
	const WAY_OUT = {
		self: {
			de: 'Starte lynox neu, aber erst, wenn keine Wiederherstellung mehr läuft. Bleibt der Hinweis, prüf, ob lynox den Ordner lesen darf. Den Grund nennt das Log, das lynox beim Start schreibt.',
			en: 'Restart lynox, but only once no restore is running. If this notice stays, check that lynox is allowed to read the folder. The log lynox writes at its start names the cause.',
		},
		managed: {
			de: 'Läuft gerade eine Wiederherstellung, warte, bis sie fertig ist, und lade dann die Seite neu. Steht der Hinweis noch da oder läuft keine, schreib an support@lynox.ai.',
			en: 'If a restore is running, wait until it is done, then reload the page. If this notice is still here, or no restore is running, write to support@lynox.ai.',
		},
		failed: {
			de: 'Lade die Seite neu, dann steht hier, was du tun kannst.',
			en: 'Reload the page to see what you can do.',
		},
	};
	const before = getLocale();
	beforeEach(() => { _resetManagedStatus(); });
	afterEach(() => { setLocale(before); _resetManagedStatus(); });

	/** `config` answers `/config`, which says both who reads and which way out the instance has. */
	function serveState(body: unknown, config: Record<string, unknown>): void {
		vi.stubGlobal('fetch', vi.fn(async (url: string) =>
			new Response(JSON.stringify(String(url).split('?')[0]!.endsWith('/config') ? config : body), { status: 200, headers: { 'Content-Type': 'application/json' } })));
	}
	const paragraphs = async (): Promise<string[] | null> => {
		await render();
		const box = target.querySelector<HTMLElement>('[data-testid="api-import-undetermined"]');
		return box === null ? null : [...box.querySelectorAll('p')].map((p) => p.textContent ?? '');
	};
	const HOLDS = { profiles: [], importWaiting: [], importUndetermined: true };

	for (const lang of ['de', 'en'] as const) {
		it(`self-hosted (${lang}): the fact, then the restart and where the cause is`, async () => {
			setLocale(lang);
			serveState(HOLDS, { viewer: 'owner', billing_tier_set: false });
			expect(await paragraphs()).toEqual([FACT[lang], WAY_OUT.self[lang]]);
		});
		it(`managed (${lang}): the fact, then the support address`, async () => {
			setLocale(lang);
			serveState(HOLDS, { viewer: 'owner', billing_tier_set: true });
			expect(await paragraphs()).toEqual([FACT[lang], WAY_OUT.managed[lang]]);
		});
		it(`the way out could not be read (${lang}): the fact, then to reload`, async () => {
			setLocale(lang);
			// A config without the switch is an answer that gives no way out (`loadManagedStatus`).
			serveState(HOLDS, { viewer: 'owner' });
			expect(await paragraphs()).toEqual([FACT[lang], WAY_OUT.failed[lang]]);
		});
		it(`the way out not known yet (${lang}): the fact alone`, async () => {
			setLocale(lang);
			// The viewer's read of the config is answered, the read of the way out never is.
			const { loadSettingsViewer } = await import('../stores/settings-viewer.svelte.js');
			serveState(HOLDS, { viewer: 'owner' });
			await loadSettingsViewer();
			vi.stubGlobal('fetch', vi.fn(async (url: string) => String(url).split('?')[0]!.endsWith('/config')
				? new Promise<Response>(() => {})
				: new Response(JSON.stringify(HOLDS), { status: 200, headers: { 'Content-Type': 'application/json' } })));
			expect(await paragraphs()).toEqual([FACT[lang]]);
		});
	}

	const NONE_YET = 'Noch keine API-Verbindung eingerichtet.';
	const NOTICES: Array<[string, Record<string, unknown>]> = [
		['not checked', { importWaiting: [], importUndetermined: true }],
		['the import waits', { importWaiting: [{ file: 'shop.json', reason: 'malformed', deleteId: 'shop' }] }],
		['left by the cleanup', { importWaiting: [], flatFilesLeft: { count: 1, code: 'unrecognised', entries: [{ name: '"old.json"', reason: 'unknown_id' }], importOpen: false } }],
	];
	it.each(NOTICES)('an empty list says nothing of its own beside the notice for the owner (%s)', async (_what, state) => {
		serveState({ profiles: [], ...state }, { viewer: 'owner', billing_tier_set: false });
		await render();
		expect(target.querySelector('[role="status"][data-testid^="api-import-"]'), 'fixture: a notice').not.toBeNull();
		expect(target.textContent).not.toContain(NONE_YET);
	});

	it.each(NOTICES.flatMap(([what, state]) => [
		[what, 'a mandate', state, { viewer: 'mandate', billing_tier_set: false }],
		[what, 'a session the engine does not name', state, { billing_tier_set: false }],
	] as Array<[string, string, Record<string, unknown>, Record<string, unknown>]>))('an empty list still says that none is set up, where no notice is shown (%s, %s)', async (_what, _who, state, config) => {
		serveState({ profiles: [], ...state }, config);
		await render();
		expect(target.querySelector('[role="status"][data-testid^="api-import-"]')).toBeNull();
		expect(target.textContent).toContain(NONE_YET);
	});

	it('an empty list without a notice says to the owner that none is set up', async () => {
		serveState({ profiles: [], importWaiting: [] }, { viewer: 'owner', billing_tier_set: false });
		await render();
		expect(target.textContent).toContain(NONE_YET);
	});

	it('stands above the other notices of the page', async () => {
		serveState({ ...HOLDS, importWaiting: [{ file: 'shop.json', reason: 'malformed', deleteId: 'shop' }], flatFilesLeft: { count: 1, code: 'unrecognised', entries: [{ name: '"old.json"', reason: 'unknown_id' }], importOpen: false } }, { viewer: 'owner', billing_tier_set: false });
		await render();
		expect([...target.querySelectorAll('[role="status"][data-testid]')].map((e) => e.getAttribute('data-testid')))
			.toEqual(['api-import-undetermined', 'api-import-waiting', 'api-import-flat-left']);
	});

	it('is absent for a mandate, and when the engine does not say the state holds', async () => {
		serveState(HOLDS, { viewer: 'mandate', billing_tier_set: false });
		expect(await paragraphs()).toBeNull();
		unmount(component!);
		component = undefined;
		resetSettingsViewer();
		serveState({ profiles: [], importWaiting: [] }, { viewer: 'owner', billing_tier_set: false });
		expect(await paragraphs()).toBeNull();
	});
});

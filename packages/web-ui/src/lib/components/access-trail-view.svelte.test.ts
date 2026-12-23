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

// The owner's view of the actor trail names what the engine says — an entry's kind, its status,
// its note — and never makes up a number: a plan run counts its write steps, not what they wrote,
// and one without a key shows "–".

let target: HTMLElement;
let component: Record<string, unknown> | undefined;
/** Every URL the view fetched, in order. */
let urls: string[] = [];
/** What the next `GET /access-trail` answers, by its `before` (null: the first page). */
let pages = new Map<string | null, { status: number; body: unknown }>();

const IDA = { email: 'ida@example.invalid', display: 'IDA', mandateId: 'M-1' };
const BEN = { email: 'ben@example.invalid', display: null, mandateId: 'M-2' };
const NOW = new Date().toISOString();

beforeEach(() => {
	urls = [];
	pages = new Map();
	vi.stubGlobal('fetch', vi.fn(async (url: string) => {
		urls.push(String(url));
		const before = new URL(String(url), 'http://x').searchParams.get('before');
		const page = pages.get(before) ?? { status: 200, body: { entries: [], before: null } };
		return new Response(JSON.stringify(page.body), { status: page.status, headers: { 'Content-Type': 'application/json' } });
	}));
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

/** Gives each fixture entry (and each step under a run) an id, as the engine does, where it has none. */
let nextId = 0;
function withIds(entries: unknown[]): unknown[] {
	return entries.map((e) => {
		const entry = e as Record<string, unknown>;
		const inner = Array.isArray(entry['entries']) ? { entries: withIds(entry['entries'] as unknown[]) } : {};
		return { id: `e${String(nextId++)}`, ...entry, ...inner };
	});
}

async function render(entries: unknown[], before: number | null = null): Promise<void> {
	pages.set(null, { status: 200, body: { entries: withIds(entries), before } });
	const { default: AccessTrailView } = await import('./AccessTrailView.svelte');
	component = mount(AccessTrailView, { target });
	await settle();
}

const items = (): HTMLElement[] => [...target.querySelectorAll<HTMLElement>('li[data-entry-kind]')];
const text = (el: Element | null | undefined): string => el?.textContent?.replace(/\s+/g, ' ').trim() ?? '';

describe('each kind of entry', () => {
	it('a plan run with a key: its status, its write steps (not what they wrote), its steps under it', async () => {
		await render([{
			kind: 'plan', key: 'k1', trigger: 'tr-1', startedBy: 'hand', at: NOW, person: IDA, status: 'done',
			writeSteps: 3,
			entries: [{ kind: 'step', action: 'mail_send', target: 'to=<address>', at: NOW, person: IDA, status: 'done' }],
		}]);
		const [li] = items();
		expect(li?.dataset['entryKind']).toBe('plan');
		expect(text(li)).toContain('Lauf eines Plans');
		expect(text(li)).toContain('von Hand gestartet');
		expect(text(li?.querySelector('[data-status]'))).toBe('Abgeschlossen');
		expect(text(li?.querySelector('[data-targets]'))).toBe('3 Schreibschritte');
		expect(text(li)).not.toContain('geschrieben');
		const details = li?.querySelector('details');
		expect(details).not.toBeNull();
		expect(text(details?.querySelector('[data-entry-kind="step"]'))).toContain('mail_send');
	});

	it('a plan run without a key: "–" for its targets, no number, nothing to open', async () => {
		await render([{
			kind: 'plan', key: null, trigger: 'tr-1', startedBy: 'schedule', at: NOW, person: IDA, status: 'interrupted',
			writeSteps: null, entries: [],
		}]);
		const [li] = items();
		const targets = text(li?.querySelector('[data-targets]'));
		expect(targets).toBe('–');
		expect(targets).not.toMatch(/\d/);
		expect(li?.querySelector('details')).toBeNull();
		expect(text(li?.querySelector('[data-status]'))).toBe('Unterbrochen');
		expect(text(li)).toContain('nach Zeitplan');
	});

	it('a workflow run from a chat is named a workflow run, not a plan\'s, and names no trigger (660b)', async () => {
		await render([{
			kind: 'plan', run: 'workflow', key: 'k2', trigger: null, startedBy: null, at: NOW, person: IDA, status: 'done',
			writeSteps: 2, entries: [{ kind: 'step', action: 'mail_send', target: 'to=<address>', at: NOW, person: IDA, status: 'done' }],
		}]);
		const [li] = items();
		expect(text(li)).toContain('Lauf eines Workflows');
		expect(text(li)).not.toContain('Lauf eines Plans');
		expect(text(li)).not.toContain('gestartet');
		expect(text(li?.querySelector('[data-targets]'))).toBe('2 Schreibschritte');
	});

	it('a bulk run: windows, targets as a lower bound, and the planned halt', async () => {
		await render([{
			kind: 'bulk', runId: 'r1', action: 'bulk:apply', host: 'shop.example.invalid', at: NOW, person: IDA, status: 'halted',
			planned: true, windows: 3, targets: { written: 40, failed: 0, atLeast: true },
		}]);
		const [li] = items();
		expect(text(li)).toContain('Massenlauf');
		expect(text(li)).toContain('3 Fenster');
		expect(text(li?.querySelector('[data-targets]'))).toBe('mindestens 40 geschrieben, mindestens 0 fehlgeschlagen');
		expect(text(li?.querySelector('[data-note]'))).toBe('Angehalten wie geplant, wartet auf dich');
	});

	it('counts a bulk run\'s windows with a singular in EN, and DE as it was', async () => {
		const bulk = (windows: number): unknown => ({
			kind: 'bulk', runId: `r${String(windows)}`, action: 'bulk:apply', host: 'shop.example.invalid', at: NOW, person: IDA, status: 'done',
			planned: false, windows, targets: { written: 1, failed: 0, atLeast: false },
		});
		const before = getLocale();
		try {
			setLocale('en');
			await render([bulk(1), bulk(2)]);
			const [one, two] = items();
			expect(text(one)).toMatch(/(^|\s)1 window(\s|$)/);
			expect(text(two)).toMatch(/(^|\s)2 windows(\s|$)/);
			unmount(component!);
			setLocale('de');
			await render([bulk(1), bulk(2)]);
			const [oneDe, twoDe] = items();
			expect(text(oneDe)).toMatch(/(^|\s)1 Fenster(\s|$)/);
			expect(text(twoDe)).toMatch(/(^|\s)2 Fenster(\s|$)/);
		} finally {
			setLocale(before);
		}
	});

	it('counts a plan run\'s write steps with a singular, in DE and EN', async () => {
		const plan = (writeSteps: number): unknown => ({
			kind: 'plan', run: 'plan', key: `k${String(writeSteps)}`, trigger: null, startedBy: null, at: NOW, person: IDA, status: 'done', writeSteps, entries: [],
		});
		const before = getLocale();
		try {
			setLocale('de');
			await render([plan(1), plan(2)]);
			expect(items().map((li) => text(li.querySelector('[data-targets]')))).toEqual(['1 Schreibschritt', '2 Schreibschritte']);
			unmount(component!);
			setLocale('en');
			await render([plan(1), plan(2)]);
			const [one, two] = items();
			expect(text(one?.querySelector('[data-targets]'))).toBe('1 write step');
			expect(text(two?.querySelector('[data-targets]'))).toBe('2 write steps');
		} finally {
			setLocale(before);
		}
	});

	it('a bulk run that did not halt as planned says nothing of a plan', async () => {
		await render([{
			kind: 'bulk', runId: 'r1', action: 'bulk:apply', host: null, at: NOW, person: IDA, status: 'done',
			planned: false, windows: 1, targets: { written: 1, failed: 0, atLeast: false },
		}]);
		expect(items()[0]?.querySelector('[data-note]')).toBeNull();
		expect(text(items()[0]?.querySelector('[data-targets]'))).toBe('1 geschrieben, 0 fehlgeschlagen');
	});

	it('a bulk run inside the instance names its store in words, a run outside its host (660b)', async () => {
		await render([
			{ kind: 'bulk', runId: 'r1', action: 'bulk:apply', host: null, store: 'files', at: NOW, person: IDA, status: 'done', planned: false, windows: 1, targets: { written: 2, failed: 0, atLeast: false } },
			{ kind: 'bulk', runId: 'r2', action: 'bulk:apply', host: null, store: 'data_store', at: NOW, person: IDA, status: 'done', planned: false, windows: 1, targets: { written: 2, failed: 0, atLeast: false } },
			{ kind: 'bulk', runId: 'r3', action: 'bulk:apply', host: 'shop.example.invalid', store: null, at: NOW, person: IDA, status: 'done', planned: false, windows: 1, targets: { written: 2, failed: 0, atLeast: false } },
		]);
		const [files, rows, outside] = items();
		expect(text(files)).toMatch(/bulk:apply\s*·\s*Dateien/);
		expect(text(rows)).toMatch(/bulk:apply\s*·\s*Datenspeicher/);
		expect(text(outside)).toMatch(/bulk:apply\s*·\s*shop\.example\.invalid/);
		expect(text(outside)).not.toMatch(/Dateien|Datenspeicher/);
	});

	it('a read is named a read access, not a read that happened; another event by its own word', async () => {
		await render([
			{ kind: 'event', action: 'GET /api/threads/:id', target: '/api/threads/t-1', phase: 'read', at: NOW, person: IDA },
			{ kind: 'event', action: 'oauth:consent', target: null, phase: 'success', at: NOW, person: IDA },
		]);
		const [read, other] = items();
		expect(text(read)).toContain('Lesezugriff');
		expect(text(read)).not.toContain('Gelesen');
		expect(text(read)).toContain('/api/threads/t-1');
		expect(text(other)).toContain('Ereignis');
		expect(text(other)).not.toContain('Lesezugriff');
	});
});

describe('a refused attempt and a revoke', () => {
	it('a refused attempt is named an attempt, refused, with the route behind it; a refused reveal by what it tried', async () => {
		await render([
			{ kind: 'event', action: 'GET /api/secrets', target: '/api/secrets', phase: 'refused', at: NOW, person: IDA },
			{ kind: 'event', action: 'GET /api/vault/key', target: '/api/vault/key?reveal=true', phase: 'refused', at: NOW, person: IDA },
			{ kind: 'event', action: 'GET /api/auth/token', target: '/api/auth/token?reveal=true', phase: 'refused', at: NOW, person: IDA },
			{ kind: 'event', action: 'GET /api/vault/key', target: '/api/vault/key', phase: 'read', at: NOW, person: IDA },
		]);
		const [plain, vault, token, status] = items();
		// A refused read says what was tried, by the word of its route (U-306 N1).
		expect(text(plain)).toContain('Versuch: Namen der gespeicherten Schlüssel (verweigert)');
		expect(text(plain)).toContain('GET /api/secrets');
		expect(text(vault)).toContain('Versuch, den Tresorschlüssel anzuzeigen (verweigert)');
		expect(text(token)).toContain('Versuch, das Zugangstoken anzuzeigen (verweigert)');
		// The plain status read of the same route stays a read access: only the refused reveal says reveal.
		expect(text(status)).toContain('Lesezugriff');
		expect(text(status)).not.toContain('verweigert');
	});

	it('the refused words in EN', async () => {
		const before = getLocale();
		setLocale('en');
		try {
			await render([
				{ kind: 'event', action: 'GET /api/secrets', target: '/api/secrets', phase: 'refused', at: NOW, person: IDA },
				{ kind: 'event', action: 'GET /api/vault/key', target: '/api/vault/key?reveal=true', phase: 'refused', at: NOW, person: IDA },
				{ kind: 'event', action: 'mandate:revoke', target: null, phase: 'done', at: NOW, person: IDA },
			]);
			const [plain, vault, revoke] = items();
			expect(text(plain)).toContain('Attempt: Names of the stored keys (refused)');
			expect(text(vault)).toContain('Attempt to reveal the vault key (refused)');
			expect(text(revoke)).toContain('Access revoked');
		} finally {
			setLocale(before);
		}
	});

	it('a revoke is named, and its engine action does not show', async () => {
		await render([{ kind: 'event', action: 'mandate:revoke', target: null, phase: 'done', at: NOW, person: IDA }]);
		const [revoke] = items();
		expect(text(revoke)).toContain('Zugang widerrufen');
		expect(text(revoke)).not.toContain('mandate:revoke');
		expect(text(revoke)).not.toContain('Ereignis');
	});
});

describe('statuses and notes come from the engine and are named', () => {
	const WORDS: Record<string, string> = {
		running: 'Läuft', done: 'Abgeschlossen', halted: 'Angehalten', ended: 'Beendet',
		refused: 'Abgelehnt', failed: 'Fehlgeschlagen', interrupted: 'Unterbrochen',
	};
	it('each of the seven statuses has its word, and none is "not recorded"', async () => {
		await render(Object.keys(WORDS).map((status) => ({ kind: 'step', action: `a-${status}`, target: null, at: NOW, person: IDA, status })));
		const got = items().map((li) => text(li.querySelector('[data-status]')));
		expect(got).toEqual(Object.values(WORDS));
	});

	it('the remember step says what was saved next to "saved for review", with its raw identifier beside it', async () => {
		await render([{ kind: 'step', action: 'instance:remember#create:create', target: 'knowledge', at: NOW, person: IDA, status: 'review' }]);
		const li = items()[0];
		expect(text(li?.querySelector('[data-word]'))).toBe('Wissen gemerkt · Wissen');
		expect(text(li?.querySelector('[data-status]'))).toBe('Zur Prüfung gespeichert');
		expect(text(li?.querySelector('[data-route]'))).toContain('instance:remember#create:create');
	});

	it('an approved send says its recipients and who approved it, each once', async () => {
		const send = (n: number, by: string): unknown => ({ kind: 'step', action: 'mail_send:send', target: `approval ap-${String(n)}: mail_send, ${String(n)} recipient${n === 1 ? '' : 's'}, approved by ${by}`, at: NOW, person: IDA, status: 'done' });
		await render([send(1, 'owner'), send(3, 'mandate'), send(2, 'unknown')]);
		expect(items().map((li) => text(li.querySelector('[data-word]')))).toEqual([
			'Freigegebene Mail gesendet · 1 Empfänger · freigegeben von dir',
			'Freigegebene Mail gesendet · 3 Empfänger · freigegeben von einer Person mit Zugang',
			'Freigegebene Mail gesendet · 2 Empfänger · freigebende Person nicht erfasst',
		]);
	});

	it('a step without a word of its own says its group, never the raw identifier alone', async () => {
		await render([{ kind: 'step', action: 'POST /api/tasks/:id/confirm', target: '/api/tasks/t-1/confirm', at: NOW, person: IDA, status: 'done' }]);
		expect(text(items()[0]?.querySelector('[data-word]'))).toBe('Aktion in der Oberfläche');
	});

	it('a step no source speaks for is "not recorded", not a guess', async () => {
		await render([{ kind: 'step', action: 'x', target: null, at: NOW, person: IDA, status: null, note: 'no-result' }]);
		expect(text(items()[0]?.querySelector('[data-status]'))).toBe('Ohne Angabe');
		expect(text(items()[0]?.querySelector('[data-note]'))).toBe('Ein Ergebnis ist nicht festgehalten.');
	});

	it('an approval not given says who did not give it — next to "not approved", not after "not sent" — or names nobody', async () => {
		const step = { kind: 'step', action: 'mail_send', target: null, at: NOW, person: IDA, status: 'ended', note: 'approval-rejected' };
		await render([
			{ ...step, decidedBy: 'owner' },
			{ ...step, decidedBy: 'mandate:ben@example.invalid' },
			{ ...step, decidedBy: null },
		]);
		const notes = items().map((li) => text(li.querySelector('[data-note]')));
		expect(notes).toEqual([
			'Nicht freigegeben (von dir), nicht gesendet',
			'Nicht freigegeben (von ben@example.invalid), nicht gesendet',
			'Nicht freigegeben, nicht gesendet',
		]);
	});

	it('each note has its own words', async () => {
		const notes = ['awaits-answer', 'awaits-approval', 'question-open', 'approval-expired', 'send-unknown'];
		await render(notes.map((note) => ({ kind: 'step', action: note, target: null, at: NOW, person: IDA, status: 'running', note })));
		expect(items().map((li) => text(li.querySelector('[data-note]')))).toEqual([
			'Wartet auf eine Antwort', 'Wartet auf eine Freigabe',
			'In dieser Sitzung ist noch eine Frage offen. Ob sie zu diesem Schritt gehört, ist nicht festgehalten.',
			'Freigabe abgelaufen, nicht gesendet', 'Freigegeben. Ob die Mail gesendet wurde, ist nicht bekannt.',
		]);
	});
});

describe('the states around the list', () => {
	it('a helper\'s session is told the log is the owner\'s', async () => {
		pages.set(null, { status: 403, body: { error: 'Forbidden' } });
		const { default: AccessTrailView } = await import('./AccessTrailView.svelte');
		component = mount(AccessTrailView, { target });
		await settle();
		expect(text(target.querySelector('[data-state="owner-only"]'))).toBe('Das Instanz-Protokoll kann nur der Inhaber dieser Instanz lesen. Wenn du etwas daraus brauchst, wende dich an den Inhaber.');
		expect(target.querySelector('[data-state="error"]')).toBeNull();
	});

	it('a failed load says so and offers to try again', async () => {
		pages.set(null, { status: 500, body: {} });
		const { default: AccessTrailView } = await import('./AccessTrailView.svelte');
		component = mount(AccessTrailView, { target });
		await settle();
		const error = target.querySelector('[data-state="error"]');
		expect(text(error)).toContain('Die Einträge konnten nicht geladen werden.');
		pages.set(null, { status: 200, body: { entries: withIds([{ kind: 'event', action: 'a', target: null, phase: 'read', at: NOW, person: IDA }]), before: null } });
		error?.querySelector('button')?.click();
		await settle();
		expect(items()).toHaveLength(1);
	});

	it('no entries: the empty line', async () => {
		await render([]);
		expect(text(target.querySelector('[data-state="empty"]'))).toBe('Noch keine Einträge. Hier erscheinen Läufe, Schritte und Ereignisse von Personen, denen du Zugang gegeben hast.');
	});
});

describe('filters and older pages', () => {
	it('the person filter keeps one person\'s entries', async () => {
		await render([
			{ kind: 'event', action: 'a', target: 'ida-row', phase: 'read', at: NOW, person: IDA },
			{ kind: 'event', action: 'b', target: 'ben-row', phase: 'read', at: NOW, person: BEN },
		]);
		const select = target.querySelector<HTMLSelectElement>('[data-filter="person"]')!;
		expect([...select.options].map((o) => o.textContent)).toEqual(['Alle Personen', 'IDA', 'ben@example.invalid']);
		select.value = 'M-2';
		select.dispatchEvent(new Event('change'));
		await settle();
		expect(items().map((li) => text(li))).toEqual([expect.stringContaining('ben-row')]);
	});

	it('the period filter leaves out what is older', async () => {
		const old = new Date(Date.now() - 3 * 86_400_000).toISOString();
		await render([
			{ kind: 'event', action: 'a', target: 'new-row', phase: 'read', at: NOW, person: IDA },
			{ kind: 'event', action: 'b', target: 'old-row', phase: 'read', at: old, person: IDA },
		]);
		const select = target.querySelector<HTMLSelectElement>('[data-filter="period"]')!;
		select.value = '1d';
		select.dispatchEvent(new Event('change'));
		await settle();
		expect(items().map((li) => text(li))).toEqual([expect.stringContaining('new-row')]);
		select.value = '7d';
		select.dispatchEvent(new Event('change'));
		await settle();
		expect(items()).toHaveLength(2);
	});

	it('"load older" asks below the oldest row and appends; without `before` there is no button', async () => {
		pages.set('41', { status: 200, body: { entries: withIds([{ kind: 'event', action: 'b', target: 'older-row', phase: 'read', at: NOW, person: IDA }]), before: null } });
		await render([{ kind: 'event', action: 'a', target: 'newer-row', phase: 'read', at: NOW, person: IDA }], 41);
		const more = [...target.querySelectorAll('button')].find((b) => text(b) === 'Ältere laden');
		expect(more).toBeDefined();
		expect(text(target.querySelector('[data-state="filter-partial"]'))).toBe('Ältere Einträge sind noch nicht geladen, die Auswahl zeigt nur die geladenen. Mit „Ältere laden“ holst du sie dazu.');
		more?.click();
		await settle();
		expect(target.querySelector('[data-state="filter-partial"]'), 'every page is loaded: the selection covers them all').toBeNull();
		expect(urls.at(-1)).toMatch(/\/access-trail\?before=41$/);
		expect(items().map((li) => text(li))).toEqual([expect.stringContaining('newer-row'), expect.stringContaining('older-row')]);
		expect([...target.querySelectorAll('button')].find((b) => text(b) === 'Ältere laden')).toBeUndefined();
	});

	it('an entry that comes again on the older page, because it crosses the edge, is kept once', async () => {
		const run = { kind: 'plan', id: 'plan:k1', key: 'k1', trigger: 'tr-1', startedBy: 'hand', at: NOW, person: IDA, status: 'done', writeSteps: 0, entries: [] };
		pages.set('41', { status: 200, body: { entries: [run, { kind: 'event', id: 'event:3', action: 'b', target: 'older-row', phase: 'read', at: NOW, person: IDA }], before: null } });
		await render([run], 41);
		[...target.querySelectorAll('button')].find((b) => text(b) === 'Ältere laden')?.click();
		await settle();
		expect(items().map((li) => li.dataset['entryKind'])).toEqual(['plan', 'event']);
	});

	it('after a page that was not complete, the copy that comes again replaces the one held; after a complete one, not', async () => {
		const run = (writeSteps: number | null) => ({ kind: 'plan', id: 'plan:k1', key: 'k1', trigger: 'tr-1', startedBy: 'hand', at: NOW, person: IDA, status: 'done', writeSteps, entries: [] });
		const steps = (): string => text(target.querySelector('li[data-entry-kind="plan"] [data-targets]'));
		pages.set('41', { status: 200, body: { entries: [run(4)], before: null } });
		pages.set(null, { status: 200, body: { entries: [run(null)], before: 41, complete: false } });
		const { default: AccessTrailView } = await import('./AccessTrailView.svelte');
		component = mount(AccessTrailView, { target });
		await settle();
		expect(steps()).toBe('–');
		[...target.querySelectorAll('button')].find((b) => text(b) === 'Ältere laden')?.click();
		await settle();
		expect(items()).toHaveLength(1);
		expect(steps()).toBe('4 Schreibschritte');
		// The control: held from a complete page, the first copy stays.
		unmount(component);
		pages.set(null, { status: 200, body: { entries: [run(2)], before: 41 } });
		component = mount(AccessTrailView, { target });
		await settle();
		[...target.querySelectorAll('button')].find((b) => text(b) === 'Ältere laden')?.click();
		await settle();
		expect(steps()).toBe('2 Schreibschritte');
	});

	it('a failed older page keeps what is on screen and says the older entries are missing', async () => {
		pages.set('41', { status: 500, body: {} });
		await render([{ kind: 'event', action: 'a', target: 'newer-row', phase: 'read', at: NOW, person: IDA }], 41);
		[...target.querySelectorAll('button')].find((b) => text(b) === 'Ältere laden')?.click();
		await settle();
		expect(items().map((li) => text(li))).toEqual([expect.stringContaining('newer-row')]);
		expect(text(target.querySelector('[data-state="older-error"]'))).toBe('Ältere Einträge konnten nicht geladen werden.');
		expect(target.querySelector('[data-state="error"]')).toBeNull();
	});

	it('a page that could not hold every entry whole says so, and a complete one says nothing', async () => {
		pages.set('41', { status: 200, body: { entries: [], before: null, complete: false } });
		await render([{ kind: 'event', action: 'a', target: 'r', phase: 'read', at: NOW, person: IDA }], 41);
		expect(target.querySelector('[data-state="incomplete"]')).toBeNull();
		[...target.querySelectorAll('button')].find((b) => text(b) === 'Ältere laden')?.click();
		await settle();
		expect(text(target.querySelector('[data-state="incomplete"]'))).toBe('Einige Einträge sind hier nicht ganz zu sehen.');
	});
});

describe('a mandate\'s write to a Google file the owner had not named', () => {
	const step = (over: Record<string, unknown>): unknown => ({
		kind: 'step', action: 'google_docs:replace', target: 'google_docs replace document=doc-id-00000001', at: NOW, person: IDA, status: 'ended', ...over,
	});

	it('marks the step and keeps its target and status', async () => {
		await render([step({ unnamed: true })]);
		const [li] = items();
		expect(text(li?.querySelector('[data-unnamed]'))).toBe('Ziel nicht von dir genannt');
		expect(text(li?.querySelector('[data-route]'))).toContain('doc-id-00000001');
		expect(text(li?.querySelector('[data-status]'))).toBe('Beendet');
	});

	it('shows no mark for a step whose target the owner named', async () => {
		await render([step({})]);
		const [li] = items();
		expect(li?.querySelector('[data-unnamed]')).toBeNull();
	});

	it('says it in English', async () => {
		const before = getLocale();
		setLocale('en');
		try {
			await render([step({ unnamed: true })]);
			const [li] = items();
			expect(text(li?.querySelector('[data-unnamed]'))).toBe('Target not named by you');
		} finally {
			setLocale(before);
		}
	});
});

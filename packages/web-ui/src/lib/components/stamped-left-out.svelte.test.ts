import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, tf, setLocale, getLocale } from '../i18n.svelte.js';
import { backupCoverageNotice, stampedLeftOutLine, stampedLeftOutOf } from '../backup-coverage.js';
import { restoreSkippedLines } from '../backup-config.js';
import { reset, setTarget, startMigration, getStep } from '../stores/migration.svelte.js';
import { _resetManagedStatus } from '../stores/integrations/managed.svelte.js';
import { resetSettingsViewer } from '../stores/settings-viewer.svelte.js';
import { getToasts, dismissToast } from '../stores/toast.svelte.js';

// Stamped data, what a chat wrote after reading through a store connection, is left out of new
// backups and migrations; the backup list, the restore result and the migration's done step say
// so in one line, and only when the engine counted some.

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

const DE_TAIL = 'die ein Chat aus Shop-Daten angelegt hat. lynox lässt sie aus Backups weg, weil sie zur Shop-Verbindung gehören. Brauchst du sie wieder, bitte lynox im Chat, sie über die Verbindung neu anzulegen.';
const DE_MIGRATION_TAIL = 'die ein Chat aus Shop-Daten angelegt hat. lynox lässt sie beim Umzug weg, weil sie zur Shop-Verbindung gehören. Brauchst du sie wieder, bitte lynox im Chat, sie über die Verbindung neu anzulegen.';
const EN_TAIL = 'that a chat created from store data. lynox leaves them out of backups because they belong to the store connection. If you need them again, ask lynox in the chat to create them again through the connection.';
const EN_MIGRATION_TAIL = 'that a chat created from store data. lynox leaves them out of migrations because they belong to the store connection. If you need them again, ask lynox in the chat to create them again through the connection.';

let locale: ReturnType<typeof getLocale>;
beforeEach(() => { locale = getLocale(); });
afterEach(() => { setLocale(locale); });

describe('stampedLeftOutLine: the fixed text and its count forms', () => {
	it.each([
		[{ tables: 2, cards: 1 }, 'Nicht in diesem Backup: 2 Tabellen und 1 Suchbegriff-Liste, ' + DE_TAIL],
		[{ tables: 1, cards: 3 }, 'Nicht in diesem Backup: 1 Tabelle und 3 Suchbegriff-Listen, ' + DE_TAIL],
		[{ tables: 2, cards: 0 }, 'Nicht in diesem Backup: 2 Tabellen, ' + DE_TAIL],
		[{ tables: 0, cards: 1 }, 'Nicht in diesem Backup: 1 Suchbegriff-Liste, ' + DE_TAIL],
	])('DE backup %j', (counts, expected) => {
		setLocale('de');
		expect(stampedLeftOutLine(counts, 'backup', tf)).toBe(expected);
	});

	it.each([
		[{ tables: 2, cards: 1 }, 'Not in this backup: 2 tables and 1 search term list ' + EN_TAIL],
		[{ tables: 1, cards: 4 }, 'Not in this backup: 1 table and 4 search term lists ' + EN_TAIL],
		[{ tables: 1, cards: 0 }, 'Not in this backup: 1 table ' + EN_TAIL],
		[{ tables: 0, cards: 2 }, 'Not in this backup: 2 search term lists ' + EN_TAIL],
	])('EN backup %j', (counts, expected) => {
		setLocale('en');
		expect(stampedLeftOutLine(counts, 'backup', tf)).toBe(expected);
	});

	it('the migration line has its own words, at the start and in the reason', () => {
		setLocale('de');
		expect(stampedLeftOutLine({ tables: 1, cards: 1 }, 'migration', tf)).toBe('Bei diesem Umzug nicht mitgenommen: 1 Tabelle und 1 Suchbegriff-Liste, ' + DE_MIGRATION_TAIL);
		setLocale('en');
		expect(stampedLeftOutLine({ tables: 0, cards: 1 }, 'migration', tf)).toBe('Not moved with this migration: 1 search term list ' + EN_MIGRATION_TAIL);
	});

	it('reads only counts of the right shape, and none when both are 0', () => {
		expect(stampedLeftOutOf({ tables: 1, cards: 0 })).toEqual({ tables: 1, cards: 0 });
		expect(stampedLeftOutOf({ tables: 0, cards: 0 })).toBeNull();
		expect(stampedLeftOutOf({ tables: -1, cards: 2 })).toBeNull();
		expect(stampedLeftOutOf({ tables: '1', cards: 0 })).toBeNull();
		expect(stampedLeftOutOf(undefined)).toBeNull();
	});
});

describe('backupCoverageNotice and the restore result with stamped counts', () => {
	const STAMPED = { stamped_left_out: { tables: 2, cards: 1 } };

	it('a verified backup with counts gets the stamped line alone, without a badge', () => {
		expect(backupCoverageNotice({ provenance: 'verified', coverage: STAMPED }, 'self')).toEqual({ badge: null, lines: [], tone: 'muted', stamped: { tables: 2, cards: 1 } });
	});

	it('next to a workspace left out, both are said', () => {
		expect(backupCoverageNotice({ provenance: 'verified', coverage: { workspace: 'omitted-sidecar', ...STAMPED } }, 'self')).toEqual({
			badge: 'backups.coverage_omitted_badge', lines: ['backups.coverage_omitted_self'], tone: 'muted', stamped: { tables: 2, cards: 1 },
		});
	});

	it('nothing is said without counts, and an unverified backup does not carry them', () => {
		expect(backupCoverageNotice({ provenance: 'verified' }, 'self')).toBeNull();
		expect(backupCoverageNotice({ provenance: 'verified', coverage: { stamped_left_out: { tables: 0, cards: 0 } } }, 'self')).toBeNull();
		expect(backupCoverageNotice({ provenance: 'none', coverage: STAMPED }, 'self')?.stamped).toBeUndefined();
	});

	it('the warning about skipped entries does not carry the stamped line', () => {
		setLocale('en');
		expect(restoreSkippedLines([], null, false, t, tf)).toEqual([]);
		expect(restoreSkippedLines(['x/y'], '/b', false, t, tf).some((l) => l.includes('store data'))).toBe(false);
	});

	it('the restore confirmation names what the restore takes away, with the same count forms', () => {
		setLocale('de');
		expect(stampedLeftOutLine({ tables: 2, cards: 1 }, 'restore', tf)).toBe('Das Wiederherstellen ersetzt den jetzigen Stand. Dabei nicht erhalten: 2 Tabellen und 1 Suchbegriff-Liste, die ein Chat aus Shop-Daten angelegt hat. Auch das Sicherheits-Backup vor dem Wiederherstellen nimmt sie nicht mit. Brauchst du sie danach, bitte lynox im Chat, sie über die Shop-Verbindung neu anzulegen.');
		expect(stampedLeftOutLine({ tables: 0, cards: 3 }, 'restore', tf)).toBe('Das Wiederherstellen ersetzt den jetzigen Stand. Dabei nicht erhalten: 3 Suchbegriff-Listen, die ein Chat aus Shop-Daten angelegt hat. Auch das Sicherheits-Backup vor dem Wiederherstellen nimmt sie nicht mit. Brauchst du sie danach, bitte lynox im Chat, sie über die Shop-Verbindung neu anzulegen.');
		setLocale('en');
		expect(stampedLeftOutLine({ tables: 1, cards: 0 }, 'restore', tf)).toBe('The restore replaces the current state. Not kept: 1 table that a chat created from store data. The safety backup taken before the restore leaves them out as well. If you need them afterwards, ask lynox in the chat to create them again through the store connection.');
		expect(stampedLeftOutLine({ tables: 2, cards: 2 }, 'restore', tf)).toBe('The restore replaces the current state. Not kept: 2 tables and 2 search term lists that a chat created from store data. The safety backup taken before the restore leaves them out as well. If you need them afterwards, ask lynox in the chat to create them again through the store connection.');
	});
});

describe('the views', () => {
	let target: HTMLElement;
	let component: Record<string, unknown> | undefined;
	let answer: (url: string) => unknown;
	/** An answer that is a server error, or a request that does not arrive. */
	const SERVER_ERROR = Symbol('500');
	const NETWORK_ERROR = Symbol('network');

	beforeEach(() => {
		setLocale('en');
		reset();
		target = document.createElement('div');
		document.body.appendChild(target);
		_resetManagedStatus();
		vi.stubGlobal('fetch', vi.fn(async (url: string) => {
			const u = String(url);
			if (u.endsWith('/migration/export')) {
				return new Response(`event: done\ndata: ${JSON.stringify(answer(u))}\n\n`, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
			}
			const a = await answer(u);
			if (a === NETWORK_ERROR) throw new TypeError('Failed to fetch');
			if (a === SERVER_ERROR) return new Response('{}', { status: 500, headers: { 'Content-Type': 'application/json' } });
			return new Response(JSON.stringify(a), { status: 200, headers: { 'Content-Type': 'application/json' } });
		}));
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

	const backup = (id: string, over: Record<string, unknown>): Record<string, unknown> => ({
		backup_id: id, version: '2.17.0', created_at: '2026-10-28T08:00:00.000Z', encrypted: false, provenance: 'verified',
		files: [{ path: 'config.json', size_bytes: 10 }], file_count: 1, total_bytes: 10, checksum: 'c', ...over,
	});
	const stampedLines = (): string[] => [...target.querySelectorAll('[data-testid="backup-stamped-left-out"]')].map((e) => e.textContent?.trim() ?? '');

	it('the backup list shows the line on the backup with counts only, and no badge for it', async () => {
		const listed = [backup('b-1', { coverage: { stamped_left_out: { tables: 0, cards: 2 } } }), backup('b-2', {})];
		answer = (u) => (u.endsWith('/config') ? { backup_retention_days: 30, billing_tier_set: false } : { backups: listed });
		const { default: BackupsView } = await import('./BackupsView.svelte');
		component = mount(BackupsView, { target });
		await settle();
		expect(stampedLines()).toEqual(['Not in this backup: 2 search term lists ' + EN_TAIL]);
		expect(target.querySelectorAll('[data-testid="backup-coverage-badge"]').length).toBe(0);
		expect(target.querySelectorAll('[data-testid="backup-coverage-line"]').length).toBe(0);
	});

	/** The backup view with one backup of an owner's session; `restore` and `preview` answer those requests. */
	async function backupsView(restore: Record<string, unknown>, preview: unknown): Promise<void> {
		resetSettingsViewer();
		for (const toast of getToasts()) dismissToast(toast.id);
		answer = (u) => {
			const path = u.split('?')[0]!;
			if (path.endsWith('/restore-preview')) return preview;
			if (path.endsWith('/restore')) return restore;
			if (path.endsWith('/config')) return { backup_retention_days: 14, backup_encrypt: false, managed: 'self-host', viewer: 'owner' };
			return { backups: [backup('b-1', {})] };
		};
		const { default: BackupsView } = await import('./BackupsView.svelte');
		component = mount(BackupsView, { target });
		await settle();
	}
	const button = (text: string): HTMLButtonElement => {
		const found = [...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
		if (found === undefined) throw new Error(`no button "${text}"`);
		return found;
	};
	const text = (id: string): string | undefined => target.querySelector(`[data-testid="${id}"]`)?.textContent?.trim();

	it('locks the confirm button until the preview answered: a click while it waits restores nothing', async () => {
		let release: (value: unknown) => void = () => undefined;
		const pending = new Promise((resolve) => { release = resolve; });
		await backupsView({ success: true, skipped: [] }, pending);
		button(t('backups.restore')).click();
		await settle();
		const confirm = (): HTMLButtonElement => target.querySelector('[data-testid="restore-confirm"]') as HTMLButtonElement;
		expect(confirm().disabled).toBe(true);
		expect(confirm().getAttribute('aria-busy')).toBe('true');
		confirm().click();
		await settle();
		const restores = (): number => (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.filter((c) => String(c[0]).endsWith('/restore')).length;
		expect(restores()).toBe(0);
		expect(target.querySelector('[data-testid="restore-stamped-lost"]')).toBeNull();
		release({ live_stamped: { tables: 0, cards: 0 } });
		await settle();
		expect(confirm().disabled).toBe(false);
		expect(confirm().getAttribute('aria-busy')).toBe('false');
		confirm().click();
		await settle();
		expect(restores()).toBe(1);
	});

	it('keeps a reopened confirmation locked when the answer for an earlier opening arrives', async () => {
		let releaseFirst: (value: unknown) => void = () => undefined;
		const first = new Promise((resolve) => { releaseFirst = resolve; });
		await backupsView({ success: true, skipped: [] }, first);
		button(t('backups.restore')).click();
		await settle();
		button(t('backups.cancel')).click();
		await settle();
		// The second opening of the same backup asks again and gets no answer yet.
		const earlier = answer;
		answer = (u) => (u.split('?')[0]!.endsWith('/restore-preview') ? new Promise(() => undefined) : earlier(u));
		button(t('backups.restore')).click();
		await settle();
		releaseFirst({ live_stamped: { tables: 0, cards: 0 } });
		await settle();
		const confirm = target.querySelector('[data-testid="restore-confirm"]') as HTMLButtonElement;
		expect(confirm.disabled).toBe(true);
		expect(confirm.getAttribute('aria-busy')).toBe('true');
	});

	it('the confirmation names the live stamped data a restore takes away, before its button, and nothing at 0', async () => {
		await backupsView({ success: true, skipped: [] }, { live_stamped: { tables: 1, cards: 2 } });
		button(t('backups.restore')).click();
		await settle();
		const line = target.querySelector('[data-testid="restore-stamped-lost"]');
		expect(line?.textContent?.trim()).toBe('The restore replaces the current state. Not kept: 1 table and 2 search term lists that a chat created from store data. The safety backup taken before the restore leaves them out as well. If you need them afterwards, ask lynox in the chat to create them again through the store connection.');
		// Seen, not hidden: a paragraph before the confirming button, not a title.
		const confirm = [...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === t('backups.restore'))!;
		expect(line!.compareDocumentPosition(confirm) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		unmount(component!);
		component = undefined;
		target.replaceChildren();

		await backupsView({ success: true, skipped: [] }, { live_stamped: { tables: 0, cards: 0 } });
		button(t('backups.restore')).click();
		await settle();
		expect(target.querySelector('[data-testid="restore-stamped-lost"]')).toBeNull();
		expect(target.textContent).toContain(t('backups.restore_confirm'));
	});

	const UNKNOWN_EN = 'lynox cannot check right now whether this instance has tables or search term lists that a chat created from store data. If it does, the restore does not keep them, and the safety backup taken before the restore leaves them out as well. If you need them afterwards, ask lynox in the chat to create them again through the store connection.';

	it('the confirmation says it could not check when the engine cannot tell, never nothing', async () => {
		await backupsView({ success: true, skipped: [] }, { live_stamped: null });
		button(t('backups.restore')).click();
		await settle();
		expect(text('restore-stamped-lost')).toBe(UNKNOWN_EN);
		// Above the question and its buttons, in document order before the confirm button.
		const line = target.querySelector('[data-testid="restore-stamped-lost"]')!;
		expect(line.compareDocumentPosition(target.querySelector('[data-testid="restore-confirm"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		setLocale('de');
		expect(t('backups.restore_stamped_unknown')).toBe('lynox kann gerade nicht prüfen, ob diese Instanz Tabellen oder Suchbegriff-Listen hat, die ein Chat aus Shop-Daten angelegt hat. Falls ja, bleiben sie beim Wiederherstellen nicht erhalten, und auch das Sicherheits-Backup vor dem Wiederherstellen nimmt sie nicht mit. Brauchst du sie danach, bitte lynox im Chat, sie über die Shop-Verbindung neu anzulegen.');
		setLocale('en');
	});

	it.each([['answers with an error', SERVER_ERROR], ['does not arrive', NETWORK_ERROR]] as const)('the confirmation says it could not check when the preview %s', async (_, failure) => {
		await backupsView({ success: true, skipped: [] }, failure);
		button(t('backups.restore')).click();
		await settle();
		expect(text('restore-stamped-lost')).toBe(UNKNOWN_EN);
	});

	it('after a restore that skipped nothing, the stamped line stands muted apart from any warning', async () => {
		await backupsView({ success: true, skipped: [], stamped_left_out: { tables: 2, cards: 0 } }, { live_stamped: { tables: 0, cards: 0 } });
		button(t('backups.restore')).click();
		await settle();
		button(t('backups.restore')).click();
		await settle();
		expect(text('restore-stamped-left-out')).toContain('Not in this backup: 2 tables ' + EN_TAIL);
		expect(target.querySelector('[data-testid="restore-stamped-left-out"]')?.className).toContain('text-text-muted');
		expect(target.querySelector('[data-testid="restore-skipped"]')).toBeNull();
	});

	it('after a restore that skipped entries, the warning stays as it was and the stamped line stands beside it', async () => {
		await backupsView({ success: true, skipped: ['memory/old.md'], backup_path: '/b', stamped_left_out: { tables: 0, cards: 1 } }, { live_stamped: null });
		button(t('backups.restore')).click();
		await settle();
		button(t('backups.restore')).click();
		await settle();
		expect(text('restore-skipped')).not.toContain('store data');
		expect(text('restore-stamped-left-out')).toContain('Not in this backup: 1 search term list ' + EN_TAIL);
	});

	const VERIFICATION = { secretsImported: 1, databasesRestored: ['engine.db'], artifactsImported: 0, memoryFilesImported: 0, configApplied: true };
	async function migrate(done: Record<string, unknown>): Promise<string | undefined> {
		answer = (u) => (u.endsWith('/migration/export') ? done : u.endsWith('/config') ? { billing_tier_set: false } : { secrets: 1, databases: ['engine.db'], artifacts: 0, hasConfig: true });
		const { default: MigrationWizard } = await import('./MigrationWizard.svelte');
		component = mount(MigrationWizard, { target });
		await settle();
		setTarget('https://target.example.com', 'a'.repeat(64));
		await startMigration();
		await settle();
		expect(getStep()).toBe('done');
		return target.querySelector('[data-testid="migration-stamped-left-out"]')?.textContent?.trim();
	}

	it('the migration done step shows the line when the export counted some', async () => {
		expect(await migrate({ success: true, verification: VERIFICATION, stamped_left_out: { tables: 1, cards: 0 } })).toBe('Not moved with this migration: 1 table ' + EN_MIGRATION_TAIL);
	});

	it('the migration done step shows no line without counts', async () => {
		expect(await migrate({ success: true, verification: VERIFICATION })).toBeUndefined();
	});
});

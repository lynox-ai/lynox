import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, tf, setLocale, getLocale } from '../i18n.svelte.js';
import { backupCoverageNotice, containedLeftOutLine, containedLeftOutOf } from '../backup-coverage.js';
import { reset, setTarget, startMigration, getStep, getDoneContainedLeftOut } from '../stores/migration.svelte.js';
import { _resetManagedStatus } from '../stores/integrations/managed.svelte.js';
import { resetSettingsViewer } from '../stores/settings-viewer.svelte.js';
import { getToasts, dismissToast } from '../stores/toast.svelte.js';

// The content of contained chats and bulk runs, those that read store data, is left out of new
// backups and migrations; the backup list, the restore result and the migration's done step say
// so in one line whenever the engine counted any.

const CLIENT_ENTRY = join(dirname(createRequire(import.meta.url).resolve('svelte/package.json')), 'src/index-client.js');
type SvelteClient = {
	mount: (c: unknown, o: { target: Element }) => Record<string, unknown>;
	unmount: (c: Record<string, unknown>) => void;
	flushSync: () => void;
	tick: () => Promise<void>;
};
const { mount, unmount, flushSync, tick } = (await import(/* @vite-ignore */ CLIENT_ENTRY)) as SvelteClient;

const DE_BACKUP_TAIL = 'die Shop-Daten gelesen haben. lynox lässt ihn aus Backups weg, weil er zur Shop-Verbindung gehört. Brauchst du ihn wieder, bitte lynox im Chat, die Daten erneut aus dem Shop zu lesen.';
const DE_MIGRATION_TAIL = 'die Shop-Daten gelesen haben. lynox lässt ihn beim Umzug weg, weil er zur Shop-Verbindung gehört. Brauchst du ihn wieder, bitte lynox im Chat, die Daten erneut aus dem Shop zu lesen.';
const DE_RESTORE_TAIL = 'die Shop-Daten gelesen haben. Dieses Backup enthält ihn nicht, weil er zur Shop-Verbindung gehört. Brauchst du ihn wieder, bitte lynox im Chat, die Daten erneut aus dem Shop zu lesen.';
// Exactly one chat or one bulk run: the German relative clause takes the singular.
const DE_BACKUP_TAIL_ONE = 'der Shop-Daten gelesen hat. lynox lässt ihn aus Backups weg, weil er zur Shop-Verbindung gehört. Brauchst du ihn wieder, bitte lynox im Chat, die Daten erneut aus dem Shop zu lesen.';
const DE_MIGRATION_TAIL_ONE = 'der Shop-Daten gelesen hat. lynox lässt ihn beim Umzug weg, weil er zur Shop-Verbindung gehört. Brauchst du ihn wieder, bitte lynox im Chat, die Daten erneut aus dem Shop zu lesen.';
const DE_RESTORE_TAIL_ONE = 'der Shop-Daten gelesen hat. Dieses Backup enthält ihn nicht, weil er zur Shop-Verbindung gehört. Brauchst du ihn wieder, bitte lynox im Chat, die Daten erneut aus dem Shop zu lesen.';
const EN_BACKUP_TAIL = 'that read store data. lynox leaves it out of backups because it belongs to the store connection. If you need it again, ask lynox in the chat to read the data from the store again.';
const EN_MIGRATION_TAIL = 'that read store data. lynox leaves it out of migrations because it belongs to the store connection. If you need it again, ask lynox in the chat to read the data from the store again.';
const EN_RESTORE_TAIL = 'that read store data. This backup does not contain it because it belongs to the store connection. If you need it again, ask lynox in the chat to read the data from the store again.';

const counts = (threads: number, bulk_runs: number, rows = 5, files = 0) => ({ threads, bulk_runs, rows, files });

let locale: ReturnType<typeof getLocale>;
beforeEach(() => { locale = getLocale(); });
afterEach(() => { setLocale(locale); });

describe('containedLeftOutLine: the fixed text and its count forms', () => {
	it.each([
		[counts(1, 0), 'Nicht in diesem Backup: der Inhalt von 1 Chat, ' + DE_BACKUP_TAIL_ONE],
		[counts(3, 0), 'Nicht in diesem Backup: der Inhalt von 3 Chats, ' + DE_BACKUP_TAIL],
		[counts(0, 1), 'Nicht in diesem Backup: der Inhalt von 1 Bulk-Lauf, ' + DE_BACKUP_TAIL_ONE],
		[counts(1, 1), 'Nicht in diesem Backup: der Inhalt von 1 Chat und 1 Bulk-Lauf, ' + DE_BACKUP_TAIL],
		[counts(0, 2), 'Nicht in diesem Backup: der Inhalt von 2 Bulk-Läufen, ' + DE_BACKUP_TAIL],
		[counts(2, 1), 'Nicht in diesem Backup: der Inhalt von 2 Chats und 1 Bulk-Lauf, ' + DE_BACKUP_TAIL],
		[counts(1, 4), 'Nicht in diesem Backup: der Inhalt von 1 Chat und 4 Bulk-Läufen, ' + DE_BACKUP_TAIL],
	])('DE backup %j', (left, expected) => {
		setLocale('de');
		expect(containedLeftOutLine(left, 'backup', tf)).toBe(expected);
	});

	it.each([
		[counts(1, 0), 'Not in this backup: the content of 1 chat ' + EN_BACKUP_TAIL],
		[counts(3, 0), 'Not in this backup: the content of 3 chats ' + EN_BACKUP_TAIL],
		[counts(0, 1), 'Not in this backup: the content of 1 bulk run ' + EN_BACKUP_TAIL],
		[counts(0, 2), 'Not in this backup: the content of 2 bulk runs ' + EN_BACKUP_TAIL],
		[counts(2, 1), 'Not in this backup: the content of 2 chats and 1 bulk run ' + EN_BACKUP_TAIL],
		[counts(1, 4), 'Not in this backup: the content of 1 chat and 4 bulk runs ' + EN_BACKUP_TAIL],
	])('EN backup %j', (left, expected) => {
		setLocale('en');
		expect(containedLeftOutLine(left, 'backup', tf)).toBe(expected);
	});

	it('the migration and the restore lines have their own words, at the start and in the reason', () => {
		setLocale('de');
		expect(containedLeftOutLine(counts(2, 0), 'migration', tf)).toBe('Bei diesem Umzug nicht mitgenommen: der Inhalt von 2 Chats, ' + DE_MIGRATION_TAIL);
		expect(containedLeftOutLine(counts(1, 1), 'restore', tf)).toBe('Nicht wiederhergestellt: der Inhalt von 1 Chat und 1 Bulk-Lauf, ' + DE_RESTORE_TAIL);
		// One chat and one bulk run are two: the move line keeps the plural, like the restore line.
		expect(containedLeftOutLine(counts(1, 1), 'migration', tf)).toBe('Bei diesem Umzug nicht mitgenommen: der Inhalt von 1 Chat und 1 Bulk-Lauf, ' + DE_MIGRATION_TAIL);
		expect(containedLeftOutLine(counts(1, 0), 'migration', tf)).toBe('Bei diesem Umzug nicht mitgenommen: der Inhalt von 1 Chat, ' + DE_MIGRATION_TAIL_ONE);
		expect(containedLeftOutLine(counts(0, 1), 'migration', tf)).toBe('Bei diesem Umzug nicht mitgenommen: der Inhalt von 1 Bulk-Lauf, ' + DE_MIGRATION_TAIL_ONE);
		expect(containedLeftOutLine(counts(1, 0), 'restore', tf)).toBe('Nicht wiederhergestellt: der Inhalt von 1 Chat, ' + DE_RESTORE_TAIL_ONE);
		expect(containedLeftOutLine(counts(0, 1), 'restore', tf)).toBe('Nicht wiederhergestellt: der Inhalt von 1 Bulk-Lauf, ' + DE_RESTORE_TAIL_ONE);
		setLocale('en');
		expect(containedLeftOutLine(counts(0, 3), 'migration', tf)).toBe('Not moved with this migration: the content of 3 bulk runs ' + EN_MIGRATION_TAIL);
		expect(containedLeftOutLine(counts(1, 0), 'restore', tf)).toBe('Not restored: the content of 1 chat ' + EN_RESTORE_TAIL);
	});

	it('with no chat and no bulk run but other entries left out, each line names them in general, without a number', () => {
		setLocale('de');
		expect(containedLeftOutLine(counts(0, 0, 3, 0), 'backup', tf)).toBe('Nicht in diesem Backup: weitere Einträge, die aus Shop-Daten stammen. lynox lässt sie aus Backups weg, weil sie zur Shop-Verbindung gehören. Brauchst du sie wieder, bitte lynox im Chat, die Daten erneut aus dem Shop zu lesen.');
		expect(containedLeftOutLine(counts(0, 0, 0, 1), 'migration', tf)).toBe('Bei diesem Umzug nicht mitgenommen: weitere Einträge, die aus Shop-Daten stammen. lynox lässt sie beim Umzug weg, weil sie zur Shop-Verbindung gehören. Brauchst du sie wieder, bitte lynox im Chat, die Daten erneut aus dem Shop zu lesen.');
		expect(containedLeftOutLine(counts(0, 0, 2, 2), 'restore', tf)).toBe('Nicht wiederhergestellt: weitere Einträge, die aus Shop-Daten stammen. Dieses Backup enthält sie nicht, weil sie zur Shop-Verbindung gehören. Brauchst du sie wieder, bitte lynox im Chat, die Daten erneut aus dem Shop zu lesen.');
		setLocale('en');
		expect(containedLeftOutLine(counts(0, 0, 3, 0), 'backup', tf)).toBe('Not in this backup: further entries that came from store data. lynox leaves them out of backups because they belong to the store connection. If you need them again, ask lynox in the chat to read the data from the store again.');
		expect(containedLeftOutLine(counts(0, 0, 0, 1), 'migration', tf)).toBe('Not moved with this migration: further entries that came from store data. lynox leaves them out of migrations because they belong to the store connection. If you need them again, ask lynox in the chat to read the data from the store again.');
		expect(containedLeftOutLine(counts(0, 0, 2, 2), 'restore', tf)).toBe('Not restored: further entries that came from store data. This backup does not contain them because they belong to the store connection. If you need them again, ask lynox in the chat to read the data from the store again.');
	});

	it('reads only counts of the right shape, and none when all are 0', () => {
		expect(containedLeftOutOf(counts(1, 0, 0, 0))).toEqual(counts(1, 0, 0, 0));
		expect(containedLeftOutOf(counts(0, 0, 0, 1))).toEqual(counts(0, 0, 0, 1));
		expect(containedLeftOutOf(counts(0, 0, 0, 0))).toBeNull();
		expect(containedLeftOutOf({ threads: -1, bulk_runs: 0, rows: 0, files: 0 })).toBeNull();
		expect(containedLeftOutOf({ threads: 1, bulk_runs: 0, rows: 0 })).toBeNull();
		expect(containedLeftOutOf({ threads: '1', bulk_runs: 0, rows: 0, files: 0 })).toBeNull();
		expect(containedLeftOutOf({ threads: 1.5, bulk_runs: 0, rows: 0, files: 0 })).toBeNull();
		expect(containedLeftOutOf(undefined)).toBeNull();
	});
});

describe('backupCoverageNotice with contained counts', () => {
	const CONTAINED = { contained_left_out: counts(2, 1) };

	it('a verified backup with counts gets the contained line alone, without a badge', () => {
		expect(backupCoverageNotice({ provenance: 'verified', coverage: CONTAINED }, 'self')).toEqual({ badge: null, lines: [], tone: 'muted', contained: counts(2, 1) });
	});

	it('next to stamped data and a workspace left out, all are said', () => {
		expect(backupCoverageNotice({ provenance: 'verified', coverage: { workspace: 'omitted-sidecar', stamped_left_out: { tables: 1, cards: 0 }, ...CONTAINED } }, 'self')).toEqual({
			badge: 'backups.coverage_omitted_badge', lines: ['backups.coverage_omitted_self'], tone: 'muted', stamped: { tables: 1, cards: 0 }, contained: counts(2, 1),
		});
	});

	it('nothing is said without counts, and an unverified backup does not carry them', () => {
		expect(backupCoverageNotice({ provenance: 'verified', coverage: { contained_left_out: counts(0, 0, 0, 0) } }, 'self')).toBeNull();
		expect(backupCoverageNotice({ provenance: 'none', coverage: CONTAINED }, 'self')?.contained).toBeUndefined();
		expect(backupCoverageNotice({ provenance: 'mismatch', coverage: CONTAINED }, 'self')?.contained).toBeUndefined();
	});
});

describe('the views', () => {
	let target: HTMLElement;
	let component: Record<string, unknown> | undefined;
	let answer: (url: string) => unknown;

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
			return new Response(JSON.stringify(await answer(u)), { status: 200, headers: { 'Content-Type': 'application/json' } });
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
	const text = (id: string): string | undefined => target.querySelector(`[data-testid="${id}"]`)?.textContent?.trim();
	const button = (label: string): HTMLButtonElement => {
		const found = [...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
		if (found === undefined) throw new Error(`no button "${label}"`);
		return found;
	};

	it('the backup list shows the line on the backup with counts only, and no badge for it', async () => {
		const listed = [backup('b-1', { coverage: { contained_left_out: counts(3, 0) } }), backup('b-2', {})];
		answer = (u) => (u.endsWith('/config') ? { backup_retention_days: 30, billing_tier_set: false } : { backups: listed });
		const { default: BackupsView } = await import('./BackupsView.svelte');
		component = mount(BackupsView, { target });
		await settle();
		const lines = [...target.querySelectorAll('[data-testid="backup-contained-left-out"]')].map((e) => e.textContent?.trim() ?? '');
		expect(lines).toEqual(['Not in this backup: the content of 3 chats ' + EN_BACKUP_TAIL]);
		expect(target.querySelectorAll('[data-testid="backup-coverage-badge"]').length).toBe(0);
		expect(target.querySelectorAll('[data-testid="backup-stamped-left-out"]').length).toBe(0);
	});

	async function restoreWith(restore: Record<string, unknown>): Promise<void> {
		resetSettingsViewer();
		for (const toast of getToasts()) dismissToast(toast.id);
		answer = (u) => {
			const path = u.split('?')[0]!;
			if (path.endsWith('/restore-preview')) return { live_stamped: { tables: 0, cards: 0 } };
			if (path.endsWith('/restore')) return restore;
			if (path.endsWith('/config')) return { backup_retention_days: 14, backup_encrypt: false, managed: 'self-host', viewer: 'owner' };
			return { backups: [backup('b-1', {})] };
		};
		const { default: BackupsView } = await import('./BackupsView.svelte');
		component = mount(BackupsView, { target });
		await settle();
		button(t('backups.restore')).click();
		await settle();
		button(t('backups.restore')).click();
		await settle();
	}

	it('after a restore, the result names the contained content the backup did not hold, muted', async () => {
		await restoreWith({ success: true, skipped: [], contained_left_out: counts(1, 2) });
		expect(text('restore-contained-lost')).toBe('Not restored: the content of 1 chat and 2 bulk runs ' + EN_RESTORE_TAIL);
		expect(target.querySelector('[data-testid="restore-stamped-left-out"]')?.className).toContain('text-text-muted');
	});

	it('after a restore that left out both, the stamped and the contained lines stand together, and one dismiss takes both', async () => {
		await restoreWith({ success: true, skipped: [], stamped_left_out: { tables: 1, cards: 0 }, contained_left_out: counts(0, 0, 1, 0) });
		expect(text('restore-stamped-left-out')).toContain('Not in this backup: 1 table');
		expect(text('restore-contained-lost')).toBe('Not restored: further entries that came from store data. This backup does not contain them because they belong to the store connection. If you need them again, ask lynox in the chat to read the data from the store again.');
		target.querySelector('[data-testid="restore-stamped-left-out"] button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
		await settle();
		expect(target.querySelector('[data-testid="restore-stamped-left-out"]')).toBeNull();
	});

	it('a later restore attempt that does not succeed drops the lines of the earlier one', async () => {
		await restoreWith({ success: true, skipped: [], stamped_left_out: { tables: 1, cards: 0 }, contained_left_out: counts(1, 0) });
		expect(text('restore-contained-lost')).toBe('Not restored: the content of 1 chat ' + EN_RESTORE_TAIL);
		const earlier = answer;
		answer = (u) => (u.split('?')[0]!.endsWith('/restore') ? { success: false, error: 'Restore failed' } : earlier(u));
		button(t('backups.restore')).click();
		await settle();
		button(t('backups.restore')).click();
		await settle();
		expect(target.querySelector('[data-testid="restore-contained-lost"]')).toBeNull();
		expect(target.querySelector('[data-testid="restore-stamped-left-out"]')).toBeNull();
	});

	it('after a restore without counts, no contained line', async () => {
		await restoreWith({ success: true, skipped: [] });
		expect(target.querySelector('[data-testid="restore-contained-lost"]')).toBeNull();
		expect(target.querySelector('[data-testid="restore-stamped-left-out"]')).toBeNull();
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
		return text('migration-contained-left-out');
	}

	it('the migration done step shows the line when the export counted some', async () => {
		expect(await migrate({ success: true, verification: VERIFICATION, contained_left_out: counts(2, 1) })).toBe('Not moved with this migration: the content of 2 chats and 1 bulk run ' + EN_MIGRATION_TAIL);
	});

	it('a new start and a reset each drop the counts of the migration before', async () => {
		await migrate({ success: true, verification: VERIFICATION, contained_left_out: counts(2, 0) });
		expect(getDoneContainedLeftOut()).toEqual(counts(2, 0));
		// A second start whose result does not read: the done step is never reached, the earlier counts must not stay.
		answer = (u) => (u.endsWith('/migration/export') ? { success: false } : { secrets: 1, databases: ['engine.db'], artifacts: 0, hasConfig: true });
		setTarget('https://target.example.com', 'a'.repeat(64));
		await startMigration();
		await settle();
		expect(getStep()).not.toBe('done');
		expect(getDoneContainedLeftOut()).toBeNull();
		unmount(component!);
		component = undefined;
		target.replaceChildren();
		reset();
		await migrate({ success: true, verification: VERIFICATION, contained_left_out: counts(0, 1) });
		reset();
		expect(getDoneContainedLeftOut()).toBeNull();
	});

	it('the migration done step shows no line without counts', async () => {
		expect(await migrate({ success: true, verification: VERIFICATION })).toBeUndefined();
	});
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { t, tf, setLocale, getLocale } from '../i18n.svelte.js';
import { backupCoverageNotice, stampedLeftOutLine, stampedLeftOutOf } from '../backup-coverage.js';
import { restoreSkippedLines } from '../backup-config.js';
import { reset, setTarget, startMigration, getStep } from '../stores/migration.svelte.js';
import { _resetManagedStatus } from '../stores/integrations/managed.svelte.js';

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

const DE_TAIL = 'die ein Chat aus Shop-Daten angelegt hat. lynox lässt sie weg, damit sie mit der Shop-Verbindung verschwinden. Brauchst du sie wieder, bitte lynox im Chat, sie über die Verbindung neu anzulegen.';
const EN_TAIL = 'that a chat created from store data. lynox leaves them out so they disappear with the store connection. If you need them again, ask lynox in the chat to create them again through the connection.';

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

	it('the migration line starts with its own words, the rest is the same', () => {
		setLocale('de');
		expect(stampedLeftOutLine({ tables: 1, cards: 1 }, 'migration', tf)).toBe('Bei diesem Umzug nicht mitgenommen: 1 Tabelle und 1 Suchbegriff-Liste, ' + DE_TAIL);
		setLocale('en');
		expect(stampedLeftOutLine({ tables: 0, cards: 1 }, 'migration', tf)).toBe('Not moved with this migration: 1 search term list ' + EN_TAIL);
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

	it('the restore lines end with the stamped line, also when nothing was skipped', () => {
		setLocale('en');
		const line = 'Not in this backup: 2 tables and 1 search term list ' + EN_TAIL;
		expect(restoreSkippedLines([], null, false, t, tf, { tables: 2, cards: 1 })).toEqual([line]);
		const withSkipped = restoreSkippedLines(['x/y'], '/b', false, t, tf, { tables: 2, cards: 1 });
		expect(withSkipped.at(-1)).toBe(line);
		expect(withSkipped.length).toBe(3);
		expect(restoreSkippedLines([], null, false, t, tf)).toEqual([]);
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
			return new Response(JSON.stringify(answer(u)), { status: 200, headers: { 'Content-Type': 'application/json' } });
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
		expect(await migrate({ success: true, verification: VERIFICATION, stamped_left_out: { tables: 1, cards: 0 } })).toBe('Not moved with this migration: 1 table ' + EN_TAIL);
	});

	it('the migration done step shows no line without counts', async () => {
		expect(await migrate({ success: true, verification: VERIFICATION })).toBeUndefined();
	});
});

import { describe, it, expect, afterEach } from 'vitest';
import { backupCoverageNotice, migrationWorkspaceNotice, skippedNextKey, OMITTED_SIDECAR } from './backup-coverage.js';
import { t, setLocale, getLocale } from './i18n.svelte.js';

const OMITTED = { workspace: OMITTED_SIDECAR };

describe('backupCoverageNotice: what the backup list says about the workspace (row 987, U-030)', () => {
	it('says nothing for a verified backup without a record: it covers everything', () => {
		expect(backupCoverageNotice({ provenance: 'verified' }, 'self')).toBeNull();
		expect(backupCoverageNotice({ provenance: 'verified', coverage: null }, 'managed')).toBeNull();
	});

	it('names the omission on a verified backup with the record, with the way out of the tier', () => {
		expect(backupCoverageNotice({ provenance: 'verified', coverage: OMITTED }, 'managed')).toEqual({
			badge: 'backups.coverage_omitted_badge', lines: ['backups.coverage_omitted_managed'], tone: 'muted',
		});
		expect(backupCoverageNotice({ provenance: 'verified', coverage: OMITTED }, 'self')).toEqual({
			badge: 'backups.coverage_omitted_badge', lines: ['backups.coverage_omitted_self'], tone: 'muted',
		});
	});

	it('an unsigned backup is unclear whatever its coverage says, and only a keyed engine advises a new backup', () => {
		const unclear = { badge: 'backups.coverage_unclear_badge', lines: ['backups.coverage_unclear', 'backups.coverage_unclear_new_backup'], tone: 'muted' };
		// `coverage` on an unsigned manifest is whatever its writer put there: absent or present, same notice.
		expect(backupCoverageNotice({ provenance: 'none' }, 'self')).toEqual(unclear);
		expect(backupCoverageNotice({ provenance: 'none', coverage: OMITTED }, 'managed')).toEqual(unclear);
		// Without a vault key a new backup would be unsigned too.
		expect(backupCoverageNotice({ provenance: 'no-key' }, 'self')).toEqual({ ...unclear, lines: ['backups.coverage_unclear'] });
	});

	it('a missing or unknown provenance is unclear, never complete', () => {
		expect(backupCoverageNotice({}, 'self')?.badge).toBe('backups.coverage_unclear_badge');
		expect(backupCoverageNotice({ provenance: 'Verified' }, 'self')?.badge).toBe('backups.coverage_unclear_badge');
	});

	it('a mismatch warns, whatever the coverage says', () => {
		const mismatch = { badge: 'backups.coverage_mismatch_badge', lines: ['backups.coverage_mismatch', 'backups.coverage_mismatch_advice'], tone: 'warning' };
		expect(backupCoverageNotice({ provenance: 'mismatch' }, 'self')).toEqual(mismatch);
		expect(backupCoverageNotice({ provenance: 'mismatch', coverage: OMITTED }, 'managed')).toEqual(mismatch);
	});
});

describe('migrationWorkspaceNotice: the done step of a migration that left the workspace out (U-046)', () => {
	it('is null when the workspace went along', () => {
		expect(migrationWorkspaceNotice({})).toBeNull();
		expect(migrationWorkspaceNotice({ workspace: 'something-else' })).toBeNull();
	});

	it('replaces the description and the toast, and names the target\'s support (U-304)', () => {
		expect(migrationWorkspaceNotice({ workspace: OMITTED_SIDECAR })).toEqual({
			description: 'migration.success_desc_without_workspace', line: 'migration.workspace_omitted_managed', toast: 'migration.success_without_workspace',
		});
	});

	it('names the same way out as the next step for files it could not carry, in the right number', () => {
		expect(skippedNextKey(1)).toBe('migration.skipped_next_managed_one');
		expect(skippedNextKey(2)).toBe('migration.skipped_next_managed_many');
		expect(skippedNextKey(53)).toBe('migration.skipped_next_managed_many');
	});
});

describe('the texts, as ux wrote them', () => {
	const before = getLocale();
	afterEach(() => setLocale(before));
	const both = (key: string): { de: string; en: string } => {
		setLocale('de'); const de = t(key);
		setLocale('en'); const en = t(key);
		return { de, en };
	};

	it('a restore refused by a lock holder the engine cannot check (U-549)', () => {
		expect(both('backups.restore_lock_unchecked')).toEqual({
			de: 'Eine Wiederherstellung oder ein Migrations-Import sperrt das Datenverzeichnis, darum wurde diese Wiederherstellung nicht gestartet. lynox kann nicht pr\u00fcfen, ob dieser Vorgang noch l\u00e4uft, zum Beispiel weil er in einem anderen Container oder auf einer anderen Maschine l\u00e4uft. L\u00e4uft auf diesem Datenverzeichnis keine Wiederherstellung und kein Import, entferne die Datei .restore-lock im Datenverzeichnis und starte die Wiederherstellung noch einmal.',
			en: 'A restore or a migration import locks the data directory, so this restore was not started. lynox cannot check whether it is still running, for example because it runs in another container or on another machine. If no restore or import is running on this data directory, remove the file .restore-lock in the data directory, then start the restore again.',
		});
	});

	it('a restore refused because a migration import runs', () => {
		const texts = both('backups.restore_import_running');
		expect(texts.de).toBe('Es l\u00e4uft gerade ein Migrations-Import, darum wurde diese Wiederherstellung nicht gestartet. Ist der Import fertig, startet die Instanz neu, ob er gelungen ist oder nicht. Danach kannst du die Wiederherstellung noch einmal starten.');
		expect(texts.en).toBe('A migration import is running, so this restore was not started. When the import is done, the instance restarts, whether the import succeeded or not. After the restart, you can start the restore again.');
	});

	it('U-030, the backup list', () => {
		expect(both('backups.coverage_omitted_badge')).toEqual({ de: 'ohne Arbeitsbereich', en: 'without workspace' });
		expect(both('backups.coverage_omitted_managed')).toEqual({
			de: 'Die Dateien des Arbeitsbereichs sind nicht in diesem Backup. lynox sichert sie getrennt; zum Wiederherstellen schreib an support@lynox.ai.',
			en: 'The workspace files are not in this backup. lynox backs them up separately; to restore them, write to support@lynox.ai.',
		});
		expect(both('backups.coverage_omitted_self')).toEqual({
			de: 'Die Dateien des Arbeitsbereichs sind nicht in diesem Backup. Sichere sie dort, wo du sie verwaltest.',
			en: 'The workspace files are not in this backup. Back them up where you manage them.',
		});
		expect(both('backups.coverage_unclear_badge')).toEqual({ de: 'Arbeitsbereich unklar', en: 'workspace unclear' });
		expect(both('backups.coverage_unclear')).toEqual({
			de: 'Ob die Dateien des Arbeitsbereichs in diesem Backup sind, lässt sich nicht belegen.',
			en: 'Whether the workspace files are in this backup cannot be confirmed.',
		});
		expect(both('backups.coverage_unclear_new_backup')).toEqual({ de: 'Willst du sicher sein, mach ein neues Backup.', en: 'To be sure, make a new backup.' });
		expect(both('backups.coverage_mismatch_badge')).toEqual({ de: 'passt nicht zum Schlüssel', en: 'does not match your key' });
		expect(both('backups.coverage_mismatch_advice')).toEqual({ de: 'Stell es nur wieder her, wenn du weisst, woher es stammt.', en: 'Only restore it if you know where it came from.' });
	});

	it('the list\'s mismatch sentence is the first sentence of the restore refusal, word for word', () => {
		// ux: "erster Satz von backups.restore_mismatch wörtlich". Kept equal here, so a change to one
		// of them cannot drift from the other.
		for (const locale of ['de', 'en'] as const) {
			setLocale(locale);
			const sentence = t('backups.coverage_mismatch');
			expect(sentence.endsWith('.')).toBe(true);
			expect(t('backups.restore_mismatch').startsWith(`${sentence} `)).toBe(true);
		}
	});

	it('U-046, the migration done step', () => {
		expect(both('migration.success_without_workspace')).toEqual({ de: 'Migration abgeschlossen, ohne die Dateien des Arbeitsbereichs.', en: 'Migration complete, without the workspace files.' });
		expect(both('migration.success_desc_without_workspace')).toEqual({
			de: 'Deine Daten sind jetzt auf deiner Managed-Instanz verfügbar, ausser den Dateien des Arbeitsbereichs.',
			en: 'Your data is now available on your managed instance, except for the workspace files.',
		});
		expect(both('migration.workspace_omitted_managed')).toEqual({
			de: 'Diese Dateien hat die Migration nicht übertragen. Für eine Kopie auf die neue Instanz schreib an support@lynox.ai.',
			en: 'The migration did not transfer these files. To have them copied to the new instance, write to support@lynox.ai.',
		});
	});
});

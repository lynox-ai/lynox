/**
 * What the backup list and the migration's done step say about the workspace files (PRD
 * shell-sidecar-activation D7, walkers 1 and 2; ux U-030, U-046).
 *
 * In shell sidecar mode the engine leaves the workspace out of a backup and records that in the
 * manifest's `coverage`; a migration export leaves it out and says so in its `done` event. Without
 * a notice the owner sees only a smaller file count, or a migration that "completed successfully".
 *
 * The list may only trust `coverage` on a manifest whose origin the engine verified: `coverage` is
 * covered by the manifest MAC, so on an unsigned or foreign manifest its absence proves nothing,
 * and stripping it would turn a backup without the workspace into one that looks complete. Those
 * backups say the coverage cannot be confirmed instead of saying nothing.
 */
import type { WayOut } from './stores/integrations/managed.svelte.js';

/** As `GET /api/backups` delivers each backup (`BackupListEntry` in the engine's `backup.ts`). */
export interface BackupCoverageFields {
	provenance?: unknown;
	coverage?: { workspace?: unknown; stamped_left_out?: unknown; contained_left_out?: unknown } | null | undefined;
}

/**
 * What a backup or a migration left out of stamped data, what a chat wrote after reading through a
 * store connection: collections (`tables`) and keyword cards (`cards`). The engine records it
 * only when either is above 0 (`coverage.stamped_left_out`, the restore's and the migration's
 * `stamped_left_out`).
 */
export interface StampedLeftOut {
	tables: number;
	cards: number;
}

/** The counts as the engine sends them, or `null` when it sends none or something of another shape. */
export function stampedLeftOutOf(value: unknown): StampedLeftOut | null {
	if (typeof value !== 'object' || value === null) return null;
	const { tables, cards } = value as { tables?: unknown; cards?: unknown };
	const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
	if (!count(tables) || !count(cards) || tables + cards === 0) return null;
	return { tables, cards };
}

/**
 * The line about stamped data left out, for a backup (its list entry and its restore),
 * a migration's done step, or the restore's confirmation, which names the live stamped data the
 * restore and its safety backup do not keep. A count of 0 is not named, nor the "and" before it.
 */
export function stampedLeftOutLine(counts: StampedLeftOut, where: 'backup' | 'migration' | 'restore', tf: (key: string, vars: Record<string, string>) => string): string {
	const tables = counts.tables === 0 ? null : tf(counts.tables === 1 ? 'backups.stamped_tables_one' : 'backups.stamped_tables_many', { n: String(counts.tables) });
	const cards = counts.cards === 0 ? null : tf(counts.cards === 1 ? 'backups.stamped_cards_one' : 'backups.stamped_cards_many', { n: String(counts.cards) });
	const what = tables !== null && cards !== null ? tf('backups.stamped_both', { tables, cards }) : (tables ?? cards ?? '');
	return tf(where === 'backup' ? 'backups.stamped_left_out' : where === 'migration' ? 'migration.stamped_left_out' : 'backups.restore_stamped_lost', { what });
}

/**
 * What a backup or a migration left out of what a contained chat or bulk run holds, a chat or run
 * that read store data: the content of those chats (`threads`) and bulk runs (`bulk_runs`), plus
 * other rows (`rows`) and merge records (`files`) that came from them. The engine records it only
 * when any count is above 0 (`coverage.contained_left_out`, the restore's and the migration's
 * `contained_left_out`).
 */
export interface ContainedLeftOut {
	threads: number;
	bulk_runs: number;
	rows: number;
	files: number;
}

/** The counts as the engine sends them, or `null` when it sends none or something of another shape. */
export function containedLeftOutOf(value: unknown): ContainedLeftOut | null {
	if (typeof value !== 'object' || value === null) return null;
	const { threads, bulk_runs, rows, files } = value as { threads?: unknown; bulk_runs?: unknown; rows?: unknown; files?: unknown };
	const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
	if (!count(threads) || !count(bulk_runs) || !count(rows) || !count(files) || threads + bulk_runs + rows + files === 0) return null;
	return { threads, bulk_runs, rows, files };
}

/**
 * The line about contained content left out, for a backup's list entry, a migration's done step,
 * or the result of a restore. It names chats and bulk runs only; a count of 0 is not
 * named, nor the "and" before it. With neither, but rows or merge records left out, the line still
 * shows and names them in general, without a number: the owner cannot judge such an entry, but must
 * know the copy does not hold everything.
 */
export function containedLeftOutLine(counts: ContainedLeftOut, where: 'backup' | 'migration' | 'restore', tf: (key: string, vars: Record<string, string>) => string): string {
	const threads = counts.threads === 0 ? null : tf(counts.threads === 1 ? 'backups.contained_threads_one' : 'backups.contained_threads_many', { n: String(counts.threads) });
	const runs = counts.bulk_runs === 0 ? null : tf(counts.bulk_runs === 1 ? 'backups.contained_runs_one' : 'backups.contained_runs_many', { n: String(counts.bulk_runs) });
	if (threads === null && runs === null) return tf(where === 'backup' ? 'backups.contained_left_out_further' : where === 'migration' ? 'migration.contained_left_out_further' : 'backups.restore_contained_lost_further', {});
	// Exactly one chat or one bulk run: the German relative clause takes the singular.
	const one = counts.threads + counts.bulk_runs === 1;
	const key = where === 'backup'
		? (one ? 'backups.contained_left_out_one' : 'backups.contained_left_out')
		: where === 'migration'
			? (one ? 'migration.contained_left_out_one' : 'migration.contained_left_out')
			: (one ? 'backups.restore_contained_lost_one' : 'backups.restore_contained_lost');
	const what = threads !== null && runs !== null ? tf('backups.contained_both', { threads, runs }) : (threads ?? runs ?? '');
	return tf(key, { what });
}

export interface CoverageNotice {
	/** i18n key of the badge next to "encrypted"; `null` when the notice is the stamped or contained lines alone. */
	badge: string | null;
	/** i18n keys of the plain-text line under the entry, in order. */
	lines: string[];
	/** `warning` for a backup whose proof of origin does not match the key. */
	tone: 'muted' | 'warning';
	/** Stamped data the backup left out, shown after `lines` with {@link stampedLeftOutLine}; only on a verified backup. */
	stamped?: StampedLeftOut;
	/** Contained content the backup left out, shown after the stamped line with {@link containedLeftOutLine}; only on a verified backup. */
	contained?: ContainedLeftOut;
}

/**
 * The line a notice about left-out workspace files shows, per way out (U-302): the way out the
 * engine's refusals name too once it is known, the fact alone while it loads, and a reload hint
 * after a failed read, never the wrong way out.
 */
const COVERAGE_OMITTED: Record<WayOut, string> = {
	managed: 'backups.coverage_omitted_managed',
	self: 'backups.coverage_omitted_self',
	loading: 'backups.coverage_omitted_fact',
	failed: 'backups.coverage_omitted_unknown',
};

/**
 * The migration's done step names one way out, lynox support, whatever the source runs as: a done
 * step follows only a migration the target accepted, and a target accepts one only with a tier set
 * (its import routes answer 404 otherwise, the same check the engine's refusals switch on), as on every
 * instance lynox provisions. So the target's own refusals name support too, and its support can copy
 * what the migration left behind (U-304).
 */
const WORKSPACE_OMITTED = 'migration.workspace_omitted_managed';

/** The next step for files the migration could not carry (the same way out, U-304). */
export function skippedNextKey(count: number): string {
	return `migration.skipped_next_managed_${count === 1 ? 'one' : 'many'}`;
}

/** The record the engine writes when it left the workspace out (`OMITTED_SIDECAR`). */
export const OMITTED_SIDECAR = 'omitted-sidecar';

/**
 * The notice for one backup, or `null` for a verified backup that covers everything. Anything
 * the engine did not call `verified` counts as unverified, including a missing `provenance`, so
 * an engine that does not deliver it never makes a backup look complete.
 */
export function backupCoverageNotice(backup: BackupCoverageFields, wayOut: WayOut): CoverageNotice | null {
	const provenance = backup.provenance;
	if (provenance === 'verified') {
		// Like the workspace record, the counts are covered by the manifest MAC: shown on a verified backup only.
		const stamped = stampedLeftOutOf(backup.coverage?.stamped_left_out);
		const contained = containedLeftOutOf(backup.coverage?.contained_left_out);
		const withStamped = { ...(stamped !== null ? { stamped } : {}), ...(contained !== null ? { contained } : {}) };
		if (backup.coverage?.workspace !== OMITTED_SIDECAR) return stamped !== null || contained !== null ? { badge: null, lines: [], tone: 'muted', ...withStamped } : null;
		return {
			badge: 'backups.coverage_omitted_badge',
			lines: [COVERAGE_OMITTED[wayOut]],
			tone: 'muted',
			...withStamped,
		};
	}
	if (provenance === 'mismatch') {
		return {
			badge: 'backups.coverage_mismatch_badge',
			lines: ['backups.coverage_mismatch', 'backups.coverage_mismatch_advice'],
			tone: 'warning',
		};
	}
	// `none`: the engine has a vault key, so a new backup is signed and settles the question.
	// `no-key` (or anything else): a new backup would be unsigned too, so the advice is left out.
	return {
		badge: 'backups.coverage_unclear_badge',
		lines: provenance === 'none' ? ['backups.coverage_unclear', 'backups.coverage_unclear_new_backup'] : ['backups.coverage_unclear'],
		tone: 'muted',
	};
}

/**
 * A path the migration could not transfer, as the done step lists it: bidi controls shown as
 * `\u{202E}` instead of taking effect, so a name cannot read reversed (ux U-056). The names come
 * from the source instance's file system.
 */
export function visibleSkippedPath(path: string): string {
	return path.replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, (c) => `\\u{${c.codePointAt(0)!.toString(16).toUpperCase()}}`);
}

/** What the migration's done step says, from its `done` event. `null` when the workspace went along. */
export function migrationWorkspaceNotice(done: { workspace?: unknown }): { description: string; line: string; toast: string } | null {
	if (done.workspace !== OMITTED_SIDECAR) return null;
	return {
		description: 'migration.success_desc_without_workspace',
		line: WORKSPACE_OMITTED,
		toast: 'migration.success_without_workspace',
	};
}

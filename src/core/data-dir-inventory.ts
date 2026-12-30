/**
 * What the engine keeps under the data dir, and whether each entry travels.
 *
 * WHY THIS FILE EXISTS. Backup coverage and migration coverage used to be two
 * hand-maintained lists in two files, and nothing held them together. Measured on a live
 * instance on 2026-08-20: the merge ledger was in NEITHER (so a restore silently ended
 * every past merge's reversibility, while the tool told users it was reversible),
 * `artifacts/` was in migration but not backup, and `apis/`, `files/` and `workspace/`
 * were in neither — one of them holding a customer contract document. None of that was
 * a bug anyone wrote; it is what two parallel lists do.
 *
 * So the lists are now DERIVED from this table. Adding a store here is the only way to
 * change either one, and `data-dir-coverage.test.ts` fails if the engine constructs a
 * data-dir path this table does not declare.
 *
 * WHAT THAT GATE IS WORTH, measured rather than claimed. A review pass built eight ways to
 * write a new store; the first version of the scanner caught ONE of them, and
 * `agent-memory.db` could be deleted from this table with every test still green. It now
 * catches SIX — literal, const, template, concat, a variable aliased from the data dir, and
 * `${dir}/${CONST}` (the shape already in the tree). Two still evade it in general: a helper
 * that takes the name as a parameter, and a spread argument. Both need dataflow analysis.
 * The one such helper in the tree, the bounded JSONL sink, is read by its call name — six
 * measurement logs had reached the data dir undeclared through it.
 *
 * It also asserts the REVERSE — every row here must be findable in the source unless it
 * carries `sourceInvisible` — so a recall drop shows up as a failing test instead of a
 * table that quietly stops covering things.
 *
 * AND IT CANNOT SEE RUNTIME AT ALL. A directory that arrives some other way is invisible
 * to any code scan, and both leftovers found on a live instance on 2026-08-20 were exactly
 * that: an `ads-optimizer.db` from a feature that never merged, holding one real customer
 * profile, and a hand-placed directory holding a customer contract. `src/scripts/data-dir-sweep.ts`
 * is the runtime half — point it at a data dir and it reports what nobody declared.
 */

/** How the entry is copied — SQLite needs `VACUUM INTO`, the rest is a plain copy. */
export type DataDirKind = 'sqlite' | 'dir' | 'file';

/**
 * What the Art. 17 erasure (`DELETE /api/data`) does with the entry. REQUIRED, so an entry
 * added to this table without a decision does not compile: the erasure used to keep its own
 * hand-written list beside this table, and half of the table never reached it.
 *
 *   step    a named step of the route empties it in place (the stores it holds open)
 *   remove  the route removes the entry, with its `-wal`/`-shm`/`-journal` sidecars or, for
 *           a measurement log, its `.1` rotation
 *   keep    the installation's own operating state, not user content — `why` says so
 */
export type DataDirErase =
  | { readonly by: 'step' }
  | { readonly by: 'remove' }
  | { readonly by: 'keep'; readonly why: string };

/**
 * What the customer's own data export (the archive) does with the entry. REQUIRED, for the
 * same reason as `erase`: an entry added without a decision does not compile, so the export
 * cannot quietly fall behind the table the way the old hand-written export list did.
 *
 *   include  a part of the archive; for a SQLite file, table by table as `EXPORT_TABLES` decides
 *   name     not exported, and listed in the archive's manifest with `why`
 *   never    a credential, a key or a login session; never a part, and not listed by content
 */
export type DataDirExport =
  | { readonly by: 'include' }
  | { readonly by: 'name'; readonly why: string }
  | { readonly by: 'never' };

export interface DataDirEntry {
  readonly name: string;
  readonly kind: DataDirKind;
  /**
   * Included in a backup (and therefore restored by `restoreBackup`). `'unless-sidecar'`: included
   * in local mode; in shell sidecar mode the engine does not walk the shared tree (PRD D7), and the
   * backup leaves it out and records that (`BackupResult.workspace`, manifest `coverage`).
   */
  readonly backup: boolean | 'unless-sidecar';
  /** Included in a migration export (and accepted by the importer). */
  readonly migrate: boolean;
  /**
   * Required whenever the entry is not carried by BOTH paths. An omission has to be a
   * decision someone can read back, not an oversight — which is how all four of the
   * 2026-08-20 gaps got there.
   */
  readonly why?: string;
  /**
   * Set only when the coverage scan genuinely cannot see this entry, with the reason in
   * `why`. It exists to keep the scan's RECALL visible: without it a name the scanner stops
   * finding just quietly drops out, and the table goes on looking complete. A review pass
   * showed that mattered — `agent-memory.db` was declared and unscanned, so deleting its row
   * left every test green.
   */
  readonly sourceInvisible?: boolean;
  /** What the erasure does with it — see `DataDirErase`. */
  readonly erase: DataDirErase;
  /** What the data export does with it — see `DataDirExport`. */
  readonly export: DataDirExport;
  /**
   * The entry holds a credential, a key, or content the agent must not read around its own
   * tools (the vault, a private key, conversation history, an unredacted capture). REQUIRED,
   * so a new entry cannot land without the decision: the bash guard's secret-file rule
   * (`LYNOX_SECRET_FILES` in `tools/permission-guard.ts`) is built from it together with the
   * older hand-kept names. The hand-kept list alone missed the push key `vapid-keys.json`.
   */
  readonly secret: boolean;
}

const STEP: DataDirErase = { by: 'step' };
const REMOVE: DataDirErase = { by: 'remove' };
const keep = (why: string): DataDirErase => ({ by: 'keep', why });
const INCLUDE: DataDirExport = { by: 'include' };
const NEVER: DataDirExport = { by: 'never' };
const named = (why: string): DataDirExport => ({ by: 'name', why });

export const DATA_DIR_INVENTORY: readonly DataDirEntry[] = [
  // ── The stores that ARE the user's data ────────────────────────────────────
  { name: 'engine.db', kind: 'sqlite', secret: false, backup: true, migrate: true, export: INCLUDE, erase: STEP },
  { name: 'history.db', kind: 'sqlite', secret: true, backup: true, migrate: true, export: INCLUDE, erase: STEP },
  { name: 'datastore.db', kind: 'sqlite', secret: false, backup: true, migrate: true, export: INCLUDE, erase: STEP },
  { name: 'agent-memory.db', kind: 'sqlite', secret: true, backup: true, migrate: true, export: INCLUDE, erase: STEP },
  {
    name: 'mail-state.db', kind: 'sqlite', secret: false, backup: true, migrate: false, export: INCLUDE, erase: STEP,
    why: 'HELD BACK deliberately, and this row is the record of why. Carrying it is WANTED — a migrating customer otherwise loses their correspondence and its processing state — but `mail_accounts` holds live IMAP/SMTP hosts and `collectSecrets` ships the WHOLE vault, so the destination would boot with working credentials and begin polling a mailbox the source may still be polling. The wanted shape is "migrate, but land the accounts PAUSED", and there is no paused state to land them in: the table has no such column. Shipping the unpaused half would be shipping the thing that was rejected, so this waits for a disabled/paused flag on `mail_accounts` plus an import step that sets it.',
  },
  { name: 'memory', kind: 'dir', secret: false, backup: true, migrate: true, export: INCLUDE, erase: STEP },
  { name: 'artifacts', kind: 'dir', secret: false, backup: true, migrate: true, export: INCLUDE, erase: REMOVE },
  {
    name: 'artifacts-contained', kind: 'dir', secret: false, backup: false, migrate: false, export: INCLUDE, erase: REMOVE,
    why: 'Reports a chat saved from data read through a store connection (`artifact-store.ts`): they are deleted in lynox together with that connection, so no copy lynox keeps may outlast it. A backup or a migration would be such a copy, so neither carries them; the owner\'s own export does, as the owner reads them in lynox anyway.',
  },
  {
    name: 'apis', kind: 'dir', secret: false, backup: true, migrate: false, export: INCLUDE, erase: REMOVE,
    why: 'API profile files from before the move to engine.db. Their profiles travel as rows of engine.db; a file no row and no removal names is not carried (the export names it first).',
  },
  { name: 'workspace', kind: 'dir', secret: false, backup: 'unless-sidecar', migrate: true, export: INCLUDE, erase: REMOVE },
  { name: 'sweeps', kind: 'dir', secret: false, backup: true, migrate: true, export: INCLUDE, erase: REMOVE },
  // `secret`: on a self-hosted install `config.json` can hold provider keys and other credentials
  // the operator saved in settings. The engine reads it through the filesystem, which the path
  // guard does not see; no agent tool needs it (an unknown model profile name fails in
  // `spawn_agent` with the list of configured ones). The guard's `.lynox/` prefix also covers a
  // project's own `<project>/.lynox/config.json`, deliberately.
  { name: 'config.json', kind: 'file', secret: true, backup: true, migrate: true, export: INCLUDE, erase: STEP },
  {
    // Today's count of searches on lynox's shared search key (`integrations/search/daily-quota.ts`).
    // Secret, so a shell command that names it is refused; the shell sidecar does not reach the
    // data dir at all.
    name: 'search-quota.json', kind: 'file', secret: true, backup: false, migrate: false,
    export: named('a technical note or cache the software keeps for itself; it holds none of your content'),
    erase: keep('a day\'s count of searches on a shared key; it holds no user content, and erasing it would reopen the bound'),
    why: 'a day\'s count of searches on a shared key: it starts again on a new instance, and restoring an old count would only change today\'s bound',
  },

  // ── Carried by backup, deliberately NOT by migration ───────────────────────
  {
    name: 'vault.db', kind: 'sqlite', secret: true, backup: true, migrate: false, export: NEVER, erase: STEP,
    why: 'secrets travel as their own encrypted chunk, re-wrapped under the DESTINATION vault key — copying the source database would move ciphertext the destination cannot open',
  },
  {
    name: 'push-subscriptions.db', kind: 'sqlite', secret: false, backup: true, migrate: false, export: named('the addresses your browsers use to receive notifications; they only work on this installation'), erase: STEP,
    why: 'a push subscription names a browser endpoint bound to THIS deployment\'s VAPID identity; migrated, every one of them is dead on arrival',
  },
  {
    name: 'vapid-keys.json', kind: 'file', secret: true, backup: true, migrate: false, export: NEVER, erase: keep('the push identity of this deployment; the subscriptions it signs for are erased'),
    why: 'the push identity itself — same reason as the subscriptions it signs for',
  },
  {
    name: 'sessions', kind: 'dir', secret: false, backup: true, migrate: false, sourceInvisible: true, export: NEVER, erase: REMOVE,
    why: 'listed by backup since before this table existed, and NO source file constructs it today (grep + the scan below both come back empty) — kept because a backup of a directory that may exist on an older instance costs nothing, and removing it is a separate decision from writing this table',
  },

  // ── Carried by neither, each for a stated reason ───────────────────────────
  {
    name: 'backups', kind: 'dir', secret: true, backup: false, migrate: false, export: named('backup copies of your data from earlier points in time, kept for 30 days unless the setting backup_retention_days says otherwise; they can still hold things you have changed or deleted since'), erase: REMOVE,
    why: 'the backup destination — including it would make every backup contain its predecessors',
  },
  {
    name: 'vault.key', kind: 'file', secret: true, backup: false, migrate: false, export: NEVER, erase: keep('the key the vault and the backups are encrypted under; it holds no user content, and deleting it would make whatever survives undecryptable rather than erased'),
    why: 'the key an encrypted backup is derived FROM (`deriveBackupKey`); shipping it alongside the ciphertext would defeat the encryption entirely',
  },
  {
    name: 'backup-check', kind: 'dir', secret: true, backup: false, migrate: false, export: named('temporary space used while a backup is checked'), erase: REMOVE,
    why: 'a database copied for its integrity check while a backup is made, verified or restored (`backup-verify.ts`, `BACKUP_CHECK_DIR`), one folder per check, removed when the check ends. It holds a plaintext copy of a store for that time, so it is `secret` and never backed up; a process that died mid-check leaves one behind until the erasure removes it. Not a store: carrying it would only duplicate what the stores already carry',
  },
  {
    name: 'export-staging', kind: 'dir', secret: true, backup: false, migrate: false, export: named('temporary space used while this export is made'), erase: REMOVE,
    why: 'an export staged on its way out (`workspace-export.ts`, `export-archive.ts`), one directory per request, removed when the request ends and by the boot sweep after a crash. The full archive stages DECRYPTED copies of the stores here (snapshots and parts), so it is `secret` and never backed up; both erasures refuse while a staged archive exists (`export-slot.ts`). Not a store: carrying it would only duplicate what the stores already carry',
  },
  {
    name: 'export-slot.lock', kind: 'file', secret: false, backup: false, migrate: false, export: named('a technical note or cache the software keeps for itself; it holds none of your content'),
    erase: keep('the slot an export and an erasure share, held by the erasure that is running; it names a job and a time, no content'),
    why: 'who holds the one slot an export and an erasure share (`export-slot.ts`): across processes, since the export command runs beside the HTTP API. Bound to this container\'s running jobs, so it never travels',
  },
  {
    name: '.backup-fresh-owed', kind: 'file', secret: false, backup: false, migrate: false, export: named('a technical note or cache the software keeps for itself; it holds none of your content'),
    erase: REMOVE,
    why: 'that a fresh local backup is owed (`backup.ts`, `removePastBound`): the last ones went at their age limit while a store connection\'s erasure held the fresh one back, and the hourly check reports it until a whole one is there. About this data dir\'s backups, so it never travels; an erasure of all data takes it with it',
  },
  {
    name: '.restore-lock', kind: 'file', secret: false, backup: false, migrate: false, export: named('a technical note or cache the software keeps for itself; it holds none of your content'),
    erase: keep('the lock a restore or a migration import holds while it replaces the data dir; it names a process and a time, no content'),
    why: 'who holds the restore lock (`restore-lock.ts`) for other processes on the same data dir: a restore or import running elsewhere refuses this one. Bound to a running process, so it never travels',
  },
  {
    name: 'owner-sessions-generation', kind: 'file', secret: true, backup: false, migrate: false, export: named('a technical note or cache the software keeps for itself; it holds none of your content'),
    erase: keep('the live generation of the owner\'s sessions; it names a number, no content, and erasing it would let ended sessions back in'),
    why: 'a copy of the live generation of the owner\'s sessions kept beside engine.db (`owner-sessions.ts`), so a restored, imported or missing engine.db cannot bring an older generation back and with it the sessions ended since. Carried by a backup it would go back with the backup, which is the one thing it is for not doing. `secret`, though it holds no secret: so the shell tool is refused it and a file tool asks first, as for every file the sessions rest on',
  },
  {
    name: 'secrets.json', kind: 'file', secret: true, backup: false, migrate: false, export: NEVER, erase: REMOVE,
    why: 'plaintext import/export staging for the vault, not a store — it is written on demand and is not expected to persist',
  },
  {
    name: 'http-secret', kind: 'file', secret: true, backup: false, migrate: false, export: NEVER, erase: keep('this deployment\'s API bearer; deleting it locks the operator out at the next start'),
    why: 'this deployment\'s API bearer; a restore or a migration must not silently re-point existing clients at a new instance holding the old secret',
  },
  {
    // The line that the engine put the provider back on Anthropic (`exchange-provider-reset.ts`).
    name: 'provider-reset.json', kind: 'file', secret: false, backup: false, migrate: false, export: named('a technical note or cache the software keeps for itself; it holds none of your content'), erase: REMOVE,
    why: 'a notice about this instance\'s own boot (it moved the provider pick off Mistral), shown until the owner dismisses it; on another installation it would be false',
  },
  {
    // The owner's decision to switch from Mistral to Anthropic for the Shopify exchange, with when
    // and by whom (`exchange-provider-reset.ts`); until it is there, no model call goes out.
    name: 'provider-consent.json', kind: 'file', secret: false, backup: false, migrate: false, export: named('a technical note or cache the software keeps for itself; it holds none of your content'), erase: REMOVE,
    why: 'a decision for this instance\'s turn-on of the Shopify exchange; it ends when the exchange is turned off, and on another installation the owner decides again',
  },
  {
    name: '.cache-salt', kind: 'file', secret: false, backup: false, migrate: false, export: named('a technical note or cache the software keeps for itself; it holds none of your content'), erase: keep('a random partition salt for the provider cache key, regenerated on demand; no user content'),
    why: 'per-tenant partition for a shared provider cache key — regenerated on demand, and MIGRATING it would be a defect: two instances sharing a salt collide in exactly the partition it exists to separate',
  },
  {
    name: '.last_version', kind: 'file', secret: false, backup: false, migrate: false, export: named('a technical note or cache the software keeps for itself; it holds none of your content'), erase: keep('upgrade bookkeeping (a version string)'),
    why: 'derived upgrade bookkeeping, rewritten on every boot',
  },
  {
    // Found by the scan, not by anyone remembering it — which is the point of the scan.
    name: '.tos-accepted-1', kind: 'file', secret: false, backup: false, migrate: false, export: named('a technical note or cache the software keeps for itself; it holds none of your content'), erase: keep('the operator\'s acceptance of the terms, a marker without content'),
    why: 'records that THIS installation\'s operator accepted the terms; an acceptance is personal to the person who gave it and must not ride a restore or a migration into an installation whose operator never saw the dialog',
  },
  {
    name: 'plugins', kind: 'dir', secret: false, backup: false, migrate: false, export: named('add-on software from third parties; which add-ons are switched on is in config.redacted.json'), erase: keep('installed third-party code, not authored here; which plugins are enabled lives in config.json, which the erasure resets'),
    why: 'third-party code, installed rather than authored here; a restore should re-install it, not resurrect whatever binary was on disk',
  },
  {
    name: 'pricing.json', kind: 'file', secret: false, backup: false, migrate: false, export: named('a technical note or cache the software keeps for itself; it holds none of your content'), erase: keep('a cached provider price catalogue'),
    why: 'a cached provider catalogue — restoring a stale copy would bill against prices that no longer exist',
  },
  {
    name: 'batch-index.json', kind: 'file', secret: false, backup: false, migrate: false, export: named('a list of requests still being processed by the AI provider in batches, with ids, times and sometimes a short label; it only works on this installation'), erase: REMOVE,
    why: 'in-flight provider batch handles; they do not survive a move to another host',
  },
  {
    name: 'wire-sink', kind: 'dir', secret: false, backup: false, migrate: false, export: named('copies of what was sent to and received from the AI model, written only while troubleshooting is switched on; while it is, they hold parts of your conversations'), erase: REMOVE,
    why: 'operator debug capture, off by default and gated off entirely on provisioned containers',
  },
  {
    name: 'wire-sink-on', kind: 'file', secret: false, backup: false, migrate: false, export: named('a switch that turns those troubleshooting copies on; it holds none of your content'), erase: keep('an arming marker for the debug capture; the capture itself is removed'),
    why: 'the arming marker for the debug capture above — an arming state must never be restored implicitly',
  },
  {
    name: 'wire-sink-raw', kind: 'dir', secret: true, backup: false, migrate: false, export: named('copies of what was sent to and received from the AI model, written only while troubleshooting is switched on; while it is, they hold parts of your conversations'), erase: REMOVE,
    why: 'raw variant of the debug capture',
  },
  {
    name: 'wire-sink-raw-on', kind: 'file', secret: false, backup: false, migrate: false, export: named('a switch that turns those troubleshooting copies on; it holds none of your content'), erase: keep('an arming marker for the raw debug capture; the capture itself is removed'),
    why: 'arming marker for the raw debug capture',
  },
  // ── Opt-in measurement logs (`bounded-jsonl-log.ts`) ──────────────────────
  // Per-container telemetry: ids, hashes and enums, but thread and subject ids are personal
  // references, so the erasure removes them — with their `.1` rotation, which
  // `data-dir-erase.ts` treats as part of the live file. Neither backed up nor migrated:
  // they describe this container's measurement window, not the user's data.
  {
    name: 'capture-telemetry.jsonl', kind: 'file', secret: false, backup: false, migrate: false, export: named('measurement logs, written only while measuring is switched on; they hold internal ids and counts, not your texts'), erase: REMOVE,
    why: 'opt-in measurement log of this container (`capture-telemetry.ts`); a measurement window does not travel with the data',
  },
  {
    name: 'context-cost.jsonl', kind: 'file', secret: false, backup: false, migrate: false, export: named('measurement logs, written only while measuring is switched on; they hold internal ids and counts, not your texts'), erase: REMOVE,
    why: 'opt-in measurement log of this container (`context-cost-log.ts`); a measurement window does not travel with the data',
  },
  {
    name: 'memory-write.jsonl', kind: 'file', secret: false, backup: false, migrate: false, export: named('measurement logs, written only while measuring is switched on; they hold internal ids and counts, not your texts'), erase: REMOVE,
    why: 'opt-in measurement log of this container (`memory-write-log.ts`); a measurement window does not travel with the data',
  },
  {
    name: 'memory-write-decision.jsonl', kind: 'file', secret: false, backup: false, migrate: false, export: named('measurement logs, written only while measuring is switched on; they hold internal ids and counts, not your texts'), erase: REMOVE,
    why: 'opt-in measurement log of this container (`memory-write-decision-log.ts`); a measurement window does not travel with the data',
  },
  {
    name: 'retrieval-shadow.jsonl', kind: 'file', secret: false, backup: false, migrate: false, export: named('measurement logs, written only while measuring is switched on; they hold internal ids and counts, not your texts'), erase: REMOVE,
    why: 'opt-in measurement log of this container (`retrieval-shadow-log.ts`); a measurement window does not travel with the data',
  },
  {
    name: 'untrusted-cause.jsonl', kind: 'file', secret: false, backup: false, migrate: false, export: named('measurement logs, written only while measuring is switched on; they hold internal ids and counts, not your texts'), erase: REMOVE,
    why: 'opt-in measurement log of this container (`untrusted-cause-log.ts`); a measurement window does not travel with the data',
  },
  {
    // Written by the container entrypoint (`entrypoint-webui.sh`), which no source scan
    // reads. Declared because the erasure refuses to run over an entry this table does not
    // know.
    name: '.access-token', kind: 'file', secret: true, backup: false, migrate: false, sourceInvisible: true,
    why: 'the self-host login token the entrypoint mints; a restore or a migration must not carry one installation\'s login into another',
    export: NEVER, erase: keep('the login token of this installation; deleting it locks the operator out at the next start'),
  },
  {
    // Also the installer's recovery copy of the vault key (src/cli/docker-run-as.ts).
    name: '.env', kind: 'file', secret: true, backup: false, migrate: false,
    why: 'holds LYNOX_VAULT_KEY when the entrypoint minted it; shipping the key beside the data it encrypts would defeat the encryption, as for vault.key',
    export: NEVER, erase: keep('holds the vault key the entrypoint minted; deleting it makes the next start mint a new key, so whatever survives becomes undecryptable rather than erased'),
  },
  {
    name: '.volume-check', kind: 'file', secret: false, backup: false, migrate: false, sourceInvisible: true,
    why: 'a probe the entrypoint writes and removes at once to test that the volume is writable',
    export: named('a technical note or cache the software keeps for itself; it holds none of your content'), erase: keep('a transient write probe with no content'),
  },
];

const by = (pred: (e: DataDirEntry) => boolean, kind: DataDirKind): readonly string[] =>
  DATA_DIR_INVENTORY.filter(e => e.kind === kind && pred(e)).map(e => e.name);

/** Backup: the three lists `BackupManager` copies, derived so they cannot drift apart. */
export const BACKUP_SQLITE_DBS = by(e => e.backup !== false, 'sqlite');
export const BACKUP_COPY_DIRS = by(e => e.backup !== false, 'dir');
export const BACKUP_COPY_FILES = by(e => e.backup !== false, 'file');

/** Migration: the databases the exporter ships and the importer accepts. */
export const MIGRATE_SQLITE_DBS = by(e => e.migrate, 'sqlite');
/** Migration: directories carried by their own collectors (memory, artifacts, sweeps, …). */
export const MIGRATE_DIRS = by(e => e.migrate, 'dir');

/**
 * Portable directories carried by the GENERIC collector rather than a bespoke one.
 * `memory/`, `artifacts/` and `sweeps/` each have their own (they carry structure the
 * importer must understand); this one is an opaque file tree. `apis/` left it: its profiles
 * travel as rows of engine.db.
 */
export const GENERIC_PORTABLE_DIRS: readonly string[] = ['workspace'];

/** Total bytes a single portable directory may contribute to a bundle. */
export const MAX_PORTABLE_DIR_BYTES = 64 * 1024 * 1024;

/** Maximum entries a single portable directory may contribute — bounds inodes, not just bytes. */
export const MAX_PORTABLE_DIR_ENTRIES = 20_000;

/**
 * The one predicate both sides use for an entry key inside a portable directory, so export
 * and import cannot drift into shipping what cannot be restored — and so the importer has a
 * single traversal guard.
 *
 * Relative POSIX path: no absolute form, no `..` segment, no backslash (a separator on a
 * platform the IMPORTER might run on even when the exporter's was not), no control
 * characters, bounded depth and length.
 */
export function isPortableDirEntryName(rel: string): boolean {
  if (rel.length === 0 || rel.length > 512) return false;
  if (rel.startsWith('/') || rel.includes('\\')) return false;
  for (let i = 0; i < rel.length; i++) {
    const code = rel.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  const parts = rel.split('/');
  if (parts.length > 16) return false;
  return parts.every(p => p.length > 0 && p !== '.' && p !== '..');
}

const eraseBy = (by: DataDirErase['by']): readonly string[] =>
  DATA_DIR_INVENTORY.filter(e => e.erase.by === by).map(e => e.name);

/** Erasure: entries a named route step empties in place. */
export const ERASE_BY_STEP = eraseBy('step');
/** Erasure: entries the route removes. */
export const ERASE_BY_REMOVE = eraseBy('remove');
/** Erasure: entries the route leaves alone, each with a reason. */
export const ERASE_KEPT = eraseBy('keep');

/**
 * The file in a backup directory's root where the backup list keeps its answers across restarts
 * (`backup.ts`). Not a backup: it holds each backup's folder name, a digest of its manifest and the
 * provenance shown. The erasure removes it with the backups (`data-dir-erase.ts`).
 */
export const BACKUP_LIST_PROOF_FILE = '.list-provenance.json';
/** The temporary file a write of `BACKUP_LIST_PROOF_FILE` leaves when the process dies before its rename: `<file>.<pid>.<12 hex>.tmp`. */
export const BACKUP_LIST_PROOF_TMP = /^\.list-provenance\.json\.\d+\.[0-9a-f]{12}\.tmp$/;

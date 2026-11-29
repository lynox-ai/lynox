import Database from 'better-sqlite3';
import { randomBytes, createCipheriv, createDecipheriv, pbkdf2Sync, createHash, hkdfSync } from 'node:crypto';
import { existsSync, readFileSync, chmodSync, copyFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { SecretScope } from '../types/index.js';
import { getLynoxDir } from './config.js';
import { CRYPTO_ALGORITHM, CRYPTO_KEY_LENGTH, CRYPTO_IV_LENGTH, CRYPTO_TAG_LENGTH } from './crypto-constants.js';
import { FILE_MODE_PRIVATE } from './constants.js';
import { ensureDirSync } from './atomic-write.js';
import { SQLITE_BUSY_TIMEOUT_MS, scrubFreedPages, zeroDeletedContent } from './sqlite-constants.js';

// Lazy — must not evaluate at import time (setDataDir may not have been called yet)
export function getVaultDbPath(): string {
  return join(getLynoxDir(), 'vault.db');
}

/**
 * Estimate Shannon entropy of a string in bits per character.
 * Returns total estimated bits of entropy.
 */
export function estimateKeyEntropy(key: string): number {
  if (!key) return 0;
  const freq = new Map<string, number>();
  for (const ch of key) {
    freq.set(ch, (freq.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of freq.values()) {
    const p = count / key.length;
    entropy -= p * Math.log2(p);
  }
  return entropy * key.length;
}

/** Minimum acceptable entropy in bits for a vault key. */
const MIN_KEY_ENTROPY_BITS = 128;

const PBKDF2_ITERATIONS = 600_000;
const PBKDF2_DIGEST = 'sha512';
const SALT_LENGTH = 32;

// Cache derived keys per (dbPath, passphrase) to avoid repeating 600K PBKDF2 iterations
const _derivedKeyCache = new Map<string, Buffer>();

export interface VaultEntry {
  name: string;
  scope: SecretScope;
  ttlMs: number; // 0 = no expiry
  createdAt: string; // ISO timestamp
  updatedAt: string; // ISO timestamp
}

export interface VaultOptions {
  path?: string | undefined;
  masterKey?: string | undefined; // Raw key or from LYNOX_VAULT_KEY env
}

interface RawRow {
  name: string;
  encrypted_value: Buffer;
  iv: Buffer;
  auth_tag: Buffer;
  scope: string;
  ttl_ms: number;
  created_at: string;
  updated_at: string;
}

interface SaltRow {
  salt: Buffer;
}

interface CountRow {
  c: number;
}

/** The `vault_meta` row that proves which key a vault was written with. */
const KEY_CHECK_META = 'key_check';
/** What the check row holds once decrypted; anything else is another key's. */
const KEY_CHECK_PLAINTEXT = 'lynox-vault-key-check-v1';

/**
 * The sentence an operator reads when lynox stops because its vault key does not open the vault
 * on disk (U-329). It names the directory to copy, the way back (the right key) and, for a key
 * that is lost, what starting over costs and how to do it by hand: lynox deletes nothing itself,
 * and the moved files open again with the original key.
 */
export function vaultKeyMismatchText(dataDir: string): string {
  return `lynox does not start: LYNOX_VAULT_KEY does not open the existing vault (vault.db in ${dataDir}). ` +
    'The vault was written with a different key, and lynox does not write to a vault under a different key. ' +
    'Set LYNOX_VAULT_KEY to the key the vault was created with and start lynox again. ' +
    'If that key is lost, the secrets in this vault cannot be recovered. To start over with an empty vault, ' +
    'stop lynox, move vault.db, vault.db-wal and vault.db-shm out of the data directory, and start again: ' +
    'lynox then creates a new vault under the current key, and every stored secret (API keys, tokens, ' +
    'connections) has to be entered again. Keep the moved files: if the original key turns up, they open ' +
    'with it again.';
}

/**
 * The stores beside vault.db that hold values under keys derived from the vault key. While any of
 * them exists, an empty vault whose check row another key wrote is not pinned to the loaded key.
 */
const REPIN_BLOCKING_STORES = ['history.db', 'engine.db'] as const;

/**
 * The warning an operator reads when an empty vault, created under another key, is pinned to the
 * key loaded now. Nothing was stored under the other key, so nothing is lost.
 */
export function vaultRepinnedText(dataDir: string): string {
  return `⚠ The vault (vault.db in ${dataDir}) was created under a different LYNOX_VAULT_KEY and holds no secrets yet. ` +
    'lynox now uses the current key for it. Nothing stored was lost.';
}

/**
 * The vault on disk was written with another key than the one loaded. Thrown before anything is
 * written to it, so the vault stays as it was and opens again under its own key.
 */
export class VaultKeyMismatchError extends Error {
  constructor(dataDir: string) {
    super(vaultKeyMismatchText(dataDir));
    this.name = 'VaultKeyMismatchError';
  }
}

/**
 * Encrypted SQLite vault for secrets.
 *
 * Each secret value is encrypted independently with AES-256-GCM.
 * The master key is derived from a passphrase via PBKDF2 (600K iterations, SHA-512).
 * Salt is stored in the vault DB. No plaintext values touch disk.
 */
export class SecretVault {
  private readonly db: Database.Database;
  private readonly derivedKey: Buffer;
  /** True when this open created the salt: a brand-new vault, not one written before. */
  private saltCreated = false;

  constructor(options?: VaultOptions | undefined) {
    const dbPath = options?.path ?? getVaultDbPath();

    // Ensure directory exists
    const dir = join(dbPath, '..');
    ensureDirSync(dir);

    this.db = new Database(dbPath);

    // Set restrictive permissions on vault DB file
    try { chmodSync(dbPath, FILE_MODE_PRIVATE); } catch { /* best-effort — may fail on some filesystems */ }

    this.db.pragma('journal_mode = WAL');
    // Same wait as the other stores: without it the erasure's checkpoint reports
    // `busy` the instant another connection reads, instead of waiting it out.
    this.db.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
    zeroDeletedContent(this.db);

    // Set restrictive permissions on WAL journal files
    for (const suffix of ['-wal', '-shm']) {
      const journalPath = `${dbPath}${suffix}`;
      if (existsSync(journalPath)) {
        try { chmodSync(journalPath, FILE_MODE_PRIVATE); } catch { /* best-effort */ }
      }
    }

    this._migrate();

    // Derive encryption key
    const passphrase = options?.masterKey ?? process.env['LYNOX_VAULT_KEY'];
    if (!passphrase) {
      throw new Error(
        'Vault master key required. Set LYNOX_VAULT_KEY env var or pass masterKey option.',
      );
    }

    // Warn about weak keys (low entropy)
    const entropy = estimateKeyEntropy(passphrase);
    if (entropy < MIN_KEY_ENTROPY_BITS) {
      process.stderr.write(
        `⚠ Vault key has low entropy (~${Math.round(entropy)} bits, minimum ${MIN_KEY_ENTROPY_BITS} recommended). ` +
        `Generate a strong key: openssl rand -base64 48\n`,
      );
    }

    const salt = this._getOrCreateSalt();
    // Use hash of passphrase as cache key to avoid keeping plaintext in memory
    const passphraseHash = createHash('sha256').update(passphrase).digest('hex');
    const cacheKey = `${dbPath}:${passphraseHash}:${salt.toString('hex')}`;
    let canonical = _derivedKeyCache.get(cacheKey);
    if (!canonical) {
      canonical = pbkdf2Sync(
        passphrase,
        salt,
        PBKDF2_ITERATIONS,
        CRYPTO_KEY_LENGTH,
        PBKDF2_DIGEST,
      );
      _derivedKeyCache.set(cacheKey, canonical);
    }
    // Hold a PER-INSTANCE copy of the key — never the cached Buffer itself.
    // The cache is shared across every SecretVault opened on the same
    // (dbPath, passphrase, salt); if instances shared one Buffer, close()'s
    // fill(0) — or a transient rotateVault()/migration-export vault closing —
    // would zero the key material out from under a still-live vault, silently
    // corrupting every subsequent encrypt/decrypt. The cache retains the
    // canonical key for the process lifetime (its whole point: skip the
    // 600K-iteration PBKDF2 on re-open) — so unlike before, the cached copy is
    // never scrubbed. That is an accepted tradeoff: the passphrase it derives
    // from already lives in process.env for the whole process, so an attacker
    // who can read process memory can re-derive the key regardless.
    this.derivedKey = Buffer.from(canonical);

    // Before anything is written: is this the key the vault was written with? A mismatch closes
    // the connection and throws, so no entry, marker or check row lands under a foreign key.
    try {
      this._checkKey(dir);
    } catch (err) {
      this.derivedKey.fill(0);
      this.db.close();
      throw err;
    }
  }

  /**
   * The key check. A vault carries one encrypted row in `vault_meta` that only its own key opens.
   * - The row is there: it must decrypt to the expected text, otherwise the key is foreign.
   * - No row yet (a new vault, or one written before the check existed): it is written only when
   *   every stored entry decrypts, which includes an empty vault. When none does, the key is
   *   foreign. When some do and some do not, the vault already holds entries under two keys: no
   *   row is written, because it would fix whichever key is loaded now as the right one, and the
   *   start goes on as before with the count of entries that do not decrypt.
   * - The row is there and does not open, but the vault holds no entry and no other store of
   *   this data directory exists yet: nothing is written under the old key, so the row is written
   *   again under this one (`_repinEmptyVault`). That is a first start whose vault was created
   *   under another key than the one that arrived since.
   */
  private _checkKey(dataDir: string): void {
    const row = this.db.prepare('SELECT value FROM vault_meta WHERE key = ?').get(KEY_CHECK_META) as { value: Buffer } | undefined;
    if (row) {
      if (this._openKeyCheck(row.value) === KEY_CHECK_PLAINTEXT) return;
      if (!this._repinEmptyVault(dataDir)) throw new VaultKeyMismatchError(dataDir);
      return;
    }
    const total = this.size;
    const failed = this.undecryptableCount();
    if (total > 0 && failed === total) throw new VaultKeyMismatchError(dataDir);
    if (failed > 0) return;
    // An empty vault written before the check existed tells nothing about its key: pinning it to
    // whichever key opens it first would refuse the right key later. It gets its row on the first
    // open that finds an entry under the key; a vault created by this open gets it now.
    if (total === 0 && !this.saltCreated) return;
    const { encrypted, iv, authTag } = this._encrypt(KEY_CHECK_PLAINTEXT);
    // Two processes may open a vault without a row at once. The first row stands; the second open
    // checks against it like any later one.
    this.db.prepare('INSERT OR IGNORE INTO vault_meta (key, value) VALUES (?, ?)').run(KEY_CHECK_META, Buffer.concat([iv, authTag, encrypted]));
    const stored = this.db.prepare('SELECT value FROM vault_meta WHERE key = ?').get(KEY_CHECK_META) as { value: Buffer } | undefined;
    if (!stored || this._openKeyCheck(stored.value) !== KEY_CHECK_PLAINTEXT) throw new VaultKeyMismatchError(dataDir);
  }

  /**
   * Write the check row again under the loaded key, for a vault whose row another key wrote, when
   * nothing anywhere in this data directory is held under that other key. True when it did.
   *
   * Not only vault.db is written under the vault key: the run history and the engine store derive
   * their own keys from it (`deriveHistoryEncKey`, `deriveEngineEncKey`), and so do backups. A
   * count of their encrypted columns would miss one added later and turn this into a silent
   * fail-open, so any history.db or engine.db file (or its -wal/-shm) refuses the new pin instead.
   * The count of vault rows and the new row share one IMMEDIATE transaction: a writer cannot add
   * an entry between "empty" and the pin.
   */
  private _repinEmptyVault(dataDir: string): boolean {
    for (const store of REPIN_BLOCKING_STORES) {
      for (const suffix of ['', '-wal', '-shm']) {
        if (existsSync(join(dataDir, `${store}${suffix}`))) return false;
      }
    }
    const { encrypted, iv, authTag } = this._encrypt(KEY_CHECK_PLAINTEXT);
    const pinned = this.db.transaction((): boolean => {
      const entries = (this.db.prepare('SELECT COUNT(*) as c FROM vault_secrets').get() as CountRow).c;
      if (entries !== 0) return false;
      this.db.prepare('UPDATE vault_meta SET value = ? WHERE key = ?').run(Buffer.concat([iv, authTag, encrypted]), KEY_CHECK_META);
      return true;
    }).immediate();
    if (!pinned) return false;
    process.stderr.write(vaultRepinnedText(dataDir) + '\n');
    return true;
  }

  /** The decrypted check row, or null when it does not decrypt under the loaded key. */
  private _openKeyCheck(value: Buffer): string | null {
    if (value.length <= CRYPTO_IV_LENGTH + CRYPTO_TAG_LENGTH) return null;
    try {
      return this._decrypt(
        value.subarray(CRYPTO_IV_LENGTH + CRYPTO_TAG_LENGTH),
        value.subarray(0, CRYPTO_IV_LENGTH),
        value.subarray(CRYPTO_IV_LENGTH, CRYPTO_IV_LENGTH + CRYPTO_TAG_LENGTH),
      );
    } catch {
      return null;
    }
  }

  private _migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS vault_meta (
        key TEXT PRIMARY KEY,
        value BLOB NOT NULL
      );

      CREATE TABLE IF NOT EXISTS vault_secrets (
        name TEXT PRIMARY KEY,
        encrypted_value BLOB NOT NULL,
        iv BLOB NOT NULL,
        auth_tag BLOB NOT NULL,
        scope TEXT NOT NULL DEFAULT 'any'
          CHECK(scope IN ('http_header','http_body','bash_env','any')),
        ttl_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
  }

  private _getOrCreateSalt(): Buffer {
    const row = this.db.prepare(
      "SELECT value as salt FROM vault_meta WHERE key = 'pbkdf2_salt'",
    ).get() as SaltRow | undefined;

    if (row) return row.salt;

    const salt = randomBytes(SALT_LENGTH);
    this.db.prepare(
      "INSERT INTO vault_meta (key, value) VALUES ('pbkdf2_salt', ?)",
    ).run(salt);
    this.saltCreated = true;
    return salt;
  }

  private _encrypt(plaintext: string): { encrypted: Buffer; iv: Buffer; authTag: Buffer } {
    const iv = randomBytes(CRYPTO_IV_LENGTH);
    const cipher = createCipheriv(CRYPTO_ALGORITHM, this.derivedKey, iv, { authTagLength: CRYPTO_TAG_LENGTH });
    const encrypted = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();
    return { encrypted, iv, authTag };
  }

  private _decrypt(encrypted: Buffer, iv: Buffer, authTag: Buffer): string {
    const decipher = createDecipheriv(CRYPTO_ALGORITHM, this.derivedKey, iv, { authTagLength: CRYPTO_TAG_LENGTH });
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([
      decipher.update(encrypted),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  }

  /**
   * Store or update a secret in the vault.
   */
  set(name: string, value: string, scope?: SecretScope | undefined, ttlMs?: number | undefined): void {
    const { encrypted, iv, authTag } = this._encrypt(value);
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO vault_secrets (name, encrypted_value, iv, auth_tag, scope, ttl_ms, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        encrypted_value = excluded.encrypted_value,
        iv = excluded.iv,
        auth_tag = excluded.auth_tag,
        scope = excluded.scope,
        ttl_ms = excluded.ttl_ms,
        updated_at = excluded.updated_at
    `).run(name, encrypted, iv, authTag, scope ?? 'any', ttlMs ?? 0, now, now);
  }

  /**
   * Retrieve a decrypted secret value.
   * Returns null if not found or decryption fails (wrong key).
   */
  get(name: string): string | null {
    const row = this.db.prepare(
      'SELECT encrypted_value, iv, auth_tag FROM vault_secrets WHERE name = ?',
    ).get(name) as Pick<RawRow, 'encrypted_value' | 'iv' | 'auth_tag'> | undefined;

    if (!row) return null;

    try {
      return this._decrypt(row.encrypted_value, row.iv, row.auth_tag);
    } catch {
      process.stderr.write(`⚠ Vault: failed to decrypt secret "${name}" — wrong key or corrupted data\n`);
      return null;
    }
  }

  /**
   * Delete a secret from the vault.
   * Returns true if a secret was deleted.
   */
  delete(name: string): boolean {
    const result = this.db.prepare('DELETE FROM vault_secrets WHERE name = ?').run(name);
    return result.changes > 0;
  }

  /**
   * Check if a secret exists (without decrypting).
   */
  has(name: string): boolean {
    const row = this.db.prepare(
      'SELECT 1 as c FROM vault_secrets WHERE name = ?',
    ).get(name) as CountRow | undefined;
    return row !== undefined;
  }

  /**
   * List all secret entries (metadata only, no values).
   */
  list(): VaultEntry[] {
    const rows = this.db.prepare(
      'SELECT name, scope, ttl_ms, created_at, updated_at FROM vault_secrets ORDER BY name',
    ).all() as Array<{ name: string; scope: string; ttl_ms: number; created_at: string; updated_at: string }>;

    return rows.map(r => ({
      name: r.name,
      scope: r.scope as SecretScope,
      ttlMs: r.ttl_ms,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  /**
   * Number of secrets in the vault.
   */
  get size(): number {
    const row = this.db.prepare('SELECT COUNT(*) as c FROM vault_secrets').get() as CountRow;
    return row.c;
  }

  /**
   * Migrate secrets from ~/.lynox/secrets.json into the vault.
   * Does NOT overwrite existing vault entries.
   * Returns number of secrets migrated.
   */
  migrateFromFile(filePath?: string | undefined): number {
    const path = filePath ?? join(getLynoxDir(), 'secrets.json');
    if (!existsSync(path)) return 0;

    try {
      const raw = readFileSync(path, 'utf-8');
      const parsed = JSON.parse(raw) as Record<string, { value?: string; scope?: SecretScope; ttlMs?: number }>;
      if (typeof parsed !== 'object' || parsed === null) return 0;

      const migrated: Array<{ name: string; value: string }> = [];
      for (const [name, entry] of Object.entries(parsed)) {
        if (!entry || typeof entry.value !== 'string' || !entry.value) continue;
        if (this.has(name)) continue; // Don't overwrite
        this.set(name, entry.value, entry.scope, entry.ttlMs);
        migrated.push({ name, value: entry.value });
      }

      // The source file holds PLAINTEXT secrets; leaving it on disk (even
      // renamed to .bak) defeats the vault's "no plaintext on disk" guarantee.
      // Only after confirming every migrated secret reads back correctly out of
      // the encrypted vault do we remove the plaintext source. If any read-back
      // fails, KEEP the source (secrets not lost) and warn.
      if (migrated.length > 0) {
        const allVerified = migrated.every(({ name, value }) => this.get(name) === value);
        if (allVerified) {
          try {
            rmSync(path, { force: true });
          } catch {
            // Best-effort removal — the secrets are safely in the vault regardless.
          }
        } else {
          process.stderr.write(
            `⚠ Vault: kept ${path} — a migrated secret failed to read back from the vault; ` +
            `not deleting the plaintext source.\n`,
          );
        }
      }

      return migrated.length;
    } catch {
      return 0;
    }
  }

  /**
   * How many stored entries do not decrypt under the loaded key. A vault opened with a key it
   * was not written with counts every entry here; one opened with its own key counts none,
   * unless an entry is corrupt or was written under another key before. Decrypts each entry and
   * keeps no value; writes nothing.
   */
  undecryptableCount(): number {
    const rows = this.db.prepare(
      'SELECT encrypted_value, iv, auth_tag FROM vault_secrets',
    ).all() as Array<Pick<RawRow, 'encrypted_value' | 'iv' | 'auth_tag'>>;
    let failed = 0;
    for (const row of rows) {
      try {
        this._decrypt(row.encrypted_value, row.iv, row.auth_tag);
      } catch {
        failed++;
      }
    }
    return failed;
  }

  /**
   * Get all decrypted secrets as name→value map.
   * Used by SecretStore for loading vault entries.
   */
  getAll(): Map<string, { value: string; scope: SecretScope; ttlMs: number }> {
    const rows = this.db.prepare(
      'SELECT name, encrypted_value, iv, auth_tag, scope, ttl_ms FROM vault_secrets',
    ).all() as Array<RawRow>;

    const result = new Map<string, { value: string; scope: SecretScope; ttlMs: number }>();
    for (const row of rows) {
      try {
        const value = this._decrypt(row.encrypted_value, row.iv, row.auth_tag);
        result.set(row.name, {
          value,
          scope: row.scope as SecretScope,
          ttlMs: row.ttl_ms,
        });
      } catch {
        process.stderr.write(`⚠ Vault: skipping undecryptable secret "${row.name}" — wrong key or corrupted data\n`);
      }
    }
    return result;
  }

  /**
   * Re-encrypt all secrets with a new master key.
   * Decrypts all entries with the current key, then re-encrypts with the new key.
   * Returns the number of re-encrypted secrets.
   * Throws if any secret cannot be decrypted (indicates wrong current key).
   */
  static rotateVault(dbPath: string, oldKey: string, newKey: string): number {
    // Open with old key, decrypt all
    const oldVault = new SecretVault({ path: dbPath, masterKey: oldKey });
    const entries = oldVault.getAll();
    const metadata = oldVault.list();
    // Fold the WAL into the main db file before snapshotting: the vault runs in
    // WAL mode, so recent writes live in a `-wal` sidecar that a single-file
    // copy would miss, producing an incomplete (unreadable) backup.
    oldVault.db.pragma('wal_checkpoint(TRUNCATE)');
    oldVault.close();

    // Abort if ANY secret failed to decrypt — not only if ALL did. getAll()
    // silently SKIPS undecryptable rows, so a partial-decrypt (e.g. 3 of 5
    // readable) would otherwise pass an `size === 0` guard, and the
    // DELETE-then-re-encrypt below would PERMANENTLY DROP the unreadable
    // secrets. Re-keying must be all-or-nothing: if we can't read every secret
    // with the old key, refuse rather than silently lose data.
    if (entries.size !== metadata.length) {
      throw new Error(
        `Cannot decrypt ${metadata.length - entries.size} of ${metadata.length} secrets ` +
        `— wrong current key or corrupted vault? Refusing to re-key (would drop unreadable secrets).`,
      );
    }

    // Re-keying is destructive and NON-atomic: it deletes the salt + every
    // encrypted secret, then re-encrypts from the in-memory `entries`. A crash
    // (or a single failing re-encrypt) between the delete and the rewrite would
    // lose every secret permanently. Snapshot the (now checkpointed) DB file
    // first, restore it on any error before rethrowing, and remove the snapshot
    // only after a clean re-key. A hard kill still leaves the .bak on disk for
    // manual recovery.
    const backupPath = `${dbPath}.rotate-bak`;
    copyFileSync(dbPath, backupPath);
    // Re-assert the 0600 invariant the rest of the vault is careful about, rather
    // than relying on copyFileSync mode preservation (the snapshot is encrypted
    // under the old key either way, but the file mode should still be private).
    try { chmodSync(backupPath, FILE_MODE_PRIVATE); } catch { /* best-effort */ }
    // Track the open handles so the failure path can close them BEFORE restoring
    // the file — copying over a db that a WAL connection still holds open
    // corrupts it.
    let db: Database.Database | undefined;
    let newVault: SecretVault | undefined;
    try {
      // Delete old salt so a new one is generated for the new key, and the old key's check row
      // with it: the new vault writes its own on open, while it is still empty. In one
      // transaction, so a vault never holds the new salt next to the old key's check.
      db = new Database(dbPath);
      const wipe = db;
      wipe.transaction(() => {
        wipe.prepare("DELETE FROM vault_meta WHERE key IN ('pbkdf2_salt', ?)").run(KEY_CHECK_META);
        wipe.prepare('DELETE FROM vault_secrets').run();
      })();
      db.close();
      db = undefined;

      // Open with new key (creates new salt), re-encrypt all
      newVault = new SecretVault({ path: dbPath, masterKey: newKey });
      for (const [name, entry] of entries) {
        const meta = metadata.find(m => m.name === name);
        newVault.set(name, entry.value, entry.scope, entry.ttlMs);
        // Preserve original timestamps
        if (meta) {
          newVault.db.prepare(
            'UPDATE vault_secrets SET created_at = ?, updated_at = ? WHERE name = ?',
          ).run(meta.createdAt, meta.updatedAt, name);
        }
      }
      const count = newVault.size;
      newVault.close();
      newVault = undefined;
      rmSync(backupPath, { force: true });
      return count;
    } catch (err) {
      // Close any handle still open on dbPath (a re-encrypt that threw mid-loop
      // leaves newVault open), THEN restore the pre-rotation DB so no secret is
      // lost. Drop any partial WAL/SHM the failed re-key left behind, otherwise
      // the reopened vault would replay stale frames over the restored bytes.
      try { db?.close(); } catch { /* already closed */ }
      try { newVault?.close(); } catch { /* already closed */ }
      try {
        copyFileSync(backupPath, dbPath);
        for (const suffix of ['-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true });
        rmSync(backupPath, { force: true });
      } catch {
        // Leave the .bak in place for manual recovery if even the restore fails.
      }
      throw err;
    }
  }

  /**
   * Derive a tenant-specific master key from the global master key using HKDF.
   * Each tenant gets a cryptographically independent key — compromise of one
   * tenant's vault cannot decrypt another's.
   *
   * Usage: pass the returned hex string as `masterKey` to a new SecretVault instance.
   *
   * NOT WIRED — no production caller. Multi-tenant deployments do not route
   * through here: each instance is handed its own independently generated vault
   * key at provisioning, so the isolation comes from keys that never shared a
   * root, not from derivation. Read this helper as an available alternative,
   * never as a description of how tenants are currently separated — compliance
   * text citing it by name as the live mechanism was corrected on 2026-08-01.
   */
  static deriveTenantKey(masterKey: string, tenantId: string): string {
    if (!masterKey) throw new Error('masterKey is required for tenant key derivation');
    if (!tenantId) throw new Error('tenantId is required for tenant key derivation');
    const derived = hkdfSync('sha256', masterKey, tenantId, 'lynox-tenant-vault', CRYPTO_KEY_LENGTH);
    return Buffer.from(derived).toString('hex');
  }

  /** Drop the free pages and empty the WAL; see `scrubFreedPages` in `sqlite-constants.ts`. */
  scrubFreedPages(): void {
    scrubFreedPages(this.db);
  }

  /**
   * Close the database connection and clear key material from memory.
   */
  close(): void {
    // Zero ONLY this instance's copy of the key material. We deliberately do
    // NOT touch _derivedKeyCache: the cached Buffer is the shared canonical key
    // that other still-live vaults (and future re-opens) rely on. Because each
    // instance owns an independent copy (see constructor), scrubbing ours is
    // safe and cannot corrupt another vault — the bug that arose when close()
    // zeroed a Buffer shared via the cache.
    if (this.derivedKey) {
      this.derivedKey.fill(0);
    }
    this.db.close();
  }
}

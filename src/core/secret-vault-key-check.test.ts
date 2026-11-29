import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { FIRST_START_ENTRIES, SecretVault, VaultKeyMismatchError, vaultKeyMismatchText, vaultRepinRefusedText, getVaultDbPath } from './secret-vault.js';
import { assertVaultKeyOpensVault, initSecrets } from './engine-init.js';
import { MigrationExporter } from './migration-export.js';

/**
 * The key check of a vault: a vault opens only under the key it was written with, and a vault
 * written before the check existed gets its check row only when that is certain. Fixtures only:
 * every vault here is made in a temporary directory.
 */
describe('SecretVault key check', () => {
  const KEY_A = 'vault-key-a-000000000000000000000000';
  const KEY_B = 'vault-key-b-111111111111111111111111';
  let dir: string;
  let path: string;

  const open = (key: string, p = path): SecretVault => new SecretVault({ path: p, masterKey: key });
  const raw = (p = path): Database.Database => new Database(p);
  const checkRows = (p = path): number => {
    const db = raw(p);
    try {
      return (db.prepare("SELECT COUNT(*) AS c FROM vault_meta WHERE key = 'key_check'").get() as { c: number }).c;
    } finally {
      db.close();
    }
  };
  /** A vault as one written before the check existed: entries under KEY_A, no check row. */
  const legacyVault = (entries: Record<string, string>): void => {
    const v = open(KEY_A);
    for (const [name, value] of Object.entries(entries)) v.set(name, value);
    v.close();
    const db = raw();
    db.prepare("DELETE FROM vault_meta WHERE key = 'key_check'").run();
    db.close();
  };
  /** Copy one encrypted row from a vault under another key and salt into the vault at `path`. */
  const plantForeignRow = (name: string): void => {
    const other = join(dir, 'other.db');
    const o = open(KEY_B, other);
    o.set(name, 'from-b');
    o.close();
    const src = raw(other);
    const row = src.prepare('SELECT encrypted_value, iv, auth_tag FROM vault_secrets WHERE name = ?').get(name) as { encrypted_value: Buffer; iv: Buffer; auth_tag: Buffer };
    src.close();
    const db = raw();
    db.prepare('INSERT INTO vault_secrets (name, encrypted_value, iv, auth_tag) VALUES (?, ?, ?, ?)').run(name, row.encrypted_value, row.iv, row.auth_tag);
    db.close();
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-vault-check-'));
    path = join(dir, 'vault.db');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('writes the check row into a new, empty vault and opens again under the same key', () => {
    open(KEY_A).close();
    expect(checkRows()).toBe(1);
    const again = open(KEY_A);
    expect(again.size).toBe(0);
    again.close();
  });

  it('refuses a key the check row does not open, and writes nothing', () => {
    const a = open(KEY_A);
    a.set('PROBE_A', 'alpha');
    a.close();
    expect(() => open(KEY_B)).toThrow(VaultKeyMismatchError);
    const back = open(KEY_A);
    expect(back.get('PROBE_A')).toBe('alpha');
    expect(back.list().map(e => e.name)).toEqual(['PROBE_A']);
    back.close();
    expect(checkRows()).toBe(1);
  });

  /** An open as the boot's key check makes it: an empty vault may move to the loaded key. */
  const openAtBoot = (key: string, backupDir?: string): SecretVault =>
    new SecretVault({ path, masterKey: key, repinOnFirstStart: { backupDir } });
  const checkRow = (): Buffer => {
    const db = raw();
    try {
      return (db.prepare("SELECT value FROM vault_meta WHERE key = 'key_check'").get() as { value: Buffer }).value;
    } finally {
      db.close();
    }
  };
  const quiet = <T>(fn: () => T): { result: T; stderr: string } => {
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const result = fn();
      return { result, stderr: warn.mock.calls.map(([text]) => String(text)).join('') };
    } finally {
      warn.mockRestore();
    }
  };

  it('at boot, pins an empty vault another key created to the loaded key when the directory holds only first-start files, with a warning and a trail', () => {
    open(KEY_A).close();
    for (const f of ['.env', '.access-token', 'config.json', 'vault.key']) writeFileSync(join(dir, f), 'x');
    const { stderr } = quiet(() => {
      const b = openAtBoot(KEY_B);
      b.set('PROBE_B', 'beta');
      b.close();
    });
    expect(stderr).toContain('It held no secrets');
    expect(checkRows()).toBe(1);
    const db = raw();
    const trail = db.prepare("SELECT value FROM vault_meta WHERE key = 'key_repinned'").get() as { value: Buffer } | undefined;
    db.close();
    expect(trail, 'the pin leaves a trail').toBeDefined();
    expect(JSON.parse(trail!.value.toString()) as Record<string, unknown>).toMatchObject({ previous_check_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(() => open(KEY_A), 'the old key is foreign now').toThrow(VaultKeyMismatchError);
    const again = open(KEY_B);
    expect(again.get('PROBE_B')).toBe('beta');
    again.close();
  }, 60_000);

  it('outside the boot, every opener refuses a key on an empty vault another key created, and writes nothing', () => {
    open(KEY_A).close();
    const row = checkRow();
    expect(() => open(KEY_B), 'a plain open').toThrow(VaultKeyMismatchError);
    expect(() => SecretVault.rotateVault(path, KEY_B, 'vault-key-c-222222222222222222222222'), 'rotateVault').toThrow(VaultKeyMismatchError);
    expect(new MigrationExporter({ lynoxDir: dir, vaultKey: KEY_B }).preview().secrets, 'the export preview').toBe(0);
    expect(checkRow().equals(row), 'the check row is the old key\'s').toBe(true);
    open(KEY_A).close();
  }, 60_000);

  it.each([
    'engine.db', 'engine.db-wal', 'engine.db-shm', 'history.db', 'history.db-wal', 'history.db-shm',
    'history.db.corrupt-1700000000000', 'agent-memory.db', '.rekey-engine.db', 'something-added-later',
  ])('at boot, refuses a key on an empty vault another key created while %s is beside it, names it, and writes nothing', (entry) => {
    open(KEY_A).close();
    const row = checkRow();
    writeFileSync(join(dir, entry), '');
    let thrown: unknown;
    try { openAtBoot(KEY_B); } catch (err) { thrown = err; }
    expect(thrown).toBeInstanceOf(VaultKeyMismatchError);
    expect((thrown as VaultKeyMismatchError).blockers).toEqual([entry]);
    expect((thrown as Error).message).toBe(vaultRepinRefusedText(dir, { blockers: [entry] }));
    expect(checkRow().equals(row), 'the check row is the old key\'s').toBe(true);
    open(KEY_A).close();
  });

  it.each(['backups', 'sweeps'])('at boot, a %s directory beside the vault refuses the pin', (sub) => {
    open(KEY_A).close();
    mkdirSync(join(dir, sub));
    expect(() => openAtBoot(KEY_B)).toThrow(VaultKeyMismatchError);
    open(KEY_A).close();
  });

  it('at boot, the empty memory directory the image ships lets the pin through; one with a file in it, a file of that name, or a link of that name to an empty directory refuses it, naming memory', () => {
    open(KEY_A).close();
    mkdirSync(join(dir, 'memory'));
    quiet(() => openAtBoot(KEY_B).close());
    expect(() => open(KEY_A), 'pinned past the empty memory directory').toThrow(VaultKeyMismatchError);
    const refusedBy = (): readonly string[] => {
      try { openAtBoot('vault-key-c-222222222222222222222222').close(); } catch (err) {
        if (err instanceof VaultKeyMismatchError) return err.blockers;
        throw err;
      }
      return [];
    };
    writeFileSync(join(dir, 'memory', 'facts.md'), 'x');
    expect(refusedBy(), 'memory with a file').toEqual(['memory']);
    rmSync(join(dir, 'memory'), { recursive: true });
    writeFileSync(join(dir, 'memory'), 'x');
    expect(refusedBy(), 'memory as a file').toEqual(['memory']);
    rmSync(join(dir, 'memory'));
    const elsewhere = mkdtempSync(join(tmpdir(), 'lynox-memory-elsewhere-'));
    try {
      symlinkSync(elsewhere, join(dir, 'memory'));
      expect(refusedBy(), 'memory as a link to an empty directory').toEqual(['memory']);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
    open(KEY_B).close();
  }, 60_000);

  it('names in FIRST_START_ENTRIES every path the image and its entrypoint spell out under the data directory', () => {
    // A named volume starts as a copy of the image's data directory, and the entrypoint runs before
    // the engine: anything either of them names there can be in a managed first start's directory
    // when the check runs, and a name missing from the list would refuse every such pin without a
    // word. Every spelled-out path below the directory counts, whatever the command (mkdir, COPY, a
    // redirect, a continuation line), under any spelling of the directory below. Not seen: a path
    // the shell builds from a variable or a `cd`, and a COPY into the directory itself
    // (`COPY x /home/lynox/.lynox/`); the managed boot test in engine-vault-key-refusal-boot.test.ts
    // is the check for those.
    const read = (file: string): string => readFileSync(join(process.cwd(), file), 'utf-8');
    const DATA_DIR_SPELLINGS = /(?:\/home\/lynox\/\.lynox|\$\{?HOME\}?\/\.lynox|~\/\.lynox|\$\{?(?:LYNOX_)?DATA_DIR\}?|\$\{?LYNOX_DIR\}?)/;
    const named = (text: string): string[] =>
      [...text.matchAll(new RegExp(`${DATA_DIR_SPELLINGS.source}/(\\.?[A-Za-z0-9_][^\\s/"'\\\\$}:]*)`, 'g'))].map(m => m[1]!);
    const fromImage = named(read('Dockerfile'));
    const fromEntrypoint = named(read('entrypoint-webui.sh'));
    expect(fromImage, 'the Dockerfile still creates memory/ under the data directory').toContain('memory');
    expect(fromEntrypoint, 'the entrypoint still writes its access token there').toContain('.access-token');
    expect(fromEntrypoint, 'the entrypoint still reads vault.key through $DATA_DIR').toContain('vault.key');
    expect([...new Set([...fromImage, ...fromEntrypoint])].filter(name => !FIRST_START_ENTRIES.has(name))).toEqual([]);
  });

  it('at boot, a dangling link beside the vault refuses the pin', () => {
    open(KEY_A).close();
    symlinkSync(join(dir, 'not-mounted', 'engine.db'), join(dir, 'engine.db'));
    expect(() => openAtBoot(KEY_B)).toThrow(VaultKeyMismatchError);
    open(KEY_A).close();
  });

  it('at boot, a backup directory outside the data directory refuses the pin while it holds anything, and not when it is empty or absent', () => {
    open(KEY_A).close();
    const outside = mkdtempSync(join(tmpdir(), 'lynox-vault-backups-'));
    try {
      writeFileSync(join(outside, 'backup-1.tar.enc'), 'x');
      let thrown: unknown;
      try { openAtBoot(KEY_B, outside); } catch (err) { thrown = err; }
      expect(thrown).toBeInstanceOf(VaultKeyMismatchError);
      expect((thrown as VaultKeyMismatchError).blockers).toEqual([outside]);
      expect((thrown as Error).message).toBe(vaultRepinRefusedText(dir, { blockers: [outside], backupDir: outside }));
      rmSync(join(outside, 'backup-1.tar.enc'));
      quiet(() => openAtBoot(KEY_B, outside).close());
      expect(() => open(KEY_A), 'an empty backup directory let the pin through').toThrow(VaultKeyMismatchError);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
    quiet(() => openAtBoot('vault-key-c-222222222222222222222222', join(dir, '..', 'no-such-backups')).close());
  }, 60_000);

  it('at boot, a backup directory that is a file refuses the pin and is named', () => {
    open(KEY_A).close();
    const outside = join(dir, '..', `lynox-backup-file-${process.pid}`);
    writeFileSync(outside, 'x');
    try {
      let thrown: unknown;
      try { openAtBoot(KEY_B, outside); } catch (err) { thrown = err; }
      expect(thrown).toBeInstanceOf(VaultKeyMismatchError);
      expect((thrown as VaultKeyMismatchError).blockers).toEqual([outside]);
    } finally {
      rmSync(outside, { force: true });
    }
    open(KEY_A).close();
  });

  it('says, word for word, what is in the way and how to start over, with and without a backup directory outside the data directory', () => {
    expect(vaultRepinRefusedText('/data', { blockers: ['engine.db', 'history.db'] })).toBe(
      'lynox does not start: LYNOX_VAULT_KEY does not open the existing vault (vault.db in /data). ' +
      'The vault was written with a different key, and lynox does not write to a vault under a different key. ' +
      'The vault holds no secrets, but lynox does not move it to the current key, because data written under the vault\'s key still exists: engine.db, history.db. ' +
      'Deliver the key the vault was created with (LYNOX_VAULT_KEY) and start lynox again. ' +
      'If that key is lost, the vault and the data written under it cannot be read again. ' +
      'To start over, stop lynox, move the whole data directory /data aside, and start again: lynox then starts with new, empty data and default settings. ' +
      'Keep the moved directory: if the original key turns up, it opens with it again.');
    expect(vaultRepinRefusedText('/data', { blockers: ['/srv/backups'], backupDir: '/srv/backups' })).toBe(
      'lynox does not start: LYNOX_VAULT_KEY does not open the existing vault (vault.db in /data). ' +
      'The vault was written with a different key, and lynox does not write to a vault under a different key. ' +
      'The vault holds no secrets, but lynox does not move it to the current key, because data written under the vault\'s key still exists: /srv/backups. ' +
      'Deliver the key the vault was created with (LYNOX_VAULT_KEY) and start lynox again. ' +
      'If that key is lost, the vault and the data written under it cannot be read again. ' +
      'To start over, stop lynox, move the whole data directory /data and the backup directory /srv/backups aside, and start again: lynox then starts with new, empty data and default settings. ' +
      'Keep the moved directories: if the original key turns up, they open with it again.');
  });

  it('at boot, refuses a key on a vault that holds secrets with the plain refusal, even when the directory holds only first-start files', () => {
    const v = open(KEY_A);
    v.set('KEPT', 'alpha');
    v.close();
    let thrown: unknown;
    try { openAtBoot(KEY_B); } catch (err) { thrown = err; }
    expect(thrown).toBeInstanceOf(VaultKeyMismatchError);
    expect((thrown as VaultKeyMismatchError).blockers).toEqual([]);
    expect((thrown as Error).message).toBe(vaultKeyMismatchText(dir));
    const back = open(KEY_A);
    expect(back.get('KEPT')).toBe('alpha');
    back.close();
  });

  it('at boot, does not pin when the update of the check row does not apply, and leaves no trail', () => {
    open(KEY_A).close();
    // Every update of the check row is dropped, so the write changes no row: the case of a row
    // another open replaced meanwhile, which the update's `value = ?` turns into the same zero.
    const db = raw();
    db.exec("CREATE TRIGGER keep_check BEFORE UPDATE ON vault_meta WHEN NEW.key = 'key_check' BEGIN SELECT RAISE(IGNORE); END;");
    db.close();
    let thrown: unknown;
    try { openAtBoot(KEY_B); } catch (err) { thrown = err; }
    expect(thrown).toBeInstanceOf(VaultKeyMismatchError);
    expect((thrown as VaultKeyMismatchError).blockers).toEqual([]);
    expect((thrown as Error).message).toBe(vaultKeyMismatchText(dir));
    const after = raw();
    expect(after.prepare("SELECT COUNT(*) AS c FROM vault_meta WHERE key = 'key_repinned'").get()).toEqual({ c: 0 });
    after.close();
  });

  it('refuses a check row that decrypts under the key but to something else than the check text', () => {
    const v = open(KEY_A);
    v.set('X', 'not the check text');
    v.close();
    // The check row replaced by an entry that KEY_A does decrypt, in the row's layout iv|tag|data.
    const db = raw();
    const row = db.prepare("SELECT encrypted_value, iv, auth_tag FROM vault_secrets WHERE name = 'X'").get() as { encrypted_value: Buffer; iv: Buffer; auth_tag: Buffer };
    db.prepare("UPDATE vault_meta SET value = ? WHERE key = 'key_check'").run(Buffer.concat([row.iv, row.auth_tag, row.encrypted_value]));
    db.close();
    expect(() => open(KEY_A)).toThrow(VaultKeyMismatchError);
  });

  it('legacy vault without entries: no key is pinned until an entry shows which one it is', () => {
    legacyVault({});
    open(KEY_B).close();   // a wrong key first: it learns nothing and writes no row
    expect(checkRows()).toBe(0);
    const a = open(KEY_A);   // the right key still opens it
    a.set('P1', 'one');
    a.close();
    expect(checkRows(), 'the entry is not yet the check').toBe(0);
    open(KEY_A).close();   // the next open finds an entry under A and writes the row
    expect(checkRows()).toBe(1);
    expect(() => open(KEY_B)).toThrow(VaultKeyMismatchError);
  });

  /** Run `open(key)` while another connection writes `row` as the check row just before this open's own insert. */
  const openRacing = (key: string, row: Buffer): SecretVault => {
    const real = Database.prototype.prepare;
    const spy = vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: Database.Database, sql: string) {
      if (sql.startsWith('INSERT OR IGNORE INTO vault_meta')) {
        spy.mockRestore();
        const other = raw();
        other.prepare("INSERT INTO vault_meta (key, value) VALUES ('key_check', ?)").run(row);
        other.close();
      }
      return real.call(this, sql);
    });
    try { return open(key); } finally { spy.mockRestore(); }
  };
  const takeCheckRow = (): Buffer => {
    const db = raw();
    try {
      const v = (db.prepare("SELECT value FROM vault_meta WHERE key = 'key_check'").get() as { value: Buffer }).value;
      db.prepare("DELETE FROM vault_meta WHERE key = 'key_check'").run();
      return v;
    } finally { db.close(); }
  };

  it('two opens at once: the row written first stands, and the second open is held to it', () => {
    legacyVault({ P1: 'one' });
    open(KEY_A).close();
    const first = takeCheckRow();   // the row a concurrent open under A writes
    openRacing(KEY_A, first).close();   // no primary-key error, the row that stands is checked
    const db = raw();
    const stood = (db.prepare("SELECT value FROM vault_meta WHERE key = 'key_check'").get() as { value: Buffer }).value;
    db.close();
    expect(stood.equals(first)).toBe(true);
  });

  it('two opens at once under different keys: the later one is refused by the row that stands', () => {
    legacyVault({ P1: 'one' });
    open(KEY_A).close();
    const first = takeCheckRow();
    const forged = Buffer.from(first);
    forged[forged.length - 1] ^= 0xff;   // a row no key here opens, as one written under another key
    expect(() => openRacing(KEY_A, forged)).toThrow(VaultKeyMismatchError);
  });

  it('legacy vault, every entry decrypts: writes the check row', () => {
    legacyVault({ P1: 'one', P2: 'two' });
    expect(checkRows()).toBe(0);
    open(KEY_A).close();
    expect(checkRows()).toBe(1);
    expect(() => open(KEY_B)).toThrow(VaultKeyMismatchError);
  });

  it('legacy vault, no entry decrypts: refuses the key and writes no check row', () => {
    legacyVault({ P1: 'one' });
    expect(() => open(KEY_B)).toThrow(VaultKeyMismatchError);
    expect(checkRows(), 'the foreign key is not fixed as the right one').toBe(0);
    open(KEY_A).close();
    expect(checkRows()).toBe(1);
  });

  it('legacy vault holding entries under two keys: opens, writes no check row, counts the foreign entry', () => {
    legacyVault({ P1: 'one' });
    plantForeignRow('FROM_B');
    const v = open(KEY_A);
    expect(v.undecryptableCount()).toBe(1);
    expect(v.get('P1')).toBe('one');
    expect(v.get('FROM_B'), 'the foreign entry reads as missing').toBeNull();
    expect(v.getAll().has('FROM_B')).toBe(false);
    expect(v.getAll().get('P1')?.value).toBe('one');
    v.close();
    expect(checkRows(), 'a mixed vault is not stamped with the key loaded now').toBe(0);
  });

  it('rotateVault re-keys the check row: the new key opens, the old key is refused', () => {
    const a = open(KEY_A);
    a.set('P1', 'one');
    a.close();
    expect(SecretVault.rotateVault(path, KEY_A, KEY_B)).toBe(1);
    expect(checkRows()).toBe(1);
    const b = open(KEY_B);
    expect(b.get('P1')).toBe('one');
    b.close();
    expect(() => open(KEY_A)).toThrow(VaultKeyMismatchError);
  });

  it('names the directory, the way back and, for a lost key, how to start over without lynox deleting anything', () => {
    const text = vaultKeyMismatchText(dir);
    expect(text).toContain(`(vault.db in ${dir})`);
    expect(text).toContain('Set LYNOX_VAULT_KEY to the key the vault was created with');
    expect(text).toContain('move vault.db, vault.db-wal and vault.db-shm out of the data directory');
    expect(text).toContain('Keep the moved files');
    const a = open(KEY_A);
    a.set('P1', 'one');
    a.close();
    let thrown: unknown;
    try { open(KEY_B); } catch (err) { thrown = err; }
    expect(thrown).toBeInstanceOf(VaultKeyMismatchError);
    expect((thrown as Error).message).toBe(text);
  });
});

describe('boot: a vault key that does not open the vault stops the start', () => {
  const KEY_A = 'vault-key-a-000000000000000000000000';
  const KEY_B = 'vault-key-b-111111111111111111111111';
  const MARKER = 'LYNOX_LLM_ENDPOINT_SLOT_MIGRATION';
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-vault-boot-'));
    vi.stubEnv('LYNOX_DATA_DIR', dir);
    vi.stubEnv('LYNOX_BILLING_TIER', '');
    vi.stubEnv('LYNOX_MANAGED_MODE', '');
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('MISTRAL_API_KEY', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  const seed = (): void => {
    const v = new SecretVault({ path: getVaultDbPath(), masterKey: KEY_A });
    v.set('PROBE_A', 'alpha');
    v.close();
  };

  it('assertVaultKeyOpensVault throws on a foreign key and passes on the vault\'s own key', () => {
    seed();
    vi.stubEnv('LYNOX_VAULT_KEY', KEY_B);
    expect(() => assertVaultKeyOpensVault()).toThrow(VaultKeyMismatchError);
    vi.stubEnv('LYNOX_VAULT_KEY', KEY_A);
    expect(() => assertVaultKeyOpensVault()).not.toThrow();
  });

  it('assertVaultKeyOpensVault creates no vault where none is', () => {
    vi.stubEnv('LYNOX_VAULT_KEY', KEY_A);
    assertVaultKeyOpensVault();
    expect(existsSync(getVaultDbPath())).toBe(false);
  });

  it('initSecrets passes the mismatch on, and the slot-migration marker is not written under the foreign key', () => {
    seed();
    vi.stubEnv('LYNOX_VAULT_KEY', KEY_B);
    expect(() => initSecrets({})).toThrow(VaultKeyMismatchError);
    const a = new SecretVault({ path: getVaultDbPath(), masterKey: KEY_A });
    expect(a.has(MARKER)).toBe(false);
    expect(a.undecryptableCount()).toBe(0);
    a.close();
  });

  it('CONTROL: under the vault\'s own key initSecrets opens the vault and writes the marker', () => {
    seed();
    vi.stubEnv('LYNOX_VAULT_KEY', KEY_A);
    const result = initSecrets({});
    expect(result.vault).not.toBeNull();
    result.vault?.close();
    const a = new SecretVault({ path: getVaultDbPath(), masterKey: KEY_A });
    expect(a.has(MARKER)).toBe(true);
    a.close();
  });

  it('initSecrets keeps every other vault error as before: no vault, the start goes on', () => {
    // A directory where the vault file belongs: opening it fails, and not because of the key.
    mkdirSync(getVaultDbPath(), { recursive: true });
    vi.stubEnv('LYNOX_VAULT_KEY', KEY_A);
    const result = initSecrets({});
    expect(result.vault).toBeNull();
    expect(result.store, 'the store is built without the vault, as before').not.toBeNull();
  });

  it('initSecrets keeps an error after the vault as before: no store, the start goes on', () => {
    vi.stubEnv('LYNOX_VAULT_KEY', KEY_A);
    const config = {} as Record<string, unknown>;
    Object.defineProperty(config, 'provider', { get() { throw new Error('config read failed'); } });
    let result: ReturnType<typeof initSecrets> | undefined;
    expect(() => { result = initSecrets(config); }).not.toThrow();
    expect(result?.store).toBeNull();
  });
});

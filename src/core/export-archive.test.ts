import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { EngineDb } from './engine-db.js';
import { RunHistory } from './run-history.js';
import { DataStore } from './data-store.js';
import { SecretVault } from './secret-vault.js';
import { exportMaskValues, maskSecretsAndPatterns, shiftedBase64 } from './secret-store.js';
import { DATASTORE_EXPORT, EXPORT_TABLES, type ExportedStore } from './export-tables.js';
import { DATA_DIR_INVENTORY } from './data-dir-inventory.js';
import { ArtifactStore } from './artifact-store.js';
import { KeywordCardStore } from './keyword-cards.js';
import { STORE_CONNECTION_EXPORT_NOTE } from './stamp-read-rule.js';
import {
  acquireSlot, EXPORT_SLOT_FILE, EXPORT_SLOT_TTL_MS, readSlot, releaseSlotByJob, sweepSlot,
} from './export-slot.js';
import {
  ARCHIVE_DIR_PREFIX, MANIFEST_NAME, openVerified, resolvesTo, WITHHELD_SECRET_MARKER, prepareArchive, README_NAME, removeArchive, renderReadme, stagedExportDirs, sweepStagedArchives, sweepStaleExports,
  UNDECRYPTABLE_MARKER, CONTAINERS_UNKNOWN, StoreErasureArchiveError, type ArchiveManifest,
} from './export-archive.js';
import { STORE_ERASURE_EXPORT_NOTE, STORE_ERASURE_UNREADABLE_EXPORT_NOTE } from './store-erasure-withhold.js';
import { ContainmentErasure, containersOfAllConnections } from './containment-erasure.js';
import { ContainmentMirror } from './history-markers.js';
import { threadErasureIds } from './thread-erasure.js';
import { ThreadStore } from './thread-store.js';
import { AgentMemoryDb } from './agent-memory-db.js';
import { _setFreeBytesForTesting, EXPORT_STAGING_DIR, ExportSpaceError, GUARD_READ_CAP_BYTES, guardContent } from './workspace-export.js';
import { isNoSpace } from '../scripts/export-archive.js';

const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'export-archive.ts');

/** Every file below `root`, with its bytes. */
function filesUnder(root: string): Array<{ rel: string; bytes: Buffer }> {
  const out: Array<{ rel: string; bytes: Buffer }> = [];
  const visit = (rel: string): void => {
    for (const name of readdirSync(join(root, rel))) {
      const r = rel ? `${rel}/${name}` : name;
      const st = statSync(join(root, r));
      if (st.isDirectory()) visit(r);
      else out.push({ rel: r, bytes: readFileSync(join(root, r)) });
    }
  };
  visit('');
  return out;
}

/** What the process gets besides its arguments: the shell socket variable, and a directory open as fd 3. */
interface Shell { readonly socket?: string; readonly fd3?: number }

const childOptions = (dataDir: string, vaultKey: string, shell: Shell) => ({
  env: {
    PATH: process.env['PATH'] ?? '', HOME: dataDir, LYNOX_VAULT_KEY: vaultKey,
    ...(shell.socket === undefined ? {} : { LYNOX_SHELL_EXEC_SOCKET: shell.socket }),
  },
  stdio: ['pipe', 'pipe', 'pipe', ...(shell.fd3 === undefined ? [] : [shell.fd3])] as Array<'pipe' | number>,
  encoding: 'utf8' as const,
  timeout: 120_000,
});

function runCommand(dataDir: string, vaultKey: string, extra: string[] = [], shell: Shell = {}): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, ['--import', 'tsx', SCRIPT, `--data-dir=${dataDir}`, ...extra], childOptions(dataDir, vaultKey, shell));
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function readJsonl(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, 'utf8').split('\n').filter(l => l !== '').map(l => JSON.parse(l) as Record<string, unknown>);
}

describe('the export command (a real engine data dir, a separate process)', () => {
  let dir: string;
  let out: string;
  // Built at RUNTIME: a key-shaped literal in a fixture is what the commit-time secret scan looks for.
  const vaultKey = `vk-${randomBytes(16).toString('hex')}`;
  const planted = `PLANTED${randomBytes(12).toString('hex')}`;
  const plantedConfig = `cfg${randomBytes(12).toString('hex')}`;
  const keyedChecksum = `KEYEDSUM${randomBytes(8).toString('hex')}`;
  // A JSON-blob secret (as OAuth tokens are stored): its refresh token can appear on its own.
  const refreshTok = `rt${randomBytes(12).toString('hex')}`;
  // A value with characters that JSON and URLs escape: its escaped and encoded forms differ from it.
  const quoted = `qq"${randomBytes(6).toString('hex')}\\zz /&?`;
  // A value whose base64 forms are below every generic token pattern (checked below), so only the
  // export's own forms mask them; base64 'Pz8/' and base64url 'Pz8_' differ, so neither form's
  // mask covers the other's witness.
  const shortB64 = '???';
  // A two-character secret: masked in text, but too short to withhold a binary file over.
  const tiny = 'Q7';
  // Exactly the shortest form the byte scan looks for: found in a binary file.
  const eight = `e${randomBytes(4).toString('hex').slice(0, 7)}`;
  // Exactly the shortest JSON leaf the masker hides on its own.
  const leaf12 = `lf${randomBytes(5).toString('hex')}`;
  const forms = {
    planted,
    plantedConfig,
    refreshTok,
    leaf12,
    quoted,
    quotedJsonOnce: JSON.stringify(quoted).slice(1, -1),
    quotedJsonTwice: JSON.stringify(JSON.stringify(quoted).slice(1, -1)).slice(1, -1),
    shortB64: Buffer.from(shortB64).toString('base64'),
    shortB64url: Buffer.from(shortB64).toString('base64url'),
    quotedUrl: encodeURIComponent(quoted),
  };
  let first: { job: string; dir: string; path: string; size: number; may_be_incomplete: boolean };

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-export-archive-'));
    out = mkdtempSync(join(tmpdir(), 'lynox-export-archive-out-'));
    const vault = new SecretVault({ path: join(dir, 'vault.db'), masterKey: vaultKey });
    vault.set('CUSTOMER_TOKEN', planted);
    vault.set('GOOGLE_OAUTH', JSON.stringify({ token_type: 'Bearer', refresh_token: refreshTok, id12: leaf12 }));
    vault.set('EIGHT_SECRET', eight);
    vault.set('QUOTED_SECRET', quoted);
    vault.set('SHORT_SECRET', shortB64);
    vault.set('TINY_SECRET', tiny);
    vault.close();

    const engine = new EngineDb(join(dir, 'engine.db'), vaultKey);
    const db = engine.getDb();
    // A column the map does NOT list as encrypted, holding a value encrypted under the store key:
    // the export decrypts every text value strictly, so it reads plain.
    db.prepare('INSERT INTO threads (id, title) VALUES (?, ?)').run('t-enc', engine.enc('thread title readable'));
    // A value that carries the prefix and does not decrypt: marked, never written as it is.
    db.prepare('INSERT INTO threads (id, title) VALUES (?, ?)').run('t-bad', 'enc:AAAAnotciphertext');
    // Each form of a vault value in a plain column: the refresh token alone, JSON-escaped once and
    // twice (a tool result inside a JSON column), base64 and URL-encoded.
    db.prepare('INSERT INTO threads (id, title) VALUES (?, ?)').run('t-rt', `token ${refreshTok} end`);
    db.prepare('INSERT INTO threads (id, title) VALUES (?, ?)').run('t-q', `raw ${quoted} end`);
    db.prepare('INSERT INTO threads (id, title) VALUES (?, ?)').run('t-leaf', `leaf ${leaf12} end`);
    // Bytes in a column: one holding a vault value is withheld, one without goes out as base64.
    db.prepare('INSERT INTO threads (id, title) VALUES (?, ?)').run('t-blob', Buffer.concat([Buffer.from([0, 9]), Buffer.from(planted), Buffer.from([7])]));
    db.prepare('INSERT INTO threads (id, title) VALUES (?, ?)').run('t-blob-ok', Buffer.from([0, 9, 8, 7]));
    db.prepare('INSERT INTO threads (id, title) VALUES (?, ?)').run('t-j1', `{"v":"${forms.quotedJsonOnce}"}`);
    db.prepare('INSERT INTO threads (id, title) VALUES (?, ?)').run('t-j2', `"{\\"v\\":\\"${forms.quotedJsonTwice}\\"}"`);
    db.prepare('INSERT INTO threads (id, title) VALUES (?, ?)').run('t-b64', `b64 ${forms.shortB64} end`);
    db.prepare('INSERT INTO threads (id, title) VALUES (?, ?)').run('t-b64u', `b64 ${forms.shortB64url} end`);
    db.prepare('INSERT INTO threads (id, title) VALUES (?, ?)').run('t-url', `https://x.example/?q=${forms.quotedUrl}`);
    db.prepare(`INSERT INTO workflow_grants (id, workflow_id, contract_json, accepted_by, accepted_at, checksum, binding, trigger_id, cron, bound_params_json, after_untrusted)
      VALUES ('g1', 'w1', '{}', 'owner', '2026-11-09', ?, 'b', 'tr', '* * * * *', '{}', 0)`).run(keyedChecksum);
    db.prepare(`INSERT INTO triggers (id, title, source, effect, created_by, text_by) VALUES ('tr-text', 'Weekly', 'cron', 'run_agent', ?, ?)`)
      .run('mandate:helper@example.invalid', 'mandate:helper@example.invalid');
    engine.close();

    const history = new RunHistory(join(dir, 'history.db'), vaultKey);
    const runId = history.insertRun({ taskText: `summarise the report and use ${planted}`, modelTier: 'balanced', modelId: 'm' });
    history.insertToolCall({ runId, toolName: 'http', inputJson: JSON.stringify({ token: planted }), outputJson: JSON.stringify({ body: 'tool output visible' }), durationMs: 1, sequenceOrder: 0 });
    history.close();

    mkdirSync(join(dir, 'memory'), { recursive: true });
    writeFileSync(join(dir, 'memory', 'notes.md'), 'memory note visible');
    // A vault value inside an ordinary text file, under a harmless name: masked.
    writeFileSync(join(dir, 'memory', 'plain.md'), `note mentions ${planted} and ${refreshTok} here`);
    // A credential's name inside an included directory: skipped and listed, never copied.
    writeFileSync(join(dir, 'memory', '.env'), `LYNOX_VAULT_KEY=${planted}`);
    mkdirSync(join(dir, 'workspace', 'out'), { recursive: true });
    writeFileSync(join(dir, 'workspace', 'out', 'report.md'), '# Quarterly');
    writeFileSync(join(dir, 'workspace', 'vault.key'), planted);
    // Credential-shaped names, case-insensitive: skipped and listed.
    writeFileSync(join(dir, 'workspace', 'Vault.KEY'), planted);
    writeFileSync(join(dir, 'workspace', '.env.bak'), planted);
    // Not text (a NUL byte): a vault value inside is found by the byte scan and the file withheld;
    // one without is copied as it is and listed as not masked.
    writeFileSync(join(dir, 'workspace', 'dump.bin'), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(planted), Buffer.from([0])]));
    writeFileSync(join(dir, 'workspace', 'eight.bin'), Buffer.concat([Buffer.from([0, 1]), Buffer.from(eight), Buffer.from([0])]));
    writeFileSync(join(dir, 'workspace', 'image.bin'), Buffer.concat([Buffer.from([0, 1, 2, 3, 255]), Buffer.from(tiny)]));
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ provider: 'anthropic', api_key: plantedConfig }));

    const r = runCommand(dir, vaultKey);
    if (r.status !== 0) throw new Error(`export command failed (${String(r.status)}): ${r.stderr}`);
    first = JSON.parse(r.stdout.trim()) as typeof first;
    const t = spawnSync('tar', ['-xf', first.path, '-C', out]);
    if (t.status !== 0) throw new Error(`tar failed: ${t.stderr.toString()}`);
  }, 180_000);

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  });

  it('stages the archive under export-staging and answers with its path, never with content', () => {
    expect(first.dir.startsWith(join(dir, EXPORT_STAGING_DIR, ARCHIVE_DIR_PREFIX))).toBe(true);
    expect(existsSync(first.path)).toBe(true);
    expect(first.size).toBe(statSync(first.path).size);
  });

  it('puts the README first and the manifest last', () => {
    const list = spawnSync('tar', ['-tf', first.path], { encoding: 'utf8' }).stdout.trim().split('\n');
    expect(list[0]).toBe(README_NAME);
    expect(list[list.length - 1]).toBe(MANIFEST_NAME);
  });

  it('control: the generic patterns alone do not mask the base64 form, so only its own form can', () => {
    expect(maskSecretsAndPatterns(`b64 ${forms.shortB64} end`, [])).toBe(`b64 ${forms.shortB64} end`);
    expect(maskSecretsAndPatterns(`b64 ${forms.shortB64url} end`, [])).toBe(`b64 ${forms.shortB64url} end`);
    expect(forms.shortB64).not.toBe(forms.shortB64url);
  });

  it('positive control: the scan finds every planted form in the source data dir it reads from', () => {
    const source = filesUnder(dir).filter(f => !f.rel.startsWith(`${EXPORT_STAGING_DIR}/`));
    for (const [name, form] of Object.entries(forms)) {
      expect(source.some(f => f.bytes.includes(Buffer.from(form))), name).toBe(true);
    }
    expect(source.some(f => f.bytes.includes(Buffer.from('enc:'))), 'enc:').toBe(true);
  });

  it('holds neither a vault value in any form nor any stored ciphertext anywhere in the archive (byte witness)', () => {
    const all = filesUnder(out);
    expect(all.length).toBeGreaterThan(5);
    for (const f of all) {
      for (const [name, form] of Object.entries(forms)) expect(f.bytes.includes(Buffer.from(form)), `${name} in ${f.rel}`).toBe(false);
      expect(f.bytes.includes(Buffer.from('enc:')), f.rel).toBe(false);
    }
  });

  it('holds no vault value in any form inside the decoded records either (the JSONL escapes what it writes)', () => {
    const strings: string[] = [];
    const collect = (v: unknown): void => {
      if (typeof v === 'string') strings.push(v);
      else if (Array.isArray(v)) v.forEach(collect);
      else if (v !== null && typeof v === 'object') Object.values(v).forEach(collect);
    };
    const parts = filesUnder(join(out, 'stores')).filter(f => f.rel.endsWith('.jsonl'));
    for (const f of parts) for (const line of f.bytes.toString('utf8').split('\n')) if (line !== '') collect(JSON.parse(line));
    // Positive control: the decoded records are the ones that carried the planted rows.
    expect(strings.some(v => v.startsWith('b64 ') && v.endsWith(' end'))).toBe(true);
    for (const v of strings) {
      for (const [name, form] of Object.entries(forms)) expect(v.includes(form), `${name} in a record`).toBe(false);
    }
  });

  it('withholds a byte column that holds a vault value and exports one that does not, as base64', () => {
    const rows = readFileSync(join(out, 'stores', 'engine.db', 'threads.jsonl'), 'utf8').split('\n').filter(Boolean)
      .map(l => JSON.parse(l) as { id: string; title: unknown });
    expect(rows.find(r => r.id === 't-blob')?.title).toBe(WITHHELD_SECRET_MARKER);
    expect(rows.find(r => r.id === 't-blob-ok')?.title).toEqual({ base64: Buffer.from([0, 9, 8, 7]).toString('base64') });
    const manifest = JSON.parse(readFileSync(join(out, MANIFEST_NAME), 'utf8')) as ArchiveManifest;
    const threads = manifest.stores.find(s => s.store === 'engine.db')?.tables.find(t => t.table === 'threads');
    expect(threads?.withheld).toBeGreaterThanOrEqual(1);
  });

  it('masks a vault value inside an ordinary text file, withholds a non-text file holding one, and lists the rest as not masked', () => {
    expect(readFileSync(join(out, 'memory', 'plain.md'), 'utf8')).toContain('note mentions');
    const manifest = JSON.parse(readFileSync(join(out, MANIFEST_NAME), 'utf8')) as ArchiveManifest;
    expect(existsSync(join(out, 'workspace', 'dump.bin'))).toBe(false);
    expect([...(manifest.workspace.held_back_secret ?? [])].sort()).toEqual(['dump.bin', 'eight.bin']);
    expect(manifest.workspace.skipped).toContain('dump.bin');
    expect(existsSync(join(out, 'workspace', 'image.bin'))).toBe(true);
    // Holds the two-character secret: too short to withhold it over, so it is copied and listed.
    expect(manifest.workspace.not_masked).toEqual(['image.bin']);
  });

  it('reads the run history in plain text, masked, with its tool calls', () => {
    const runs = readJsonl(join(out, 'stores', 'history.db', 'runs.jsonl'));
    expect(runs).toHaveLength(1);
    expect(String(runs[0]!['task_text'])).toContain('summarise the report and use');
    const calls = readJsonl(join(out, 'stores', 'history.db', 'run_tool_calls.jsonl'));
    expect(String(calls[0]!['output_json'])).toContain('tool output visible');
  });

  it('decrypts a value under the store key in a column the map does not list, and marks one that does not decrypt', () => {
    const threads = readJsonl(join(out, 'stores', 'engine.db', 'threads.jsonl'));
    const byId = new Map(threads.map(t => [t['id'], t['title']]));
    expect(byId.get('t-enc')).toBe('thread title readable');
    expect(byId.get('t-bad')).toBe(UNDECRYPTABLE_MARKER);
    const manifest = JSON.parse(readFileSync(join(out, MANIFEST_NAME), 'utf8')) as ArchiveManifest;
    const part = manifest.stores.find(s => s.store === 'engine.db')!.tables.find(t => t.table === 'threads')!;
    expect(part.undecryptable).toBe(1);
    expect(manifest.may_be_incomplete).toBe(true);
  });

  it('carries who wrote a plan\'s text as it carries who created the plan, in the same row', () => {
    const triggers = readJsonl(join(out, 'stores', 'engine.db', 'triggers.jsonl'));
    const row = triggers.find((t) => t['id'] === 'tr-text');
    expect(row).toMatchObject({ created_by: 'mandate:helper@example.invalid', text_by: 'mandate:helper@example.invalid' });
  });

  it('strips a keyed digest column', () => {
    const grants = readJsonl(join(out, 'stores', 'engine.db', 'workflow_grants.jsonl'));
    expect(grants).toHaveLength(1);
    expect('checksum' in grants[0]!).toBe(false);
    expect(JSON.stringify(grants)).not.toContain(keyedChecksum);
  });

  it('skips and lists a file with a credential\'s name, in an included directory and in the workspace', () => {
    expect(existsSync(join(out, 'memory', 'notes.md'))).toBe(true);
    expect(existsSync(join(out, 'memory', '.env'))).toBe(false);
    expect(readFileSync(join(out, 'workspace', 'out', 'report.md'), 'utf8')).toBe('# Quarterly');
    expect(existsSync(join(out, 'workspace', 'vault.key'))).toBe(false);
    expect(existsSync(join(out, 'workspace', 'Vault.KEY'))).toBe(false);
    expect(existsSync(join(out, 'workspace', '.env.bak'))).toBe(false);
    const manifest = JSON.parse(readFileSync(join(out, MANIFEST_NAME), 'utf8')) as ArchiveManifest;
    expect(manifest.directories.find(d => d.directory === 'memory')!.skipped).toContain('.env');
    expect(manifest.workspace.skipped).toEqual(expect.arrayContaining(['vault.key', 'Vault.KEY', '.env.bak']));
  });

  it('carries the settings redacted, under a name that is not config.json, and the secret names without values', () => {
    expect(existsSync(join(out, 'config.json'))).toBe(false);
    const config = JSON.parse(readFileSync(join(out, 'config.redacted.json'), 'utf8')) as Record<string, unknown>;
    expect(config['provider']).toBe('anthropic');
    expect(JSON.stringify(config)).not.toContain(plantedConfig);
    expect(JSON.parse(readFileSync(join(out, 'secret-names.json'), 'utf8'))).toContain('CUSTOMER_TOKEN');
  });

  it('keeps the slot while the archive is staged: a second export is refused (exit 3), and --finish removes both', () => {
    expect(readSlot(dir)?.holder).toBe('command');
    const second = runCommand(dir, vaultKey);
    expect(second.status).toBe(3);
    const fin = runCommand(dir, vaultKey, ['--finish', `--job=${first.job}`, `--dir=${first.dir}`]);
    expect(fin.status).toBe(0);
    expect(existsSync(first.dir)).toBe(false);
    expect(readSlot(dir)).toBeNull();
  }, 180_000);

  it('--finish refuses a directory that is not a staged archive of this data dir, and another job\'s archive', () => {
    const fin = runCommand(dir, vaultKey, ['--finish', '--job=x', `--dir=${join(dir, 'memory')}`]);
    expect(fin.status).toBe(2);
    expect(existsSync(join(dir, 'memory', 'notes.md'))).toBe(true);
    const other = join(dir, EXPORT_STAGING_DIR, `${ARCHIVE_DIR_PREFIX}someone-else-abc`);
    mkdirSync(other, { recursive: true });
    const wrongJob = runCommand(dir, vaultKey, ['--finish', '--job=mine', `--dir=${other}`]);
    expect(wrongJob.status).toBe(2);
    expect(existsSync(other)).toBe(true);
    rmSync(other, { recursive: true, force: true });
  }, 60_000);
});

describe('the export command without the vault key that opens the vault', () => {
  let dir: string;
  const vaultKey = `vk-${randomBytes(16).toString('hex')}`;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-export-key-'));
    const vault = new SecretVault({ path: join(dir, 'vault.db'), masterKey: vaultKey });
    vault.set('CUSTOMER_TOKEN', `v${randomBytes(12).toString('hex')}`);
    vault.close();
    new EngineDb(join(dir, 'engine.db'), vaultKey).close();
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('refuses with exit 5 and stages nothing when the key is missing', () => {
    const r = runCommand(dir, '');
    expect(r.status).toBe(5);
    expect(r.stderr).toContain('vault key is missing');
    expect(stagedExportDirs(dir)).toEqual([]);
    expect(readSlot(dir)).toBeNull();
  }, 120_000);

  it('refuses with exit 5 and stages nothing when the key does not open the vault', () => {
    const r = runCommand(dir, `wrong-${randomBytes(8).toString('hex')}`);
    expect(r.status).toBe(5);
    expect(r.stderr).toContain('does not open the vault');
    expect(stagedExportDirs(dir)).toEqual([]);
    expect(readSlot(dir)).toBeNull();
  }, 120_000);

  it('reads the key from the data dir\'s .env (0600) as the entrypoint does, when the environment has none', () => {
    writeFileSync(join(dir, '.env'), `LYNOX_VAULT_KEY=${vaultKey}\n`, { mode: 0o600 });
    const r = runCommand(dir, '');
    expect(r.status).toBe(0);
    const res = JSON.parse(r.stdout.trim()) as { job: string; dir: string };
    expect(runCommand(dir, '', ['--finish', `--job=${res.job}`, `--dir=${res.dir}`]).status).toBe(0);
  }, 120_000);
});

describe('the export command beside an engine with the shell sidecar', () => {
  let dir: string;
  const vaultKey = `vk-${randomBytes(16).toString('hex')}`;
  const SOCKET = '/run/lynox-exec/exec.sock';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-export-sidecar-'));
    const engine = new EngineDb(join(dir, 'engine.db'), vaultKey);
    engine.getDb().prepare('INSERT INTO threads (id, title) VALUES (?, ?)').run('t-1', 'a chat title');
    engine.close();
    mkdirSync(join(dir, 'workspace'));
    writeFileSync(join(dir, 'workspace', 'left.md'), 'a file found by name');
  });
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
  const withDirFd = <T>(run: (fd: number) => T): T => {
    const fd = openSync(join(dir, 'workspace'), 'r');
    try { return run(fd); } finally { closeSync(fd); }
  };
  const refuses = (shell: Shell): void => {
    const r = runCommand(dir, vaultKey, [], shell);
    expect(r.status, r.stderr).toBe(1);
    expect(r.stderr).toContain('ShellIsolationError');
    expect(r.stdout).toBe('');
    expect(stagedExportDirs(dir)).toEqual([]);
    expect(readSlot(dir)).toBeNull();
  };

  it('with the socket variable and no workspace handle: exports the stores, leaves the workspace out, and says so', () => {
    const r = runCommand(dir, vaultKey, [], { socket: SOCKET });
    expect(r.status, r.stderr).toBe(0);
    const staged = JSON.parse(r.stdout.trim()) as { job: string; dir: string; path: string; may_be_incomplete: boolean };
    const member = (name: string): string => spawnSync('tar', ['-xOf', staged.path, name], { encoding: 'utf8' }).stdout;
    expect(member('stores/engine.db/threads.jsonl')).toContain('a chat title');
    const manifest = JSON.parse(member(MANIFEST_NAME)) as ArchiveManifest;
    expect(manifest.workspace).toMatchObject({ present: true, files: [], may_be_incomplete: true, omitted: { reason: 'sidecar', source: 'control-plane' } });
    expect(staged.may_be_incomplete).toBe(true);
    expect(spawnSync('tar', ['-tf', staged.path], { encoding: 'utf8' }).stdout).not.toMatch(/^workspace\//m);
    expect(member(README_NAME)).toContain('workspace/: not in this archive');
    expect(runCommand(dir, vaultKey, ['--finish', `--job=${staged.job}`, `--dir=${staged.dir}`], { socket: SOCKET }).status).toBe(0);
  }, 120_000);

  it('still refuses an empty socket variable, and a workspace handle without the socket', () => {
    refuses({ socket: ' ' });
    withDirFd((fd3) => refuses({ fd3 }));
  }, 120_000);

  it('with both the socket and a directory as the handle, takes the start check, which refuses here', () => {
    withDirFd((fd3) => refuses({ socket: SOCKET, fd3 }));
  }, 120_000);

  it('changes nothing for another entry: the engine and a direct write of the workspace refuse in the same environment', () => {
    const at = (name: string): string => JSON.stringify(join(import.meta.dirname, name));
    const run = (code: string): { status: number | null; stdout: string; stderr: string } =>
      spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
        const refused = async (f) => { try { await f(); return 'went on'; } catch (e) { return e.name; } };
        ${code}`], childOptions(dir, vaultKey, { socket: SOCKET }));
    const engine = run(`const { Engine } = await import(${at('engine.ts')}); console.log(await refused(() => new Engine({})));`);
    expect(engine.stdout.trim(), engine.stderr).toBe('ShellIsolationError');
    const archive = run(`const { appendWorkspace } = await import(${at('workspace-export.ts')}); console.log(await refused(() => appendWorkspace(null, ${JSON.stringify(dir)}, '')));`);
    expect(archive.stdout.trim(), archive.stderr).toBe('ShellIsolationError');
  }, 120_000);
});

describe('the export slot', () => {
  let dir: string;
  afterEach(() => { if (dir !== undefined) rmSync(dir, { recursive: true, force: true }); });

  it('is taken once, refused while held, and given back only by its holder', () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-slot-'));
    const a = acquireSlot(dir, 'export', 'http');
    expect(a.ok).toBe(true);
    const b = acquireSlot(dir, 'erasure', 'http');
    expect(b.ok).toBe(false);
    if (!b.ok) expect(b.held.kind).toBe('export');
    expect(releaseSlotByJob(dir, 'someone-else')).toBe(false);
    expect(readSlot(dir)).not.toBeNull();
    if (a.ok) a.slot.release();
    expect(readSlot(dir)).toBeNull();
    expect(acquireSlot(dir, 'erasure', 'http').ok).toBe(true);
  });

  it('is stale past its TTL and broken by the next taker', () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-slot-'));
    const t0 = 1_000_000_000_000;
    expect(acquireSlot(dir, 'export', 'command', { now: t0 }).ok).toBe(true);
    expect(readSlot(dir, t0 + EXPORT_SLOT_TTL_MS - 1)).not.toBeNull();
    expect(readSlot(dir, t0 + EXPORT_SLOT_TTL_MS + 1)).toBeNull();
    expect(acquireSlot(dir, 'export', 'http', { now: t0 + EXPORT_SLOT_TTL_MS + 1 }).ok).toBe(true);
  });

  it('a heartbeat keeps a slow holder live past the TTL; without it the slot goes stale (control)', () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-slot-'));
    const t0 = 1_000_000_000_000;
    const a = acquireSlot(dir, 'export', 'http', { now: t0 });
    if (!a.ok) throw new Error('fixture');
    expect(a.slot.refresh(t0 + EXPORT_SLOT_TTL_MS - 1000)).toBe(true);
    expect(readSlot(dir, t0 + EXPORT_SLOT_TTL_MS + 1000)).not.toBeNull();
    expect(readSlot(dir, t0 + 2 * EXPORT_SLOT_TTL_MS)).toBeNull();
    a.slot.release();
    expect(a.slot.refresh()).toBe(false);
  });

  it('reads a garbled lock as held until it is older than the export TTL', () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-slot-'));
    const path = join(dir, EXPORT_SLOT_FILE);
    writeFileSync(path, 'half written');
    expect(acquireSlot(dir, 'erasure', 'http').ok).toBe(false);
    const old = (Date.now() - EXPORT_SLOT_TTL_MS - 60_000) / 1000;
    utimesSync(path, old, old);
    expect(acquireSlot(dir, 'erasure', 'http').ok).toBe(true);
  });

  it('the boot sweep removes a slot the HTTP API held before it started, and leaves the export command\'s', () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-slot-'));
    const started = Date.now();
    expect(acquireSlot(dir, 'export', 'http', { now: started - 1000 }).ok).toBe(true);
    expect(sweepSlot(dir, started)).toBe(true);
    expect(readSlot(dir)).toBeNull();
    expect(acquireSlot(dir, 'export', 'command', { now: started - 1000 }).ok).toBe(true);
    expect(sweepSlot(dir, started)).toBe(false);
    expect(readSlot(dir)?.holder).toBe('command');
  });
});

describe('prepareArchive', () => {
  let dir: string;
  afterEach(() => {
    _setFreeBytesForTesting(null);
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  });
  const noKeys = { engine: null, history: null };
  const opts = (slot: Parameters<typeof prepareArchive>[1]['slot']): Parameters<typeof prepareArchive>[1] =>
    ({ slot, keys: noKeys, guard: { mask: t => t, holds: () => false, maxNeedle: 0 }, config: null, secretNames: [], isolation: { kind: 'local' } });

  it('refuses before a snapshot that would take the disk below the floor, and leaves no staged archive', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-space-'));
    new EngineDb(join(dir, 'engine.db')).close();
    _setFreeBytesForTesting(() => 1024);
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    await expect(prepareArchive(dir, opts(taken.slot))).rejects.toBeInstanceOf(ExportSpaceError);
    expect(stagedExportDirs(dir)).toEqual([]);
  });

  it('refuses before copying a part into the tar that would take the disk below the floor', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-part-space-'));
    new EngineDb(join(dir, 'engine.db')).close();
    // Room for the snapshot (the first look), none for anything after it: the part's move is refused.
    let looks = 0;
    _setFreeBytesForTesting(() => (looks++ === 0 ? 1024 * 1024 * 1024 : 1024));
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    await expect(prepareArchive(dir, opts(taken.slot))).rejects.toBeInstanceOf(ExportSpaceError);
    expect(looks).toBeGreaterThan(1);
    expect(stagedExportDirs(dir)).toEqual([]);
  });

  it('opens a file only when its real path is inside the directory it was walked from', () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-open-'));
    const root = join(dir, 'memory');
    const outside = join(dir, 'outside');
    mkdirSync(root);
    mkdirSync(outside);
    writeFileSync(join(outside, 'secret.txt'), 'outside');
    writeFileSync(join(root, 'inside.txt'), 'inside');
    // A directory inside the root swapped for a link to a directory outside it.
    symlinkSync(outside, join(root, 'swapped'));
    const rootReal = realpathSync(root);
    const insideFd = openVerified(join(root, 'inside.txt'), rootReal, statSync(join(root, 'inside.txt')).ino);
    expect(insideFd).not.toBeNull();
    if (insideFd !== null) closeSync(insideFd);
    expect(openVerified(join(root, 'swapped', 'secret.txt'), rootReal, statSync(join(outside, 'secret.txt')).ino)).toBeNull();
    // Where the opened file's path cannot be read back (off Linux), the file is refused, not read.
    expect(openVerified(join(root, 'inside.txt'), rootReal, statSync(join(root, 'inside.txt')).ino, () => null)).toBeNull();
    // The root itself: the walk resolves it only when it is still the directory it looked at.
    expect(resolvesTo(rootReal, statSync(root).ino)).toBe(true);
    expect(resolvesTo(rootReal, statSync(outside).ino)).toBe(false);
    // The file the walk saw replaced by another one: refused by its inode.
    expect(openVerified(join(root, 'inside.txt'), rootReal, statSync(join(root, 'inside.txt')).ino + 1)).toBeNull();
  });

  it('keeps the slot alive while it stages (a heartbeat) and refreshes it once at the end', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-beat-'));
    new EngineDb(join(dir, 'engine.db')).close();
    // Each file yields a turn and looks at the free space, which the probe below makes slow.
    mkdirSync(join(dir, 'memory'));
    for (let i = 0; i < 6; i++) writeFileSync(join(dir, 'memory', `n${String(i)}.md`), 'note');
    for (const [heartbeatMs, atLeast] of [[1, 2], [3_600_000, 1]] as const) {
      const taken = acquireSlot(dir, 'export', 'command');
      if (!taken.ok) throw new Error('fixture');
      let refreshes = 0;
      const counted = { ...taken.slot, info: taken.slot.info, release: () => taken.slot.release(), refresh: (n?: number) => { refreshes++; return taken.slot.refresh(n); } };
      // A slow staging step: the interval fires while the stores are read.
      _setFreeBytesForTesting(() => { const until = Date.now() + 5; while (Date.now() < until) { /* spin */ } return 1024 * 1024 * 1024; });
      const res = await prepareArchive(dir, { ...opts(counted), heartbeatMs });
      _setFreeBytesForTesting(null);
      if (heartbeatMs === 1) expect(refreshes, 'with a short beat').toBeGreaterThanOrEqual(atLeast);
      else expect(refreshes, 'the end refresh alone').toBe(1);
      removeArchive(res.dir);
      taken.slot.release();
    }
  });

  it('refuses without the live export slot', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-slot-'));
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    taken.slot.release();
    await expect(prepareArchive(dir, opts(taken.slot))).rejects.toThrow(/slot/);
  });

  it('carries a datastore table with its registry row, and refuses to guess at one without', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-ds-'));
    const db = new Database(join(dir, 'datastore.db'));
    db.exec(`CREATE TABLE ds_collections (name TEXT PRIMARY KEY, scope_type TEXT, scope_id TEXT, schema_json TEXT, unique_key TEXT, record_count INTEGER, created_at TEXT, updated_at TEXT);
      INSERT INTO ds_collections (name, schema_json, created_at, updated_at) VALUES ('leads', '{}', 'x', 'x');
      CREATE TABLE ds_leads (email TEXT); INSERT INTO ds_leads VALUES ('a@example.test');
      CREATE TABLE ds_orphan (v TEXT); INSERT INTO ds_orphan VALUES ('orphan row');`);
    db.close();
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    const prepared = await prepareArchive(dir, opts(taken.slot));
    const store = prepared.manifest.stores.find(s => s.store === 'datastore.db')!;
    expect(store.tables.map(t => t.table).sort()).toEqual(['ds_collections', 'ds_leads']);
    expect(store.undecided).toEqual(['ds_orphan']);
    expect(prepared.manifest.may_be_incomplete).toBe(true);
    const list = spawnSync('tar', ['-tf', prepared.path], { encoding: 'utf8' }).stdout;
    expect(list).not.toContain('ds_orphan');
  });

  it('names the datastore\'s own stamp bookkeeping as not carried, so a real datastore exports complete', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-ds-stamps-'));
    const ds = new DataStore(join(dir, 'datastore.db'));
    ds.createCollection({ name: 'leads', scope: { type: 'global', id: 'global' }, columns: [{ name: 'email', type: 'string' }] }, { kind: 'owner' });
    ds.close();
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    const prepared = await prepareArchive(dir, opts(taken.slot));
    const store = prepared.manifest.stores.find(s => s.store === 'datastore.db')!;
    expect(store.undecided).toEqual([]);
    expect(store.not_included.map(n => n.table)).toEqual(['collection_stamps', 'stamp_scrub_owed']);
    expect(store.tables.map(t => t.table).sort()).toEqual(['ds_collections', 'ds_leads']);
    const listing = spawnSync('tar', ['-tf', prepared.path], { encoding: 'utf8' }).stdout;
    expect(listing).not.toContain('collection_stamps');
    expect(listing).not.toContain('stamp_scrub_owed');
  });

  it('carries a stamped table and names it under store_connection_data, with what that means for the copy', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-ds-stamped-one-'));
    const ds = new DataStore(join(dir, 'datastore.db'));
    ds.createCollection({ name: 'shop_report', scope: { type: 'global', id: 'global' }, columns: [{ name: 'email', type: 'string' }] }, { kind: 'owner' });
    ds.insertRecords({ collection: 'shop_report', records: [{ email: 'shop@example.invalid' }], stamp: { grants: null, runId: null, writtenBy: null, untrusted: false } }, { kind: 'owner' });
    const raw = (ds as unknown as { db: Database.Database }).db;
    raw.prepare('INSERT INTO collection_stamps (collection, stamp_json) VALUES (?, ?)').run('shop_report', JSON.stringify([{ kind: 'api', connectionId: 'c1', host: 'acme.myshopify.com' }]));
    ds.close();
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    const prepared = await prepareArchive(dir, opts(taken.slot));
    const store = prepared.manifest.stores.find(s => s.store === 'datastore.db')!;
    expect(store.tables.map(t => t.table).sort()).toEqual(['ds_collections', 'ds_shop_report']);
    expect(store.not_included.map(n => n.table)).toEqual(['collection_stamps', 'stamp_scrub_owed']);
    expect(store.from_store_connections).toEqual(['ds_shop_report']);
    expect(prepared.manifest.store_connection_data).toEqual({ note: STORE_CONNECTION_EXPORT_NOTE, tables: ['datastore.db/ds_shop_report'], directories: [] });
    expect(spawnSync('tar', ['-xOf', prepared.path, 'stores/datastore.db/ds_shop_report.jsonl'], { encoding: 'utf8' }).stdout).toContain('shop@example.invalid');
    expect(spawnSync('tar', ['-xOf', prepared.path, README_NAME], { encoding: 'utf8' }).stdout).toContain(STORE_CONNECTION_EXPORT_NOTE);
  });

  /** A chat contained for a store connection, with a message, a run, and a list job it ran. */
  function containedFixture(root: string): { thread: string; run: string; bulk: string; other: string } {
    const engine = new EngineDb(join(root, 'engine.db'));
    const db = engine.getDb();
    db.prepare(`INSERT INTO bulk_runs (id, rule_hash, target_system, undo, phase) VALUES ('shop-bulk', 'h', 'workspace', 'restorable', 'approved')`).run();
    const contain = db.prepare(`INSERT INTO contained (container_kind, container_id, kind, connection_id, first_at) VALUES (?, ?, 'api', 'c1', datetime('now'))`);
    contain.run('thread', 'shop-chat');
    contain.run('bulk_run', 'shop-bulk');
    engine.close();
    const history = new RunHistory(join(root, 'history.db'), null);
    // Where the thread store keeps live chats: history.db.
    const threads = new ThreadStore(history.getDb());
    for (const id of ['shop-chat', 'plain-chat']) threads.createThread(id, { title: id });
    const run = history.insertRun({ sessionId: 'shop-chat', taskText: 'read the catalog', modelTier: 'balanced', modelId: 'm' });
    history.insertRun({ sessionId: 'plain-chat', taskText: 'hello', modelTier: 'balanced', modelId: 'm' });
    new ContainmentMirror(history.getDb()).write('shop-chat', { kind: 'api', connectionId: 'c1' });
    history.close();
    return { thread: 'shop-chat', run, bulk: 'shop-bulk', other: 'plain-chat' };
  }

  it('leaves no store connection snapshot behind for the space check of a later store', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-contained-space-'));
    containedFixture(dir);
    new DataStore(join(dir, 'datastore.db')).close();
    // Each space check sees the staging directory as it is at that moment.
    const seen: string[][] = [];
    _setFreeBytesForTesting((p) => { seen.push(readdirSync(p).filter((n) => n.endsWith('.snapshot')).sort()); return 1024 ** 4; });
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    const prepared = await prepareArchive(dir, opts(taken.slot));
    // While history.db is written, engine.db's snapshot is gone: the export needs no more room
    // than it did before the containers were named.
    const duringHistory = seen.filter((names) => names.includes('history.db.snapshot'));
    expect(duringHistory.length).toBeGreaterThan(0);
    for (const names of duringHistory) expect(names).toEqual(['history.db.snapshot']);
    const duringDatastore = seen.filter((names) => names.includes('datastore.db.snapshot'));
    expect(duringDatastore.length).toBeGreaterThan(0);
    for (const names of duringDatastore) expect(names).toEqual(['datastore.db.snapshot']);
    // And the containers were still read.
    expect(prepared.manifest.store_connection_data?.containers?.threads).toEqual(['shop-chat']);
  });

  it('fails closed when the ids of engine.db cannot be copied', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-contained-noids-'));
    containedFixture(dir);
    const engine = new EngineDb(join(dir, 'engine.db'));
    engine.getDb().exec('DROP TABLE containment_erasures');
    engine.close();
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    expect((await prepareArchive(dir, opts(taken.slot))).manifest.store_connection_data?.containers_unknown).toBe(CONTAINERS_UNKNOWN);
  });

  it('fails closed when the ids of engine.db cannot be copied and only a list job was contained', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-contained-noids-bulk-'));
    const engine = new EngineDb(join(dir, 'engine.db'));
    const db = engine.getDb();
    db.prepare(`INSERT INTO bulk_runs (id, rule_hash, target_system, undo, phase) VALUES ('shop-bulk', 'h', 'workspace', 'restorable', 'approved')`).run();
    db.prepare(`INSERT INTO contained (container_kind, container_id, kind, connection_id, first_at) VALUES ('bulk_run', 'shop-bulk', 'api', 'c1', datetime('now'))`).run();
    db.exec('DROP TABLE containment_erasures');
    engine.close();
    // history.db records no contained chat, so only engine.db could name the list job.
    new RunHistory(join(dir, 'history.db'), null).close();
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    expect((await prepareArchive(dir, opts(taken.slot))).manifest.store_connection_data?.containers_unknown).toBe(CONTAINERS_UNKNOWN);
  });

  it('tells the owner in plain sentences which kinds of container may hold such data', () => {
    expect(CONTAINERS_UNKNOWN).toBe('lynox could not read which chats, list jobs, runs and workflows read data through a store connection. Any of them in this archive may hold such data.');
  });

  it('names the chats, list jobs and runs of a store connection by id and still carries their rows', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-contained-'));
    const f = containedFixture(dir);
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    const prepared = await prepareArchive(dir, opts(taken.slot));
    expect(prepared.manifest.store_connection_data).toEqual({
      note: STORE_CONNECTION_EXPORT_NOTE, tables: [], directories: [],
      containers: { threads: [f.thread], bulk_runs: [f.bulk], runs: [f.run], workflow_runs: [], workflows: [] },
    });
    // Named, not left out: the rows are in the parts.
    expect(spawnSync('tar', ['-xOf', prepared.path, 'stores/history.db/threads.jsonl'], { encoding: 'utf8' }).stdout).toContain(f.thread);
    expect(spawnSync('tar', ['-xOf', prepared.path, 'stores/engine.db/bulk_runs.jsonl'], { encoding: 'utf8' }).stdout).toContain(f.bulk);
    expect(spawnSync('tar', ['-xOf', prepared.path, 'stores/history.db/runs.jsonl'], { encoding: 'utf8' }).stdout).toContain(f.run);
    // Ids only: no content of the chat or its run in the manifest.
    expect(JSON.stringify(prepared.manifest.store_connection_data)).not.toContain('read the catalog');
    expect(spawnSync('tar', ['-xOf', prepared.path, README_NAME], { encoding: 'utf8' }).stdout).toContain('by id, the chats, list jobs, runs and workflows');
    // The snapshots it read the containers from are gone.
    expect(readdirSync(prepared.dir).filter((n) => n.endsWith('.snapshot'))).toEqual([]);
  });

  it('names exactly the set the erasure of each connection takes', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-contained-same-'));
    containedFixture(dir);
    const engine = new EngineDb(join(dir, 'engine.db'));
    const history = new RunHistory(join(dir, 'history.db'), null);
    const mirror = new ContainmentMirror(history.getDb());
    const erasure = new ContainmentErasure({ db: engine.getDb(), mirror, apiStore: () => null, containment: () => null, secretStore: () => null });
    const one = erasure.containersOf('api', 'c1');
    const expected = threadErasureIds(history.getDb(), one.threads, one.bulkRuns);
    expect(containersOfAllConnections(engine.getDb(), mirror)).toEqual(one);
    engine.close();
    history.close();
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    const named = (await prepareArchive(dir, opts(taken.slot))).manifest.store_connection_data?.containers;
    expect(named).toEqual({
      threads: [...expected.threads], bulk_runs: [...expected.bulkRuns], runs: [...expected.runs],
      workflow_runs: [...expected.pipelines], workflows: [...expected.workflows],
    });
  });

  it('names a chat only history.db records as contained', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-contained-copy-'));
    new EngineDb(join(dir, 'engine.db')).close();
    const history = new RunHistory(join(dir, 'history.db'), null);
    new ThreadStore(history.getDb()).createThread('copy-chat', { title: 'x' });
    new ContainmentMirror(history.getDb()).write('copy-chat', { kind: 'api', connectionId: 'c2' });
    history.close();
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    expect((await prepareArchive(dir, opts(taken.slot))).manifest.store_connection_data?.containers?.threads).toEqual(['copy-chat']);
  });

  /** The chat deleted by its owner and the list job pruned; the runs and the audit rows stay. */
  function leaveRunsAndAudit(root: string, f: { thread: string; bulk: string }, erasure: 'done' | 'failed' | null, frozen?: string): void {
    const engine = new EngineDb(join(root, 'engine.db'));
    const db = engine.getDb();
    db.prepare('DELETE FROM bulk_runs WHERE id = ?').run(f.bulk);
    db.prepare(`INSERT INTO audit_log (ts, actor_kind, action, target, phase, correlation_id, run_id) VALUES (datetime('now'), 'agent', 'bulk.read', 'acme.example', 'done', 'c', ?)`).run(f.bulk);
    if (erasure !== null) {
      // As the mark stamps it: the containers it froze, unless a test hands in another list.
      db.prepare(`INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, released_at, deadline, done_at, containers_json)
        VALUES ('e1', 'api', 'c1', 'owner_remove', 'done', 9, ?, datetime('now', '+1 minute'), datetime('now', '+1 minute'), datetime('now', '+1 day'), ?, ?)`)
        .run(erasure, erasure === 'done' ? new Date(Date.now() + 60_000).toISOString() : null, frozen ?? JSON.stringify({ threads: [f.thread], bulkRuns: [f.bulk] }));
    }
    engine.close();
    const history = new RunHistory(join(root, 'history.db'), null);
    new ThreadStore(history.getDb()).deleteThread(f.thread);
    history.close();
  }

  it('still names a deleted chat while its runs are carried, and a pruned list job while its audit rows are', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-contained-left-'));
    const f = containedFixture(dir);
    leaveRunsAndAudit(dir, f, null);
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    const prepared = await prepareArchive(dir, opts(taken.slot));
    expect(prepared.manifest.store_connection_data?.containers).toEqual({ threads: [f.thread], bulk_runs: [f.bulk], runs: [f.run], workflow_runs: [], workflows: [] });
    expect(spawnSync('tar', ['-xOf', prepared.path, 'stores/engine.db/audit_log.jsonl'], { encoding: 'utf8' }).stdout).toContain(f.bulk);
  });

  it('names only what it carries: not a chat or list job of which no row is left', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-contained-gone-'));
    const f = containedFixture(dir);
    const engine = new EngineDb(join(dir, 'engine.db'));
    const contain = engine.getDb().prepare(`INSERT INTO contained (container_kind, container_id, kind, connection_id, first_at) VALUES (?, ?, 'api', 'c1', datetime('now'))`);
    // Recorded as contained, but no chat, message, run, list job or audit row of them remains.
    contain.run('thread', 'gone-chat');
    contain.run('bulk_run', 'gone-bulk');
    engine.close();
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    const containers = (await prepareArchive(dir, opts(taken.slot))).manifest.store_connection_data?.containers;
    expect(containers).toEqual({ threads: [f.thread], bulk_runs: [f.bulk], runs: [f.run], workflow_runs: [], workflows: [] });
  });

  it('still names them while the erasure of their connection has not finished', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-contained-failed-'));
    const f = containedFixture(dir);
    leaveRunsAndAudit(dir, f, 'failed');
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    expect((await prepareArchive(dir, opts(taken.slot))).manifest.store_connection_data?.containers?.threads).toEqual([f.thread]);
  });

  it('names neither the chat nor the list job once the erasure of their connection is done', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-contained-erased-'));
    const f = containedFixture(dir);
    // What the erasure leaves behind is modelled loosely here: `contained` and the chat's runs stay.
    leaveRunsAndAudit(dir, f, 'done');
    const engine = new EngineDb(join(dir, 'engine.db'));
    engine.getDb().prepare('DELETE FROM audit_log WHERE run_id = ?').run(f.bulk);
    expect(engine.getDb().prepare('SELECT COUNT(*) AS n FROM contained').get()).toEqual({ n: 2 });
    engine.close();
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    const prepared = await prepareArchive(dir, opts(taken.slot));
    expect(prepared.manifest.store_connection_data).toBeNull();
    expect(spawnSync('tar', ['-xOf', prepared.path, 'stores/history.db/threads.jsonl'], { encoding: 'utf8' }).stdout).not.toContain(f.thread);
    expect(spawnSync('tar', ['-xOf', prepared.path, 'stores/engine.db/bulk_runs.jsonl'], { encoding: 'utf8' }).stdout).not.toContain(f.bulk);
  });

  it('names a connection again that something was contained for after its erasure', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-contained-again-'));
    const f = containedFixture(dir);
    leaveRunsAndAudit(dir, f, 'done');
    const engine = new EngineDb(join(dir, 'engine.db'));
    engine.getDb().prepare(`INSERT INTO threads (id, title) VALUES ('later-chat', 'x')`).run();
    engine.getDb().prepare(`INSERT INTO contained (container_kind, container_id, kind, connection_id, first_at) VALUES ('thread', 'later-chat', 'api', 'c1', datetime('now', '+2 minutes'))`).run();
    engine.close();
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    // Only the chat contained since: the erased one keeps blanked runs, which hold no store data.
    expect((await prepareArchive(dir, opts(taken.slot))).manifest.store_connection_data?.containers?.threads).toEqual(['later-chat']);
  });

  it('names a chat contained in the same second the erasure of its connection finished', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-contained-same-second-'));
    const f = containedFixture(dir);
    leaveRunsAndAudit(dir, f, 'done');
    const engine = new EngineDb(join(dir, 'engine.db'));
    const db = engine.getDb();
    const doneAt = (db.prepare("SELECT done_at FROM containment_erasures WHERE id = 'e1'").get() as { done_at: string }).done_at;
    db.prepare(`INSERT INTO threads (id, title) VALUES ('same-second-chat', 'x')`).run();
    db.prepare(`INSERT INTO contained (container_kind, container_id, kind, connection_id, first_at) VALUES ('thread', 'same-second-chat', 'api', 'c1', ?)`).run(`${doneAt.slice(0, 19)}Z`);
    engine.close();
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    expect((await prepareArchive(dir, opts(taken.slot))).manifest.store_connection_data?.containers?.threads).toEqual(['same-second-chat']);
  });

  it('does not name a list job the finished erasure froze, while its audit and host-check rows are carried', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-contained-frozen-bulk-'));
    const f = containedFixture(dir);
    leaveRunsAndAudit(dir, f, 'done');
    const engine = new EngineDb(join(dir, 'engine.db'));
    engine.getDb().prepare(`INSERT INTO bulk_host_probes (host, method, kind, run_id, confirmed_by, confirmed_at) VALUES ('shop.example.invalid', 'PUT', 'products', ?, 'owner', datetime('now'))`).run(f.bulk);
    engine.close();
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    const prepared = await prepareArchive(dir, opts(taken.slot));
    // The archive still carries rows keyed by the job, so only the frozen list takes it off.
    expect(spawnSync('tar', ['-xOf', prepared.path, 'stores/engine.db/bulk_host_probes.jsonl'], { encoding: 'utf8' }).stdout).toContain(f.bulk);
    expect(prepared.manifest.store_connection_data?.containers_unknown).toBeUndefined();
    expect(prepared.manifest.store_connection_data?.containers?.bulk_runs ?? []).toEqual([]);
  });

  it.each([
    ['a list the mark never stamped', '{}'],
    ['a list without its list jobs', JSON.stringify({ threads: ['shop-chat'] })],
    ['a list with an id that is not a string', JSON.stringify({ threads: ['shop-chat', 7], bulkRuns: ['shop-bulk'] })],
    ['a list that is not JSON', '{threads'],
  ])('still names the containers of a finished erasure with %s', async (_what, frozen) => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-contained-unstamped-'));
    const f = containedFixture(dir);
    leaveRunsAndAudit(dir, f, 'done', frozen);
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    const containers = (await prepareArchive(dir, opts(taken.slot))).manifest.store_connection_data?.containers;
    expect(containers?.threads).toEqual([f.thread]);
    expect(containers?.bulk_runs).toEqual([f.bulk]);
  });

  it('takes off only what a finished erasure froze: an explicit empty list leaves both named', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-contained-empty-list-'));
    const f = containedFixture(dir);
    leaveRunsAndAudit(dir, f, 'done', JSON.stringify({ threads: [], bulkRuns: [] }));
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    const containers = (await prepareArchive(dir, opts(taken.slot))).manifest.store_connection_data?.containers;
    expect(containers?.threads).toEqual([f.thread]);
    expect(containers?.bulk_runs).toEqual([f.bulk]);
  });

  it('still names a pruned list job while a host it probed is carried', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-contained-probe-'));
    const f = containedFixture(dir);
    leaveRunsAndAudit(dir, f, null);
    const engine = new EngineDb(join(dir, 'engine.db'));
    const db = engine.getDb();
    db.prepare('DELETE FROM audit_log WHERE run_id = ?').run(f.bulk);
    db.prepare(`INSERT INTO bulk_host_probes (host, method, kind, run_id, confirmed_by, confirmed_at) VALUES ('shop.example.invalid', 'PUT', 'products', ?, 'owner', datetime('now'))`).run(f.bulk);
    engine.close();
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    const prepared = await prepareArchive(dir, opts(taken.slot));
    expect(prepared.manifest.store_connection_data?.containers?.bulk_runs).toEqual([f.bulk]);
    expect(spawnSync('tar', ['-xOf', prepared.path, 'stores/engine.db/bulk_host_probes.jsonl'], { encoding: 'utf8' }).stdout).toContain(f.bulk);
  });

  it('still names a deleted chat whose runs are gone while a memory it left is carried', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-contained-memory-'));
    const f = containedFixture(dir);
    leaveRunsAndAudit(dir, f, null);
    const history = new RunHistory(join(dir, 'history.db'), null);
    history.getDb().prepare('DELETE FROM runs WHERE session_id = ?').run(f.thread);
    history.close();
    new AgentMemoryDb(join(dir, 'agent-memory.db')).close();
    const memory = new Database(join(dir, 'agent-memory.db'));
    memory.prepare(`INSERT INTO memories (id, text, namespace, scope_type, scope_id, source_thread_id, created_at, updated_at) VALUES ('m1', 'prefers invoices by mail', 'knowledge', 'global', 'global', ?, datetime('now'), datetime('now'))`).run(f.thread);
    memory.close();
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    const prepared = await prepareArchive(dir, opts(taken.slot));
    expect(prepared.manifest.store_connection_data?.containers?.threads).toEqual([f.thread]);
    expect(spawnSync('tar', ['-xOf', prepared.path, 'stores/agent-memory.db/memories.jsonl'], { encoding: 'utf8' }).stdout).toContain(f.thread);
  });

  it('fails closed: when the containers cannot be read, it says any chat may hold such data', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-contained-unknown-'));
    containedFixture(dir);
    const history = new RunHistory(join(dir, 'history.db'), null);
    history.getDb().exec('DROP TABLE contained_threads');
    history.close();
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    const data = (await prepareArchive(dir, opts(taken.slot))).manifest.store_connection_data;
    expect(data).toEqual({ note: STORE_CONNECTION_EXPORT_NOTE, tables: [], directories: [], containers_unknown: CONTAINERS_UNKNOWN });
  });

  it('fails closed when a store cannot say which chats it carries rows of under a prefixed key', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-contained-carry-unread-'));
    containedFixture(dir);
    // The link targets without the column a chat's id is read from behind its prefix: the read fails.
    const history = new Database(join(dir, 'history.db'));
    history.exec('DROP TABLE allowed_link_targets; CREATE TABLE allowed_link_targets (address TEXT, source TEXT)');
    history.close();
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    expect((await prepareArchive(dir, opts(taken.slot))).manifest.store_connection_data?.containers_unknown).toBe(CONTAINERS_UNKNOWN);
  });

  it('reads every id a later store carries before it names, also past the rows read in one go', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-contained-carry-many-'));
    const f = containedFixture(dir);
    leaveRunsAndAudit(dir, f, null);
    const history = new RunHistory(join(dir, 'history.db'), null);
    history.getDb().prepare('DELETE FROM runs WHERE session_id = ?').run(f.thread);
    history.close();
    new AgentMemoryDb(join(dir, 'agent-memory.db')).close();
    const memory = new Database(join(dir, 'agent-memory.db'));
    const insert = memory.prepare(`INSERT INTO memories (id, text, namespace, scope_type, scope_id, source_thread_id, created_at, updated_at) VALUES (?, 'note', 'knowledge', 'global', 'global', ?, datetime('now'), datetime('now'))`);
    // 2500 other chats first, so the deleted chat's memory is read after the read has let the
    // event loop through twice.
    memory.transaction(() => {
      for (let i = 0; i < 2500; i++) insert.run(`m${String(i)}`, `other-chat-${String(i)}`);
      insert.run('m-last', f.thread);
    })();
    memory.close();
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    expect((await prepareArchive(dir, opts(taken.slot))).manifest.store_connection_data?.containers?.threads).toEqual([f.thread]);
  });

  it('fails closed without engine.db when history.db records a contained chat', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-contained-noengine-'));
    const history = new RunHistory(join(dir, 'history.db'), null);
    history.insertRun({ sessionId: 'lone-chat', taskText: 'x', modelTier: 'balanced', modelId: 'm' });
    new ContainmentMirror(history.getDb()).write('lone-chat', { kind: 'api', connectionId: 'c3' });
    history.close();
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    expect((await prepareArchive(dir, opts(taken.slot))).manifest.store_connection_data?.containers_unknown).toBe(CONTAINERS_UNKNOWN);
  });

  it('names no store connection data when there is none', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-ds-clean-'));
    const ds = new DataStore(join(dir, 'datastore.db'));
    ds.createCollection({ name: 'leads', scope: { type: 'global', id: 'global' }, columns: [{ name: 'email', type: 'string' }] }, { kind: 'owner' });
    ds.close();
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    const prepared = await prepareArchive(dir, opts(taken.slot));
    expect(prepared.manifest.store_connection_data).toBeNull();
    expect(prepared.manifest.stores.find(s => s.store === 'datastore.db')!.from_store_connections).toBeUndefined();
  });

  it('carries the keyword cards with their stamp and names them under store_connection_data, and an empty card table not', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-cards-'));
    const engine = new EngineDb(join(dir, 'engine.db'));
    const empty = acquireSlot(dir, 'export', 'http');
    if (!empty.ok) throw new Error('fixture');
    const before = await prepareArchive(dir, opts(empty.slot));
    expect(before.manifest.stores.find(s => s.store === 'engine.db')!.tables.map(t => t.table)).toContain('keyword_cards');
    expect(before.manifest.stores.find(s => s.store === 'engine.db')!.from_store_connections).toBeUndefined();
    expect(before.manifest.store_connection_data).toBeNull();
    removeArchive(before.dir);
    empty.slot.release();

    const cards = new KeywordCardStore(engine.getDb());
    const stamp = [{ kind: 'api', connectionId: 'c1', host: 'acme.myshopify.com' }];
    const card = cards.propose('shop-chat', stamp, { accepted: [{ input: 'Lampe', catalogForm: 'zzlampe rot' }], notInCatalog: [], truncated: null, nothingPublic: false });
    if (!card.ok) throw new Error('fixture');
    engine.close();
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    const prepared = await prepareArchive(dir, opts(taken.slot));
    const store = prepared.manifest.stores.find(s => s.store === 'engine.db')!;
    expect(store.from_store_connections).toEqual(['keyword_cards']);
    expect(prepared.manifest.store_connection_data).toEqual({ note: STORE_CONNECTION_EXPORT_NOTE, tables: ['engine.db/keyword_cards'], directories: [] });
    const rows = spawnSync('tar', ['-xOf', prepared.path, 'stores/engine.db/keyword_cards.jsonl'], { encoding: 'utf8' }).stdout.trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
    expect(rows).toHaveLength(1);
    expect(rows[0]!['id']).toBe(card.card.id);
    expect(JSON.parse(String(rows[0]!['stamp_json']))).toEqual(stamp);
    expect(String(rows[0]!['accepted_json'])).toContain('zzlampe rot');
  });

  it('carries every table with a stamp row, readable or not and also without its registry row, and leaves out a damaged CRM table with its registry row', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-ds-stamped-'));
    const ds = new DataStore(join(dir, 'datastore.db'));
    for (const name of ['leads', 'shop_report', 'odd_report', 'people']) {
      ds.createCollection({ name, scope: { type: 'global', id: 'global' }, columns: [{ name: 'email', type: 'string' }] }, { kind: 'owner' });
      ds.insertRecords({ collection: name, records: [{ email: `${name}@example.invalid` }], stamp: { grants: null, runId: null, writtenBy: null, untrusted: false } }, { kind: 'owner' });
    }
    const raw = (ds as unknown as { db: Database.Database }).db;
    raw.prepare('INSERT INTO collection_stamps (collection, stamp_json) VALUES (?, ?)').run('shop_report', JSON.stringify([{ kind: 'api', connectionId: 'c1', host: 'acme.myshopify.com' }]));
    raw.prepare('INSERT INTO collection_stamps (collection, stamp_json) VALUES (?, ?)').run('odd_report', '{not json');
    // One of lynox's own CRM table names with a stamp row: classified `corrupt`, as the store does.
    raw.prepare('INSERT INTO collection_stamps (collection, stamp_json) VALUES (?, ?)').run('people', '{not json');
    // A damaged datastore: odd_report has lost its registry row but kept its stamp row (the cascade
    // that normally takes the stamp row with it is off). It is carried, never undecided.
    raw.pragma('foreign_keys = OFF');
    raw.prepare('DELETE FROM ds_collections WHERE name = ?').run('odd_report');
    expect(raw.prepare('SELECT COUNT(*) AS n FROM collection_stamps WHERE collection = ?').get('odd_report')).toEqual({ n: 1 });
    ds.close();
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    const prepared = await prepareArchive(dir, opts(taken.slot));
    const store = prepared.manifest.stores.find(s => s.store === 'datastore.db')!;
    expect(store.undecided).toEqual([]);
    expect(store.tables.map(t => t.table).sort()).toEqual(['ds_collections', 'ds_leads', 'ds_odd_report', 'ds_shop_report']);
    expect(store.not_included.filter(n => n.table !== 'collection_stamps' && n.table !== 'stamp_scrub_owed')).toEqual([{ table: 'ds_people', why: DATASTORE_EXPORT.corrupt }]);
    expect([...(store.from_store_connections ?? [])].sort()).toEqual(['ds_odd_report', 'ds_shop_report']);
    const registry = spawnSync('tar', ['-xOf', prepared.path, 'stores/datastore.db/ds_collections.jsonl'], { encoding: 'utf8' }).stdout;
    expect(registry).toMatch(/leads/);
    expect(registry).toMatch(/shop_report/);
    expect(registry).not.toMatch(/people/);
    expect(store.tables.find(t => t.table === 'ds_collections')!.rows).toBe(2);
  });

  it('carries stamped reports while their connection is there, and neither them nor stamped tables once it is erased', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-stamped-gone-'));
    const ds = new DataStore(join(dir, 'datastore.db'));
    ds.createCollection({ name: 'shop_report', scope: { type: 'global', id: 'global' }, columns: [{ name: 'email', type: 'string' }] }, { kind: 'owner' });
    const raw = (ds as unknown as { db: Database.Database }).db;
    raw.prepare('INSERT INTO collection_stamps (collection, stamp_json) VALUES (?, ?)').run('shop_report', JSON.stringify([{ kind: 'api', connectionId: 'c1', host: 'acme.myshopify.com' }]));
    // A stamped report as the stamped root holds it: its file and its index entry with the stamp.
    const contained = join(dir, 'artifacts-contained');
    mkdirSync(contained, { recursive: true });
    writeFileSync(join(contained, 'abcdef12.html'), '# Sales by product');
    // A revised report leaves a versions/ directory, which its erasure empties but keeps.
    mkdirSync(join(contained, 'versions'), { recursive: true });
    writeFileSync(join(contained, 'versions', 'abcdef12.v1.html'), '# Sales');
    writeFileSync(join(contained, 'index.json'), JSON.stringify([{ id: 'abcdef12', title: 'Shop report', type: 'markdown', version: 2, createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z', threadId: '', stamp: [{ kind: 'api', connectionId: 'c1', host: 'acme.myshopify.com' }] }]));
    const before = acquireSlot(dir, 'export', 'http');
    if (!before.ok) throw new Error('fixture');
    const first = await prepareArchive(dir, opts(before.slot));
    before.slot.release();
    expect(first.manifest.store_connection_data).toEqual({ note: STORE_CONNECTION_EXPORT_NOTE, tables: ['datastore.db/ds_shop_report'], directories: ['artifacts-contained'] });
    const listing = spawnSync('tar', ['-tf', first.path], { encoding: 'utf8' }).stdout;
    expect(listing).toContain('artifacts-contained/abcdef12.html');
    expect(listing).toContain('stores/datastore.db/ds_shop_report.jsonl');
    removeArchive(first.dir);

    // The connection is erased: its table and its report go, and the next archive has neither.
    expect(ds.dropStampedFor({ kind: 'api', connectionId: 'c1' })).toBe(1);
    ds.close();
    const reports = new ArtifactStore(join(dir, 'artifacts'));
    expect(reports.eraseStampedFor({ kind: 'api', connectionId: 'c1' }, () => {})).toBe(1);
    const after = acquireSlot(dir, 'export', 'http');
    if (!after.ok) throw new Error('fixture');
    const second = await prepareArchive(dir, opts(after.slot));
    expect(second.manifest.store_connection_data).toBeNull();
    const listed = spawnSync('tar', ['-tf', second.path], { encoding: 'utf8' }).stdout;
    expect(listed).not.toContain('abcdef12');
    expect(listed).not.toContain('ds_shop_report');
  });

  /**
   * The contained fixture, plus what the erasure of `c1` would take besides its chats: a table and
   * a report stamped with it (and a clean table and a report of another connection), a remembered
   * text `shop-chat` wrote and a subject it created, and the erasure mark of `c1` as `mark` says.
   */
  function erasureFixture(root: string, mark: 'open' | 'released' | 'unreadable' | null): { thread: string; run: string; bulk: string; other: string } {
    const f = containedFixture(root);
    const engine = new EngineDb(join(root, 'engine.db'));
    const db = engine.getDb();
    db.prepare("INSERT INTO subjects (id, kind, name) VALUES ('sub-shop', 'organization', 'Widget Works'), ('sub-plain', 'organization', 'Plain Co')").run();
    db.prepare("INSERT INTO subject_mints (subject_id, thread_id) VALUES ('sub-shop', 'shop-chat'), ('sub-plain', 'plain-chat')").run();
    const memCols = db.prepare("SELECT name, \"notnull\" AS nn, dflt_value AS d FROM pragma_table_info('memories')").all() as Array<{ name: string; nn: number; d: unknown }>;
    const values: Record<string, unknown> = Object.fromEntries(memCols.filter((c) => c.nn === 1 && c.d === null).map((c) => [c.name, 'x']));
    values['id'] = 'mem-shop';
    values['source_thread_id'] = 'shop-chat';
    values['text'] = 'remembered from the shop chat';
    const cols = Object.keys(values);
    // Only the link to the chat is read here: the memory's own references are not part of the fixture.
    db.pragma('foreign_keys = OFF');
    db.prepare(`INSERT INTO memories (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => values[c]));
    if (mark !== null) {
      db.prepare("INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, deadline, released_at) VALUES ('e-c1', 'api', 'c1', 'owner_remove', 'marked', 0, ?, 'now', 'later', ?)")
        .run(mark === 'released' ? 'done' : 'running', mark === 'released' ? 'now' : null);
    }
    if (mark === 'unreadable') db.exec('DROP TABLE containment_erasures');
    engine.close();
    // Its twin in the legacy store, by which the erasure reaches it (`KnowledgeLayer.purgeThread`).
    const legacy = new AgentMemoryDb(join(root, 'agent-memory.db'));
    const legacyDb = (legacy as unknown as { db: Database.Database }).db;
    const legacyCols = legacyDb.prepare("SELECT name, \"notnull\" AS nn, dflt_value AS d FROM pragma_table_info('memories')").all() as Array<{ name: string; nn: number; d: unknown }>;
    const legacyValues: Record<string, unknown> = Object.fromEntries(legacyCols.filter((c) => c.nn === 1 && c.d === null).map((c) => [c.name, 'x']));
    Object.assign(legacyValues, { id: 'mem-shop', source_thread_id: 'shop-chat', text: 'remembered from the shop chat' });
    const lc = Object.keys(legacyValues);
    legacyDb.prepare(`INSERT INTO memories (${lc.join(', ')}) VALUES (${lc.map(() => '?').join(', ')})`).run(...lc.map((c) => legacyValues[c]));
    legacy.close();
    const ds = new DataStore(join(root, 'datastore.db'));
    for (const name of ['shop_report', 'clean_list']) {
      ds.createCollection({ name, scope: { type: 'global', id: 'global' }, columns: [{ name: 'email', type: 'string' }] }, { kind: 'owner' });
      ds.insertRecords({ collection: name, records: [{ email: `${name}@example.invalid` }], stamp: { grants: null, runId: null, writtenBy: null, untrusted: false } }, { kind: 'owner' });
    }
    (ds as unknown as { db: Database.Database }).db.prepare('INSERT INTO collection_stamps (collection, stamp_json) VALUES (?, ?)')
      .run('shop_report', JSON.stringify([{ kind: 'api', connectionId: 'c1', host: 'acme.example' }]));
    ds.close();
    const contained = join(root, 'artifacts-contained');
    mkdirSync(join(contained, 'versions'), { recursive: true });
    writeFileSync(join(contained, 'abcdef12.html'), '# Sales of the shop');
    writeFileSync(join(contained, 'versions', 'abcdef12.v1.html'), '# Sales');
    writeFileSync(join(contained, '12345678.html'), '# Other report');
    const entry = (id: string, connectionId: string) => ({ id, title: `Report ${id}`, type: 'markdown', version: 1, createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z', threadId: '', stamp: [{ kind: 'api', connectionId, host: 'acme.example' }] });
    writeFileSync(join(contained, 'index.json'), JSON.stringify([entry('abcdef12', 'c1'), entry('12345678', 'c2')]));
    return f;
  }
  const part = (path: string, file: string): string => spawnSync('tar', ['-xOf', path, file], { encoding: 'utf8' }).stdout;

  it('leaves out the chats, stamped tables and reports, knowledge and subjects of a connection whose erasure has not finished, and counts them', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-erasure-open-'));
    const f = erasureFixture(dir, 'open');
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    const prepared = await prepareArchive(dir, opts(taken.slot));
    // The chat is listed by its id alone; its run stays as the erasure keeps it, a row without its
    // content (run-content blanks it); its remembered text and its subject are not carried.
    expect(part(prepared.path, 'stores/history.db/threads.jsonl')).toContain(JSON.stringify({ id: f.thread, content_withheld: true }));
    expect(part(prepared.path, 'stores/history.db/threads.jsonl')).toContain(f.other);
    expect(part(prepared.path, 'stores/history.db/runs.jsonl')).toContain(f.run);
    expect(part(prepared.path, 'stores/history.db/runs.jsonl')).not.toContain('read the catalog');
    expect(part(prepared.path, 'stores/engine.db/bulk_runs.jsonl')).not.toContain(f.bulk);
    expect(part(prepared.path, 'stores/engine.db/memories.jsonl')).not.toContain('mem-shop');
    expect(part(prepared.path, 'stores/engine.db/subjects.jsonl')).not.toContain('sub-shop');
    expect(part(prepared.path, 'stores/engine.db/subjects.jsonl')).toContain('sub-plain');
    const listing = spawnSync('tar', ['-tf', prepared.path], { encoding: 'utf8' }).stdout;
    expect(listing).not.toContain('ds_shop_report');
    expect(listing).toContain('stores/datastore.db/ds_clean_list.jsonl');
    expect(part(prepared.path, 'stores/datastore.db/ds_collections.jsonl')).not.toContain('shop_report');
    expect(listing).not.toContain('abcdef12');
    expect(listing).toContain('artifacts-contained/12345678.html');
    expect(part(prepared.path, 'artifacts-contained/index.json')).not.toContain('abcdef12');
    const data = prepared.manifest.store_connection_data;
    expect(data?.withheld_during_store_erasure).toEqual({ threads: 1, tables: 1, reports: 1, knowledge: 1, subjects: 1, note: STORE_ERASURE_EXPORT_NOTE });
    expect(data?.withheld_during_store_erasure?.note).toBe('Data from a store connection whose erasure has not finished is left out of this export. Chats from that connection are listed without their content, and its tables and reports are missing.');
    // What is left out is not named as carried.
    expect(data?.containers).toBeUndefined();
    expect(prepared.manifest.may_be_incomplete).toBe(true);
  });

  it('carries what the erasure keeps: an entry another chat also said in that chat\'s wording, a subject another chat anchors, and the files of the stamped folder it leaves', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-erasure-exact-'));
    erasureFixture(dir, 'open');
    const engine = new EngineDb(join(dir, 'engine.db'));
    const db = engine.getDb();
    db.prepare("INSERT INTO subjects (id, kind, name) VALUES ('sub-anchor', 'organization', 'Anchor Co')").run();
    db.prepare("INSERT INTO subject_mints (subject_id, thread_id) VALUES ('sub-anchor', 'shop-chat')").run();
    db.prepare("INSERT INTO knowledge_entries (id, text, source_thread_id) VALUES ('k-both', 'wording of the shop chat', 'shop-chat'), ('k-only', 'only the shop chat said this', 'shop-chat')").run();
    const source = db.prepare('INSERT INTO entry_sources (entry_id, thread_id, text) VALUES (?, ?, ?)');
    source.run('k-both', 'shop-chat', 'wording of the shop chat');
    source.run('k-both', 'plain-chat', 'wording of the plain chat');
    source.run('k-only', 'shop-chat', 'only the shop chat said this');
    engine.close();
    const history = new Database(join(dir, 'history.db'));
    history.prepare("UPDATE threads SET primary_subject_id = 'sub-anchor' WHERE id = 'plain-chat'").run();
    history.close();
    const contained = join(dir, 'artifacts-contained');
    writeFileSync(join(contained, 'notes.txt'), 'a file the erasure leaves');
    writeFileSync(join(contained, '99999999.html'), '# a report the index does not hold');
    writeFileSync(join(contained, '.lynox-stage-abc'), 'a write that was not renamed');
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    const prepared = await prepareArchive(dir, opts(taken.slot));
    const entries = part(prepared.path, 'stores/engine.db/knowledge_entries.jsonl');
    expect(entries).toContain('wording of the plain chat');
    expect(entries).not.toContain('wording of the shop chat');
    expect(entries).not.toContain('only the shop chat said this');
    expect(part(prepared.path, 'stores/engine.db/entry_sources.jsonl')).not.toContain('shop-chat');
    const subjects = part(prepared.path, 'stores/engine.db/subjects.jsonl');
    expect(subjects).toContain('sub-anchor');
    expect(subjects).not.toContain('sub-shop');
    expect(part(prepared.path, 'stores/agent-memory.db/memories.jsonl')).not.toContain('mem-shop');
    const listing = spawnSync('tar', ['-tf', prepared.path], { encoding: 'utf8' }).stdout;
    expect(listing).toContain('artifacts-contained/notes.txt');
    expect(listing).not.toContain('99999999');
    expect(listing).not.toContain('.lynox-stage-abc');
    expect(prepared.manifest.store_connection_data?.withheld_during_store_erasure).toEqual({ threads: 1, tables: 1, reports: 2, knowledge: 2, subjects: 1, note: STORE_ERASURE_EXPORT_NOTE });
  });

  /** A row of `table` with every required column filled, then `values`. */
  const insertRow = (db: Database.Database, table: string, values: Record<string, unknown>): void => {
    const cols = db.prepare(`SELECT name, "notnull" AS nn, dflt_value AS d, pk FROM pragma_table_info('${table}')`).all() as Array<{ name: string; nn: number; d: unknown; pk: number }>;
    const row: Record<string, unknown> = Object.fromEntries(cols.filter((c) => c.nn === 1 && c.d === null).map((c) => [c.name, 'x']));
    Object.assign(row, values);
    const names = Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...names.map((n) => row[n]));
  };

  it('takes what the erasure takes by its own sinks: the connection\'s keyword cards, the report\'s run notes, a subject only the purged text named, and the merge record of a subject the chat created; a question it withdraws stays, withdrawn', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-erasure-sinks-'));
    erasureFixture(dir, 'open');
    const engine = new EngineDb(join(dir, 'engine.db'));
    const db = engine.getDb();
    db.pragma('foreign_keys = OFF');
    // Cards of the plain chat: one stamped with the connection being erased, one with another.
    for (const [id, connectionId] of [['kc-shop', 'c1'], ['kc-other', 'c2']] as const) {
      insertRow(db, 'keyword_cards', { id, thread_id: 'plain-chat', stamp_json: JSON.stringify([{ kind: 'api', connectionId, host: 'acme.example' }]), state: 'proposed', accepted_json: '[]', not_in_catalog_json: '[]', created_at: '2026-12-15T00:00:00.000Z' });
    }
    // A subject nothing holds but a remembered text the legacy purge removes (its twin here names
    // no chat, so only that purge reaches it): the purge's own reaper takes it, as live.
    db.prepare("INSERT INTO subjects (id, kind, name) VALUES ('sub-purge', 'organization', 'Gizmo Ltd')").run();
    insertRow(db, 'memories', { id: 'mem-twin', source_thread_id: null, subject_id: 'sub-purge', text: 'gizmo stock low' });
    engine.close();
    const legacy = new AgentMemoryDb(join(dir, 'agent-memory.db'));
    insertRow((legacy as unknown as { db: Database.Database }).db, 'memories', { id: 'mem-twin', source_thread_id: 'shop-chat', text: 'gizmo stock low' });
    legacy.close();
    const history = new Database(join(dir, 'history.db'));
    insertRow(history, 'pending_prompts', { id: 'q-shop', session_id: 'shop-chat', prompt_type: 'ask_user', question: 'which catalog?', status: 'pending', expires_at: '2999-01-01T00:00:00.000Z' });
    insertRow(history, 'artifact_run_refs', { artifact_id: 'abcdef12', version: 1, run_id: 'run-a', content_sha256: 'a'.repeat(64) });
    insertRow(history, 'artifact_run_refs', { artifact_id: '12345678', version: 1, run_id: 'run-b', content_sha256: 'b'.repeat(64) });
    history.close();
    mkdirSync(join(dir, 'sweeps'), { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'sweeps', 'merge-2026-12-15T00-00-00-000Z-aaa.json'), JSON.stringify({ version: 1, phase: 'merge', subjects: ['sub-shop'] }));
    writeFileSync(join(dir, 'sweeps', 'merge-2026-12-15T00-00-00-000Z-bbb.json'), JSON.stringify({ version: 1, phase: 'merge', subjects: ['sub-plain'] }));
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    const prepared = await prepareArchive(dir, opts(taken.slot));
    const cards = part(prepared.path, 'stores/engine.db/keyword_cards.jsonl');
    expect(cards).not.toContain('kc-shop');
    expect(cards).toContain('kc-other');
    const refs = part(prepared.path, 'stores/history.db/artifact_run_refs.jsonl');
    expect(refs).not.toContain('abcdef12');
    expect(refs).toContain('12345678');
    const subjects = part(prepared.path, 'stores/engine.db/subjects.jsonl');
    expect(subjects).not.toContain('sub-purge');
    expect(subjects).toContain('sub-plain');
    const prompts = part(prepared.path, 'stores/history.db/pending_prompts.jsonl').trim().split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(prompts.filter((r) => r['id'] === 'q-shop').map((r) => r['status'])).toEqual(['expired']);
    const listing = spawnSync('tar', ['-tf', prepared.path], { encoding: 'utf8' }).stdout;
    expect(listing).not.toContain('merge-2026-12-15T00-00-00-000Z-aaa.json');
    expect(listing).toContain('merge-2026-12-15T00-00-00-000Z-bbb.json');
  });

  it('keeps the remembered texts of the legacy store when the graph is switched off, as the erasure does', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-erasure-nolayer-'));
    erasureFixture(dir, 'open');
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ knowledge_graph_enabled: false }));
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    const prepared = await prepareArchive(dir, opts(taken.slot));
    expect(part(prepared.path, 'stores/agent-memory.db/memories.jsonl')).toContain('mem-shop');
    // Its engine.db twin stays as well: only the layer's purge reaches it (`contained-knowledge-sink.ts`).
    expect(part(prepared.path, 'stores/engine.db/memories.jsonl')).toContain('mem-shop');
  });

  it('takes only what the open erasure takes, not again what a finished erasure of another connection named', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-erasure-two-'));
    erasureFixture(dir, 'open');
    // A finished erasure of c2 whose record names the plain chat, which exists again.
    const engine = new EngineDb(join(dir, 'engine.db'));
    engine.getDb().prepare("INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, deadline, released_at, containers_json) VALUES ('e-c2', 'api', 'c2', 'owner_remove', 'done', 0, 'done', 'now', 'later', 'now', ?)")
      .run(JSON.stringify({ threads: ['plain-chat'], bulkRuns: [] }));
    engine.close();
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    const prepared = await prepareArchive(dir, opts(taken.slot));
    const threads = part(prepared.path, 'stores/history.db/threads.jsonl');
    expect(threads).toContain(JSON.stringify({ id: 'shop-chat', content_withheld: true }));
    expect(threads).not.toContain(JSON.stringify({ id: 'plain-chat', content_withheld: true }));
    expect(part(prepared.path, 'stores/history.db/runs.jsonl')).toContain('hello');
    expect(part(prepared.path, 'stores/engine.db/subjects.jsonl')).toContain('sub-plain');
    expect(prepared.manifest.store_connection_data?.withheld_during_store_erasure?.threads).toBe(1);
  });

  it('carries and names everything as before once the erasure released its mark', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-erasure-released-'));
    const f = erasureFixture(dir, 'released');
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    const prepared = await prepareArchive(dir, opts(taken.slot));
    expect(prepared.manifest.store_connection_data?.withheld_during_store_erasure).toBeUndefined();
    expect(prepared.manifest.store_connection_data?.containers?.threads).toEqual([f.thread]);
    expect(part(prepared.path, 'stores/history.db/runs.jsonl')).toContain(f.run);
    const listing = spawnSync('tar', ['-tf', prepared.path], { encoding: 'utf8' }).stdout;
    expect(listing).toContain('stores/datastore.db/ds_shop_report.jsonl');
    expect(listing).toContain('artifacts-contained/abcdef12.html');
  });

  it('leaves out the data of every store connection when the marks cannot be read, with the note that says so', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-erasure-unread-'));
    const f = erasureFixture(dir, 'unreadable');
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    const prepared = await prepareArchive(dir, opts(taken.slot));
    expect(part(prepared.path, 'stores/history.db/runs.jsonl')).not.toContain('read the catalog');
    expect(part(prepared.path, 'stores/history.db/threads.jsonl')).toContain(JSON.stringify({ id: f.thread, content_withheld: true }));
    const listing = spawnSync('tar', ['-tf', prepared.path], { encoding: 'utf8' }).stdout;
    expect(listing).not.toContain('ds_shop_report');
    // A report of another connection goes too: which are being erased cannot be told.
    expect(listing).not.toContain('12345678');
    expect(prepared.manifest.store_connection_data?.withheld_during_store_erasure).toEqual({ threads: 1, tables: 1, reports: 2, knowledge: 1, subjects: 1, note: STORE_ERASURE_UNREADABLE_EXPORT_NOTE });
  });

  it('the export command prints the refusal in its own words when what an erasure takes cannot be read', () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-erasure-command-'));
    erasureFixture(dir, 'open');
    // The containers of the open erasure cannot be read: the archive refuses, it does not guess.
    const engine = new EngineDb(join(dir, 'engine.db'));
    engine.getDb().exec('DROP TABLE contained');
    engine.close();
    const r = runCommand(dir, '');
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('[export-archive] lynox could not read whether a store connection is being erased, so nothing was exported. Try again later.\n');
    expect(r.stderr).not.toContain('StoreErasureArchiveError');
    expect(stagedExportDirs(dir)).toEqual([]);
  });

  it('exports nothing when a store erasure is marked while the archive is written', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-erasure-late-'));
    erasureFixture(dir, null);
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    let marked = false;
    // The first space check runs after the marks were read: the mark lands while the stores are copied.
    _setFreeBytesForTesting(() => {
      if (!marked) {
        marked = true;
        const engine = new EngineDb(join(dir, 'engine.db'));
        engine.getDb().prepare("INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, deadline) VALUES ('e-late', 'api', 'c1', 'owner_remove', 'marked', 0, 'running', 'now', 'later')").run();
        engine.close();
      }
      return 1024 ** 4;
    });
    const refused = await prepareArchive(dir, opts(taken.slot)).then(() => null, (err: unknown) => err);
    expect(refused).toBeInstanceOf(StoreErasureArchiveError);
    expect((refused as Error).message).toBe('The erasure of a store connection began during the export, so nothing was exported. Export again once the erasure has finished. If it has stopped, ask lynox in the chat to start it again.');
    expect(stagedExportDirs(dir)).toEqual([]);
  });

  it('exports nothing when a store erasure is marked and finished while the archive is written', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-erasure-done-'));
    erasureFixture(dir, null);
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    let marked = false;
    // Released before the end: its data is gone, but the stores were read before.
    _setFreeBytesForTesting(() => {
      if (!marked) {
        marked = true;
        const engine = new EngineDb(join(dir, 'engine.db'));
        engine.getDb().prepare("INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, deadline, released_at) VALUES ('e-done', 'api', 'c1', 'owner_remove', 'done', 0, 'done', 'now', 'later', 'now')").run();
        engine.close();
      }
      return 1024 ** 4;
    });
    const refused = await prepareArchive(dir, opts(taken.slot)).then(() => null, (err: unknown) => err);
    expect(refused).toBeInstanceOf(StoreErasureArchiveError);
    expect((refused as StoreErasureArchiveError).reason).toBe('marked');
    expect(stagedExportDirs(dir)).toEqual([]);
  });

  it('checks the space before it copies the stores an open erasure changes, and copies none without it', async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-erasure-space-'));
    erasureFixture(dir, 'open');
    const taken = acquireSlot(dir, 'export', 'http');
    if (!taken.ok) throw new Error('fixture');
    let copied = false;
    _setFreeBytesForTesting((path) => {
      try { if (readdirSync(path).some((n) => n.endsWith('.snapshot'))) copied = true; } catch { /* not a directory */ }
      return 0;
    });
    await expect(prepareArchive(dir, opts(taken.slot))).rejects.toBeInstanceOf(ExportSpaceError);
    expect(copied).toBe(false);
    expect(stagedExportDirs(dir)).toEqual([]);
  });

  it('the HTTP boot sweep removes a staged archive unless the export command holds the slot', () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-sweep-'));
    mkdirSync(join(dir, EXPORT_STAGING_DIR, `${ARCHIVE_DIR_PREFIX}left`), { recursive: true });
    const held = acquireSlot(dir, 'export', 'command');
    expect(sweepStagedArchives(dir)).toBe(0);
    if (held.ok) held.slot.release();
    expect(sweepStagedArchives(dir)).toBe(1);
    expect(stagedExportDirs(dir)).toEqual([]);
  });

  it('removes staged exports whose holder is gone, and none while an export holds the slot', () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-stale-'));
    mkdirSync(join(dir, EXPORT_STAGING_DIR, `${ARCHIVE_DIR_PREFIX}orphan`), { recursive: true, mode: 0o700 });
    mkdirSync(join(dir, EXPORT_STAGING_DIR, 'workspace-orphan'), { recursive: true, mode: 0o700 });
    mkdirSync(join(dir, EXPORT_STAGING_DIR, 'erasure-copy-orphan'), { recursive: true, mode: 0o700 });
    const t0 = Date.now();
    const held = acquireSlot(dir, 'export', 'command', { now: t0 });
    if (!held.ok) throw new Error('fixture');
    expect(sweepStaleExports(dir, t0 + 1000)).toBe(0);
    // The holder's heartbeat stopped: past the TTL its staged exports are orphans.
    expect(sweepStaleExports(dir, t0 + EXPORT_SLOT_TTL_MS + 1000)).toBe(3);
    expect(stagedExportDirs(dir)).toEqual([]);
  });
});

describe('the README', () => {
  it('names every included table of every listed store and every included directory, in plain words', () => {
    const readme = renderReadme({ kind: 'local' });
    for (const store of Object.keys(EXPORT_TABLES) as ExportedStore[]) {
      for (const [table, d] of Object.entries(EXPORT_TABLES[store].include)) {
        expect(d.about.length, `${store}.${table}`).toBeGreaterThan(5);
        expect(readme).toContain(`  ${table}.jsonl: ${d.about}`);
      }
    }
    for (const e of DATA_DIR_INVENTORY) if (e.kind === 'dir' && e.export.by === 'include') expect(readme).toContain(`  ${e.name}/`);
  });

  it('describes every included directory in the README', () => {
    const readme = renderReadme({ kind: 'local' } as unknown as Parameters<typeof renderReadme>[0]);
    const dirs = DATA_DIR_INVENTORY.filter(e => e.kind === 'dir' && e.export.by === 'include' && e.name !== 'workspace').map(e => e.name);
    expect(dirs.length).toBeGreaterThanOrEqual(4);
    for (const name of dirs) {
      const line = readme.split('\n').find(l => l.startsWith(`  ${name}/: `));
      expect(line, name).toBeDefined();
      expect(line!.length, name).toBeGreaterThan(`  ${name}/: `.length + 10);
    }
  });

  it('says in sidecar mode that the workspace files are not in the archive, and where to ask: managed or self-hosted', () => {
    const sidecar = { kind: 'sidecar' } as unknown as Parameters<typeof renderReadme>[0];
    expect(renderReadme(sidecar, true)).toContain('workspace/: not in this archive');
    expect(renderReadme(sidecar, true)).toContain('write to privacy@lynox.ai');
    expect(renderReadme(sidecar, false)).toContain('ask the operator of this installation');
    expect(renderReadme(sidecar, false)).not.toContain('privacy@lynox.ai');
  });
});

describe('the export guard on its own', () => {
  it('finds a value across a chunk boundary of a file larger than it reads whole, and reads none there otherwise', () => {
    const d = mkdtempSync(join(tmpdir(), 'lynox-guard-chunk-'));
    try {
      const needle = Buffer.from(`ndl${randomBytes(8).toString('hex')}`);
      const guard = { mask: (t: string) => t, holds: (b: Buffer) => b.includes(needle), maxNeedle: needle.length };
      const size = GUARD_READ_CAP_BYTES + 2 * 1024 * 1024;
      const big = Buffer.alloc(size);
      big[0] = 0; // not text: a NUL, and too large to be read whole anyway
      // Straddles the first 1 MiB chunk boundary: only an overlapping scan sees it whole.
      needle.copy(big, 1024 * 1024 - 5);
      const withIt = join(d, 'with.bin');
      writeFileSync(withIt, big);
      const without = join(d, 'without.bin');
      writeFileSync(without, Buffer.alloc(size));
      for (const [path, kind] of [[withIt, 'secret'], [without, 'raw']] as const) {
        const fd = openSync(path, 'r');
        try {
          const c = guardContent(fd, size, guard);
          expect(c.kind, path).toBe(kind);
          if (c.kind === 'raw') expect(c.bytes).toBeNull();
        } finally {
          closeSync(fd);
        }
      }
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('derives the base64 of a value at each offset inside a longer text (Basic auth: user + colon + password)', () => {
    const value = `pw${randomBytes(9).toString('hex')}`;
    const forms = exportMaskValues([value]);
    for (const prefix of ['', 'a', 'user:']) {
      const enc = Buffer.from(`${prefix}${value}tail`).toString('base64');
      const hit = forms.find(f => f.length >= 8 && enc.includes(f));
      expect(hit, `offset ${String(prefix.length % 3)}`).toBeDefined();
      expect(maskSecretsAndPatterns(enc, forms).includes(hit!)).toBe(false);
    }
    // Each run is decided by the value's bytes alone: the same run whatever comes before or after.
    expect(shiftedBase64(Buffer.from(value))).toHaveLength(3);
  });

  it('reads a full disk as exit 4, whether the export, the file system or SQLite says so', () => {
    expect(isNoSpace(new ExportSpaceError(10, 1))).toBe(true);
    expect(isNoSpace(Object.assign(new Error('x'), { code: 'ENOSPC' }))).toBe(true);
    expect(isNoSpace(Object.assign(new Error('x'), { code: 'SQLITE_FULL' }))).toBe(true);
    expect(isNoSpace(Object.assign(new Error('x'), { code: 'EACCES' }))).toBe(false);
    expect(isNoSpace(null)).toBe(false);
  });
});

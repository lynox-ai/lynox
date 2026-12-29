import { describe, it, expect, afterEach } from 'vitest';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { EngineDb } from './engine-db.js';
import { MigrationExporter, type ExportOptions } from './migration-export.js';
import { APIS_BUNDLE_REFUSAL, MigrationImporter } from './migration-import.js';
import { classifyFlatFiles, FLAT_DIR_MAX_ENTRIES, FLAT_FILE_MAX_BYTES } from './api-store.js';
import { GENERIC_PORTABLE_DIRS, DATA_DIR_INVENTORY } from './data-dir-inventory.js';
import {
  computeManifestHash, deriveSigningKey, deriveTransferKey, deserializePublicKey, encryptChunk,
  generateEphemeralKeypair, serializePublicKey, sha256, verifyHandshake, type MigrationChunkMeta, type MigrationManifest,
} from './migration-crypto.js';
import { MigrationStop } from './migration-stop.js';
import { _resetRestoreLockForTests } from './restore-lock.js';

/**
 * The API profile files no longer travel in a migration: their profiles are rows of engine.db. A file no live row and no removal names is counted, the
 * owner confirms that count, the export checks it again against its own snapshot of engine.db and
 * records it in the bundle, and a bundle that still carries `apis/` is refused.
 */

const SRC_KEY = 'apis-not-carried-source-key-2026';
const DST_KEY = 'apis-not-carried-destination-key-2026';
const TOKEN = 'd'.repeat(64);
const SENTINEL = '2026-07-01T10:00:00.000Z\n';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try { chmodSync(d, 0o700); } catch { /* gone */ }
    rmSync(d, { recursive: true, force: true });
  }
});
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'lynox-apis-nc-')); dirs.push(d); return d; };

/** engine.db with `live` as API connections, `removed` as removed ids, and the import state. */
function seedEngine(dir: string, live: string[], removed: string[]): void {
  new EngineDb(join(dir, 'engine.db'), SRC_KEY).close();
  const db = new Database(join(dir, 'engine.db'));
  try {
    for (const id of live) db.prepare("INSERT INTO connections (id, kind, name) VALUES (?, 'api', ?)").run(id, id);
    for (const id of removed) db.prepare('INSERT INTO api_removed_ids (id, removed_at) VALUES (?, ?)').run(id, '2026-12-01T00:00:00.000Z');
    db.prepare("INSERT INTO api_flat_import (id, state, changed_at) VALUES (1, 'done', '2026-12-01T00:00:00.000Z')").run();
  } finally {
    db.close();
  }
}

const profile = (id: string): string => JSON.stringify({ id, name: id, base_url: 'https://api.example.com' });

/** The source of tests 10i–10o: a live, a removed and an unknown profile file, and a well-formed marker. */
function source(): string {
  const src = tmp();
  seedEngine(src, ['a'], ['r']);
  mkdirSync(join(src, 'apis'));
  writeFileSync(join(src, 'apis', 'a.json'), profile('a'));
  writeFileSync(join(src, 'apis', 'r.json'), profile('r'));
  writeFileSync(join(src, 'apis', 'z.json'), profile('z'));
  writeFileSync(join(src, 'apis', '.imported-to-connections'), SENTINEL);
  return src;
}

function keyFor(importer: MigrationImporter): Buffer {
  const server = importer.startHandshake(TOKEN);
  expect(verifyHandshake(server.serverPubKey, server.signature, deriveSigningKey(TOKEN))).toBe(true);
  const kp = generateEphemeralKeypair();
  const key = deriveTransferKey(kp.privateKey, deserializePublicKey(server.serverPubKey), Buffer.from(server.challengeNonce, 'hex'));
  importer.completeHandshake(serializePublicKey(kp.publicKey));
  return key;
}

/** Records each call of the acknowledgement's recorder. */
function recorder(): { calls: number[]; record: (n: number) => void } {
  const calls: number[] = [];
  return { calls, record: (n) => { calls.push(n); } };
}

function stopOf(f: () => unknown): MigrationStop {
  try { f(); } catch (err: unknown) {
    if (err instanceof MigrationStop) return err;
    throw err;
  }
  return expect.fail('did not stop');
}

describe('the per-file classification (P2 rule 12)', () => {
  it('judges each entry by its own content, never by its name, and reads nothing it should not', () => {
    const dir = tmp();
    const apis = join(dir, 'apis');
    mkdirSync(apis);
    writeFileSync(join(apis, 'a.json'), profile('a'));
    writeFileSync(join(apis, 'named-y.json'), profile('r'));             // judged by the id inside
    writeFileSync(join(apis, 'z.json'), profile('z'));
    writeFileSync(join(apis, 'bad.json'), '{ not json');
    writeFileSync(join(apis, 'list.json'), '[]');
    writeFileSync(join(apis, 'noid.json'), JSON.stringify({ name: 'x' }));
    writeFileSync(join(apis, 'upper.json'), profile('A'));               // not byte-exact
    writeFileSync(join(apis, 'big.json'), 'x'.repeat(FLAT_FILE_MAX_BYTES + 1));
    writeFileSync(join(apis, 'hard.json'), profile('a'));
    linkSync(join(apis, 'hard.json'), join(dir, 'second-name.json'));
    symlinkSync(join(apis, 'a.json'), join(apis, 'link.json'));
    mkdirSync(join(apis, 'sub.json'));
    writeFileSync(join(apis, '.imported-to-connections'), SENTINEL);
    writeFileSync(join(apis, '.import-pending'), 'something else\n');

    const out = classifyFlatFiles(apis, (id) => id === 'a', (id) => id === 'r', true);
    expect(out).toEqual([
      { name: '.import-pending', kind: 'left', reason: 'marker_unexpected' },
      { name: '.imported-to-connections', kind: 'marker_ok' },
      { name: 'a.json', kind: 'live' },
      { name: 'bad.json', kind: 'left', reason: 'not_json' },
      { name: 'big.json', kind: 'left', reason: 'too_large' },
      { name: 'hard.json', kind: 'left', reason: 'hardlink' },
      { name: 'link.json', kind: 'left', reason: 'not_a_file' },
      { name: 'list.json', kind: 'left', reason: 'not_a_profile' },
      { name: 'named-y.json', kind: 'removed' },
      { name: 'noid.json', kind: 'left', reason: 'not_a_profile' },
      { name: 'sub.json', kind: 'left', reason: 'not_a_file' },
      { name: 'upper.json', kind: 'left', reason: 'invalid_id' },
      { name: 'z.json', kind: 'left', reason: 'unknown_id' },
    ]);
  });

  it('a well-formed marker counts only where this engine.db holds the import state', () => {
    const dir = tmp();
    mkdirSync(join(dir, 'apis'));
    writeFileSync(join(dir, 'apis', '.imported-to-connections'), SENTINEL);
    expect(classifyFlatFiles(join(dir, 'apis'), () => false, () => false, false)).toEqual([
      { name: '.imported-to-connections', kind: 'left', reason: 'marker_unexpected' },
    ]);
  });

  it('past the entry cap or the byte cap the folder counts as not listable', () => {
    const dir = tmp();
    const apis = join(dir, 'apis');
    mkdirSync(apis);
    for (let i = 0; i < FLAT_DIR_MAX_ENTRIES; i++) writeFileSync(join(apis, `p${String(i)}.json`), '{}');
    expect(classifyFlatFiles(apis, () => false, () => false, true)?.length).toBe(FLAT_DIR_MAX_ENTRIES);
    writeFileSync(join(apis, 'one-more.json'), '{}');
    expect(classifyFlatFiles(apis, () => false, () => false, true)).toBeNull();

    const big = join(tmp(), 'apis');
    mkdirSync(big);
    const almost = 'x'.repeat(FLAT_FILE_MAX_BYTES);
    for (let i = 0; i < 16; i++) writeFileSync(join(big, `b${String(i).padStart(2, '0')}.json`), almost);
    expect(classifyFlatFiles(big, () => false, () => false, true)?.length, '16 MiB in all is read').toBe(16);
    writeFileSync(join(big, 'b99.json'), 'x');
    expect(classifyFlatFiles(big, () => false, () => false, true)).toBeNull();
  });

  it('no folder is an empty list; a folder that cannot be listed is null', () => {
    const dir = tmp();
    expect(classifyFlatFiles(join(dir, 'apis'), () => false, () => false, true)).toEqual([]);
    writeFileSync(join(dir, 'apis'), 'a file where the folder belongs');
    expect(classifyFlatFiles(join(dir, 'apis'), () => false, () => false, true)).toBeNull();
  });
});

describe('the API profile files in a migration export (P2)', { timeout: 60_000 }, () => {
  it('10l: the inventory no longer migrates apis/, still backs it up, and the generic list is the workspace alone', () => {
    const row = DATA_DIR_INVENTORY.find((e) => e.name === 'apis')!;
    expect(row.migrate).toBe(false);
    expect(row.backup).toBe(true);
    expect(row.why).toMatch(/travel as rows of engine\.db/);
    expect(GENERIC_PORTABLE_DIRS).toEqual(['workspace']);
  });

  it('10i: the preview names only the unknown file; without the confirmation, and with a folder that cannot be listed, the export stops', () => {
    const src = source();
    const exporter = new MigrationExporter({ lynoxDir: src, vaultKey: SRC_KEY });
    expect(exporter.preview().apisNotCarried).toEqual([{ name: '"z.json"', reason: 'unknown_id' }]);

    const rec = recorder();
    const missing = stopOf(() => exporter.export(Buffer.alloc(32, 1), undefined, { recordApisNotCarried: rec.record }));
    expect(missing.code).toBe('apis_not_carried');
    expect(missing.params).toEqual({ count: 1 });
    expect(rec.calls, 'nothing recorded for a stopped export').toEqual([]);

    // The folder cannot be listed: no confirmation helps.
    rmSync(join(src, 'apis'), { recursive: true });
    writeFileSync(join(src, 'apis'), 'a file where the folder belongs');
    expect(exporter.preview().apisNotCarried).toBeNull();
    for (const ack of [undefined, 0, 1]) {
      const opts: ExportOptions = { recordApisNotCarried: rec.record, ...(ack === undefined ? {} : { apisNotCarriedAck: ack }) };
      expect(stopOf(() => exporter.export(Buffer.alloc(32, 1), undefined, opts)).code).toBe('apis_unlisted');
    }
  });

  it('10j: with the count confirmed, nothing of apis/ travels, the count rides on engine.db, the manifest hash binds it, and the import reports it', () => {
    const src = source();
    const dst = tmp();
    const importer = new MigrationImporter({ lynoxDir: dst, vaultKey: DST_KEY });
    const rec = recorder();
    const { manifest, chunks } = new MigrationExporter({ lynoxDir: src, vaultKey: SRC_KEY })
      .export(keyFor(importer), undefined, { apisNotCarriedAck: 1, recordApisNotCarried: rec.record });

    expect(rec.calls, 'recorded once, with the count').toEqual([1]);
    expect(manifest.chunks.filter((c) => c.type === 'portable_dir' && c.name.split(':')[0] === 'apis')).toEqual([]);
    const carrying = manifest.chunks.filter((c) => c.apisNotCarried !== undefined);
    expect(carrying.map((c) => [c.type, c.name, c.apisNotCarried])).toEqual([['sqlite_db', 'engine.db', { count: 1 }]]);

    // Altered after the export: the manifest hash no longer holds.
    const altered: MigrationManifest = { ...manifest, chunks: manifest.chunks.map((c) => (c.apisNotCarried ? { ...c, apisNotCarried: { count: 0 } } : c)) };
    expect(() => new MigrationImporter({ lynoxDir: tmp(), vaultKey: DST_KEY }).setManifest(altered)).toThrow();
    const { manifestHash: _hash, ...base } = altered;
    expect(computeManifestHash(base)).not.toBe(manifest.manifestHash);

    importer.setManifest(manifest);
    for (const c of chunks) importer.receiveChunk(c);
    _resetRestoreLockForTests();
    const verification = importer.restore();
    expect(verification.apisNotCarried).toBe(1);
    expect(readdirSync(dst)).not.toContain('apis');
  });

  it('10k: once the unknown file is gone, the export needs no confirmation, carries no apis/ and records no count', () => {
    const src = source();
    rmSync(join(src, 'apis', 'z.json'));
    const rec = recorder();
    const exporter = new MigrationExporter({ lynoxDir: src, vaultKey: SRC_KEY });
    expect(exporter.preview().apisNotCarried).toEqual([]);
    const { manifest } = exporter.export(Buffer.alloc(32, 1), undefined, { recordApisNotCarried: rec.record });
    expect(manifest.chunks.some((c) => c.type === 'portable_dir' && c.name.split(':')[0] === 'apis')).toBe(false);
    expect(manifest.chunks.some((c) => c.apisNotCarried !== undefined)).toBe(false);
    expect(rec.calls).toEqual([]);
    // With nothing left out, a confirmation that is not a whole number still stops the export.
    for (const ack of [true, '0', 0.5, -1]) {
      expect(stopOf(() => exporter.export(Buffer.alloc(32, 1), undefined, { apisNotCarriedAck: ack, recordApisNotCarried: rec.record })).code, String(ack)).toBe('apis_changed');
    }
  });

  it('10m: a file added after the preview stops the confirmed export with the new count and the names; a confirmation that is not a whole number stops it too', () => {
    const src = source();
    const exporter = new MigrationExporter({ lynoxDir: src, vaultKey: SRC_KEY });
    expect(exporter.preview().apisNotCarried?.length).toBe(1);
    const rec = recorder();
    // Inside export()'s collect step, before its own count: a file arrives.
    const arrive = (p: { currentName: string }): void => {
      if (p.currentName === 'engine.db') writeFileSync(join(src, 'apis', 'y.json'), profile('y'));
    };
    const changed = stopOf(() => exporter.export(Buffer.alloc(32, 1), arrive, { apisNotCarriedAck: 1, recordApisNotCarried: rec.record }));
    expect(changed.code).toBe('apis_changed');
    expect(changed.params).toEqual({ count: 2, names: '"y.json", "z.json"' });
    expect(changed.message).toMatch(/changed since the preview/);
    expect(rec.calls).toEqual([]);

    rmSync(join(src, 'apis', 'y.json'));
    for (const ack of [true, '1', 1.5, -1]) {
      expect(stopOf(() => exporter.export(Buffer.alloc(32, 1), undefined, { apisNotCarriedAck: ack, recordApisNotCarried: rec.record })).code, String(ack)).toBe('apis_changed');
    }
    expect(rec.calls).toEqual([]);
  });

  it('10m: the check before the handshake makes the same judgement and records nothing', () => {
    const src = source();
    const exporter = new MigrationExporter({ lynoxDir: src, vaultKey: SRC_KEY });
    expect(stopOf(() => { exporter.checkApisNotCarried(undefined); }).code).toBe('apis_not_carried');
    expect(stopOf(() => { exporter.checkApisNotCarried(2); }).code).toBe('apis_changed');
    expect(stopOf(() => { exporter.checkApisNotCarried(true); }).code).toBe('apis_changed');
    expect(() => { exporter.checkApisNotCarried(1); }).not.toThrow();
  });

  it('10n: with files left out and no engine.db, the export stops; with no engine.db and nothing left out, it goes', () => {
    const src = tmp();
    mkdirSync(join(src, 'apis'));
    writeFileSync(join(src, 'apis', 'z.json'), profile('z'));
    const rec = recorder();
    const exporter = new MigrationExporter({ lynoxDir: src, vaultKey: SRC_KEY });
    const stop = stopOf(() => exporter.export(Buffer.alloc(32, 1), undefined, { apisNotCarriedAck: 1, recordApisNotCarried: rec.record }));
    expect(stop.code).toBe('apis_no_db');
    expect(stop.params).toEqual({ count: 1 });
    expect(rec.calls).toEqual([]);
    // The check before the handshake says so too, so the target is never asked.
    const early = stopOf(() => { exporter.checkApisNotCarried(1); });
    expect(early.code).toBe('apis_no_db');
    expect(early.params).toEqual({ count: 1 });

    rmSync(join(src, 'apis', 'z.json'));
    writeFileSync(join(src, 'config.json'), JSON.stringify({ memory_half_life_days: 7 }));
    expect(() => exporter.export(Buffer.alloc(32, 1), undefined, { recordApisNotCarried: rec.record })).not.toThrow();
  });

  it('10o: on the plaintext path the count rides on the first part of the plaintext engine.db, never on a raw chunk', () => {
    const src = source();
    const ceiling = { import_limit_mb: 100_000, baseline_mb: 1, k: 1.5, rest_factor: 1 };
    const { manifest } = new MigrationExporter({ lynoxDir: src, vaultKey: SRC_KEY })
      .export(Buffer.alloc(32, 1), undefined, { plain: { ceiling }, apisNotCarriedAck: 1, recordApisNotCarried: () => {} });
    const carrying = manifest.chunks.filter((c) => c.apisNotCarried !== undefined);
    expect(carrying.map((c) => [c.type, c.name.split(':')[0], c.apisNotCarried])).toEqual([['sqlite_db_plain', 'engine.db', { count: 1 }]]);
    expect(carrying[0]!.name === 'engine.db' || carrying[0]!.name === 'engine.db:part0').toBe(true);
  });

  it('14b: an export a later step stops records nothing; one that goes records once', () => {
    const src = source();
    const rec = recorder();
    const tight = new MigrationExporter({ lynoxDir: src, vaultKey: SRC_KEY, bounds: { maxChunks: 1, maxTotalBytes: 1 } });
    expect(stopOf(() => tight.export(Buffer.alloc(32, 1), undefined, { apisNotCarriedAck: 1, recordApisNotCarried: rec.record })).code).toBe('data_too_large');
    expect(rec.calls, 'nothing recorded for an export that sent nothing').toEqual([]);
    new MigrationExporter({ lynoxDir: src, vaultKey: SRC_KEY }).export(Buffer.alloc(32, 1), undefined, { apisNotCarriedAck: 1, recordApisNotCarried: rec.record });
    expect(rec.calls).toEqual([1]);
  });

  it('a stop that names more files than it lists carries the rest as a number, not as words', () => {
    const src = source();
    for (let i = 0; i < 24; i++) writeFileSync(join(src, 'apis', `u${String(i).padStart(2, '0')}.json`), profile(`u${String(i)}`));
    const stop = stopOf(() => new MigrationExporter({ lynoxDir: src, vaultKey: SRC_KEY }).export(Buffer.alloc(32, 1), undefined, { apisNotCarriedAck: 1, recordApisNotCarried: () => {} }));
    expect(stop.code).toBe('apis_changed');
    expect(stop.params?.['count']).toBe(25);
    expect(stop.params?.['more']).toBe(5);
    expect(String(stop.params?.['names']).split(', ')).toHaveLength(20);
    expect(String(stop.params?.['names'])).not.toMatch(/more/);
  });

  it('14b: a recorder that fails stops the export; an export with files left out and no recorder stops too', () => {
    const src = source();
    const exporter = new MigrationExporter({ lynoxDir: src, vaultKey: SRC_KEY });
    const failing = stopOf(() => exporter.export(Buffer.alloc(32, 1), undefined, { apisNotCarriedAck: 1, recordApisNotCarried: () => { throw new Error('disk full'); } }));
    expect(failing.code).toBe('export_failed');
    expect(failing.message).toMatch(/could not record/);
    expect(stopOf(() => exporter.export(Buffer.alloc(32, 1), undefined, { apisNotCarriedAck: 1 })).code).toBe('export_failed');
  });
});

describe('a bundle that still carries apis/ (P2 rule 16)', { timeout: 60_000 }, () => {
  it('10: is refused in phase 1 with the update-the-source text, and nothing on the destination changes', () => {
    const dst = tmp();
    seedEngine(dst, ['own'], []);
    mkdirSync(join(dst, 'apis'));
    writeFileSync(join(dst, 'apis', 'own.json'), profile('own'));
    writeFileSync(join(dst, 'config.json'), JSON.stringify({ memory_half_life_days: 3 }));
    const before = new Database(join(dst, 'engine.db'), { readonly: true });
    const rowsBefore = before.prepare('SELECT id FROM connections ORDER BY id').all();
    before.close();

    const importer = new MigrationImporter({ lynoxDir: dst, vaultKey: DST_KEY });
    const key = keyFor(importer);
    const config = Buffer.from(JSON.stringify({ memory_half_life_days: 9 }), 'utf-8');
    const apis = Buffer.from(JSON.stringify({ dir: 'apis', files: { 'sentinel.json': Buffer.from('x').toString('base64') } }), 'utf-8');
    const metas: MigrationChunkMeta[] = [
      { seq: 0, type: 'config', name: 'config', originalSize: config.length, checksum: sha256(config) },
      { seq: 1, type: 'portable_dir', name: 'apis', originalSize: apis.length, checksum: sha256(apis) },
    ];
    const base = { version: 1 as const, exportedAt: new Date().toISOString(), lynoxVersion: 'old', totalChunks: 2, chunks: metas };
    const manifestHash = computeManifestHash(base);
    importer.setManifest({ ...base, manifestHash });
    importer.receiveChunk(encryptChunk(config, key, 0, manifestHash));
    importer.receiveChunk(encryptChunk(apis, key, 1, manifestHash));
    _resetRestoreLockForTests();

    expect(() => importer.restore()).toThrow(APIS_BUNDLE_REFUSAL);
    expect(APIS_BUNDLE_REFUSAL).toBe('This export still carries API profile files from an older version. Update the source first, then export again.');

    expect(readdirSync(join(dst, 'apis')).sort()).toEqual(['own.json']);
    const after = new Database(join(dst, 'engine.db'), { readonly: true });
    expect(after.prepare('SELECT id FROM connections ORDER BY id').all()).toEqual(rowsBefore);
    after.close();
    expect(JSON.parse(readFileSync(join(dst, 'config.json'), 'utf-8'))).toEqual({ memory_half_life_days: 3 });
  });

  it('is found before the restore, by the chunk name or by the bundle\'s own dir, so the destination need not shut down', () => {
    const asked = (name: string, dir: string): boolean => {
      const importer = new MigrationImporter({ lynoxDir: tmp(), vaultKey: DST_KEY });
      const key = keyFor(importer);
      const body = Buffer.from(JSON.stringify({ dir, files: {} }), 'utf-8');
      const metas: MigrationChunkMeta[] = [{ seq: 0, type: 'portable_dir', name, originalSize: body.length, checksum: sha256(body) }];
      const base = { version: 1 as const, exportedAt: new Date().toISOString(), lynoxVersion: 'old', totalChunks: 1, chunks: metas };
      const manifestHash = computeManifestHash(base);
      importer.setManifest({ ...base, manifestHash });
      importer.receiveChunk(encryptChunk(body, key, 0, manifestHash));
      return importer.bundlesCarryApis();
    };
    expect(asked('apis', 'apis')).toBe(true);
    expect(asked('workspace', 'apis')).toBe(true);
    expect(asked('workspace', 'workspace')).toBe(false);
  });

  it('a count of files not carried on any chunk but the first part of engine.db, or not a positive whole number, is refused at the manifest', () => {
    const at = (meta: Partial<MigrationChunkMeta>): () => void => () => {
      const importer = new MigrationImporter({ lynoxDir: tmp(), vaultKey: DST_KEY });
      keyFor(importer);
      const m: MigrationChunkMeta = { seq: 0, type: 'sqlite_db', name: 'engine.db', originalSize: 1, checksum: sha256(Buffer.from('x')), ...meta };
      const base = { version: 1 as const, exportedAt: new Date().toISOString(), lynoxVersion: 'x', totalChunks: 1, chunks: [m] };
      importer.setManifest({ ...base, manifestHash: computeManifestHash(base) });
    };
    expect(at({ type: 'sqlite_db', name: 'history.db', apisNotCarried: { count: 1 } })).toThrow(/not the first part of engine\.db/);
    expect(at({ type: 'config', name: 'config', apisNotCarried: { count: 1 } })).toThrow(/not the first part of engine\.db/);
    expect(at({ name: 'engine.db:part1', apisNotCarried: { count: 1 } })).toThrow(/not the first part of engine\.db/);
    for (const count of [0, -1, 1.5, '1']) {
      expect(at({ apisNotCarried: { count } as unknown as { count: number } }), String(count)).toThrow(/positive whole number/);
    }
    expect(at({ apisNotCarried: { count: 2 } })).not.toThrow();
  });
});

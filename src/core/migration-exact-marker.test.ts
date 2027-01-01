import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { EngineDb } from './engine-db.js';
import { RunHistory } from './run-history.js';
import { ExactMirror } from './history-markers.js';
import { MigrationExporter } from './migration-export.js';
import { MigrationImporter } from './migration-import.js';
import { storeErasureImportRefusal } from './containment-erasure.js';
import { generateEphemeralKeypair, serializePublicKey, deserializePublicKey, deriveTransferKey } from './migration-crypto.js';

// An instance that holds the exact marker keeps it across a migration import that replaces its
// engine.db and history.db with a bundle's (cut S3-E, `migration-import.ts`). The marker and this
// instance's copy are written into the staged copies, before the swap.

const VAULT_KEY = 'exact-marker-import-test-key-2026';
const INSTANCE = 'inst-dst';

describe('migration import — the exact marker', { timeout: 30_000 }, () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  function tmp(): string {
    const d = mkdtempSync(join(tmpdir(), 'lynox-import-exact-'));
    dirs.push(d);
    return d;
  }

  function seed(dir: string, opts: { engineMarker?: boolean; copyFor?: string } = {}): void {
    const e = new EngineDb(join(dir, 'engine.db'), VAULT_KEY);
    if (opts.engineMarker) e.setExactMarker();
    e.close();
    const h = new RunHistory(join(dir, 'history.db'));
    if (opts.copyFor !== undefined) new ExactMirror(h.getDb(), opts.copyFor).set();
    h.close();
  }

  function importInto(src: string, dst: string): void {
    const importer = new MigrationImporter({ lynoxDir: dst, vaultKey: VAULT_KEY });
    const handshake = importer.startHandshake('b'.repeat(64));
    const keypair = generateEphemeralKeypair();
    const key = deriveTransferKey(keypair.privateKey, deserializePublicKey(handshake.serverPubKey), Buffer.from(handshake.challengeNonce, 'hex'));
    importer.completeHandshake(serializePublicKey(keypair.publicKey));
    const { manifest, chunks } = new MigrationExporter({ lynoxDir: src, vaultKey: VAULT_KEY }).export(key);
    importer.setManifest(manifest);
    for (const chunk of chunks) importer.receiveChunk(chunk);
    const verification = importer.restore();
    expect(verification.databasesRestored).toEqual(expect.arrayContaining(['engine.db', 'history.db']));
  }

  function state(dir: string): { engine: boolean; copy: string | null } {
    const e = new Database(join(dir, 'engine.db'), { readonly: true });
    const h = new Database(join(dir, 'history.db'), { readonly: true });
    try {
      return {
        engine: e.prepare('SELECT 1 FROM exact_marker WHERE id = 1').get() !== undefined,
        copy: (h.prepare('SELECT instance_id FROM exact_marker_mirror WHERE id = 1').get() as { instance_id: string } | undefined)?.instance_id ?? null,
      };
    } finally {
      e.close();
      h.close();
    }
  }

  const managed = (): void => {
    vi.stubEnv('LYNOX_MANAGED_CONTROL_PLANE_URL', 'https://cp.example.invalid');
    vi.stubEnv('LYNOX_MANAGED_INSTANCE_ID', INSTANCE);
    vi.stubEnv('LYNOX_HTTP_SECRET', 's');
  };

  it('a destination that holds the marker keeps it and its copy, though the bundle carries neither', () => {
    managed();
    const src = tmp(); const dst = tmp();
    seed(src); seed(dst, { engineMarker: true, copyFor: INSTANCE });
    importInto(src, dst);
    expect(state(dst)).toEqual({ engine: true, copy: INSTANCE });
  });

  it('held only by its own copy in history.db: kept as well', () => {
    managed();
    const src = tmp(); const dst = tmp();
    seed(src); seed(dst, { copyFor: INSTANCE });
    importInto(src, dst);
    expect(state(dst)).toEqual({ engine: true, copy: INSTANCE });
  });

  it('the control: a destination without the marker gets none', () => {
    managed();
    const src = tmp(); const dst = tmp();
    seed(src); seed(dst);
    importInto(src, dst);
    expect(state(dst)).toEqual({ engine: false, copy: null });
  });

  it('a destination carrying only another instance\'s copy is not held, and nothing is written', () => {
    managed();
    const src = tmp(); const dst = tmp();
    seed(src); seed(dst, { copyFor: 'someone-else' });
    importInto(src, dst);
    expect(state(dst)).toEqual({ engine: false, copy: null });
  });
  it('a marker that cannot be written into the staged copy stops the import with nothing replaced', () => {
    managed();
    const src = tmp(); const dst = tmp();
    seed(src); seed(dst, { engineMarker: true, copyFor: INSTANCE });
    // The bundle's engine.db refuses the marker row.
    const raw = new Database(join(src, 'engine.db'));
    raw.exec("CREATE TRIGGER refuse_marker BEFORE INSERT ON exact_marker BEGIN SELECT RAISE(ABORT, 'refused'); END;");
    raw.close();
    const before = readFileSync(join(dst, 'engine.db'));
    expect(() => importInto(src, dst)).toThrow(/refused/);
    expect(readFileSync(join(dst, 'engine.db')).equals(before)).toBe(true);
    expect(state(dst)).toEqual({ engine: true, copy: INSTANCE });
    expect(readdirSync(dst).filter((f) => f.includes('migration-tmp'))).toEqual([]);
  });

  // An import replaces engine.db, and with it the mark that fences a store connection being
  // erased: the erasure would lose its record and the connection its fence.
  it('is refused while a store connection\'s erasure is open, and engine.db stays byte-identical', () => {
    const src = tmp(); const dst = tmp();
    seed(src); seed(dst);
    const raw = new Database(join(dst, 'engine.db'));
    raw.prepare(
      "INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, deadline) VALUES ('e-1', 'api', 'shop-acme', 'owner_remove', 'enumerated', 2, 'running', 'now', 'later')",
    ).run();
    raw.close();
    const before = readFileSync(join(dst, 'engine.db'));
    expect(() => importInto(src, dst)).toThrow(storeErasureImportRefusal());
    expect(readFileSync(join(dst, 'engine.db')).equals(before)).toBe(true);
  });

  it('is refused with the text that names the chat while the open erasure ended failed', () => {
    const src = tmp(); const dst = tmp();
    seed(src); seed(dst);
    const raw = new Database(join(dst, 'engine.db'));
    raw.prepare(
      "INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, failed_step, marked_at, deadline) VALUES ('e-1', 'api', 'shop-acme', 'owner_remove', 'enumerated', 2, 'failed', 'sinks', 'now', 'later')",
    ).run();
    raw.close();
    const before = readFileSync(join(dst, 'engine.db'));
    expect(() => importInto(src, dst)).toThrow("A store connection's erasure on this instance failed and has stopped, and an import would replace that erasure's record. Nothing was imported or changed. Ask lynox in the chat to start it again. Once the erasure is through, import again.");
    expect(readFileSync(join(dst, 'engine.db')).equals(before)).toBe(true);
  });

  it('the control: a released erasure does not stop the import', () => {
    const src = tmp(); const dst = tmp();
    seed(src); seed(dst);
    const raw = new Database(join(dst, 'engine.db'));
    raw.prepare(
      "INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, released_at, deadline) VALUES ('e-1', 'api', 'shop-acme', 'owner_remove', 'done', 9, 'done', 'now', 'now', 'later')",
    ).run();
    raw.close();
    importInto(src, dst);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MigrationExporter } from './migration-export.js';
import { MigrationImporter } from './migration-import.js';
import { generateEphemeralKeypair, serializePublicKey, deserializePublicKey, deriveTransferKey } from './migration-crypto.js';

// A destination session ends once it has expired, also when no request comes in after it: the
// parts it received are released then, not when the next attempt arrives.

const SESSION_MS = 30 * 60 * 1000;
const TOKEN = 'b'.repeat(64);
// The two instances' vault keys: any value, as long as they differ.
const SRC_VAULT = 's'.repeat(32);
const DST_VAULT = 'd'.repeat(32);

/** The parts a session holds, read from the importer's own state. */
const held = (importer: MigrationImporter): Buffer[] => {
  const session = (importer as unknown as { session: { receivedChunks: Map<number, Buffer> } | null }).session;
  return session === null ? [] : [...session.receivedChunks.values()];
};
const zeroed = (buf: Buffer): boolean => buf.every((b) => b === 0);

describe('a migration session that expires releases the parts it received', () => {
  const dirs: string[] = [];
  const tmp = (): string => {
    const d = mkdtempSync(join(tmpdir(), 'lynox-import-expiry-'));
    dirs.push(d);
    return d;
  };

  afterEach(() => {
    vi.useRealTimers();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  /** A session on `importer` that has taken a manifest and all its parts, and its id. */
  const receive = (importer: MigrationImporter): string => {
    const src = tmp();
    mkdirSync(join(src, 'apis'), { recursive: true });
    writeFileSync(join(src, 'apis', 'shop.json'), '{"id":"shop"}');
    const exporter = new MigrationExporter({ lynoxDir: src, vaultKey: SRC_VAULT });
    const sh = importer.startHandshake(TOKEN);
    const kp = generateEphemeralKeypair();
    const key = deriveTransferKey(kp.privateKey, deserializePublicKey(sh.serverPubKey), Buffer.from(sh.challengeNonce, 'hex'));
    importer.completeHandshake(serializePublicKey(kp.publicKey));
    const { manifest, chunks } = exporter.export(key);
    importer.setManifest(manifest);
    for (const c of chunks) importer.receiveChunk(c);
    return sh.sessionId;
  };

  it('once the timeout has passed, with no request coming in, and not a moment before', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const importer = new MigrationImporter({ lynoxDir: tmp(), vaultKey: DST_VAULT });
    receive(importer);
    const parts = held(importer);
    expect(parts.length).toBeGreaterThan(0);
    expect(parts.some((p) => !zeroed(p))).toBe(true);

    // At the timeout itself the session still counts as active (`isActive` ends it only past it).
    vi.advanceTimersByTime(SESSION_MS);
    expect(importer.isActive).toBe(true);
    expect(held(importer)).toHaveLength(parts.length);
    expect(parts.some((p) => !zeroed(p))).toBe(true);

    vi.advanceTimersByTime(1);
    expect(held(importer)).toEqual([]);
    expect(parts.every(zeroed)).toBe(true);
  });

  it('leaves a later session as it is when the earlier one\'s time runs out', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const importer = new MigrationImporter({ lynoxDir: tmp(), vaultKey: DST_VAULT });
    const first = importer.startHandshake(TOKEN);
    // The source stops before its manifest and ends the first session; ten minutes later a new one starts.
    expect(importer.abortBeforeManifest(first.sessionId)).toBe('aborted');
    vi.advanceTimersByTime(10 * 60 * 1000);
    receive(importer);
    const parts = held(importer);
    expect(parts.length).toBeGreaterThan(0);

    // The first session's time runs out while the second is active.
    vi.advanceTimersByTime(SESSION_MS - 10 * 60 * 1000 + 1);
    expect(held(importer)).toHaveLength(parts.length);
    expect(parts.some((p) => !zeroed(p))).toBe(true);
    expect(importer.isActive).toBe(true);
  });

  it('keeps a session held for a restore past its expiry', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const importer = new MigrationImporter({ lynoxDir: tmp(), vaultKey: DST_VAULT });
    receive(importer);
    const parts = held(importer);
    importer.holdForRestore();

    vi.advanceTimersByTime(SESSION_MS + 1);
    expect(held(importer)).toHaveLength(parts.length);
    expect(parts.some((p) => !zeroed(p))).toBe(true);
    // Also when a request looks at the session after its time.
    expect(importer.isActive).toBe(true);
    expect(held(importer)).toHaveLength(parts.length);
    importer.cleanup();
    expect(parts.every(zeroed)).toBe(true);
  });
});

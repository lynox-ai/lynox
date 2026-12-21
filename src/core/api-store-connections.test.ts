import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { EngineDb } from './engine-db.js';
import { ConnectionStore } from './connection-store.js';
import { ApiStore, mapFlatImportState, type ApiProfile } from './api-store.js';

describe('ApiStore ⇄ connections projection (Foundation Rework v2 — S4b)', () => {
  const tmpDirs: string[] = [];
  const engines: EngineDb[] = [];

  function makeCs(): { cs: ConnectionStore; engine: EngineDb } {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-apiconn-'));
    tmpDirs.push(dir);
    const engine = new EngineDb(join(dir, 'engine.db'), '');
    engines.push(engine);
    return { cs: new ConnectionStore(engine), engine };
  }

  /** A start's import, as the boot runs it: the state mapped for engine.db, then the import. */
  function startImport(w: ApiStore, dir: string, cs: ConnectionStore, engine: EngineDb): number {
    return w.importFromDirectoryIfNeeded(dir, cs, mapFlatImportState(dirname(engine.path), dir, engine));
  }

  function apisDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-apis-'));
    tmpDirs.push(dir);
    return dir;
  }

  /** A rich v2 profile exercising every serialized field. schema_version=2 so
   *  migrateV1Profile is a no-op → the round-trip must be byte-faithful. */
  function richProfile(over: Partial<ApiProfile> = {}): ApiProfile {
    return {
      id: 'stripe',
      name: 'Stripe',
      base_url: 'https://api.stripe.com',
      description: 'Payments API',
      auth: {
        type: 'oauth2',
        oauth: {
          token_url: 'https://api.stripe.com/oauth/token',
          grant_type: 'client_credentials',
          client_id_key: 'STRIPE_CLIENT_ID',
          client_secret_key: 'STRIPE_CLIENT_SECRET',
        },
        vault_keys: ['STRIPE_REFRESH'],
      },
      rate_limit: { requests_per_second: 25 },
      endpoints: [{ method: 'GET', path: '/v1/charges', description: 'List charges' }],
      guidelines: ['Use idempotency keys'],
      avoid: ['Do not poll'],
      notes: ['Cursor pagination'],
      response_shape: { kind: 'reduce', include: ['data[].id'], max_array_items: 10 },
      concurrency: { parallel_ok: true, max_in_flight: 5 },
      output_volume: 'medium',
      cost: { model: 'per_call', rate_usd: 0 },
      provenance: { source: 'openapi', source_url: 'https://stripe.com/openapi.json', schema_version: 2 },
      ...over,
    };
  }

  afterEach(() => {
    for (const e of engines.splice(0)) { try { e.close(); } catch { /* ignore */ } }
    for (const d of tmpDirs.splice(0)) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
  });

  it('save → loadFromConnections round-trips a rich profile byte-faithfully', () => {
    const { cs } = makeCs();
    const w = new ApiStore();
    w.setConnectionStore(cs);
    const p = richProfile();
    expect(w.save(p)).toEqual({ ok: true, isNew: true });

    // A fresh store projecting from connections reconstructs the exact profile.
    const r = new ApiStore();
    expect(r.loadFromConnections(cs)).toBe(1);
    expect(r.get('stripe')).toEqual(p);
    // and the hostname hot-path index is rebuilt.
    expect(r.getByHostname('api.stripe.com')?.id).toBe('stripe');
  });

  it('save derives vault_keys from auth.vault_keys, the oauth key fields, and the runtime token slots', () => {
    const { cs } = makeCs();
    const w = new ApiStore();
    w.setConnectionStore(cs);
    w.save(richProfile());
    const keys = cs.get('stripe')?.vaultKeys ?? [];
    // The last two are what `fetch_token` writes at runtime — named here because
    // no configuration field ever carries them.
    expect([...keys].sort()).toEqual([
      'STRIPE_ACCESS_TOKEN', 'STRIPE_CLIENT_ID', 'STRIPE_CLIENT_SECRET', 'STRIPE_REFRESH', 'STRIPE_REFRESH_TOKEN',
    ]);
  });

  it('save stores kind=api, direction=outbound, subject_id=null', () => {
    const { cs } = makeCs();
    const w = new ApiStore();
    w.setConnectionStore(cs);
    w.save(richProfile());
    const row = cs.get('stripe');
    expect(row?.kind).toBe('api');
    expect(row?.direction).toBe('outbound');
    expect(row?.subjectId).toBeNull();
  });

  it('save returns false on update (existing profile)', () => {
    const { cs } = makeCs();
    const w = new ApiStore();
    w.setConnectionStore(cs);
    expect(w.save(richProfile())).toEqual({ ok: true, isNew: true });
    expect(w.save(richProfile({ description: 'Updated' }))).toEqual({ ok: true, isNew: false });
    expect(cs.count('api')).toBe(1);
    // fresh projection reflects the update.
    const r = new ApiStore();
    r.loadFromConnections(cs);
    expect(r.get('stripe')?.description).toBe('Updated');
  });

  it('remove deletes from memory AND connections', () => {
    const { cs } = makeCs();
    const w = new ApiStore();
    w.setConnectionStore(cs);
    w.save(richProfile());
    expect(w.remove('stripe', undefined, { record: 'closing' })).toBe(true);
    expect(w.get('stripe')).toBeUndefined();
    expect(cs.get('stripe')).toBeUndefined();
    expect(w.remove('stripe', undefined, { record: 'closing' })).toBe(false);
  });

  it('importFromDirectoryIfNeeded imports flat JSON, records it done in engine.db and writes nothing in the directory, keeps files, and is idempotent', () => {
    const { cs, engine } = makeCs();
    const dir = apisDir();
    writeFileSync(join(dir, 'stripe.json'), JSON.stringify(richProfile()), { mode: 0o600 });
    writeFileSync(join(dir, 'plausible.json'), JSON.stringify(richProfile({ id: 'plausible', name: 'Plausible', base_url: 'https://plausible.io' })), { mode: 0o600 });

    const w = new ApiStore();
    expect(startImport(w, dir, cs, engine)).toBe(2);
    expect(cs.count('api')).toBe(2);
    expect(cs.flatImportState()).toBe('done');
    // flat files preserved as backup (not deleted), and nothing written beside them.
    expect(readdirSync(dir).sort()).toEqual(['plausible.json', 'stripe.json']);

    // Second start: recorded done → no-op, no double-import.
    expect(startImport(w, dir, cs, engine)).toBe(0);
    expect(cs.count('api')).toBe(2);
  });

  it('importFromDirectoryIfNeeded skips (no clobber) when connections already has api rows, and records it done', () => {
    const { cs, engine } = makeCs();
    const dir = apisDir();
    // connections already authoritative (e.g. re-provision) with a DIFFERENT row.
    const seed = new ApiStore();
    seed.setConnectionStore(cs);
    seed.save(richProfile({ id: 'preexisting', name: 'Pre', base_url: 'https://pre.example' }));
    writeFileSync(join(dir, 'stripe.json'), JSON.stringify(richProfile()), { mode: 0o600 });

    const w = new ApiStore();
    expect(startImport(w, dir, cs, engine)).toBe(0); // an api row maps it done
    expect(cs.count('api')).toBe(1); // stripe NOT imported
    expect(cs.get('stripe')).toBeUndefined();
    // Recorded done in engine.db so we stop re-scanning; nothing written in the directory.
    expect(cs.flatImportState()).toBe('done');
    expect(existsSync(join(dir, '.imported-to-connections'))).toBe(false);
  });

  it('importFromDirectoryIfNeeded is a no-op on a fresh install (no dir / no files), and records no state', () => {
    const { cs, engine } = makeCs();
    const w = new ApiStore();
    // absent dir
    expect(startImport(w, join(tmpdir(), 'lynox-does-not-exist-xyz'), cs, engine)).toBe(0);
    // empty dir → no state (cheap re-check next boot), nothing imported
    const dir = apisDir();
    expect(startImport(w, dir, cs, engine)).toBe(0);
    expect(cs.flatImportState()).toBeNull();
    expect(readdirSync(dir)).toEqual([]);
    expect(cs.count('api')).toBe(0);
  });

  it('degraded (no ConnectionStore): save/remove fall back to the flat-JSON directory', () => {
    const dir = apisDir();
    const w = new ApiStore(); // no setConnectionStore
    expect(w.save(richProfile(), dir)).toEqual({ ok: true, isNew: true });
    expect(existsSync(join(dir, 'stripe.json'))).toBe(true);
    // fallback delete removes the file.
    expect(w.remove('stripe', dir)).toBe(true);
    expect(existsSync(join(dir, 'stripe.json'))).toBe(false);
  });

  it('degraded: remove deletes an on-disk orphan not registered in memory (pre-S4b behaviour)', () => {
    const dir = apisDir();
    const w = new ApiStore(); // no connStore
    // A profile file dropped into apisDir after boot — never registered in memory.
    writeFileSync(join(dir, 'orphan.json'), JSON.stringify(richProfile({ id: 'orphan' })), { mode: 0o600 });
    expect(w.get('orphan')).toBeUndefined();
    expect(w.remove('orphan', dir)).toBe(true); // disk-only orphan delete
    expect(existsSync(join(dir, 'orphan.json'))).toBe(false);
  });

  it('a stored oauth2 profile on a protected slot: the boot names what stays, and remove still reaches it', () => {
    // A row as an older engine stored it, before the gate refused such ids. The
    // boot refuses to register it; its stderr line is the operator's only notice,
    // so it must say that nothing was deleted and how to get rid of the row.
    const { cs } = makeCs();
    const { id, name, ...rest } = richProfile({ id: 'mail-account-foo', name: 'Old' });
    cs.upsert({ id, kind: 'api', name, subjectId: null, direction: 'outbound', configJson: JSON.stringify(rest), vaultKeys: [], status: 'active' });
    const w = new ApiStore();
    w.setConnectionStore(cs);
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      w.loadFromConnections(cs);
      const logged = warn.mock.calls.map((c) => String(c[0])).join('');
      expect(w.get('mail-account-foo')).toBeUndefined();
      expect(logged).toMatch(/Skipping profile "mail-account-foo"/);
      expect(logged).toMatch(/Nothing was deleted/);
      expect(logged).toMatch(/MAIL_ACCOUNT_FOO_ACCESS_TOKEN and MAIL_ACCOUNT_FOO_REFRESH_TOKEN is left as it is/);
      expect(logged).not.toMatch(/Nothing was saved/);
    } finally {
      warn.mockRestore();
    }
    // The way out the line names: deleting by id reaches the unregistered row.
    expect(cs.count('api')).toBe(1);
    expect(w.remove('mail-account-foo', undefined, { record: 'closing' })).toBe(true);
    expect(cs.count('api')).toBe(0);
  });

  it('round-trips custom_endpoint_ack faithfully — the BYOK consent gate survives the projection', () => {
    const { cs } = makeCs();
    const w = new ApiStore();
    w.setConnectionStore(cs);
    const ack = { accepted: true as const, hosts: ['custom.example.com'], accepted_at: '2026-07-03T00:00:00.000Z' };
    w.save(richProfile({ base_url: 'https://custom.example.com', custom_endpoint_ack: ack }));
    const r = new ApiStore();
    r.loadFromConnections(cs);
    expect(r.get('stripe')?.custom_endpoint_ack).toEqual(ack);
  });

  it('save collects oauth.refresh_token_key into vault_keys', () => {
    const { cs } = makeCs();
    const w = new ApiStore();
    w.setConnectionStore(cs);
    w.save(richProfile({
      auth: { type: 'oauth2', oauth: { grant_type: 'refresh_token', refresh_token_key: 'RT_KEY' }, vault_keys: [] },
    }));
    expect(cs.get('stripe')?.vaultKeys).toContain('RT_KEY');
  });

  it('loadFromConnections skips a connection row missing required profile fields', () => {
    const { cs, engine } = makeCs();
    // A malformed api row: config_json with no base_url/description.
    engine.getDb().prepare(
      "INSERT INTO connections (id, kind, name, config_json) VALUES ('broken','api','Broken','{}')",
    ).run();
    const r = new ApiStore();
    expect(r.loadFromConnections(cs)).toBe(0); // skipped, not loaded
    expect(r.get('broken')).toBeUndefined();
  });

  it('loadFromConnections names a row whose config is not JSON without quoting the config', () => {
    const { cs, engine } = makeCs();
    // An unquoted value: V8's message then quotes the text around the fault (`..."ase_url":
    // quoted-con"...`), and that text is the stored config. Other faults quote nothing, so the
    // seed must be one that does, or the negative assert below proves nothing.
    engine.getDb().prepare(
      "INSERT INTO connections (id, kind, name, config_json) VALUES ('broken','api','Broken','{\"base_url\": quoted-config}')",
    ).run();
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      expect(new ApiStore().loadFromConnections(cs)).toBe(0);
      const logged = stderr.mock.calls.map((c) => String(c[0])).join('');
      expect(logged).toContain('[lynox:api-store] Failed to load connection "broken": not valid JSON\n');
      expect(logged).not.toContain('quoted-con');
    } finally {
      stderr.mockRestore();
    }
  });

  // A file the import cannot take as a profile holds the whole import: it runs once, and a file
  // it passed over would be gone for good. The owner is told which file and what to do
  // (`importWaitsOn`); the import runs once the file is repaired or deleted.
  for (const [name, file, body, reason] of [
    ['an invalid profile id', 'bad.json', JSON.stringify(richProfile({ id: 'Bad ID!' })), 'invalid_id'],
    ['malformed JSON', 'corrupt.json', '{ not valid json', 'malformed'],
    ['a missing required field', 'thin.json', JSON.stringify({ id: 'thin', name: 'Thin' }), 'not_a_profile'],
  ] as const) {
    it(`importFromDirectoryIfNeeded waits on a file with ${name}: nothing is imported, the file is listed, the import stays open`, () => {
      const { cs, engine } = makeCs();
      const dir = apisDir();
      writeFileSync(join(dir, 'good.json'), JSON.stringify(richProfile({ id: 'good' })), { mode: 0o600 });
      writeFileSync(join(dir, file), body, { mode: 0o600 });
      const w = new ApiStore();
      expect(startImport(w, dir, cs, engine)).toBe(0);
      expect(cs.count('api')).toBe(0);
      expect(cs.flatImportState()).toBe('open');
      expect(readdirSync(dir).sort()).toEqual([file, 'good.json'].sort());
      expect(w.importWaitsOn()).toEqual([{ file, reason, deleteId: file.slice(0, -'.json'.length) }]);
    });
  }

  it('importFromDirectoryIfNeeded imports nothing and writes nothing in the directory when the atomic write fails (retries next boot)', () => {
    const dir = apisDir();
    writeFileSync(join(dir, 'stripe.json'), JSON.stringify(richProfile()), { mode: 0o600 });
    // A store whose atomic write throws (e.g. a transient DB lock).
    const failing = {
      getByKind: () => [],
      removedApiIds: () => new Set<string>(),
      broughtFlatFiles: () => new Set<string>(),
      importFlatRows: () => { throw new Error('database is locked'); },
    } as unknown as ConnectionStore;
    const w = new ApiStore();
    expect(w.importFromDirectoryIfNeeded(dir, failing, 'open')).toBe(0);
    // Nothing recorded done → the import will retry on the next boot (no silent loss).
    expect(readdirSync(dir)).toEqual(['stripe.json']);
  });

  it('loadFromConnections counts what it registered, not the rows it read', () => {
    const { cs } = makeCs();
    // Two writers, so each half of the pair is admitted where it is written and
    // both rows reach the table. `x-y` and `x_y` derive one vault slot, so the
    // boot admits the first and refuses the second.
    for (const id of ['x-y', 'x_y']) {
      const w = new ApiStore();
      w.setConnectionStore(cs);
      expect(w.save(richProfile({ id, base_url: `https://${id.replace(/[_-]/g, '')}.example.com` })).ok).toBe(true);
    }
    expect(cs.count('api')).toBe(2);
    // Restored in `finally`: this file's afterEach restores no mocks, so a failed
    // assert would otherwise leave stderr silenced for every later test.
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const r = new ApiStore();
      const loaded = r.loadFromConnections(cs);

      // A count of 2 would report a profile the store does not hold.
      expect(['x-y', 'x_y'].filter((id) => r.get(id) !== undefined)).toHaveLength(1);
      expect(loaded).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('loadFromConnections skips a row whose config_json is malformed (parse throws)', () => {
    const { cs, engine } = makeCs();
    engine.getDb().prepare(
      "INSERT INTO connections (id, kind, name, config_json) VALUES ('badcfg','api','Bad','not-json')",
    ).run();
    const r = new ApiStore();
    expect(r.loadFromConnections(cs)).toBe(0);
    expect(r.get('badcfg')).toBeUndefined();
  });

  it('save refuses a malformed id and does not persist it', () => {
    const { cs } = makeCs();
    const w = new ApiStore();
    w.setConnectionStore(cs);
    // register refuses the id (fails PROFILE_ID_PATTERN) → save must not persist a bad row.
    w.save(richProfile({ id: 'Bad ID!' }));
    expect(cs.count('api')).toBe(0);
    expect(cs.get('Bad ID!')).toBeUndefined();
  });
});

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EngineDb } from './engine-db.js';
import { KeywordSettingsStore, keywordSettingsProblem, type KeywordSettingsInput } from './keyword-settings.js';

const OK: KeywordSettingsInput = { endpoint: 'search_volume', locationCode: 2756, languageCode: 'de', ownDomain: null };

let dir: string;
let engine: EngineDb;
let store: KeywordSettingsStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-keyword-settings-'));
  engine = new EngineDb(join(dir, 'engine.db'));
  store = new KeywordSettingsStore(engine.getDb(), () => new Date('2026-12-16T12:00:00Z'));
});
afterEach(() => {
  engine.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('KeywordSettingsStore', () => {
  it('has no settings and no params until the owner sets them', () => {
    expect(store.get()).toBeNull();
    expect(store.params()).toBeNull();
  });

  it('stores one row and replaces it on the next write', () => {
    expect(store.set(OK)).toEqual({ ok: true, settings: { ...OK, updatedAt: '2026-12-16T12:00:00.000Z' } });
    expect(store.set({ ...OK, endpoint: 'serp_organic', ownDomain: 'shop.example.ch' }).ok).toBe(true);
    expect(store.get()).toMatchObject({ endpoint: 'serp_organic', ownDomain: 'shop.example.ch' });
    expect(store.params()).toEqual({ endpoint: 'serp_organic', locationCode: 2756, languageCode: 'de' });
    expect((engine.getDb().prepare('SELECT COUNT(*) AS n FROM keyword_settings').get() as { n: number }).n).toBe(1);
  });

  it('refuses an endpoint off the list, a bad location, a bad language and a domain that is more than a host', () => {
    expect(keywordSettingsProblem({ ...OK, endpoint: 'ranked_keywords' as never })).toBe('endpoint');
    expect(keywordSettingsProblem({ ...OK, endpoint: '__proto__' as never })).toBe('endpoint');
    for (const locationCode of [0, -1, 1.5, 10_000_000, Number.NaN]) expect(keywordSettingsProblem({ ...OK, locationCode })).toBe('location');
    for (const languageCode of ['DE', 'deu', 'd', '', 'de ']) expect(keywordSettingsProblem({ ...OK, languageCode })).toBe('language');
    for (const ownDomain of ['https://shop.ch', 'shop.ch/x', 'shop.ch:443', 'user@shop.ch', 'Shop.ch', 'localhost', '10.0.0.1', 'shop.ch.', '']) {
      expect(keywordSettingsProblem({ ...OK, ownDomain }), ownDomain).toBe('domain');
    }
    for (const ownDomain of ['shop.example.ch', 'xn--bcher-kva.ch', 'shop.xn--p1ai', 'a-b.c-d.example']) {
      expect(keywordSettingsProblem({ ...OK, ownDomain }), ownDomain).toBeNull();
    }
    expect(store.set({ ...OK, languageCode: 'DE' })).toEqual({ ok: false, problem: 'language' });
    expect(store.get()).toBeNull();
  });

  it('reads a damaged row as no settings, so no decision binds it', () => {
    engine.getDb().prepare("INSERT INTO keyword_settings (id, endpoint, location_code, language_code, own_domain, updated_at) VALUES (1, 'backlinks', 2756, 'de', NULL, 'x')").run();
    expect(store.get()).toBeNull();
    expect(store.params()).toBeNull();
  });
});

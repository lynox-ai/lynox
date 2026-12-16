/**
 * The owner's keyword settings: the endpoint a decided keyword card goes to, the location and the
 * language it is asked for, and the shop's own domain, against which a search position is read.
 *
 * Written only through the owner's route (`PUT /api/keyword-settings`); no tool writes here, and an
 * API profile, which a model can write, holds none of it. A card's decision binds the settings as
 * they were when the owner decided (its checksum covers endpoint, location and language), so a later
 * change does not move a decided card; it is used with what it was decided with, or not at all.
 */
import type Database from 'better-sqlite3';
import { isDataForSeoEndpointId, type DataForSeoEndpointId } from './dataforseo-endpoints.js';
import type { KeywordCardParams, KeywordCardSettings } from './keyword-cards.js';

export interface KeywordSettings {
  readonly endpoint: DataForSeoEndpointId;
  readonly locationCode: number;
  readonly languageCode: string;
  /** The shop's public domain (as it shows in search results), or null to use the store's own host. */
  readonly ownDomain: string | null;
  readonly updatedAt: string;
}

export type KeywordSettingsInput = Omit<KeywordSettings, 'updatedAt'>;

/** Why a settings write was refused. */
export type KeywordSettingsProblem = 'endpoint' | 'location' | 'language' | 'domain';

const LANGUAGE_CODE = /^[a-z]{2}$/;
const MAX_LOCATION_CODE = 9_999_999;
// A host name in lower case: labels of letters, digits and inner hyphens, at least two labels, a
// last label of letters or a punycode label (`xn--…`). No scheme, port, path, user, IP literal or
// trailing dot.
const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

/** The first problem of `input`, or null when it may be stored. */
export function keywordSettingsProblem(input: KeywordSettingsInput): KeywordSettingsProblem | null {
  if (typeof input.endpoint !== 'string' || !isDataForSeoEndpointId(input.endpoint)) return 'endpoint';
  if (!Number.isInteger(input.locationCode) || input.locationCode <= 0 || input.locationCode > MAX_LOCATION_CODE) return 'location';
  if (typeof input.languageCode !== 'string' || !LANGUAGE_CODE.test(input.languageCode)) return 'language';
  if (input.ownDomain !== null && (typeof input.ownDomain !== 'string' || !HOST.test(input.ownDomain))) return 'domain';
  return null;
}

interface SettingsRow {
  endpoint: string;
  location_code: number;
  language_code: string;
  own_domain: string | null;
  updated_at: string;
}

export class KeywordSettingsStore implements KeywordCardSettings {
  constructor(private readonly db: Database.Database, private readonly now: () => Date = () => new Date()) {}

  /** The stored settings, or null when none are set or the row no longer reads as valid. */
  get(): KeywordSettings | null {
    const row = this.db.prepare('SELECT endpoint, location_code, language_code, own_domain, updated_at FROM keyword_settings WHERE id = 1').get() as SettingsRow | undefined;
    if (row === undefined) return null;
    const input = { endpoint: row.endpoint as DataForSeoEndpointId, locationCode: row.location_code, languageCode: row.language_code, ownDomain: row.own_domain };
    if (keywordSettingsProblem(input) !== null) return null;
    return { ...input, updatedAt: row.updated_at };
  }

  /** Stores `input`, replacing what was there; refused with the first problem. */
  set(input: KeywordSettingsInput): { readonly ok: true; readonly settings: KeywordSettings } | { readonly ok: false; readonly problem: KeywordSettingsProblem } {
    const problem = keywordSettingsProblem(input);
    if (problem !== null) return { ok: false, problem };
    const updatedAt = this.now().toISOString();
    this.db.prepare(`INSERT INTO keyword_settings (id, endpoint, location_code, language_code, own_domain, updated_at) VALUES (1, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET endpoint = excluded.endpoint, location_code = excluded.location_code, language_code = excluded.language_code,
        own_domain = excluded.own_domain, updated_at = excluded.updated_at`).run(input.endpoint, input.locationCode, input.languageCode, input.ownDomain, updatedAt);
    return { ok: true, settings: { endpoint: input.endpoint, locationCode: input.locationCode, languageCode: input.languageCode, ownDomain: input.ownDomain, updatedAt } };
  }

  /** What a card's decision binds; null until the owner has set them. */
  params(): KeywordCardParams | null {
    const s = this.get();
    return s === null ? null : { endpoint: s.endpoint, locationCode: s.locationCode, languageCode: s.languageCode };
  }
}

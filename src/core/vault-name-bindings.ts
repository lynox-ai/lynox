/**
 * Where each of the owner's vault secrets may go: a vault name, bound to the destinations the
 * owner allowed for it (`profile-secret-view.ts`, {@link credentialEndpoints}: the origin of a
 * profile's `base_url` and its whole token endpoint).
 *
 * A name that is not a token slot carried no destination of its own before: whatever profile
 * named it, the engine sent it to that profile's hosts. A profile is the model's to write, so a
 * second profile naming the owner's secret on a host of its choosing took the secret there. A
 * binding says where the value goes, and only a person widens it:
 *
 * - once, at the first boot with this table, every name exactly one kind of destination is named
 *   for is bound to it ({@link migrateVaultNameBindings}); a name two profiles send to different
 *   places stays unbound, since which one the owner meant cannot be told;
 * - after that, only the owner's interactive save of a profile adds to it, after a question that
 *   names the vault name and the new destinations ({@link VaultNameBindings.extend}).
 *
 * Writing a new value under a name (`PUT /api/secrets/:name`, `ask_secret`) leaves a binding as it
 * is: a new value is not a new destination. Two things shrink a binding: a profile that is deleted
 * or moves to other destinations takes the destinations no other profile of the owner still sends
 * the name to ({@link VaultNameBindings.narrowAfterChange}), and the erasure of a store connection
 * removes the erased shop's destinations, so its address does not outlive the shop's data
 * (`store-host-remains.ts`). A name either leaves with no destination is not unbound: it keeps
 * {@link ERASED_DESTINATION}, so it stays bound elsewhere. No profile sends it (`nameMayGo` finds
 * no destination of a profile among its bindings), and a `secret:` reference to it is refused at
 * every origin without a question, as before the erasure (`agent.ts`); an unbound name would be
 * asked about instead.
 */
import type Database from 'better-sqlite3';
import type { ApiProfile, ApiStore } from './api-store.js';
import { isMandateAuthored } from './api-store.js';
import { credentialEndpoints, secretBearingNames } from './profile-secret-view.js';
import { OAUTH_PRESETS, isPresetClientSecretName, presetClientKeys, presetStoreHost } from './oauth-presets.js';
import type { PromptText } from '../types/index.js';
import { BINDING_DIALOG, type DialogLanguage } from '../tools/dialog-text.js';
import type { OwnerPrincipal } from './secret-releases.js';
import { shapedForLog, VAULT_NAME_SHAPE } from './profile-value-shape.js';

/**
 * The one destination of a name the erasure of a store connection left with none
 * (`store-host-remains.ts`). It parses as a URL on the reserved `.invalid` domain (RFC 6761), and
 * it is spelled with the default port, which the URL standard never keeps: every destination a
 * binding is compared with is spelled by the URL parser (`credentialEndpoints`, a request's
 * origin), so none ever equals it, whatever a resolver would answer for the host.
 */
export const ERASED_DESTINATION = 'https://erased.invalid:443';

/** How a binding came about: the one-time boot migration, or the owner's answer at a save. */
export type BindingOrigin = 'migration' | 'confirmed';

export class VaultNameBindings {
  private readonly db: Database.Database;
  private readonly selectOne: Database.Statement;
  private readonly upsert: Database.Statement;
  private readonly insertIfAbsent: Database.Statement;
  private readonly narrow: Database.Statement;
  private readonly selectMarker: Database.Statement;
  private readonly insertMarker: Database.Statement;

  constructor(db: Database.Database) {
    this.db = db;
    this.selectOne = db.prepare('SELECT endpoints FROM vault_name_bindings WHERE name = ?');
    this.upsert = db.prepare(
      `INSERT INTO vault_name_bindings (name, endpoints, origin, bound_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET endpoints = excluded.endpoints, origin = excluded.origin, bound_at = excluded.bound_at`,
    );
    this.insertIfAbsent = db.prepare(
      'INSERT OR IGNORE INTO vault_name_bindings (name, endpoints, origin, bound_at) VALUES (?, ?, ?, ?)',
    );
    this.narrow = db.prepare('UPDATE vault_name_bindings SET endpoints = ? WHERE name = ?');
    this.selectMarker = db.prepare('SELECT 1 FROM vault_name_binding_migration LIMIT 1');
    this.insertMarker = db.prepare('INSERT INTO vault_name_binding_migration (migrated_at) VALUES (?)');
  }

  /** The destinations `name` is bound to, sorted; empty when it is bound to none. */
  boundOf(name: string): string[] {
    const row = this.selectOne.get(name) as { endpoints: string } | undefined;
    if (row === undefined) return [];
    const parsed: unknown = JSON.parse(row.endpoints);
    return Array.isArray(parsed) ? parsed.filter((e): e is string => typeof e === 'string') : [];
  }

  /**
   * The owner allows `name` to go to `endpoints` as well, having been asked with exactly these.
   * Takes the owner's principal and nothing else, like a release (`secret-releases.ts`).
   */
  extend(_owner: OwnerPrincipal, name: string, endpoints: readonly string[]): void {
    this.db.transaction(() => {
      const all = [...new Set([...this.boundOf(name), ...endpoints])];
      // A name the owner binds to a destination again needs no placeholder.
      const merged = (all.some((e) => e !== ERASED_DESTINATION) ? all.filter((e) => e !== ERASED_DESTINATION) : all).sort();
      this.upsert.run(name, JSON.stringify(merged), 'confirmed' satisfies BindingOrigin, new Date().toISOString());
    })();
  }

  /**
   * A stored profile is about to change where it sends (`after`, saved with other destinations or
   * other names) or to go (`after` null): each name it bound loses the destinations of `before` that
   * no profile of the owner among `remaining` still sends that name to, so a later profile on the
   * old host asks again instead of inheriting the yes. A name that keeps no destination is not
   * unbound: it keeps {@link ERASED_DESTINATION}, as after a store erasure. Only narrows, never
   * widens, and leaves an unbound name unbound. A writing value is not a destination: rotating a
   * value changes nothing here.
   *
   * Called by the store BEFORE the change is written (`ApiStore.narrowBindings`): a change that
   * fails afterwards leaves the binding narrower than the profile, which refuses and asks, never
   * the old wide binding beside a profile that moved. Where `remaining` cannot be read, the
   * destinations of `before` go from each of its names regardless of who else sends there.
   */
  narrowAfterChange(before: ApiProfile, after: ApiProfile | null, remaining: () => readonly ApiProfile[]): void {
    const names = secretBearingNames(before);
    if (names.length === 0) return;
    const keptNames = new Set(after === null ? [] : secretBearingNames(after));
    const keptEndpoints = new Set(after === null ? [] : credentialEndpoints(after));
    let others: readonly ApiProfile[] | null;
    try {
      others = remaining().filter((p) => p.id !== before.id && !isMandateAuthored(p));
    } catch {
      others = null;
    }
    this.db.transaction(() => {
      for (const name of names) {
        const bound = this.boundOf(name);
        if (bound.length === 0) continue;
        const going = new Set(credentialEndpoints(before).filter((e) => !keptNames.has(name) || !keptEndpoints.has(e)));
        if (going.size === 0) continue;
        const still = new Set(others === null ? [] : others.filter((p) => secretBearingNames(p).includes(name)).flatMap((p) => credentialEndpoints(p)));
        const kept = bound.filter((e) => !going.has(e) || still.has(e));
        if (kept.length === bound.length) continue;
        // How it came about stays: a narrowing is no answer of the owner's.
        this.narrow.run(JSON.stringify(kept.length === 0 ? [ERASED_DESTINATION] : kept), name);
      }
    })();
  }

  /** Every bound name with its destinations, sorted by name. */
  allBound(): Array<{ name: string; endpoints: string[] }> {
    const rows = this.db.prepare('SELECT name FROM vault_name_bindings ORDER BY name').all() as Array<{ name: string }>;
    return rows.map((r) => ({ name: r.name, endpoints: this.boundOf(r.name) }));
  }

  /** Narrows `name` to `endpoints`, or to {@link ERASED_DESTINATION} when none is left. */
  narrowTo(name: string, endpoints: readonly string[]): void {
    this.narrow.run(JSON.stringify(endpoints.length === 0 ? [ERASED_DESTINATION] : [...endpoints].sort()), name);
  }

  /** Whether the boot migration ran on this database. */
  migrated(): boolean {
    return this.selectMarker.get() !== undefined;
  }

  /**
   * Bind every name of `binds` that has no binding yet, and record that the migration ran, in one
   * transaction: a boot that fails half way binds nothing and runs it again.
   */
  recordMigration(binds: ReadonlyMap<string, readonly string[]>): void {
    const now = new Date().toISOString();
    this.db.transaction(() => {
      for (const [name, endpoints] of binds) {
        this.insertIfAbsent.run(name, JSON.stringify([...endpoints].sort()), 'migration' satisfies BindingOrigin, now);
      }
      this.insertMarker.run(now);
    })();
  }
}

/** A profile's destinations as one comparable key: the sorted list, as JSON. */
function destinationKey(profile: ApiProfile): string {
  return JSON.stringify([...credentialEndpoints(profile)].sort());
}

/**
 * The different destinations `name` is named for among `profiles`, each as its sorted list: one
 * entry per distinct {@link credentialEndpoints} of a stored profile that names `name` in a
 * secret-bearing role ({@link secretBearingNames}). Profiles a mandate wrote are not counted:
 * what they send is decided by the owner's releases, and a mandate's save must not be able to
 * make the owner's name one nobody may send.
 */
export function namerDestinations(profiles: readonly ApiProfile[], name: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const p of profiles) {
    if (isMandateAuthored(p) || !secretBearingNames(p).includes(name)) continue;
    const key = destinationKey(p);
    if (!out.has(key)) out.set(key, [...credentialEndpoints(p)].sort());
  }
  return out;
}

/**
 * Why the boot migration must not bind `name`, or null. The migration binds silently, once, and
 * a binding only shrinks with the profiles that send the name, so it binds only what it can
 * attribute to the owner:
 * - while the import of stored profile files waits on an unreadable file, the profiles it would
 *   import are not in the store yet, so who names a name cannot be counted: nothing is bound;
 * - a name a stored entry the boot could not read names ({@link ApiStore.unreadableHolds}): whose
 *   it is cannot be told, and the profile that names it beside the entry may be the only one read.
 *   An entry that could not be read at all names every name, so then nothing is bound;
 * - a built-in provider's client secret ({@link isPresetClientSecretName}) named by any profile
 *   that is not a profile of that provider on that provider's API host: the owner enters it in
 *   that provider's connection form, so another profile naming it was not the owner's doing.
 * The migration runs once, held names included: each of these stays unbound until the owner
 * allows it at a save (the binding question), also after the cause is gone. Until then no
 * profile of the owner's sends it, since an unbound name has no destination to go to
 * (`nameMayGo`); a `secret:` reference to it is decided as for any unbound name.
 */
function migrationHold(apiStore: Pick<ApiStore, 'unreadableHolds' | 'importWaitsOn'>, profiles: readonly ApiProfile[], name: string): string | null {
  if (apiStore.importWaitsOn().length > 0) return 'the import of stored profile files waits on an unreadable file';
  if (apiStore.unreadableHolds(name)) return 'also named by a stored entry that could not be read';
  if (isPresetClientSecretName(name)) {
    for (const p of profiles) {
      if (isMandateAuthored(p) || !secretBearingNames(p).includes(name)) continue;
      const presetId: unknown = p.auth?.type === 'oauth2' ? p.auth.oauth?.preset_id : undefined;
      // The register's own id, not a string that only spells the same vault name, and a base on
      // the provider's API host, not one the profile chose.
      const preset = typeof presetId === 'string' ? OAUTH_PRESETS.get(presetId) : undefined;
      if (preset === undefined || presetClientKeys(preset.id).secret !== name || !onPresetApiHost(p, preset)) {
        return "a built-in provider's client secret named by a profile that is not that provider's";
      }
    }
  }
  return null;
}

/** Whether `profile`'s base is https on one of `preset`'s API hosts, or on the host it derives. */
function onPresetApiHost(profile: ApiProfile, preset: NonNullable<ReturnType<typeof OAUTH_PRESETS.get>>): boolean {
  if (preset.apiOnDerivedHost === true) return presetStoreHost(profile) !== null;
  let base: URL;
  try {
    base = new URL(profile.base_url);
  } catch {
    return false;
  }
  return base.protocol === 'https:' && base.port === '' && base.username === '' && base.password === '' && preset.apiHosts.includes(base.hostname);
}

/**
 * Whether `name` is contested: the stored profiles (registered or held back) that name it in a
 * secret-bearing role, mandates' aside, send it to two or more different sets of destinations.
 * Anything that throws counts as contested.
 */
export function isContestedName(apiStore: Pick<ApiStore, 'knownProfiles'>, name: string): boolean {
  try {
    return namerDestinations(apiStore.knownProfiles(), name).size >= 2;
  } catch {
    return true;
  }
}

/**
 * The one-time boot migration: every secret-bearing name whose namers agree on one set of
 * destinations is bound to it; a contested name is left unbound. Runs once per database, and
 * says per name what it counted and what it decided — names only, never a value. A start that could
 * not look for profile files leaves it to a later one, with every name unbound until then.
 */
export function migrateVaultNameBindings(
  bindings: VaultNameBindings,
  apiStore: Pick<ApiStore, 'knownProfiles' | 'unreadableHolds' | 'importWaitsOn' | 'waitingProfiles'>,
  log: (line: string) => void = (line) => { process.stderr.write(`${line}\n`); },
): void {
  if (bindings.migrated()) return;
  // The import read profiles it could not write (its transaction failed): they are not stored yet,
  // so who names a name cannot be counted. A run now would settle every name without them, once:
  // put off, not recorded, until a start writes them.
  if (apiStore.waitingProfiles().length > 0) {
    log('[lynox:vault-bindings] put off to the next start: some API profiles read from files are not stored yet');
    return;
  }
  // This start could not look for profile files at all, so which profiles there are is not known. It
  // runs once, and a run now would settle every name over an incomplete set: put off, not recorded.
  if (apiStore.importWaitsOn().some((w) => w.reason === 'undetermined')) {
    log('[lynox:vault-bindings] put off to the next start: lynox could not check at this one whether the API profile directory (apis/) still holds files to import');
    return;
  }
  const profiles = apiStore.knownProfiles();
  const names = new Set<string>();
  for (const p of profiles) if (!isMandateAuthored(p)) for (const n of secretBearingNames(p)) names.add(n);
  const binds = new Map<string, string[]>();
  for (const name of [...names].sort()) {
    const dests = namerDestinations(profiles, name);
    const shown = shapedForLog(name, VAULT_NAME_SHAPE, 80);
    const [only] = [...dests.values()];
    const hold = migrationHold(apiStore, profiles, name);
    if (hold !== null) {
      log(`[lynox:vault-bindings] ${shown}: ${hold}, left unbound`);
    } else if (dests.size === 1 && only !== undefined && only.length > 0) {
      binds.set(name, only);
      log(`[lynox:vault-bindings] ${shown}: 1 destination set counted, bound`);
    } else if (dests.size === 1) {
      log(`[lynox:vault-bindings] ${shown}: 1 destination set counted, empty, left unbound`);
    } else {
      log(`[lynox:vault-bindings] ${shown}: ${String(dests.size)} destination sets counted, left unbound`);
    }
  }
  bindings.recordMigration(binds);
}

/**
 * At each start after the migration: every bound name keeps only the destinations a stored profile
 * of the owner still sends it to, as {@link VaultNameBindings.narrowAfterChange} keeps them at each
 * change. It catches what changed before that narrowing existed, and an entry the boot could not
 * read that was deleted since. Only narrows: a destination no binding holds is never added, and a
 * name left with none keeps {@link ERASED_DESTINATION}.
 *
 * Not while some profiles are not known: the import still waits on a file, a profile waits to be
 * imported, or an entry that could not be read names the name. Those may still send it there.
 */
export function reconcileVaultNameBindings(
  bindings: VaultNameBindings,
  apiStore: Pick<ApiStore, 'knownProfiles' | 'unreadableHolds' | 'importWaitsOn' | 'waitingProfiles'>,
  log: (line: string) => void = (line) => { process.stderr.write(`${line}\n`); },
): void {
  if (!bindings.migrated()) return;
  if (apiStore.importWaitsOn().length > 0 || apiStore.waitingProfiles().length > 0) {
    log('[lynox:vault-bindings] not narrowed at this start: some stored API profiles are not imported yet');
    return;
  }
  const profiles = apiStore.knownProfiles().filter((p) => !isMandateAuthored(p));
  let narrowed = 0;
  for (const { name, endpoints } of bindings.allBound()) {
    if (endpoints.every((e) => e === ERASED_DESTINATION) || apiStore.unreadableHolds(name)) continue;
    const sent = new Set(profiles.filter((p) => secretBearingNames(p).includes(name)).flatMap((p) => credentialEndpoints(p)));
    const kept = endpoints.filter((e) => e !== ERASED_DESTINATION && sent.has(e));
    if (kept.length === endpoints.length) continue;
    bindings.narrowTo(name, kept);
    narrowed += 1;
  }
  if (narrowed > 0) log(`[lynox:vault-bindings] ${String(narrowed)} binding(s) narrowed to the destinations stored profiles still send to`);
}

/**
 * Characters a person cannot see, or that reorder what they see: format characters (zero-width,
 * bidi controls, the tag block U+E0000–U+E007F) and control characters. A binding question
 * holding one is not asked: the person would approve something other than what is stored.
 */
export function hasInvisibleCharacters(value: string): boolean {
  return /[\p{Cf}\p{Cc}\u{E0000}-\u{E007F}]/u.test(value);
}

/**
 * The question the owner answers before `name` may go to more destinations. Built only from
 * stored and validated state: the vault name from the profile being saved, `bound` from the
 * stored binding, `added` from {@link credentialEndpoints} of that profile, `held` from the store
 * (`false` only where it knows no value under `name` at all; `undefined` where it cannot say).
 *
 * Customer-visible copy (the English is the text the business owner approved), in the language of
 * the session that asks
 * (`language`, from the agent's `dialogLanguage`, never from the profile or the model).
 */
export function bindingQuestion(name: string, bound: readonly string[], added: readonly string[], language: DialogLanguage, held?: boolean): PromptText {
  // The placeholder of a name whose every destination went is no address to show: it says the
  // name goes nowhere now.
  const shown = bound.filter((e) => e !== ERASED_DESTINATION);
  return shown.length === 0 && bound.length > 0 ? BINDING_DIALOG[language].questionNowhere(name, added) : BINDING_DIALOG[language].question(name, shown, added, held);
}

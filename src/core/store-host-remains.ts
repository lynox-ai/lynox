/**
 * What engine.db still says about a store connection's shop once its erasure removed the profile
 * (`containment-erasure.ts`, the step between the profile and the vault): the places outside the
 * containers that name the shop's host, or that the connection's name rode in on. Each is cleared
 * so the shop's address does not outlive the shop's data:
 *
 *  - `connection_grant_hosts`: every host snapshot of the connection's grants. Read by the record
 *    the profile's removal writes (`coveredGrantSet`), so cleared only after it.
 *  - `connection_records.label`: the connection's name on its removal records. The rows stay:
 *    their ended grants keep a connection brought back with one of them from being covered.
 *  - `vault_name_bindings.endpoints`: the destinations on the shop's host. A name keeps every
 *    other destination. A name left with none keeps its row with the one destination
 *    {@link ERASED_DESTINATION}, which no request can match, so it stays bound elsewhere: a
 *    `secret:` reference to it is refused at every origin, as it was before, never asked about.
 *  - bulk runs aimed at exactly the shop's host (`http:<host>`) that no container record holds,
 *    in any phase and for any connection: the erased shop's data the bulk sinks never saw. Deleted
 *    with their targets, host probes, triggers and audit rows, as the bulk sinks delete a
 *    contained run. A run on any other host stays.
 *  - triggers: the shop's host leaves the hosts a stamp confirmed (a run then asks again before
 *    it reads there), a last run's text that names it is cleared, and so is a schedule's value
 *    (`params_json`) that names it.
 *  - workflows: a host pattern that is exactly the shop's host leaves the workflow's own contract
 *    (`definition_json` `$.capabilityContract.hostPatterns`); a contract left with none grants no
 *    host at all, never every host. The grant's checksum then no longer holds, and the record of
 *    the acceptance (`workflow_grants`, with its bound values) is deleted whenever one of its host
 *    patterns is the shop's host, so a run of it is refused its grant until the owner grants again.
 *  - `inbound_events`: a delivery that names the shop keeps its row and its dedup key (the replay
 *    protection) and loses its headers and values; one still waiting is dropped, not run. A
 *    reason that names the shop is cleared on any delivery, in any state.
 *  - kept plans' own text and settings: where a plan's title, description or condition (a watch's
 *    settings, a webhook's mapping) names the shop's host, the host is replaced by
 *    {@link ERASED_STORE_TEXT}. A watch whose address is on the shop, or names it, loses its address
 *    and its baseline, and a last run's cause that names the shop is cleared. Such a plan, and a
 *    Shopify webhook trigger left without its connection, is switched off, and a changed plan loses
 *    the owner's stamp: a plan left without its target stops, it never goes looking for another
 *    one, and switched on again it waits for the owner to confirm what it now says.
 *  - `audit_log`: every row in which any column names the shop's host is deleted. A row is never
 *    changed (`audit_log_no_update` stays as it is); a row with any other host stays as it was.
 *
 * A host is named as a whole host, in any case, with a final full stop, inside an address, and
 * percent-encoded ({@link mentionsHost}).
 *
 * Only exact hosts count: a host is compared as DNS reads it ({@link normalizeHostForMatch}), never
 * by prefix, suffix or substring, so a neighbouring shop keeps everything. A host another stored
 * profile still reaches is not the erased shop's alone and is left out ({@link erasedStoreHosts}).
 * Every write is idempotent; a run resumed after any of them finds nothing more to do.
 */
import type Database from 'better-sqlite3';
import type { ApiProfile } from './api-store.js';
import { dropContentChats } from './content-chats.js';
import { presetStoreHost } from './oauth-presets.js';
import { memberNotesColumn, refusedOfColumn, runOfColumn, withheldColumn } from './member-connection-notes.js';
import { credentialHosts } from './profile-secret-view.js';
import { isShopifyStoreHostName } from './shopify-graphql.js';
import { normalizeHostForMatch } from './shopify-host.js';
import { bulkTriggerIds } from './store-erasure-sinks.js';
import { ERASED_DESTINATION } from './vault-name-bindings.js';

/** The connection's grants as the ledger keeps them, after the profile is gone. */
const GRANTS_OF = "SELECT grant_id FROM connection_grants WHERE connection_id = ? AND kind = 'api'";

function parsed(json: string): unknown {
  try { return JSON.parse(json); } catch { return undefined; }
}

/** The hosts a profile reaches, as DNS reads them; none for a profile that cannot be read. */
function reachedBy(profile: ApiProfile): string[] {
  try {
    const store = presetStoreHost(profile);
    return [...credentialHosts(profile), ...(store !== null ? [store] : [])].map(normalizeHostForMatch);
  } catch {
    return [];
  }
}

/**
 * The shop hosts the erasure of `connectionId` clears: the profile's store host while it is still
 * stored, and every store host the connection's grant snapshots name (the only place that still
 * says it once the profile is gone, until the step clears them). Only exact store hosts
 * (`<shop>.myshopify.com`), and none another stored profile still reaches.
 */
export function erasedStoreHosts(
  db: Database.Database,
  connectionId: string,
  profile: ApiProfile | undefined,
  others: readonly ApiProfile[],
): string[] {
  const found = new Set<string>();
  const own = profile !== undefined ? presetStoreHost(profile) : null;
  if (own !== null) found.add(normalizeHostForMatch(own));
  const snapshots = db.prepare(`SELECT hosts_json FROM connection_grant_hosts WHERE grant_id IN (${GRANTS_OF})`)
    .all(connectionId) as Array<{ hosts_json: string }>;
  for (const { hosts_json } of snapshots) {
    const hosts = parsed(hosts_json);
    if (!Array.isArray(hosts)) continue;
    for (const h of hosts) if (typeof h === 'string') found.add(normalizeHostForMatch(h));
  }
  const elsewhere = new Set(others.filter((p) => p.id !== connectionId).flatMap(reachedBy));
  return [...found].filter((h) => isShopifyStoreHostName(h) && !elsewhere.has(h)).sort();
}

/** Whether `text` names one of `hosts` as a whole host: not inside a longer host name. */
function namesHost(text: string, hosts: ReadonlySet<string>): boolean {
  const lower = text.toLowerCase();
  for (const host of hosts) {
    for (let at = lower.indexOf(host); at >= 0; at = lower.indexOf(host, at + 1)) {
      const before = at === 0 ? '' : lower[at - 1]!;
      // `x<host>` and `sub.<host>` are other hosts, and so is `<host>.elsewhere`; a full stop that
      // ends a sentence is not.
      const after = lower.slice(at + host.length, at + host.length + 2);
      if (!/[a-z0-9.-]/.test(before) && !/^\.?[a-z0-9-]/.test(after)) return true;
    }
  }
  return false;
}

/** A JSON escape: `\uXXXX` is read as its character, every other one as a space. */
const JSON_ESCAPE = /\\(u[0-9a-fA-F]{4}|[nrtbf"\\/])/g;
/** A run of percent-escapes, read on its own: a malformed one elsewhere does not stop the others. */
const PERCENT_RUN = /(?:%[0-9a-fA-F]{2})+/g;
const UTF8 = new TextDecoder('utf-8', { fatal: true });

/** A run of percent-escapes as UTF-8, as a browser reads it; byte by byte where it is no UTF-8. */
function percentRun(run: string): string {
  const bytes = Uint8Array.from(run.slice(1).split('%'), (h) => parseInt(h, 16));
  // One byte at a time: spread as arguments, a long run would overflow the call.
  try { return UTF8.decode(bytes); } catch { return Array.from(bytes, (b) => String.fromCharCode(b)).join(''); }
}

/**
 * `text` as a reader of it would see the host in it: JSON escapes read (a host stored after `\n`
 * in serialized JSON stands after a line break, not after an `n`), percent-escapes read one by one,
 * twice at most, then folded (NFKC, so fullwidth letters are ASCII) and without format characters
 * (a soft hyphen or a zero-width space inside a label).
 */
function readable(text: string): string {
  // NFKC first as well: a percent sign and hex digits written in fullwidth are a percent-escape once folded.
  let out = text.replace(JSON_ESCAPE, (_, e: string) => (e.length === 5 ? String.fromCharCode(parseInt(e.slice(1), 16)) : ' ')).normalize('NFKC');
  for (let i = 0; i < 2 && /%[0-9a-fA-F]{2}/.test(out); i++) out = out.replace(PERCENT_RUN, percentRun);
  return out.normalize('NFKC').replace(/\p{Cf}/gu, '');
}

/**
 * Whether `text` names one of `hosts` as {@link namesHost} reads it, once made {@link readable}.
 * Only that form counts: `<host>%2Eelsewhere` is the host `<host>.elsewhere`, another shop.
 */
export function mentionsHost(text: string, hosts: ReadonlySet<string>): boolean {
  return namesHost(readable(text), hosts);
}

/** What stands in a kept plan's text where the erased shop's host stood. */
export const ERASED_STORE_TEXT = '[removed store]';

/**
 * `text` with every whole-host mention of `hosts` replaced by {@link ERASED_STORE_TEXT}; `text`
 * itself when it names none ({@link mentionsHost}). A mention the replacement cannot reach (an
 * escaped or encoded form) replaces the whole text.
 */
function withoutHosts(text: string, hosts: ReadonlySet<string>): string {
  if (!mentionsHost(text, hosts)) return text;
  let out = text;
  for (const host of hosts) {
    const h = host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`(?<![a-z0-9.-])${h}(?!\\.?[a-z0-9-]|%)`, 'gi'), ERASED_STORE_TEXT);
  }
  return mentionsHost(out, hosts) ? ERASED_STORE_TEXT : out;
}

/**
 * `value` with {@link withoutHosts} applied to every string in it at any depth. An entry whose key
 * names the shop is dropped whole: two keys rewritten to one would silently lose one of them.
 */
function scrubbed(value: unknown, hosts: ReadonlySet<string>): unknown {
  if (typeof value === 'string') return withoutHosts(value, hosts);
  if (Array.isArray(value)) return value.map((v) => scrubbed(v, hosts));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([k]) => !mentionsHost(k, hosts))
      .map(([k, v]) => [k, scrubbed(v, hosts)]));
  }
  return value;
}

/** Whether `url` parses and its host is one of `hosts`. */
function onHost(url: string, hosts: ReadonlySet<string>): boolean {
  try {
    return hosts.has(normalizeHostForMatch(new URL(url).hostname));
  } catch {
    return false;
  }
}

/**
 * Every bulk run aimed at exactly one of `hosts` (`http:<host>`) that no container record holds,
 * in any phase and for any connection: the erased shop's data, whether or not it ever wrote. A run
 * a record holds is the bulk sinks' to delete.
 */
export function uncontainedRunsOn(db: Database.Database, hosts: readonly string[]): string[] {
  if (hosts.length === 0) return [];
  const wanted = new Set(hosts);
  const rows = db.prepare(`SELECT id, target_system FROM bulk_runs r WHERE substr(target_system, 1, 5) = 'http:'
      AND NOT EXISTS (SELECT 1 FROM contained c WHERE c.container_kind = 'bulk_run' AND c.container_id = r.id)
    ORDER BY id`).all() as Array<{ id: string; target_system: string }>;
  return rows.filter((r) => wanted.has(normalizeHostForMatch(r.target_system.slice('http:'.length)))).map((r) => r.id);
}

/** What one pass cleared, per place. */
export interface StoreHostRemainsCleared {
  readonly grantHosts: number;
  readonly recordLabels: number;
  readonly bindings: number;
  readonly bulkRuns: number;
  readonly triggers: number;
  readonly workflows: number;
  readonly workflowGrants: number;
  readonly inboundEvents: number;
  readonly plans: number;
  readonly auditRows: number;
}

/**
 * Clears what engine.db holds of the erased connection `connectionId` and its shop `hosts`, in one
 * transaction: all of it lands, or none. Call it once the profile and its removal record are
 * written. `runs` are the bulk runs to delete ({@link uncontainedRunsOn}), read by the caller,
 * which first lets go of the ones a loop still holds.
 */
export function clearStoreHostRemains(
  db: Database.Database,
  connectionId: string,
  hosts: readonly string[],
  runs: readonly string[],
  now: string,
): StoreHostRemainsCleared {
  const wanted = new Set(hosts);
  return db.transaction((): StoreHostRemainsCleared => {
    const grantHosts = db.prepare(`DELETE FROM connection_grant_hosts WHERE grant_id IN (${GRANTS_OF})`).run(connectionId).changes;
    const recordLabels = db.prepare("UPDATE connection_records SET label = NULL WHERE connection_id = ? AND connection_kind = 'api' AND label IS NOT NULL")
      .run(connectionId).changes;
    if (wanted.size === 0) return { grantHosts, recordLabels, bindings: 0, bulkRuns: 0, triggers: 0, workflows: 0, workflowGrants: 0, inboundEvents: 0, plans: clearPlans(db, connectionId, wanted), auditRows: 0 };
    return {
      grantHosts,
      recordLabels,
      bindings: clearBindings(db, wanted),
      bulkRuns: clearRuns(db, runs, wanted),
      triggers: clearTriggers(db, wanted),
      workflows: clearWorkflows(db, wanted),
      workflowGrants: clearWorkflowGrants(db, wanted),
      inboundEvents: clearInboundEvents(db, wanted, now),
      plans: clearPlans(db, connectionId, wanted),
      auditRows: clearAudit(db, wanted),
    };
  })();
}

function clearBindings(db: Database.Database, hosts: ReadonlySet<string>): number {
  let n = 0;
  const rows = db.prepare('SELECT name, endpoints FROM vault_name_bindings ORDER BY name').all() as Array<{ name: string; endpoints: string }>;
  for (const r of rows) {
    const endpoints = parsed(r.endpoints);
    if (!Array.isArray(endpoints)) continue;
    const kept = endpoints.filter((e) => typeof e !== 'string' || !onHost(e, hosts));
    if (kept.length === endpoints.length) continue;
    // Never no row: a name without a binding is asked about at a `secret:` reference, a name bound
    // elsewhere is refused (`agent.ts`).
    db.prepare('UPDATE vault_name_bindings SET endpoints = ? WHERE name = ?').run(JSON.stringify(kept.length === 0 ? [ERASED_DESTINATION] : kept), r.name);
    n++;
  }
  return n;
}

function clearRuns(db: Database.Database, runs: readonly string[], hosts: ReadonlySet<string>): number {
  let n = 0;
  for (const runId of runs) {
    for (const t of bulkTriggerIds(runId)) {
      dropContentChats(db, 'trigger', t);
      db.prepare('DELETE FROM triggers WHERE id = ?').run(t);
    }
    db.prepare('DELETE FROM bulk_host_probes WHERE run_id = ?').run(runId);
    db.prepare('DELETE FROM audit_log WHERE run_id = ?').run(runId);
    n += db.prepare('DELETE FROM bulk_runs WHERE id = ?').run(runId).changes;
  }
  // A probe on the shop's host confirmed for a run that is gone: a later run there probes again.
  const probed = db.prepare('SELECT DISTINCT host FROM bulk_host_probes').all() as Array<{ host: string }>;
  for (const { host } of probed) if (hosts.has(normalizeHostForMatch(host))) db.prepare('DELETE FROM bulk_host_probes WHERE host = ?').run(host);
  return n;
}

/** A run end's refused steps with its lines, as stored (`memberNotesColumn`); undefined for any other value. */
function refusedFormOf(raw: string): ReturnType<typeof refusedOfColumn> {
  const value = parsed(raw);
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? refusedOfColumn(value) : undefined;
}

function clearTriggers(db: Database.Database, hosts: ReadonlySet<string>): number {
  let n = 0;
  const rows = db.prepare(`SELECT id, confirmed_hosts, last_run_result, last_run_member_notes, params_json FROM triggers
    WHERE confirmed_hosts IS NOT NULL OR last_run_result IS NOT NULL OR last_run_member_notes IS NOT NULL OR params_json <> '{}' ORDER BY id`)
    .all() as Array<{ id: string; confirmed_hosts: string | null; last_run_result: string | null; last_run_member_notes: string | null; params_json: string }>;
  for (const r of rows) {
    let changed = false;
    if (r.confirmed_hosts !== null) {
      const confirmed = parsed(r.confirmed_hosts);
      if (Array.isArray(confirmed)) {
        const kept = confirmed.filter((h) => typeof h !== 'string' || !hosts.has(normalizeHostForMatch(h)));
        if (kept.length !== confirmed.length) {
          // None left is no list, as the stamp's own write stores it: its runs ask before they read.
          db.prepare('UPDATE triggers SET confirmed_hosts = ? WHERE id = ?').run(kept.length === 0 ? null : JSON.stringify(kept), r.id);
          changed = true;
        }
      }
    }
    const resultGoes = r.last_run_result !== null && mentionsHost(r.last_run_result, hosts);
    if (resultGoes) {
      db.prepare('UPDATE triggers SET last_run_result = NULL WHERE id = ?').run(r.id);
      changed = true;
    }
    // The lines go, the result they came with may stay: it is the model's reply, which the refusal
    // told to name the other member too. A result that stays keeps the mark in their place, so anyone
    // but the owner still reads a fixed sentence in place of it (`lastRunResultFor`): the one for a
    // mark, which no longer says a connection was refused (`endForMandates`); the mark names no host.
    // No result left: nothing to read, so no mark either, also where the mark stood before.
    // Whether the lines go is read off the lines alone: the refused steps stored beside them
    // (`memberNotesColumn`) are judged on their own below. Whose workflow the run ran (`runOf`) names
    // no host and stays with every value written back.
    const notes = r.last_run_member_notes === null ? undefined : parsed(r.last_run_member_notes);
    const object = typeof notes === 'object' && notes !== null && !Array.isArray(notes) ? notes : undefined;
    const runOf = object !== undefined ? runOfColumn(object) : undefined;
    const form = r.last_run_member_notes !== null ? refusedFormOf(r.last_run_member_notes) : undefined;
    const linesGo = r.last_run_member_notes !== null && mentionsHost(form !== undefined ? JSON.stringify(form.lines) : r.last_run_member_notes, hosts);
    const markGoes = (object as { withheld?: unknown } | undefined)?.withheld === true && resultGoes;
    const resultStays = r.last_run_result !== null && !resultGoes;
    if (linesGo || markGoes) {
      const kept = resultStays ? withheldColumn(runOf) : memberNotesColumn([], undefined, runOf);
      db.prepare('UPDATE triggers SET last_run_member_notes = ? WHERE id = ?').run(kept, r.id);
      changed = true;
    } else if (form !== undefined && (resultGoes || mentionsHost(r.last_run_member_notes ?? '', hosts))) {
      // The refused steps stand for the owner's block in the result: with the result gone they stand
      // for nothing, and naming the shop they go as the lines would. The lines stay. A result that
      // stays with no line left keeps the mark, so anyone but the owner still reads a fixed sentence
      // in place of the block it holds.
      const kept = form.lines.length > 0 ? memberNotesColumn(form.lines, undefined, runOf) : resultStays ? withheldColumn(runOf) : memberNotesColumn([], undefined, runOf);
      db.prepare('UPDATE triggers SET last_run_member_notes = ? WHERE id = ?').run(kept, r.id);
      changed = true;
    }
    // A schedule's values, bound to its workflow's grant: a value that names the shop goes.
    const params = parsed(r.params_json);
    if (typeof params === 'object' && params !== null && !Array.isArray(params)) {
      const entries = Object.entries(params as Record<string, unknown>);
      const kept = entries.filter(([, v]) => !mentionsHost(JSON.stringify(v), hosts));
      if (kept.length !== entries.length) {
        db.prepare('UPDATE triggers SET params_json = ? WHERE id = ?').run(JSON.stringify(Object.fromEntries(kept)), r.id);
        changed = true;
      }
    }
    if (changed) n++;
  }
  return n;
}

/** The host patterns of `patterns` that are not exactly one of `hosts`; a glob is never one. */
function keptPatterns(patterns: readonly unknown[], hosts: ReadonlySet<string>): unknown[] {
  return patterns.filter((p) => typeof p !== 'string' || !hosts.has(normalizeHostForMatch(p)));
}

/**
 * The workflow's own contract, the one a run is handed (`decideRunGrant` reads it from the
 * definition): the shop's host leaves its host patterns. None left is an empty list, which grants
 * no host (`contractGrants` matches a host against the list, and an empty one matches nothing).
 * The changed contract no longer has the checksum its acceptance recorded, so the grant is withheld.
 */
function clearWorkflows(db: Database.Database, hosts: ReadonlySet<string>): number {
  let n = 0;
  const rows = db.prepare(`SELECT id, json_extract(definition_json, '$.capabilityContract.hostPatterns') AS patterns FROM workflows
    WHERE json_valid(definition_json) AND json_type(definition_json, '$.capabilityContract.hostPatterns') = 'array' ORDER BY id`)
    .all() as Array<{ id: string; patterns: string }>;
  for (const r of rows) {
    const patterns = parsed(r.patterns);
    if (!Array.isArray(patterns)) continue;
    const kept = keptPatterns(patterns, hosts);
    if (kept.length === patterns.length) continue;
    db.prepare("UPDATE workflows SET definition_json = json_set(definition_json, '$.capabilityContract.hostPatterns', json(?)) WHERE id = ?")
      .run(JSON.stringify(kept), r.id);
    n++;
  }
  return n;
}

/**
 * The record of an acceptance that names the shop's host among its host patterns is deleted, with
 * the values it bound: a run is matched to it (`decideRunGrant`), and without it the run is refused
 * its grant, never given a wider one. The owner grants again.
 */
function clearWorkflowGrants(db: Database.Database, hosts: ReadonlySet<string>): number {
  let n = 0;
  const rows = db.prepare('SELECT id, contract_json FROM workflow_grants ORDER BY id').all() as Array<{ id: string; contract_json: string }>;
  for (const r of rows) {
    const contract = parsed(r.contract_json);
    if (typeof contract !== 'object' || contract === null || Array.isArray(contract)) continue;
    const patterns: unknown = (contract as Record<string, unknown>)['hostPatterns'];
    if (!Array.isArray(patterns) || keptPatterns(patterns, hosts).length === patterns.length) continue;
    n += db.prepare('DELETE FROM workflow_grants WHERE id = ?').run(r.id).changes;
  }
  return n;
}

function clearInboundEvents(db: Database.Database, hosts: ReadonlySet<string>, now: string): number {
  const cleared = new Set<string>();
  // A row whose headers are already `{}` (cleared here, or a tombstone) names no shop.
  const rows = db.prepare(`SELECT id, json_extract(headers_json, '$."x-shopify-shop-domain"') AS shop FROM inbound_events
    WHERE headers_json <> '{}' AND json_valid(headers_json) AND json_type(headers_json, '$."x-shopify-shop-domain"') = 'text' ORDER BY id`)
    .all() as Array<{ id: string; shop: string }>;
  for (const r of rows) {
    if (!hosts.has(normalizeHostForMatch(r.shop))) continue;
    // A delivery still waiting would run on the shop's data: dropped, with nothing left to report.
    db.prepare(`UPDATE inbound_events SET reason = NULL, reported_at = ?, state = 'dropped' WHERE id = ? AND state = 'received'`).run(now, r.id);
    db.prepare(`UPDATE inbound_events SET headers_json = '{}', values_json = NULL, updated_at = ? WHERE id = ?`).run(now, r.id);
    cleared.add(r.id);
  }
  // A reason is the run's result text for a failed delivery (`worker-loop.ts`): one that names the
  // shop goes, whatever the delivery and its state. Other reasons stay for the owner's report.
  const reasons = db.prepare('SELECT id, reason FROM inbound_events WHERE reason IS NOT NULL ORDER BY id').all() as Array<{ id: string; reason: string }>;
  for (const r of reasons) {
    if (!mentionsHost(r.reason, hosts)) continue;
    db.prepare('UPDATE inbound_events SET reason = NULL, updated_at = ? WHERE id = ?').run(now, r.id);
    cleared.add(r.id);
  }
  return cleared.size;
}

/** A watch's settings without the shop: an address on it, or naming it, goes with the baseline read from it. */
function watchWithoutHosts(config: Record<string, unknown>, hosts: ReadonlySet<string>): Record<string, unknown> {
  const own = { ...config };
  const url = own['url'];
  if (typeof url === 'string' && (onHost(url, hosts) || mentionsHost(url, hosts))) {
    delete own['url'];
    delete own['last_hash'];
    delete own['last_summary'];
  }
  return scrubbed(own, hosts) as Record<string, unknown>;
}

/** A condition without the shop; null when it names none. A watch's address is read as a URL, whatever its text says. */
function conditionWithoutHosts(conditionJson: string, hosts: ReadonlySet<string>): string | null {
  const c = parsed(conditionJson);
  if (typeof c !== 'object' || c === null || Array.isArray(c)) return mentionsHost(conditionJson, hosts) ? '{}' : null;
  const own = { ...(c as Record<string, unknown>) };
  const watchText = own['watch_config'];
  let watchOnShop = false;
  if (typeof watchText === 'string') {
    const watch = parsed(watchText);
    if (typeof watch === 'object' && watch !== null && !Array.isArray(watch)) {
      const url = (watch as Record<string, unknown>)['url'];
      watchOnShop = typeof url === 'string' && onHost(url, hosts);
      // Judged on the parsed settings, as the rest of the condition is.
      const kept = watchWithoutHosts(watch as Record<string, unknown>, hosts);
      if (JSON.stringify(kept) !== JSON.stringify(watch)) own['watch_config'] = JSON.stringify(kept);
    } else if (mentionsHost(watchText, hosts)) {
      // Settings that cannot be read are no watch: none is left, and the watch stops on a missing address.
      own['watch_config'] = '{}';
    }
  }
  // Judged on the parsed values, as every other place is: in the serialized JSON a string's own
  // escapes are doubled and would hide a spelling the parsed value shows.
  const out = JSON.stringify(scrubbed(own, hosts));
  return !watchOnShop && out === JSON.stringify(c) ? null : out;
}

/**
 * Kept plans whose own text or settings name the shop's host, and Shopify webhook triggers left
 * without their connection: the host leaves their title, description and condition, a last cause
 * that names it is cleared, and each is switched off. A plan whose text or settings changed also
 * loses the owner's stamp, as any rewrite of its instruction does (`TriggerStore.updateTrigger`):
 * switched on again, it waits for the owner to confirm what it now says, never runs on the old
 * consent. Its new text is lynox's. Bulk runs' triggers are not here: those that belong to the
 * shop's runs are deleted with them ({@link clearRuns}).
 *
 * The erasure removes the connection before this step, and `triggers.source_connection_id` then
 * reads NULL (`ON DELETE SET NULL`): a `shopify-hmac` webhook trigger without a connection can
 * accept no delivery, so switching it off changes nothing it could do and says so in the plan list.
 */
function clearPlans(db: Database.Database, connectionId: string, hosts: ReadonlySet<string>): number {
  let n = 0;
  const rows = db.prepare(`SELECT id, title, description, condition_json, source, source_connection_id, last_run_cause, enabled,
      CASE WHEN json_valid(condition_json) THEN json_extract(condition_json, '$.webhook.verifier') = 'shopify-hmac' END AS shopify
    FROM triggers ORDER BY id`)
    .all() as Array<{ id: string; title: string; description: string; condition_json: string; source: string; source_connection_id: string | null; last_run_cause: string | null; enabled: number; shopify: number | null }>;
  for (const r of rows) {
    const orphaned = r.source === 'webhook' && r.shopify === 1 && (r.source_connection_id === null || r.source_connection_id === connectionId);
    const title = withoutHosts(r.title, hosts);
    const description = withoutHosts(r.description, hosts);
    const condition = conditionWithoutHosts(r.condition_json, hosts) ?? r.condition_json;
    const cause = r.last_run_cause !== null && mentionsHost(r.last_run_cause, hosts) ? null : r.last_run_cause;
    const named = title !== r.title || description !== r.description || condition !== r.condition_json;
    const enabled = named || orphaned ? 0 : r.enabled;
    // A second pass finds nothing to write: the text names the shop no more, the switch is off.
    if (!named && cause === r.last_run_cause && enabled === r.enabled) continue;
    db.prepare("UPDATE triggers SET title = ?, description = ?, condition_json = ?, last_run_cause = ?, enabled = ?, updated_at = datetime('now') WHERE id = ?")
      .run(title, description, condition, cause, enabled, r.id);
    if (named) {
      db.prepare(`UPDATE triggers SET confirmed_at = NULL, confirmed_by = NULL, confirmed_hosts = NULL, stamp_connections = NULL,
          consent_reminded_at = NULL, text_by = 'lynox', text_by_mandate_id = NULL WHERE id = ?`).run(r.id);
    }
    n++;
  }
  return n;
}

/**
 * Every `audit_log` row in which any column names the shop's host, deleted whole. Every column the
 * table has is read, the ones added later included; a row is never changed.
 */
function clearAudit(db: Database.Database, hosts: ReadonlySet<string>): number {
  if (hosts.size === 0) return 0;
  const columns = (db.prepare("SELECT name FROM pragma_table_info('audit_log')").all() as Array<{ name: string }>).map((c) => c.name);
  // Read in JS only the rows that can name the shop: one holding a host's first label, or a
  // character that an encoded, escaped or folded spelling needs (`%`, `\\`, anything not ASCII),
  // or a NUL, at which SQLite's text functions and the GLOB stop reading (found as bytes).
  // Joined with a space: a separator outside the printable range would match the GLOB on every row.
  const text = `(${columns.map((c) => `COALESCE(CAST("${c.replace(/"/g, '""')}" AS TEXT), '')`).join(" || ' ' || ")})`;
  const labels = [...new Set([...hosts].map((h) => h.split('.')[0]!))];
  const where = [...labels.map(() => `instr(lower(${text}), ?) > 0`), `instr(${text}, '%') > 0`, `instr(${text}, char(92)) > 0`, `instr(CAST(${text} AS BLOB), x'00') > 0`, `${text} GLOB '*[^ -~]*'`].join(' OR ');
  const doomed: number[] = [];
  for (const r of db.prepare(`SELECT * FROM audit_log WHERE ${where}`).iterate(...labels) as IterableIterator<Record<string, unknown>>) {
    if (columns.some((c) => typeof r[c] === 'string' && mentionsHost(r[c], hosts))) doomed.push(r['id'] as number);
  }
  const del = db.prepare('DELETE FROM audit_log WHERE id = ?');
  for (const id of doomed) del.run(id);
  return doomed.length;
}

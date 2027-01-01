import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EngineDb } from './engine-db.js';
import { ConnectionStore, type ConnectionRow } from './connection-store.js';
import { GrantLedger } from './grant-ledger.js';
import { ApiStore } from './api-store.js';
import { coveredGrantSet } from './connection-erasure.js';

/**
 * Where a connection's epoch starts (`connections.first_grant_id`), for rows the column was not
 * there for and for rows written with a grant this ledger does not hold. The start is the
 * earliest beginning grant (`new`, `backfill`, `split`) of the id minted from the row's
 * `created_at` on, with a two-second tolerance; two beginnings inside the tolerance, or none at
 * all, leave the start empty, so the erasure covers nothing rather than another connection's rows.
 */

let dir: string;
let path: string;
let db: EngineDb;
let ledger: GrantLedger;
let conn: ConnectionStore;

const row = (id: string, firstGrantId: string | null, grantInConfig?: string): ConnectionRow => ({
  id, kind: 'api', name: id, subjectId: null, direction: 'outbound',
  configJson: JSON.stringify({
    base_url: `https://${id}.example`, description: 'd', auth: { type: 'bearer', vault_keys: [`${id.toUpperCase()}_KEY`] },
    ...(grantInConfig !== undefined ? { oauth_grant: { grant_id: grantInConfig } } : {}),
  }),
  vaultKeys: [], status: 'active', firstGrantId,
});
const mintAt = (id: string, reason: 'new' | 'backfill' | 'split' | 'consent', at: string): string => {
  const g = ledger.mint(id, 'api', reason);
  db.getDb().prepare('UPDATE connection_grants SET minted_at = ? WHERE grant_id = ?').run(at, g);
  return g;
};
const createdAt = (id: string, at: string): void => {
  db.getDb().prepare('UPDATE connections SET created_at = ? WHERE id = ?').run(at, id);
};
/** The grant the row's profile carries now, as the boot's backfill or a save leaves it in `config_json`. */
const setCurrent = (id: string, g: string): void => {
  db.getDb().prepare("UPDATE connections SET config_json = json_set(config_json, '$.oauth_grant.grant_id', ?) WHERE id = ?").run(g, id);
};
const firstOf = (handle: EngineDb, id: string): string | null =>
  (handle.getDb().prepare('SELECT first_grant_id AS g FROM connections WHERE id = ?').get(id) as { g: string | null }).g;

/** Put the column back where the release before this one left it, and reopen: the migration runs. */
const reopenAsUpgraded = (state: Record<string, string | null>): EngineDb => {
  for (const [id, g] of Object.entries(state)) db.getDb().prepare('UPDATE connections SET first_grant_id = ? WHERE id = ?').run(g, id);
  db.getDb().exec('ALTER TABLE keyword_cards DROP COLUMN candidates_json; ALTER TABLE keyword_cards DROP COLUMN rounds_json; ALTER TABLE keyword_cards DROP COLUMN fanout_json; DROP INDEX IF EXISTS idx_bulk_runs_planning_thread; ALTER TABLE bulk_runs DROP COLUMN planning_thread_id; DROP INDEX IF EXISTS idx_bulk_runs_created_by; DROP TABLE IF EXISTS planner_origin; ALTER TABLE bulk_runs DROP COLUMN target_collection_id; ALTER TABLE triggers DROP COLUMN last_agent_run_id; ALTER TABLE inbound_events DROP COLUMN limit_kind; ALTER TABLE bulk_targets DROP COLUMN target_image_shared; ALTER TABLE bulk_targets DROP COLUMN target_parent; ALTER TABLE bulk_targets DROP COLUMN target_image_of; ALTER TABLE bulk_targets DROP COLUMN target_image_n; ALTER TABLE bulk_runs DROP COLUMN judge_model; ALTER TABLE bulk_targets DROP COLUMN unwritten_fields; ALTER TABLE bulk_targets DROP COLUMN target_handle; ALTER TABLE triggers DROP COLUMN confirmed_hosts; ALTER TABLE triggers DROP COLUMN created_from_chat; ALTER TABLE workflows DROP COLUMN created_from_chat; ALTER TABLE workflows DROP COLUMN created_untrusted; ALTER TABLE bulk_targets DROP COLUMN unsourced_ack; ALTER TABLE bulk_targets DROP COLUMN source_numbers; ALTER TABLE bulk_runs DROP COLUMN metafield_types; ALTER TABLE bulk_runs DROP COLUMN purged_at; ALTER TABLE bulk_runs DROP COLUMN list_form; ALTER TABLE bulk_runs DROP COLUMN started_at; ALTER TABLE bulk_targets DROP COLUMN markup_key_hmac; ALTER TABLE bulk_targets DROP COLUMN markup_values; ALTER TABLE bulk_host_probes DROP COLUMN target_measured; ALTER TABLE audit_log DROP COLUMN target_named; ALTER TABLE triggers DROP COLUMN text_by_mandate_id; ALTER TABLE bulk_targets DROP COLUMN seen_at; ALTER TABLE bulk_runs DROP COLUMN first_approved_max; ALTER TABLE bulk_runs DROP COLUMN seen_confirmed_at; ALTER TABLE triggers DROP COLUMN text_by; ALTER TABLE bulk_runs DROP COLUMN markup_rule_version; ALTER TABLE bulk_runs DROP COLUMN stop_requested_at; ALTER TABLE bulk_runs DROP COLUMN planner_untrusted; ALTER TABLE bulk_runs DROP COLUMN planner_grants; ALTER TABLE bulk_targets DROP COLUMN before_grants; ALTER TABLE bulk_targets DROP COLUMN write_grants; ALTER TABLE triggers DROP COLUMN last_run_member_notes; ALTER TABLE bulk_runs DROP COLUMN phase_before_undo; DROP INDEX IF EXISTS idx_bulk_runs_superseded; ALTER TABLE bulk_runs DROP COLUMN superseded_by; ALTER TABLE triggers DROP COLUMN last_escalation_chat_kind; ALTER TABLE triggers DROP COLUMN last_escalation_thread_id; ALTER TABLE triggers DROP COLUMN last_escalation_case; ALTER TABLE bulk_targets DROP COLUMN refusal_detail; ALTER TABLE bulk_targets DROP COLUMN target_title; DROP INDEX IF EXISTS idx_rel_origin_memory; ALTER TABLE relationships DROP COLUMN origin_memory_id; ALTER TABLE triggers DROP COLUMN last_run_cause; DELETE FROM schema_version WHERE version > 49; DROP INDEX IF EXISTS idx_audit_log_poll_fold; DROP INDEX IF EXISTS idx_audit_log_ts; ALTER TABLE audit_log DROP COLUMN poll_last; ALTER TABLE audit_log DROP COLUMN poll_count; DROP INDEX IF EXISTS idx_connections_trail_id; ALTER TABLE connections DROP COLUMN trail_id; ALTER TABLE inbound_events DROP COLUMN attempt_id; ALTER TABLE inbound_events DROP COLUMN reported_at; ALTER TABLE inbound_events DROP COLUMN unknown_reported_at; ALTER TABLE bulk_targets DROP COLUMN link_domain; ALTER TABLE bulk_targets DROP COLUMN context_secret_field; ALTER TABLE bulk_targets DROP COLUMN context; ALTER TABLE bulk_targets DROP COLUMN host_rewrote; ALTER TABLE bulk_targets DROP COLUMN shop_added_markup; ALTER TABLE bulk_targets DROP COLUMN deselected_at; ALTER TABLE triggers DROP COLUMN paused_db_at; ALTER TABLE triggers DROP COLUMN covered_created_by; ALTER TABLE triggers DROP COLUMN covered_created_id; ALTER TABLE triggers DROP COLUMN covered_created_at; ALTER TABLE triggers DROP COLUMN covered_edited_by; ALTER TABLE triggers DROP COLUMN covered_edited_id; ALTER TABLE triggers DROP COLUMN covered_edited_at; ALTER TABLE triggers DROP COLUMN covered_at; ALTER TABLE workflows DROP COLUMN covered_created_by; ALTER TABLE workflows DROP COLUMN covered_created_id; ALTER TABLE workflows DROP COLUMN covered_created_at; ALTER TABLE workflows DROP COLUMN covered_edited_by; ALTER TABLE workflows DROP COLUMN covered_edited_id; ALTER TABLE workflows DROP COLUMN covered_edited_at; ALTER TABLE workflows DROP COLUMN covered_at; ALTER TABLE bulk_runs DROP COLUMN start_domains; ALTER TABLE triggers DROP COLUMN paused_at; ALTER TABLE triggers DROP COLUMN paused_due_at; ALTER TABLE triggers DROP COLUMN paused_for; ALTER TABLE triggers DROP COLUMN pause_noticed_at; DROP INDEX IF EXISTS idx_audit_log_plan_run; ALTER TABLE audit_log DROP COLUMN trail_form; ALTER TABLE audit_log DROP COLUMN plan_run; ALTER TABLE bulk_targets DROP COLUMN unknown_sends; ALTER TABLE bulk_runs DROP COLUMN list_last_id; ALTER TABLE triggers DROP COLUMN stamp_connections;');
  db.close();
  return new EngineDb(path);
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-epoch-'));
  path = join(dir, 'engine.db');
  db = new EngineDb(path);
  ledger = new GrantLedger(db.getDb());
  conn = new ConnectionStore(db);
});
afterEach(() => {
  try { db.close(); } catch { /* closed by the test */ }
  rmSync(dir, { recursive: true, force: true });
});

describe('the migration sets the epoch start by time', () => {
  it('a profile saved again before the column existed starts at the grant its row was created with', () => {
    conn.upsert(row('shop', null));
    createdAt('shop', '2026-03-01 10:00:00');
    const created = mintAt('shop', 'new', '2026-03-01 10:00:00');
    const resaved = mintAt('shop', 'new', '2026-03-05 09:00:00');
    setCurrent('shop', resaved);
    // The release before took the latest beginning grant.
    db = reopenAsUpgraded({ shop: resaved });
    expect(firstOf(db, 'shop')).toBe(created);
  });

  it('takes a grant minted a second before the row, as a save can mint it', () => {
    conn.upsert(row('shop', null));
    createdAt('shop', '2026-03-01 10:00:01');
    const created = mintAt('shop', 'new', '2026-03-01 10:00:00');
    setCurrent('shop', created);
    db = reopenAsUpgraded({ shop: null });
    expect(firstOf(db, 'shop')).toBe(created);
  });

  it('a connection removed and set up again under the same id keeps the earlier one\'s grants outside', () => {
    const earlier = mintAt('shop', 'new', '2026-02-01 10:00:00');
    conn.upsert(row('shop', null));
    createdAt('shop', '2026-03-01 10:00:00');
    const created = mintAt('shop', 'new', '2026-03-01 10:00:00');
    setCurrent('shop', created);
    db = reopenAsUpgraded({ shop: created });
    expect(firstOf(db, 'shop')).toBe(created);
    expect(firstOf(db, 'shop')).not.toBe(earlier);
  });

  it('two beginnings inside the tolerance leave the start empty', () => {
    // Removed and set up again within a second: which grant began this row cannot be told.
    mintAt('shop', 'new', '2026-03-01 10:00:00');
    conn.upsert(row('shop', null));
    createdAt('shop', '2026-03-01 10:00:01');
    const created = mintAt('shop', 'new', '2026-03-01 10:00:01');
    setCurrent('shop', created);
    db = reopenAsUpgraded({ shop: created });
    expect(firstOf(db, 'shop')).toBeNull();
    // Empty, the erasure covers nothing: the record says `not reached`, never `done`.
    expect(coveredGrantSet(db.getDb(), 'shop')).toBeNull();
  });

  it('no beginning from the row\'s creation on leaves the start empty, and never takes an earlier grant', () => {
    // A clock stepped back: every grant reads as older than the row.
    const old = mintAt('shop', 'new', '2026-02-01 10:00:00');
    conn.upsert(row('shop', null));
    createdAt('shop', '2026-03-01 10:00:00');
    setCurrent('shop', old);
    db = reopenAsUpgraded({ shop: old });
    expect(firstOf(db, 'shop')).toBeNull();
    expect(coveredGrantSet(db.getDb(), 'shop')).toBeNull();
  });

  it('a grant this ledger does not hold is replaced by the row\'s own beginning', () => {
    conn.upsert(row('shop', null));
    createdAt('shop', '2026-03-01 10:00:00');
    const backfill = mintAt('shop', 'backfill', '2026-03-02 08:00:00');
    setCurrent('shop', backfill);
    db = reopenAsUpgraded({ shop: 'grant-of-another-engine' });
    expect(firstOf(db, 'shop')).toBe(backfill);
  });

  it('a later grant that is not a beginning does not start the epoch', () => {
    conn.upsert(row('shop', null));
    createdAt('shop', '2026-03-01 10:00:00');
    setCurrent('shop', mintAt('shop', 'consent', '2026-03-02 08:00:00'));
    db = reopenAsUpgraded({ shop: null });
    expect(firstOf(db, 'shop')).toBeNull();
  });

  it('leaves a row written since the column exists as it is', () => {
    // Today's save: the grant is minted in the INSERT's transaction, on the same clock.
    const g = ledger.mint('shop', 'api', 'new');
    conn.upsert(row('shop', g, g));
    expect(firstOf(db, 'shop')).toBe(g);
    db = reopenAsUpgraded({});
    expect(firstOf(db, 'shop')).toBe(g);
  });

  it('a row with no grant of its own yet takes no lone earlier grant, and the boot\'s grant starts it', () => {
    // An earlier connection under the id began a second before and was removed before removals
    // were recorded; today's row came in with a file carrying another engine's grant.
    const earlier = mintAt('shop', 'new', '2026-03-01 09:59:59');
    conn.upsert(row('shop', null, 'grant-of-another-engine'));
    createdAt('shop', '2026-03-01 10:00:00');
    db = reopenAsUpgraded({ shop: 'grant-of-another-engine' });
    expect(firstOf(db, 'shop')).toBeNull();
    ledger = new GrantLedger(db.getDb());
    conn = new ConnectionStore(db);
    const store = new ApiStore();
    store.loadFromConnections(conn);
    store.setConnectionStore(conn);
    store.setGrantLedger(ledger);
    expect(store.backfillGrants()).toBe(1);
    const backfill = store.get('shop')!.oauth_grant!.grant_id!;
    expect(firstOf(db, 'shop')).toBe(backfill);
    expect(firstOf(db, 'shop')).not.toBe(earlier);
  });

  it('a start left empty by two beginnings stays empty when a later beginning is written', () => {
    mintAt('shop', 'new', '2026-03-01 10:00:00');
    conn.upsert(row('shop', null));
    createdAt('shop', '2026-03-01 10:00:01');
    const created = mintAt('shop', 'new', '2026-03-01 10:00:01');
    setCurrent('shop', created);
    db = reopenAsUpgraded({ shop: created });
    expect(firstOf(db, 'shop')).toBeNull();
    // A held-back profile saved again mints `new` in the middle of the connection's life.
    ledger = new GrantLedger(db.getDb());
    conn = new ConnectionStore(db);
    const midlife = ledger.mint('shop', 'api', 'new');
    conn.upsert(row('shop', midlife, midlife));
    expect(firstOf(db, 'shop')).toBeNull();
    expect(coveredGrantSet(db.getDb(), 'shop')).toBeNull();
  });

  it('a row imported with a grant of an earlier connection under the id that is not a beginning covers nothing', () => {
    // The earlier connection was removed before removals were recorded. The row keeps no start, and
    // its erasure stays `not reached` rather than reaching the earlier connection's rows.
    mintAt('shop', 'new', '2026-02-01 10:00:00');
    const consent = mintAt('shop', 'consent', '2026-02-05 10:00:00');
    conn.upsert(row('shop', consent, consent));
    expect(firstOf(db, 'shop')).toBeNull();
    const store = new ApiStore();
    store.loadFromConnections(conn);
    store.setConnectionStore(conn);
    store.setGrantLedger(ledger);
    store.backfillGrants();
    expect(firstOf(db, 'shop')).toBeNull();
    expect(coveredGrantSet(db.getDb(), 'shop')).toBeNull();
  });

  it('runs again to the same result after a downgrade and upgrade', () => {
    conn.upsert(row('shop', null));
    createdAt('shop', '2026-03-01 10:00:00');
    const created = mintAt('shop', 'new', '2026-03-01 10:00:00');
    setCurrent('shop', mintAt('shop', 'new', '2026-03-05 09:00:00'));
    db = reopenAsUpgraded({});
    expect(firstOf(db, 'shop')).toBe(created);
    db = reopenAsUpgraded({});
    expect(firstOf(db, 'shop')).toBe(created);
  });
});

describe('a write keeps only a beginning grant this ledger holds for the id', () => {
  it('does not write a grant of another engine', () => {
    conn.upsert(row('shop', 'grant-of-another-engine', 'grant-of-another-engine'));
    expect(firstOf(db, 'shop')).toBeNull();
  });

  it('a later beginning replaces a foreign grant, and a held start stays when later grants come', () => {
    db.getDb().prepare("INSERT INTO connections (id, kind, name, direction, config_json, vault_keys, status, first_grant_id) VALUES ('shop', 'api', 'shop', 'outbound', '{}', '[]', 'active', 'grant-of-another-engine')").run();
    const backfill = ledger.mint('shop', 'api', 'backfill');
    conn.upsert(row('shop', backfill, backfill));
    expect(firstOf(db, 'shop')).toBe(backfill);
    const later = ledger.mint('shop', 'api', 'new');
    conn.upsert(row('shop', later, later));
    expect(firstOf(db, 'shop')).toBe(backfill);
  });

  it('does not write a grant of the id that is not a beginning', () => {
    const consent = ledger.mint('shop', 'api', 'consent');
    conn.upsert(row('shop', consent, consent));
    expect(firstOf(db, 'shop')).toBeNull();
  });

  it('does not keep a held start of the id that is not a beginning', () => {
    db.getDb().prepare("INSERT INTO connections (id, kind, name, direction, config_json, vault_keys, status) VALUES ('shop', 'api', 'shop', 'outbound', '{}', '[]', 'active')").run();
    const consent = ledger.mint('shop', 'api', 'consent');
    db.getDb().prepare("UPDATE connections SET first_grant_id = ? WHERE id = 'shop'").run(consent);
    const backfill = ledger.mint('shop', 'api', 'backfill');
    conn.upsert(row('shop', backfill, backfill));
    expect(firstOf(db, 'shop')).toBe(backfill);
  });

  it('does not take a grant the ledger records for another connection', () => {
    const others = ledger.mint('other', 'api', 'new');
    conn.upsert(row('shop', others, others));
    expect(firstOf(db, 'shop')).toBeNull();
  });
});

describe('an imported connection that shares a grant is reached by its erasure', () => {
  it('the boot splits it off, and the split grant starts its epoch', () => {
    // Two profiles from a copied file carry one grant; the ledger records it for `a`.
    const shared = ledger.mint('a', 'api', 'new');
    // A grant is in the erasure's scope once its hosts are recorded (R8-2), as a save records them.
    ledger.recordHosts(shared, ['a.example']);
    conn.upsert(row('a', shared, shared));
    conn.upsert(row('b', shared, shared));
    expect(firstOf(db, 'b')).toBeNull();

    const store = new ApiStore();
    store.loadFromConnections(conn);
    store.setConnectionStore(conn);
    store.setGrantLedger(ledger);
    expect(store.backfillGrants()).toBe(1);
    const split = store.get('b')!.oauth_grant!.grant_id!;
    expect(ledger.get(split)?.reason).toBe('split');
    expect(firstOf(db, 'b')).toBe(split);
    expect(coveredGrantSet(db.getDb(), 'b')).toEqual([split]);
    // `a` keeps the shared grant and its own epoch.
    expect(coveredGrantSet(db.getDb(), 'a')).toEqual([shared]);
  });
});

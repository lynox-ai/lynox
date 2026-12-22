import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EngineDb } from './engine-db.js';
import { ConnectionStore } from './connection-store.js';
import { GrantLedger } from './grant-ledger.js';
import { ApiStore, type ApiProfile } from './api-store.js';
import { RunHistory } from './run-history.js';
import { AuditLog } from './audit-log.js';
import { CP_ADMIN_PRINCIPAL, OWNER_PRINCIPAL, type RequestPrincipal } from './request-principal.js';
import * as erasure from './connection-erasure.js';

/**
 * Who may cancel a provider's erasure still held, what each cancel writes to the audit log, when
 * an owner's delete supersedes it, and which erasures the owner is told about on the profile.
 *
 * A new consent cancels when its actor is the owner, or the mandate that connected the refused
 * grant (the same address and the same mandate). The owner's consent ends every held erasure of
 * the connection; a mandate's only the one of the grant it replaces. A lift (the same grant works
 * again) cancels whoever saves. A delete supersedes only when the owner's own record is an erasure.
 */

const DAY = 24 * 3600 * 1000;
const T0 = new Date(Date.now() - DAY);
const profile = (): ApiProfile => ({ id: 'shop', name: 'shop', base_url: 'https://shop.example', description: 'd', auth: { type: 'bearer', vault_keys: ['SHOP_KEY'] } });
const mandate = (email: string, mandateId: string): RequestPrincipal => ({ kind: 'mandate', email, mandateId });
const HELPER = mandate('helper@example.com', 'm-1');

let dir: string;
let db: EngineDb;
let conn: ConnectionStore;
let store: ApiStore;
let history: RunHistory;
let restore: Array<() => void>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-provider-reconnect-'));
  db = new EngineDb(join(dir, 'engine.db'));
  conn = new ConnectionStore(db);
  store = new ApiStore();
  store.loadFromConnections(conn);
  store.setConnectionStore(conn);
  store.setGrantLedger(new GrantLedger(db.getDb()));
  store.setAuditLog(new AuditLog(db.getDb()));
  history = new RunHistory(join(dir, 'history.db'));
  restore = [erasure.setProviderErasureForTests(true), erasure.setErasureOnDeleteForTests(true)];
});
afterEach(() => {
  for (const r of restore.reverse()) r();
  history.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const markRevoked = (at: Date = T0): string => store.markRevokedWithRecord('shop', 'fp-refused', at, true);
const grantOf = (): string => store.get('shop')!.oauth_grant!.grant_id!;
/** What the OAuth callback saves: a new grant naming the session that connected (http-api.ts). */
const reconnectAs = (actor: RequestPrincipal | undefined): string => {
  const current = store.get('shop')!;
  const grant = actor?.kind === 'mandate'
    ? { connected_by: `mandate:${actor.email}`, connected_mandate_id: actor.mandateId, state: 'connected' as const }
    : { connected_by: 'owner', state: 'connected' as const };
  expect(store.save({ ...current, oauth_grant: grant }, undefined, { newConsent: true, actor }).ok).toBe(true);
  return grantOf();
};
const providerRecords = (): readonly erasure.StoredConnectionRecord[] => erasure.erasureRecords(db.getDb(), 'shop').filter((r) => r.cause === 'provider_revoked');
const stateOf = (grant: string): string | undefined => providerRecords().find((r) => r.revokedGrant === grant)?.historyState;
interface AuditRow { actor_kind: string; actor_email: string | null; mandate_id: string | null; target: string; phase: string; correlation_id: string }
const cancelRows = (): AuditRow[] => db.getDb().prepare("SELECT actor_kind, actor_email, mandate_id, target, phase, correlation_id FROM audit_log WHERE action = 'connection.erasure.cancel' ORDER BY id").all() as AuditRow[];
/** The opaque id the audit rows name the profile by, never its slug. */
const trailOf = (): string => { const t = store.trailIdOf('shop'); expect(t).toMatch(/^apf_[0-9a-f]{16}$/); return t!; };
const notices = (now: Date): readonly erasure.ProviderNotice[] => erasure.providerNotices(db.getDb(), now);

describe('a profile a mandate wrote: its token endpoint is no source of a revocation', () => {
  // A profile a mandate wrote may name a token endpoint the mandate chose, which can refuse any
  // token at will. Its refusal writes a closing record, whoever connected the grant.
  const written = (): ApiProfile => ({ ...profile(), created_by: 'mandate:helper@example.com' });

  it('the mandate\'s grant refused: a closing record, and no notice of an erasure', () => {
    store.save(written());
    const b = reconnectAs(HELPER);
    expect(markRevoked()).toBe('closing');
    expect(providerRecords().map((r) => [r.revokedGrant, r.kind])).toEqual([[b, 'closing']]);
    expect(notices(new Date())).toEqual([]);
  });

  it('the owner\'s grant refused: a closing record, and no notice of an erasure', () => {
    store.save(written());
    const a = reconnectAs(OWNER_PRINCIPAL);
    expect(markRevoked()).toBe('closing');
    expect(providerRecords().map((r) => [r.revokedGrant, r.kind])).toEqual([[a, 'closing']]);
    expect(notices(new Date())).toEqual([]);
  });

  it('a profile the owner wrote, a mandate\'s grant refused: an erasure, which that mandate cancels inside the hold', () => {
    store.save(profile());
    const b = reconnectAs(HELPER);
    expect(markRevoked()).toBe('erasure');
    expect(notices(new Date()).map((x) => x.connectionId)).toEqual(['shop']);
    reconnectAs(HELPER);
    expect(stateOf(b)).toBe('cancelled');
  });
});

describe('a profile the owner adopted from a mandate: its token endpoint stays the mandate\'s', () => {
  // An adoption takes the mandate's name off the profile but leaves the token endpoint it chose.
  // The adopting save marks it, and the mark holds until the owner saves another endpoint.
  const oauth = (tokenUrl: string): ApiProfile => ({ ...profile(), auth: { type: 'oauth2', vault_keys: ['SHOP_KEY'], oauth: { token_url: tokenUrl } } });
  const adopted = (): void => {
    expect(store.save({ ...oauth('https://shop.example/token'), created_by: 'mandate:helper@example.com' }).ok).toBe(true);
    reconnectAs(HELPER);
    const { created_by: _author, ...owners } = store.get('shop')!;
    expect(store.save(owners, undefined, { endpointFromMandate: true }).ok).toBe(true);
    expect(store.get('shop')!.created_by).toBeUndefined();
    expect(store.get('shop')!.endpoint_from_mandate).toBe(true);
  };

  it('a refusal through the endpoint it kept writes a closing record, and no notice of an erasure', () => {
    adopted();
    expect(markRevoked()).toBe('closing');
    expect(providerRecords().map((r) => r.kind)).toEqual(['closing']);
    expect(notices(new Date())).toEqual([]);
  });

  it('a save of another part of the profile keeps the mark, and a refusal still writes a closing record', () => {
    adopted();
    expect(store.save({ ...store.get('shop')!, description: 'edited by the owner' }).ok).toBe(true);
    expect(store.get('shop')!.endpoint_from_mandate).toBe(true);
    expect(markRevoked()).toBe('closing');
  });

  it('a save without the mark in its input keeps it while the endpoint is the same', () => {
    adopted();
    const { endpoint_from_mandate: _mark, ...input } = store.get('shop')!;
    expect(store.save(input).ok).toBe(true);
    expect(store.get('shop')!.endpoint_from_mandate).toBe(true);
  });

  it('the owner\'s save of another token endpoint drops the mark, and a refusal then writes an erasure', () => {
    adopted();
    expect(store.save({ ...store.get('shop')!, auth: oauth('https://login.shop.example/token').auth }).ok).toBe(true);
    expect(store.get('shop')!.endpoint_from_mandate).toBeUndefined();
    expect(markRevoked()).toBe('erasure');
  });

  it('an adopting save that brings another token endpoint stores the owner\'s choice: no mark, and a refusal writes an erasure', () => {
    expect(store.save({ ...oauth('https://shop.example/token'), created_by: 'mandate:helper@example.com' }).ok).toBe(true);
    reconnectAs(HELPER);
    const { created_by: _author, ...owners } = store.get('shop')!;
    expect(store.save({ ...owners, auth: oauth('https://login.shop.example/token').auth }, undefined, { endpointFromMandate: true }).ok).toBe(true);
    expect(store.get('shop')!.created_by).toBeUndefined();
    expect(store.get('shop')!.endpoint_from_mandate).toBeUndefined();
    expect(markRevoked()).toBe('erasure');
  });

  // A mandate's profile the boot held back carries no grant the ledger keeps, so the grant
  // decisions treat its save as new; the mark still reads the token endpoint the profile itself holds.
  describe('a mandate\'s profile the boot held back, then the owner\'s update', () => {
    const MINTED = 'SHOP_MINTED';
    const mandates = (secretKey: string): ApiProfile => ({
      ...profile(), created_by: 'mandate:helper@example.com',
      auth: { type: 'oauth2', vault_keys: ['SHOP_KEY', secretKey], oauth: { token_url: 'https://shop.example/token', client_id_key: 'SHOP_KEY', client_secret_key: secretKey } },
    });
    /** Another profile whose exchange wrote MINTED: a profile reading it as its client secret is held back. */
    const minter = (): ApiProfile => ({
      ...profile(), id: 'minter', base_url: 'https://minter.example',
      auth: { type: 'oauth2', vault_keys: ['MINTER_KEY'], oauth: { token_url: 'https://minter.example/token' } },
      oauth_grant: { written: [{ name: MINTED, fp: 'fp-minted' }] },
    });
    const heldBack = (): ApiProfile => {
      expect(store.register(minter())).toBe(true);
      expect(store.register(mandates(MINTED))).toBe(false);
      expect(store.get('shop')).toBeUndefined();
      const held = store.storedProfile('shop')!;
      expect(held.created_by).toBe('mandate:helper@example.com');
      expect(held.oauth_grant?.grant_id).toBeUndefined();
      // The owner's update, as `api_setup` saves it: the author removed, the client secret moved
      // off the minted name, and the mark asked for since the stored profile is a mandate's.
      const { created_by: _author, ...owners } = mandates('SHOP_SECRET');
      return owners;
    };

    it('with the same token endpoint keeps it the mandate\'s, and a refusal writes a closing record', () => {
      expect(store.save(heldBack(), undefined, { endpointFromMandate: true }).ok).toBe(true);
      expect(store.get('shop')!.created_by).toBeUndefined();
      expect(store.get('shop')!.endpoint_from_mandate).toBe(true);
      expect(markRevoked()).toBe('closing');
      expect(notices(new Date())).toEqual([]);
    });

    it('with another token endpoint stores the owner\'s choice: no mark, and a refusal writes an erasure', () => {
      const owners = heldBack();
      const moved = { ...owners, auth: { ...owners.auth!, oauth: { ...owners.auth!.oauth!, token_url: 'https://login.shop.example/token' } } };
      expect(store.save(moved, undefined, { endpointFromMandate: true }).ok).toBe(true);
      expect(store.get('shop')!.endpoint_from_mandate).toBeUndefined();
      expect(markRevoked()).toBe('erasure');
    });
  });

  it('control: on a profile the owner wrote, a mark in the input is not stored, and a refusal writes an erasure', () => {
    expect(store.save({ ...oauth('https://shop.example/token'), endpoint_from_mandate: true }).ok).toBe(true);
    expect(store.get('shop')!.endpoint_from_mandate).toBeUndefined();
    expect(markRevoked()).toBe('erasure');
  });
});

describe('who may cancel by a new consent', () => {
  it('the owner on a grant a mandate connected cancels', () => {
    store.save(profile());
    const b = reconnectAs(HELPER);
    markRevoked();
    reconnectAs(OWNER_PRINCIPAL);
    expect(stateOf(b)).toBe('cancelled');
  });

  it('a mandate on the owner\'s grant does not cancel, and its audit trail stays empty', () => {
    store.save(profile());
    const a = grantOf();
    markRevoked();
    reconnectAs(HELPER);
    expect(stateOf(a)).toBe('pending');
    expect(cancelRows()).toEqual([]);
  });

  it('a mandate on a grant it connected itself cancels', () => {
    store.save(profile());
    const b = reconnectAs(HELPER);
    markRevoked();
    reconnectAs(HELPER);
    expect(stateOf(b)).toBe('cancelled');
  });

  it('a later mandate for the same address is another mandate: it does not cancel', () => {
    store.save(profile());
    const b = reconnectAs(HELPER);
    markRevoked();
    reconnectAs(mandate('helper@example.com', 'm-2'));
    expect(stateOf(b)).toBe('pending');
  });

  it('a consent saved without an actor cancels nothing', () => {
    store.save(profile());
    const a = grantOf();
    markRevoked();
    reconnectAs(undefined);
    expect(stateOf(a)).toBe('pending');
  });

  it('a mandate\'s consent cancels only the erasure of the grant it replaces; the owner\'s held one stays', () => {
    store.save(profile());
    const a = grantOf();
    markRevoked();
    const b = reconnectAs(HELPER);
    expect(stateOf(a)).toBe('pending');
    markRevoked();
    reconnectAs(HELPER);
    expect(stateOf(b)).toBe('cancelled');
    expect(stateOf(a)).toBe('pending');
    // The owner's consent ends what is still held.
    reconnectAs(OWNER_PRINCIPAL);
    expect(stateOf(a)).toBe('cancelled');
  });

  it('the rule itself: owner yes; the connecting mandate yes; another mandate, the control plane, no actor: no', () => {
    const byHelper = { connected_by: 'mandate:helper@example.com', connected_mandate_id: 'm-1' };
    expect(erasure.mayCancelProviderErasure(OWNER_PRINCIPAL, byHelper)).toBe(true);
    expect(erasure.mayCancelProviderErasure(HELPER, byHelper)).toBe(true);
    expect(erasure.mayCancelProviderErasure(mandate('helper@example.com', 'm-2'), byHelper)).toBe(false);
    expect(erasure.mayCancelProviderErasure(mandate('other@example.com', 'm-1'), byHelper)).toBe(false);
    expect(erasure.mayCancelProviderErasure({ kind: 'mandate', email: 'helper@example.com' }, byHelper)).toBe(false);
    // A mandate grant recorded without a mandate id, and a mandate actor without one: no match.
    expect(erasure.mayCancelProviderErasure({ kind: 'mandate', email: 'helper@example.com' }, { connected_by: 'mandate:helper@example.com' })).toBe(false);
    expect(erasure.mayCancelProviderErasure(CP_ADMIN_PRINCIPAL, byHelper)).toBe(false);
    expect(erasure.mayCancelProviderErasure(undefined, byHelper)).toBe(false);
    // A grant that names no connecter is the owner's.
    expect(erasure.mayCancelProviderErasure(HELPER, {})).toBe(false);
    expect(erasure.mayCancelProviderErasure(OWNER_PRINCIPAL, undefined)).toBe(true);
  });
});

describe('every cancel writes an audit row naming its actor and reason', () => {
  it('the owner\'s consent', () => {
    store.save(profile());
    markRevoked();
    reconnectAs(OWNER_PRINCIPAL);
    const id = providerRecords()[0]!.id;
    expect(cancelRows()).toEqual([{ actor_kind: 'owner', actor_email: null, mandate_id: null, target: `${trailOf()} ${id} consent`, phase: 'done', correlation_id: `connection-erasure-${id}` }]);
  });

  it('a mandate\'s consent names the mandate', () => {
    store.save(profile());
    reconnectAs(HELPER);
    markRevoked();
    reconnectAs(HELPER);
    const id = providerRecords()[0]!.id;
    expect(cancelRows()).toEqual([{ actor_kind: 'mandate', actor_email: 'helper@example.com', mandate_id: 'm-1', target: `${trailOf()} ${id} consent`, phase: 'done', correlation_id: `connection-erasure-${id}` }]);
  });

  it('a lift names whoever saved it', () => {
    store.save(profile());
    markRevoked();
    const current = store.get('shop')!;
    const grant = { ...current.oauth_grant };
    delete grant.state; delete grant.revoked_fp; delete grant.revoked_at;
    expect(store.save({ ...current, oauth_grant: grant }, undefined, { actor: HELPER }).ok).toBe(true);
    const id = providerRecords()[0]!.id;
    expect(providerRecords()[0]!.historyState).toBe('cancelled');
    expect(cancelRows()).toEqual([{ actor_kind: 'mandate', actor_email: 'helper@example.com', mandate_id: 'm-1', target: `${trailOf()} ${id} lift`, phase: 'done', correlation_id: `connection-erasure-${id}` }]);
  });

  it('a lift saved without an actor is refused: the profile stays revoked and its erasure held', () => {
    store.save(profile());
    markRevoked();
    const current = store.get('shop')!;
    const grant = { ...current.oauth_grant };
    delete grant.state; delete grant.revoked_fp; delete grant.revoked_at;
    expect(store.save({ ...current, oauth_grant: grant }).ok).toBe(false);
    expect(store.get('shop')!.oauth_grant?.state).toBe('revoked');
    expect(providerRecords()[0]!.historyState).toBe('pending');
  });

  it('a lift whose audit row cannot be written does not happen', () => {
    store.save(profile());
    markRevoked();
    db.getDb().exec("CREATE TRIGGER no_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'blocked'); END");
    const current = store.get('shop')!;
    const grant = { ...current.oauth_grant };
    delete grant.state; delete grant.revoked_fp; delete grant.revoked_at;
    expect(() => store.save({ ...current, oauth_grant: grant }, undefined, { actor: OWNER_PRINCIPAL })).toThrow();
    expect(store.get('shop')!.oauth_grant?.state).toBe('revoked');
    expect(providerRecords()[0]!.historyState).toBe('pending');
  });

  it('a delete whose audit row cannot be written removes nothing and cancels nothing', () => {
    store.save(profile());
    markRevoked();
    db.getDb().exec("CREATE TRIGGER no_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'blocked'); END");
    expect(() => store.remove('shop', undefined, { record: 'erasure' })).toThrow();
    expect(providerRecords()[0]!.historyState).toBe('pending');
    expect(db.getDb().prepare("SELECT COUNT(*) AS n FROM connections WHERE id = 'shop'").get()).toEqual({ n: 1 });
  });

  it('the owner\'s erasure delete names the owner', () => {
    store.save(profile());
    markRevoked();
    const id = providerRecords()[0]!.id;
    const trail = trailOf();
    expect(store.remove('shop', undefined, { record: 'erasure' })).toBe(true);
    expect(cancelRows()).toEqual([{ actor_kind: 'owner', actor_email: null, mandate_id: null, target: `${trail} ${id} owner_delete`, phase: 'done', correlation_id: `connection-erasure-${id}` }]);
    // Witness for the test below: here the owner's record covers what the provider's covers.
    expect(erasure.erasureRecords(db.getDb(), 'shop').find((r) => r.cause !== 'provider_revoked')?.historyState).toBe('pending');
  });

  it('an owner\'s erasure delete whose own record covers nothing leaves the provider\'s erasure held', () => {
    store.save(profile());
    const refused = grantOf();
    const run = history.insertRun({ taskText: 't', modelTier: 'sonnet', modelId: 'm' });
    history.insertToolCall({ runId: run, toolName: 'http_request', inputJson: '{}', outputJson: '', durationMs: 1, sequenceOrder: 0, connectionId: 'shop', grantId: refused });
    history.updateRun(run, { status: 'completed' });
    markRevoked();
    // An earlier removal of the same id ended this grant (an import carried it back): the owner's
    // record then covers nothing, so it cannot stand in for the provider's.
    db.getDb().prepare(`INSERT INTO connection_records (kind, connection_id, covered_grants_json, ended_grants_json, history_state, created_at, deadline)
      VALUES ('closing', 'shop', '[]', ?, 'not reached', ?, ?)`).run(JSON.stringify([refused]), T0.toISOString(), T0.toISOString());
    expect(erasure.coveredGrantSet(db.getDb(), 'shop')).toBeNull();
    expect(store.remove('shop', undefined, { record: 'erasure' })).toBe(true);
    expect(stateOf(refused)).toBe('pending');
    expect(cancelRows()).toEqual([]);
    expect(erasure.erasureRecords(db.getDb(), 'shop').filter((r) => r.cause !== 'provider_revoked' && r.kind === 'erasure').map((r) => r.historyState)).toEqual(['not reached']);
    // The provider's erasure still runs after its hold: the history of the refused grant goes.
    erasure.runConnectionErasureSweeps(db.getDb(), history.getDb(), new Date(T0.getTime() + erasure.PROVIDER_HOLD_MS));
    const left = (history.getDb().prepare('SELECT COUNT(*) AS n FROM run_tool_calls WHERE grant_id = ?').get(refused) as { n: number }).n;
    expect(left).toBe(0);
  });

  it('a cover that misses one of the provider\'s grants cancels nothing; one that holds them all cancels', () => {
    store.save(profile());
    const refused = grantOf();
    markRevoked();
    const id = providerRecords()[0]!.id;
    db.getDb().prepare('UPDATE connection_records SET covered_grants_json = ? WHERE id = ?').run(JSON.stringify([refused, 'g-other']), id);
    const now = new Date(T0.getTime() + 1000);
    expect(erasure.cancelHeldProviderRecords(db.getDb(), 'shop', now, undefined, [refused])).toEqual([]);
    expect(stateOf(refused)).toBe('pending');
    expect(erasure.cancelHeldProviderRecords(db.getDb(), 'shop', now, undefined, [refused, 'g-other'])).toEqual([id]);
    expect(stateOf(refused)).toBe('cancelled');
  });

  it('a store without an audit log does not cancel: the consent throws and the erasure stays held', () => {
    store.save(profile());
    const a = grantOf();
    markRevoked();
    store.setAuditLog(null);
    expect(() => reconnectAs(OWNER_PRINCIPAL)).toThrow();
    expect(stateOf(a)).toBe('pending');
  });

  it('a cancel whose audit row cannot be written does not happen', () => {
    store.save(profile());
    const a = grantOf();
    markRevoked();
    db.getDb().exec("CREATE TRIGGER no_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'blocked'); END");
    expect(() => reconnectAs(OWNER_PRINCIPAL)).toThrow();
    expect(stateOf(a)).toBe('pending');
    expect(grantOf()).toBe(a);
  });
});

describe('an owner\'s delete supersedes a held provider erasure only with an erasure of its own', () => {
  it('a closing delete (the settings route) leaves the provider erasure held, and it erases after the hold', () => {
    store.save(profile());
    const a = grantOf();
    const run = history.insertRun({ taskText: 't', modelTier: 'sonnet', modelId: 'm' });
    history.insertToolCall({ runId: run, toolName: 'http_request', inputJson: '{}', outputJson: '', durationMs: 1, sequenceOrder: 0, connectionId: 'shop', grantId: a });
    history.updateRun(run, { status: 'completed' });
    markRevoked();
    expect(store.remove('shop', undefined, { record: 'closing' })).toBe(true);
    expect(stateOf(a)).toBe('pending');
    expect(cancelRows()).toEqual([]);
    erasure.runConnectionErasureSweeps(db.getDb(), history.getDb(), new Date(T0.getTime() + erasure.PROVIDER_HOLD_MS));
    const left = (history.getDb().prepare('SELECT COUNT(*) AS n FROM run_tool_calls WHERE grant_id = ?').get(a) as { n: number }).n;
    expect(left).toBe(0);
  });

  it('an erasure delete cancels it', () => {
    store.save(profile());
    const a = grantOf();
    markRevoked();
    store.remove('shop', undefined, { record: 'erasure' });
    expect(stateOf(a)).toBe('cancelled');
  });
});

describe('a profile stored again under the same id begins a later epoch, whose cancels leave the earlier one held', () => {
  /** A provider refused the first connection, which the owner then deleted with a closing record, and stored again. */
  const earlierEpochHeld = (): string => {
    store.save(profile());
    const a = grantOf();
    markRevoked();
    expect(store.remove('shop', undefined, { record: 'closing' })).toBe(true);
    expect(store.save(profile()).ok).toBe(true);
    expect(grantOf()).not.toBe(a);
    expect(stateOf(a)).toBe('pending');
    return a;
  };

  it('the owner\'s new consent on the later connection', () => {
    const a = earlierEpochHeld();
    reconnectAs(OWNER_PRINCIPAL);
    expect(stateOf(a)).toBe('pending');
    expect(cancelRows()).toEqual([]);
  });

  it('the owner\'s erasure delete of the later connection', () => {
    const a = earlierEpochHeld();
    expect(store.remove('shop', undefined, { record: 'erasure' })).toBe(true);
    expect(stateOf(a)).toBe('pending');
    expect(cancelRows()).toEqual([]);
  });

  it('a refusal in the later epoch is still cancelled by the owner\'s consent, and the earlier one stays held (positive control)', () => {
    const a = earlierEpochHeld();
    const b = grantOf();
    markRevoked();
    reconnectAs(OWNER_PRINCIPAL);
    expect(stateOf(b)).toBe('cancelled');
    expect(stateOf(a)).toBe('pending');
  });

  it('a row that does not say where its epoch starts ends none: the earlier connection\'s erasure stays held', () => {
    const a = earlierEpochHeld();
    db.getDb().prepare("UPDATE connections SET first_grant_id = NULL WHERE id = 'shop'").run();
    reconnectAs(OWNER_PRINCIPAL);
    expect(stateOf(a)).toBe('pending');
    expect(cancelRows()).toEqual([]);
  });

  it('a refusal of a grant the boot minted inside the epoch is still the connection\'s: a later backfill does not cut it off', () => {
    store.save(profile());
    const reissue = (store as unknown as { _reissue(id: string, reason: string): boolean })._reissue.bind(store);
    expect(reissue('shop', 'backfill')).toBe(true);
    const b = grantOf();
    markRevoked();
    expect(reissue('shop', 'backfill')).toBe(true);
    expect(grantOf()).not.toBe(b);
    expect(stateOf(b)).toBe('pending');
    reconnectAs(OWNER_PRINCIPAL);
    expect(stateOf(b)).toBe('cancelled');
  });
});

describe('the erasures the owner is told about', () => {
  const at = (ms: number): Date => new Date(T0.getTime() + ms);

  it('a held erasure of the refused grant: told, with its hold and deadline', () => {
    store.save(profile());
    markRevoked();
    const r = providerRecords()[0]!;
    expect(notices(at(DAY))).toEqual([{ recordId: r.id, connectionId: 'shop', revokedAt: T0.toISOString(), holdUntil: r.holdUntil, deadline: r.deadline, reconnected: false }]);
  });

  it('also between the end of the hold and the deadline, and no longer after it', () => {
    store.save(profile());
    markRevoked();
    expect(notices(at(erasure.PROVIDER_HOLD_MS + DAY))).toHaveLength(1);
    expect(notices(at(erasure.ERASURE_DEADLINE_MS))).toEqual([]);
  });

  it('after a reconnect inside the hold: none (cancelled)', () => {
    store.save(profile());
    markRevoked();
    reconnectAs(OWNER_PRINCIPAL);
    expect(notices(at(DAY))).toEqual([]);
  });

  it('after the owner\'s reconnect past the hold, which does not cancel: still told on the connected profile', () => {
    store.save(profile());
    const past = new Date(Date.now() - 20 * DAY);
    markRevoked(past);
    reconnectAs(OWNER_PRINCIPAL);
    expect(store.get('shop')!.oauth_grant?.state).toBe('connected');
    expect(providerRecords()[0]!.historyState).toBe('pending');
    expect(notices(new Date()).map((n) => n.revokedAt)).toEqual([past.toISOString()]);
    expect(notices(new Date()).map((n) => n.reconnected)).toEqual([true]);
  });

  it('after a mandate\'s reconnect that may not cancel: still told on the connected profile', () => {
    store.save(profile());
    markRevoked();
    reconnectAs(HELPER);
    expect(store.get('shop')!.oauth_grant?.connected_by).toBe('mandate:helper@example.com');
    expect(providerRecords()[0]!.historyState).toBe('pending');
    expect(notices(at(DAY)).map((n) => n.recordId)).toEqual([providerRecords()[0]!.id]);
    expect(notices(at(DAY)).map((n) => n.reconnected)).toEqual([true]);
  });

  it('a profile stored again under the same id shows nothing of the earlier record, which still stands', () => {
    store.save(profile());
    markRevoked();
    store.remove('shop', undefined, { record: 'closing' });
    store.save(profile());
    expect(providerRecords()[0]!.historyState).toBe('pending');
    expect(notices(at(DAY))).toEqual([]);
  });

  it('a mandate\'s reconnect and a later refusal: both erasures still to run are told', () => {
    store.save(profile());
    markRevoked();
    reconnectAs(HELPER);
    markRevoked(at(DAY));
    expect(notices(at(DAY)).map((n) => n.recordId)).toEqual(providerRecords().map((r) => r.id));
    expect(notices(at(DAY)).map((n) => n.revokedAt)).toEqual([T0.toISOString(), at(DAY).toISOString()]);
    expect(notices(at(DAY)).map((n) => n.reconnected)).toEqual([true, false]);
  });

  it('a credentials change on a revoked profile mints a grant that stays revoked: still told', () => {
    store.save(profile());
    markRevoked();
    const changed = { ...store.get('shop')!, auth: { type: 'bearer' as const, vault_keys: ['SHOP_KEY_2'] } };
    expect(store.save(changed, undefined, { actor: OWNER_PRINCIPAL }).ok).toBe(true);
    expect(store.get('shop')!.oauth_grant?.state).toBe('revoked');
    expect(notices(at(DAY))).toHaveLength(1);
    expect(notices(at(DAY))[0]!.reconnected).toBe(false);
  });

  it('a later grant\'s refusal lifted after a credentials change: connected again, not reconnected, the earlier erasure still held', () => {
    store.save(profile());
    markRevoked();
    const changed = { ...store.get('shop')!, auth: { type: 'bearer' as const, vault_keys: ['SHOP_KEY_2'] } };
    expect(store.save(changed, undefined, { actor: OWNER_PRINCIPAL }).ok).toBe(true);
    const current = store.get('shop')!;
    const grant = { ...current.oauth_grant };
    delete grant.state; delete grant.revoked_fp; delete grant.revoked_at;
    expect(store.save({ ...current, oauth_grant: grant }, undefined, { actor: OWNER_PRINCIPAL }).ok).toBe(true);
    expect(store.get('shop')!.oauth_grant?.state).toBeUndefined();
    expect(providerRecords()[0]!.historyState).toBe('pending');
    expect(notices(at(DAY)).map((n) => n.reconnected)).toEqual([false]);
  });

  it('an import that brings back an earlier connection tells its own erasure, not that of one stored under the id after it', () => {
    store.save(profile());
    markRevoked();
    const first = providerRecords()[0]!.id;
    const earlier = store.get('shop')!;
    store.remove('shop', undefined, { record: 'closing' });
    store.save(profile());
    markRevoked();
    expect(providerRecords()).toHaveLength(2);
    store.remove('shop', undefined, { record: 'closing' });
    const apis = join(dir, 'apis');
    mkdirSync(apis);
    writeFileSync(join(apis, 'shop.json'), JSON.stringify(earlier));
    // As the import did before engine.db kept the ids of removed connections, or as a restore of a
    // backup from then brings the row back: no removed id is on record there.
    db.getDb().prepare('DELETE FROM api_removed_ids').run();
    expect(new ApiStore().importFromDirectoryIfNeeded(apis, conn, 'open')).toBe(1);
    expect(notices(at(DAY)).map((n) => n.recordId)).toEqual([first]);
  });

  it('a backfill grant the boot mints a connection that keeps its start: still its epoch, and its refusal told', () => {
    store.save(profile());
    expect((store as unknown as { _reissue(id: string, reason: string): boolean })._reissue('shop', 'backfill')).toBe(true);
    const backfill = grantOf();
    markRevoked();
    expect(providerRecords().map((r) => r.revokedGrant)).toEqual([backfill]);
    expect(notices(at(DAY))).toHaveLength(1);
  });

  it('a row whose start is not a grant minted as a beginning tells nothing', () => {
    store.save(profile());
    reconnectAs(OWNER_PRINCIPAL);
    markRevoked();
    db.getDb().prepare('UPDATE connections SET first_grant_id = ? WHERE id = ?').run(grantOf(), 'shop');
    expect(notices(at(DAY))).toEqual([]);
  });

  it('a consent before the refused grant does not count as a reconnect', () => {
    store.save(profile());
    reconnectAs(HELPER);
    const changed = { ...store.get('shop')!, auth: { type: 'bearer' as const, vault_keys: ['SHOP_KEY_2'] } };
    expect(store.save(changed, undefined, { actor: OWNER_PRINCIPAL }).ok).toBe(true);
    markRevoked();
    expect(notices(at(DAY)).map((n) => n.reconnected)).toEqual([false]);
  });

  it('a mandate\'s grant refused, then a mint that is no consent: not reconnected, though the mandate\'s tag is carried over', () => {
    store.save(profile());
    reconnectAs(HELPER);
    markRevoked();
    const changed = { ...store.get('shop')!, auth: { type: 'bearer' as const, vault_keys: ['SHOP_KEY_2'] } };
    expect(store.save(changed, undefined, { actor: OWNER_PRINCIPAL }).ok).toBe(true);
    expect(store.get('shop')!.oauth_grant?.connected_by).toBe('mandate:helper@example.com');
    expect(notices(at(DAY)).map((n) => n.reconnected)).toEqual([false]);
  });

  it('an erasure the owner cancelled by its id, on a profile still revoked, is not told any more', () => {
    store.save(profile());
    markRevoked();
    expect(erasure.cancelProviderRecord(db.getDb(), providerRecords()[0]!.id, at(DAY))).toBe('cancelled');
    expect(store.get('shop')!.oauth_grant?.state).toBe('revoked');
    expect(notices(at(DAY))).toEqual([]);
  });

  it('a done erasure is not told any more', () => {
    store.save(profile());
    markRevoked();
    erasure.runConnectionErasureSweeps(db.getDb(), history.getDb(), at(erasure.PROVIDER_HOLD_MS));
    expect(providerRecords()[0]!.historyState).toBe('done');
    expect(notices(at(erasure.PROVIDER_HOLD_MS + 1))).toEqual([]);
  });

  it('a closing record (the switch off) is never told', () => {
    restore.push(erasure.setProviderErasureForTests(false));
    store.save(profile());
    expect(markRevoked()).toBe('closing');
    expect(notices(at(DAY))).toEqual([]);
  });
});

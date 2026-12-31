import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EngineDb } from './engine-db.js';
import { BulkLedger, BulkPreviewCapError, BULK_HALT_REASONS, BULK_IDLE_RETENTION_MS, BULK_MAX_PREVIEWED_RUNS, type PlannedTarget } from './bulk-ledger.js';
import { mintBulkContract } from './bulk-external.js';
import { parseListSource } from './bulk-list.js';
import type { CapabilityContract } from '../types/capability-contract.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from './request-principal.js';
import { setTenantWorkspace, clearTenantWorkspace } from './workspace.js';
import { bulkPlanTool, bulkPlanAnswer, BulkPlanRefusal } from '../tools/builtin/bulk.js';
import type { IAgent } from '../types/index.js';

// 660b: the cap of unapproved runs. The owner's planning drops the oldest over it, whoever
// planned them. Anyone else's drops only its own, and is refused when those cannot make room:
// a preview cannot be discarded by hand, so dropping the owner's would leave the owner nothing
// to approve.

const HELPER: RequestPrincipal = { kind: 'mandate', email: 'helper@example.invalid', mandateId: 'grant-1' };
const OTHER: RequestPrincipal = { kind: 'mandate', email: 'other@example.invalid', mandateId: 'grant-2' };
// The same person under another grant: a grant ended and given again is another planner.
const HELPER_AGAIN: RequestPrincipal = { kind: 'mandate', email: 'helper@example.invalid', mandateId: 'grant-3' };

let dir: string;
let engineDb: EngineDb;
let ledger: BulkLedger;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-bulk-cap-')));
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  ledger = new BulkLedger(engineDb, null);
});

afterEach(() => {
  engineDb.close();
  rmSync(dir, { recursive: true, force: true });
});

const local = (): PlannedTarget[] => [{ key: '/ws/a.md', before: { absent: false, value: 'old' }, after: 'new' }];
// Planned in a chat: the owner's own, signed in by cookie, sets `ownerWatching`; a mandate's ignores it.
const plan = (principal: RequestPrincipal): string =>
  ledger.recordDryRun({ createdBy: 't', principal, ownerWatching: true, targetSystem: 'workspace', scope: 'w', targets: local() }).id;
const runs = (): Array<{ id: string; principal: string; mandate_id: string | null }> =>
  engineDb.getDb().prepare(`SELECT id, principal, mandate_id FROM bulk_runs ORDER BY created_at, rowid`).all() as never;
const fill = (principal: RequestPrincipal, n: number): string[] => Array.from({ length: n }, () => plan(principal));

describe('the cap of unapproved runs', () => {
  it('a delegated session\'s planning drops only its own oldest run, never the owner\'s', () => {
    const owners = fill(OWNER_PRINCIPAL, 5);
    const helpers = fill(HELPER, BULK_MAX_PREVIEWED_RUNS - 5);
    const next = plan(HELPER);
    const ids = runs().map((r) => r.id);
    expect(ids).toHaveLength(BULK_MAX_PREVIEWED_RUNS);
    expect(owners.every((id) => ids.includes(id)), 'every run of the owner stays').toBe(true);
    expect(ids).not.toContain(helpers[0]);
    expect(ids).toContain(next);
  });

  it('a delegated session\'s planning returns the run of its own it dropped, and only that one', () => {
    fill(OWNER_PRINCIPAL, 5);
    const helpers = fill(HELPER, BULK_MAX_PREVIEWED_RUNS - 5);
    const at = ledger.getStatus(helpers[0]!)!.createdAt;
    const out = ledger.recordDryRun({ createdBy: 't', principal: HELPER, targetSystem: 'workspace', scope: 'w', targets: local() });
    expect(out.dropped).toEqual([{ id: helpers[0], targetSystem: 'workspace', targetCollection: null, createdAt: at, targets: 1, listUnread: false, replaced: false }]);
  });

  it('refuses a delegated session\'s planning, and records nothing, when it has no run of its own to drop', () => {
    fill(OWNER_PRINCIPAL, BULK_MAX_PREVIEWED_RUNS);
    const before = runs();
    let thrown: unknown;
    try { plan(HELPER); } catch (e) { thrown = e; }
    expect(thrown).toBeInstanceOf(BulkPreviewCapError);
    expect((thrown as BulkPreviewCapError).waiting).toBe(BULK_MAX_PREVIEWED_RUNS);
    expect(runs()).toEqual(before);
  });

  it('another grant\'s runs are not its own', () => {
    fill(OTHER, BULK_MAX_PREVIEWED_RUNS);
    expect(() => plan(HELPER)).toThrow(BulkPreviewCapError);
    expect(runs().every((r) => r.mandate_id === 'grant-2')).toBe(true);
  });

  it('drops only the runs of its own grant, not the same person\'s under another', () => {
    const before = fill(HELPER_AGAIN, 5);
    const helpers = fill(HELPER, BULK_MAX_PREVIEWED_RUNS - 5);
    plan(HELPER);
    const ids = runs().map((r) => r.id);
    expect(before.every((id) => ids.includes(id)), 'the other grant\'s runs stay').toBe(true);
    expect(ids).not.toContain(helpers[0]);
  });

  it('counts as its own only the runs of its own grant: the same person\'s under another do not make room', () => {
    fill(HELPER_AGAIN, BULK_MAX_PREVIEWED_RUNS);
    expect(() => plan(HELPER)).toThrow(BulkPreviewCapError);
    expect(runs().every((r) => r.mandate_id === 'grant-3')).toBe(true);
  });

  it('a mandate whose principal names no grant finds its own runs too', () => {
    const noGrant: RequestPrincipal = { kind: 'mandate', email: 'helper@example.invalid' };
    fill(OWNER_PRINCIPAL, BULK_MAX_PREVIEWED_RUNS - 1);
    const mine = plan(noGrant);
    expect(runs().find((r) => r.id === mine)).toMatchObject({ mandate_id: null });
    const next = plan(noGrant);
    const ids = runs().map((r) => r.id);
    expect(ids).not.toContain(mine);
    expect(ids).toContain(next);
    expect(ids).toHaveLength(BULK_MAX_PREVIEWED_RUNS);
  });

  it('the owner\'s planning drops the oldest over the cap, whoever planned it', () => {
    const helpers = fill(HELPER, BULK_MAX_PREVIEWED_RUNS);
    let next = '';
    expect(() => { next = plan(OWNER_PRINCIPAL); }, 'the owner is never refused').not.toThrow();
    const ids = runs().map((r) => r.id);
    expect(ids).toHaveLength(BULK_MAX_PREVIEWED_RUNS);
    expect(ids).not.toContain(helpers[0]);
    expect(ids).toContain(next);
  });

  it('holds for an external plan too, refused before anything is recorded', () => {
    fill(OWNER_PRINCIPAL, BULK_MAX_PREVIEWED_RUNS);
    const host = 'shop.example.com';
    const key = `https://${host}/p/1`;
    expect(() => ledger.recordExternalPlan({
      createdBy: 't', principal: HELPER, host, targets: [{ key, after: { price: '1' } }], contract: mintBulkContract(host, [key]),
    })).toThrow(BulkPreviewCapError);
    expect(runs()).toHaveLength(BULK_MAX_PREVIEWED_RUNS);
  });

  it('holds for an external list plan too', () => {
    fill(OWNER_PRINCIPAL, BULK_MAX_PREVIEWED_RUNS);
    const host = 'shop.example.com';
    const readContract: CapabilityContract = {
      version: 1, origin: 'reviewed', grantedTools: ['http_request'], httpMethods: ['GET'],
      hostPatterns: [host], pathPatterns: ['/wp-json/wc/v3/products'], paramConstraints: {},
    };
    const source = parseListSource(host, { path: '/wp-json/wc/v3/products', filters: { category: '12' }, after: { status: 'draft' } }, 'PUT', () => null);
    expect(() => ledger.recordExternalListPlan({ createdBy: 't', principal: HELPER, host, source, readContract })).toThrow(BulkPreviewCapError);
    expect(runs()).toHaveLength(BULK_MAX_PREVIEWED_RUNS);
    // The control: the owner's list plan goes through, over the cap.
    expect(ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, ownerWatching: true, host, source, readContract }).ok).toBe(true);
  });

  it('counts only the previews waiting for approval in its text, and has a sentence without a number when none does', () => {
    fill(OWNER_PRINCIPAL, BULK_MAX_PREVIEWED_RUNS);
    expect(() => plan(HELPER)).toThrow(/^10 previews are already waiting for approval\. A new one is possible only once the owner approves some\. Tell the user that in one sentence; do not try again in this run\.$/);
    // Runs still to be read count against the cap but do not wait on an approval.
    engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'planned'`).run();
    let refusal = '';
    try { plan(HELPER); } catch (err) { refusal = (err as Error).message; }
    expect(refusal).toBe('Too many bulk runs are being prepared on this instance right now. A new one is possible only once the owner starts or approves waiting runs, or plans a new one. Ask the owner. Tell the user that in one sentence; do not try again in this run.');
    engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'previewed' WHERE rowid IN (SELECT rowid FROM bulk_runs ORDER BY rowid LIMIT 3)`).run();
    expect(() => plan(HELPER)).toThrow(/^3 previews are already waiting/);
  });
});

// Only the owner signed in by cookie (its chat run, or the undo route) clears others' previews
// over the cap (`ownerWatching`). Anything else the owner plans (a workflow step, a task, a spawned child; any
// planning that does not say so) can be steered by what it read before: it drops only runs already
// given up, and is refused when those are too few.
describe('the cap for the owner\'s planning the owner does not watch', () => {
  const unwatched = (): string =>
    ledger.recordDryRun({ createdBy: undefined, principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'w', targets: local() }).id;

  it('a run planning more than the cap keeps the preview the owner planned in chat before, and is refused, recording nothing, once full', () => {
    const chat = plan(OWNER_PRINCIPAL);
    const planned = Array.from({ length: BULK_MAX_PREVIEWED_RUNS - 1 }, unwatched);
    let refused = 0;
    for (let i = 0; i < 3; i++) {
      try { unwatched(); } catch (err) { expect(err).toBeInstanceOf(BulkPreviewCapError); refused++; }
    }
    expect(refused).toBe(3);
    expect(runs().map((r) => r.id)).toEqual([chat, ...planned]);
  });

  it('drops runs already given up to make room, oldest first, and no preview', () => {
    const chat = plan(OWNER_PRINCIPAL);
    const given = fill(OWNER_PRINCIPAL, 2);
    engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'aborted', halt_reason = ? WHERE id = ?`).run(BULK_HALT_REASONS.discarded, given[0]);
    engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'aborted', halt_reason = ? WHERE id = ?`).run(BULK_HALT_REASONS.superseded, given[1]);
    const rest = fill(OWNER_PRINCIPAL, BULK_MAX_PREVIEWED_RUNS - 3);
    const firstOut = ledger.recordDryRun({ createdBy: undefined, principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'w', targets: local() });
    const first = firstOut.id;
    // The discarded run goes unnamed: it was already gone for the user.
    expect(firstOut.dropped).toEqual([]);
    let ids = runs().map((r) => r.id);
    expect(ids).toEqual([chat, given[1], ...rest, first]);
    const secondOut = ledger.recordDryRun({ createdBy: undefined, principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'w', targets: local() });
    const second = secondOut.id;
    // The superseded one is named, as replaced.
    expect(secondOut.dropped.map((d) => [d.id, d.replaced])).toEqual([[given[1], true]]);
    ids = runs().map((r) => r.id);
    expect(ids).toEqual([chat, ...rest, first, second]);
    expect(() => unwatched()).toThrow(BulkPreviewCapError);
    expect(runs().map((r) => r.id)).toEqual(ids);
  });

  it('holds for an external plan and a list plan too, and keeps the owner\'s chat preview', () => {
    const chat = plan(OWNER_PRINCIPAL);
    fill(OWNER_PRINCIPAL, BULK_MAX_PREVIEWED_RUNS - 1);
    const host = 'shop.example.com';
    const key = `https://${host}/p/1`;
    expect(() => ledger.recordExternalPlan({
      createdBy: undefined, principal: OWNER_PRINCIPAL, host, targets: [{ key, after: { price: '1' } }], contract: mintBulkContract(host, [key]),
    })).toThrow(BulkPreviewCapError);
    const readContract: CapabilityContract = {
      version: 1, origin: 'reviewed', grantedTools: ['http_request'], httpMethods: ['GET'],
      hostPatterns: [host], pathPatterns: ['/wp-json/wc/v3/products'], paramConstraints: {},
    };
    const source = parseListSource(host, { path: '/wp-json/wc/v3/products', filters: { category: '12' }, after: { status: 'draft' } }, 'PUT', () => null);
    expect(() => ledger.recordExternalListPlan({ createdBy: undefined, principal: OWNER_PRINCIPAL, host, source, readContract })).toThrow(BulkPreviewCapError);
    expect(runs().map((r) => r.id)).toContain(chat);
    expect(runs()).toHaveLength(BULK_MAX_PREVIEWED_RUNS);
  });

  it('fits while there is room, and the owner\'s planning in chat still drops the oldest', () => {
    const planned = Array.from({ length: BULK_MAX_PREVIEWED_RUNS }, unwatched);
    expect(runs()).toHaveLength(BULK_MAX_PREVIEWED_RUNS);
    const chat = plan(OWNER_PRINCIPAL);
    const ids = runs().map((r) => r.id);
    expect(ids).not.toContain(planned[0]);
    expect(ids).toContain(chat);
  });
});

describe('the planner is told by bulk_plan', () => {
  let ws: string;
  beforeEach(() => {
    ws = join(dir, 'workspace');
    mkdirSync(ws);
    setTenantWorkspace(ws);
  });
  afterEach(() => { clearTenantWorkspace(); });

  it('the refusal, and no run, none of the owner\'s ids', async () => {
    const owners = fill(OWNER_PRINCIPAL, BULK_MAX_PREVIEWED_RUNS);
    writeFileSync(join(ws, 'a.md'), 'old\n');
    writeFileSync(join(ws, 'src.json'), JSON.stringify([{ target: 'a.md', after: 'new\n' }]));
    const agent = { toolContext: { bulkLedger: ledger, dataStore: null }, currentThreadId: 'thread-1', principal: HELPER } as unknown as IAgent;
    const out = await bulkPlanAnswer({ target_system: 'workspace', source_file: 'src.json' }, agent);
    expect(out).toBe('Error: 10 previews are already waiting for approval. A new one is possible only once the owner approves some. Tell the user that in one sentence; do not try again in this run.');
    for (const id of owners) expect(out).not.toContain(id);
    await expect(bulkPlanTool.handler({ target_system: 'workspace', source_file: 'src.json' }, agent)).rejects.toBeInstanceOf(BulkPlanRefusal);
    expect(runs()).toHaveLength(BULK_MAX_PREVIEWED_RUNS);
  });

  it('from a run the owner does not watch: the refusal, and the preview the owner planned in chat stays', async () => {
    const chat = plan(OWNER_PRINCIPAL);
    fill(OWNER_PRINCIPAL, BULK_MAX_PREVIEWED_RUNS - 1);
    writeFileSync(join(ws, 'a.md'), 'old\n');
    writeFileSync(join(ws, 'src.json'), JSON.stringify([{ target: 'a.md', after: 'new\n' }]));
    const step = { toolContext: { bulkLedger: ledger, dataStore: null }, principal: OWNER_PRINCIPAL } as unknown as IAgent;
    const out = await bulkPlanAnswer({ target_system: 'workspace', source_file: 'src.json' }, step);
    // Spoken to the owner: discarding frees room too, and there is no owner to ask.
    expect(out).toBe('Error: 10 previews are already waiting for approval. A new one is possible once some of them are approved or discarded. Tell the user that in one sentence; do not try again in this run.');
    // Runs still to be read count against the cap but do not wait on an approval.
    engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'planned'`).run();
    expect(await bulkPlanAnswer({ target_system: 'workspace', source_file: 'src.json' }, step)).toBe('Error: Too many bulk runs are being prepared on this instance right now. A new one is possible once waiting runs are started, approved or discarded. Tell the user that in one sentence; do not try again in this run.');
    engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'previewed'`).run();
    expect(runs().map((r) => r.id)).toContain(chat);
    expect(runs()).toHaveLength(BULK_MAX_PREVIEWED_RUNS);
    // The control: the same planning in the owner's chat goes through and drops the oldest.
    const chatAgent = { toolContext: { bulkLedger: ledger, dataStore: null }, currentThreadId: 'thread-1', principal: OWNER_PRINCIPAL, ownerWatching: true } as unknown as IAgent;
    expect(await bulkPlanAnswer({ target_system: 'workspace', source_file: 'src.json' }, chatAgent)).not.toMatch(/^Error/);
    expect(runs().map((r) => r.id)).not.toContain(chat);
  });

  // The two external plannings pass the flag on by their own call each: one test per call.
  const unwatchedThenChat = async (input: Parameters<typeof bulkPlanTool.handler>[0]): Promise<void> => {
    const chat = plan(OWNER_PRINCIPAL);
    fill(OWNER_PRINCIPAL, BULK_MAX_PREVIEWED_RUNS - 1);
    const step = { toolContext: { bulkLedger: ledger, dataStore: null }, principal: OWNER_PRINCIPAL } as unknown as IAgent;
    expect(await bulkPlanAnswer(input, step)).toBe('Error: 10 previews are already waiting for approval. A new one is possible once some of them are approved or discarded. Tell the user that in one sentence; do not try again in this run.');
    expect(runs()).toHaveLength(BULK_MAX_PREVIEWED_RUNS);
    expect(runs().map((r) => r.id)).toContain(chat);
    const chatAgent = { toolContext: { bulkLedger: ledger, dataStore: null }, currentThreadId: 'thread-1', principal: OWNER_PRINCIPAL, ownerWatching: true } as unknown as IAgent;
    expect(await bulkPlanAnswer(input, chatAgent)).not.toMatch(/^Error/);
    expect(runs().map((r) => r.id)).not.toContain(chat);
  };

  it('from a run the owner does not watch, an external list plan is refused too, and planned in chat it drops the oldest', async () => {
    await unwatchedThenChat({ target_system: 'http', target_host: 'shop.example.com', source_list: { path: '/wp-json/wc/v3/products', after: { status: 'draft' } } });
  });

  it('from a run the owner does not watch, an external plan from a file is refused too, and planned in chat it drops the oldest', async () => {
    writeFileSync(join(ws, 'ext.json'), JSON.stringify([{ target: 'https://shop.example.com/products/1', after: { price: '1' } }]));
    await unwatchedThenChat({ target_system: 'http', target_host: 'shop.example.com', source_file: 'ext.json' });
  });
});

// A preview the 90-day sweep emptied can no longer be approved: it holds no room under the cap, and
// the refusal's count of previews waiting for approval leaves it out. A preview not emptied still counts.
describe('the cap and emptied previews', () => {
  const emptyAll = (): number => ledger.purgeIdleRuns(Date.now() + BULK_IDLE_RETENTION_MS + 86_400_000);
  const unwatched = (): string =>
    ledger.recordDryRun({ createdBy: undefined, principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'w', targets: local() }).id;

  it('plans a delegated session\'s run without a refusal once the previews filling the cap are emptied', () => {
    const emptied = fill(OWNER_PRINCIPAL, BULK_MAX_PREVIEWED_RUNS);
    expect(() => plan(HELPER)).toThrow(BulkPreviewCapError);
    expect(emptyAll()).toBe(BULK_MAX_PREVIEWED_RUNS);
    const next = plan(HELPER);
    const ids = runs().map((r) => r.id);
    expect(ids).toEqual([...emptied, next]);
  });

  it('plans a run the owner does not watch without a refusal once the previews filling the cap are emptied', () => {
    const emptied = fill(OWNER_PRINCIPAL, BULK_MAX_PREVIEWED_RUNS);
    expect(() => unwatched()).toThrow(BulkPreviewCapError);
    emptyAll();
    const next = unwatched();
    expect(runs().map((r) => r.id)).toEqual([...emptied, next]);
  });

  it('still counts the previews not emptied, and names only those as waiting', () => {
    fill(OWNER_PRINCIPAL, BULK_MAX_PREVIEWED_RUNS);
    emptyAll();
    const live = fill(OWNER_PRINCIPAL, BULK_MAX_PREVIEWED_RUNS);
    let thrown: unknown;
    try { plan(HELPER); } catch (e) { thrown = e; }
    expect(thrown).toBeInstanceOf(BulkPreviewCapError);
    expect((thrown as BulkPreviewCapError).waiting).toBe(BULK_MAX_PREVIEWED_RUNS);
    expect(() => unwatched()).toThrow(/^10 previews are already waiting for approval\. A new one is possible once some of them are approved or discarded\./);
    expect(live.every((id) => runs().some((r) => r.id === id))).toBe(true);
  });

  it('an undo planned by token or in the owner\'s chat drops nothing while the runs not emptied fit, and keeps the emptied ones', () => {
    const written = (): string => {
      const id = plan(OWNER_PRINCIPAL);
      const ok = ledger.approve(id, { checksum: ledger.computeChecksum(id)! });
      if (!ok.ok) throw new Error(ok.reason);
      engineDb.getDb().prepare('UPDATE bulk_targets SET applied_at = ?, result = ? WHERE run_id = ?').run(new Date().toISOString(), engineDb.enc('written'), id);
      engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'done', targets_applied = 1 WHERE id = ?`).run(id);
      return id;
    };
    const emptied = fill(OWNER_PRINCIPAL, BULK_MAX_PREVIEWED_RUNS);
    emptyAll();
    // Kept out of the set while the setup plans: each planning in chat would drop them otherwise,
    // and the undo below would never meet them. Back as emptied previews before the undo plans.
    const park = (phase: string): void => {
      for (const id of emptied) engineDb.getDb().prepare('UPDATE bulk_runs SET phase = ? WHERE id = ?').run(phase, id);
    };
    park('approved');
    fill(OWNER_PRINCIPAL, 3);
    for (const id of fill(OWNER_PRINCIPAL, 3)) {
      engineDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'aborted', halt_reason = ? WHERE id = ?`).run(BULK_HALT_REASONS.superseded, id);
    }
    const inChat = written();
    const byToken = written();
    park('previewed');
    expect(emptied.every((id) => ledger.isPurged(id))).toBe(true);
    const before = runs().map((r) => r.id);
    expect(emptied.every((id) => before.includes(id))).toBe(true);
    const chat = ledger.planUndo(inChat, { ownerWatching: true });
    if (!chat.ok) throw new Error(chat.reason);
    expect(chat.dropped, 'the undo planned in chat').toEqual([]);
    const token = ledger.planUndo(byToken);
    if (!token.ok) throw new Error(token.reason);
    expect(token.dropped, 'the undo planned by token').toEqual([]);
    const after = runs().map((r) => r.id);
    expect(after).toEqual([...before, chat.status.id, token.status.id]);
    expect(emptied.every((id) => after.includes(id))).toBe(true);
  });

  it('the owner\'s planning in chat over the cap drops the oldest preview not emptied, and keeps the emptied ones', () => {
    const emptied = fill(OWNER_PRINCIPAL, 3);
    emptyAll();
    const live = fill(OWNER_PRINCIPAL, BULK_MAX_PREVIEWED_RUNS);
    const next = plan(OWNER_PRINCIPAL);
    expect(runs().map((r) => r.id)).toEqual([...emptied, ...live.slice(1), next]);
  });
});

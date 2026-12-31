import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import ts from 'typescript';
import { enclosingName, mentions, parseSource, printed } from '../../tests/helpers/source-calls.js';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import { BULK_HALT_REASONS, BulkLedger } from '../core/bulk-ledger.js';
import { OWNER_PRINCIPAL } from '../core/request-principal.js';
import { BULK_HALT_OWNER_ONLY_KEY, BULK_HALT_OWNER_ONLY_SHOWN, BULK_HALT_OWNER_ONLY_STATUS, bulkHaltForModel, bulkHaltOwnerOnly } from '../core/bulk-notices.js';
import { mintBulkContract } from '../core/bulk-external.js';
import { recordPlannerOrigin } from '../core/planner-origin.js';
import { BULK_RUN_MANDATE_NEUTRAL, BULK_RUN_MANDATE_SEES } from './bulk-run-reader.js';
import type { EngineDb } from '../core/engine-db.js';
import { loginSession as webUiLoginSession } from '../../packages/web-ui/src/lib/server/auth.js';

/**
 * A halt whose cause is for the owner alone (`bulkHaltOwnerOnly`) reaches any other reader of the run
 * routes only under its neutral key and sentence, never its cause; the owner reads the cause. Every
 * other halt reads the same for both. On a booted engine; no model is needed.
 */
describe('the run routes give an owner-only halt cause to the owner alone (real engine)', () => {
  // Built at runtime, never a literal: this repo is public and the commit scan looks for keys.
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER', 'LYNOX_DURABLE_MEMORY_ENABLED'];
  const saved: Record<string, string | undefined> = {};
  let api: InstanceType<typeof LynoxHTTPApi> | undefined;
  let baseUrl: string;
  let dir: string | undefined;
  const MANDATE = {
    kind: 'mandate' as const, email: 'recipient@example.invalid', display: 'TEST-DISPLAY',
    mandate_id: 'TEST-MANDATE-1', mandate_expires_at: '2100-01-01T00:00:00.000Z',
  };

  type Engine = { getEngineDb: () => EngineDb | null };
  const engine = (): Engine => (api as unknown as { engine: Engine }).engine;
  const db = (): EngineDb => engine().getEngineDb()!;

  async function call(path: string, init: { method?: string; body?: Record<string, unknown>; cookie?: string } = {}): Promise<Response> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (init.cookie !== undefined) headers['Cookie'] = `lynox_session=${init.cookie}`;
    else headers['Authorization'] = `Bearer ${SECRET}`;
    return fetch(`${baseUrl}${path}`, { method: init.method ?? 'GET', headers, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) });
  }
  async function newChat(cookie?: string): Promise<string> {
    const res = await call('/api/sessions', { method: 'POST', body: {}, ...(cookie !== undefined ? { cookie } : {}) });
    const text = await res.text();
    const id = (JSON.parse(text) as { sessionId?: unknown }).sessionId;
    // A chat that was not created would make every check below pass for the wrong reason.
    if (typeof id !== 'string' || id === '') throw new Error(`no chat: ${String(res.status)} ${text}`);
    return id;
  }
  const mandateCookie = (): string => webUiLoginSession(SECRET, MANDATE)!.token;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-halt-owner-only-'));
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_DATA_DIR'] = dir;
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    delete process.env['LYNOX_BILLING_TIER'];
    // A mandate signs in only where durable knowledge is on.
    process.env['LYNOX_DURABLE_MEMORY_ENABLED'] = 'true';
    reloadConfig();
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    const addr = (api as unknown as { server: Server | null }).server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('no port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    await call('/api/config', { method: 'PUT', body: { bulk_runs_enabled: true } });
  }, 120_000);

  afterAll(async () => {
    try {
      await api?.shutdown();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
      reloadConfig();
    }
  });

  type Shown = { id: string; haltReason: string | null; haltKey: string | null };
  /** A run of its own, halted while writing on `reason`, as the halt leaves it in the ledger. */
  async function haltedOn(reason: string, createdBy?: string): Promise<string> {
    const ledger = new BulkLedger(db(), null);
    const id = ledger.recordDryRun({
      createdBy: createdBy ?? await newChat(), principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem',
      targets: [{ key: 'k1', before: { absent: false, value: 'a' }, after: 'b' }],
    }).id;
    db().getDb().prepare("UPDATE bulk_runs SET phase = 'writing', halt_reason = ? WHERE id = ?").run(reason, id);
    return id;
  }
  const detail = async (id: string, cookie?: string): Promise<Shown> => {
    const res = await call(`/api/bulk/runs/${id}`, cookie !== undefined ? { cookie } : {});
    expect(res.status).toBe(200);
    return (await res.json()) as Shown;
  };
  const listed = async (id: string, cookie?: string): Promise<Shown> => {
    const res = await call('/api/bulk/runs', cookie !== undefined ? { cookie } : {});
    expect(res.status).toBe(200);
    const run = ((await res.json()) as { runs: Shown[] }).runs.find((r) => r.id === id);
    if (run === undefined) throw new Error(`run ${id} not listed`);
    return run;
  };
  const OWNER_ONLY = [
    ['writeFormUnconfirmed', BULK_HALT_REASONS.writeFormUnconfirmed],
    ['targetCollectionChanged', BULK_HALT_REASONS.targetCollectionChanged],
  ] as const;

  it('names exactly the two owner-only causes, under a key no halt reason has', () => {
    expect([...bulkHaltOwnerOnly()].sort()).toEqual(OWNER_ONLY.map(([, text]) => text).sort());
    expect(Object.keys(BULK_HALT_REASONS)).not.toContain(BULK_HALT_OWNER_ONLY_KEY);
    expect(Object.values(BULK_HALT_REASONS)).not.toContain(BULK_HALT_OWNER_ONLY_SHOWN);
  });

  for (const [key, text] of OWNER_ONLY) {
    it(`gives a mandate the neutral key and sentence for ${key}, in the run and in the list, and no part of the cause`, async () => {
      const id = await haltedOn(text);
      for (const shown of [await detail(id, mandateCookie()), await listed(id, mandateCookie())]) {
        expect(shown.haltKey).toBe(BULK_HALT_OWNER_ONLY_KEY);
        expect(shown.haltReason).toBe(BULK_HALT_OWNER_ONLY_SHOWN);
      }
      const raw = JSON.stringify(await detail(id, mandateCookie())) + JSON.stringify(await listed(id, mandateCookie()));
      expect(raw).not.toContain(text);
      expect(raw).not.toContain(`"${key}"`);
    });

    it(`gives the owner the cause of ${key}, in the run and in the list`, async () => {
      const id = await haltedOn(text);
      for (const shown of [await detail(id), await listed(id)]) {
        expect(shown.haltKey).toBe(key);
        expect(shown.haltReason).toBe(text);
      }
    });
  }

  // The routes add nothing of the cause for a mandate: two runs alike but for their owner-only
  // cause read alike. On a real run the two never share a target (below), so what a mandate tells
  // apart it tells by the target, which it reads as the owner does: the accepted limit.
  // These two runs are made alike on purpose, to read the routes alone.
  it('gives a mandate the same answer for two runs alike but for their owner-only cause, apart from each run\'s id and time', async () => {
    const chat = await newChat();
    const [a, b] = [await haltedOn(OWNER_ONLY[0][1], chat), await haltedOn(OWNER_ONLY[1][1], chat)];
    for (const read of [detail, listed]) {
      const [ra, rb] = [await read(a, mandateCookie()), await read(b, mandateCookie())] as unknown as [Record<string, unknown>, Record<string, unknown>];
      expect(Object.keys(ra).sort()).toEqual(Object.keys(rb).sort());
      const differ = Object.keys(ra).filter((k) => JSON.stringify(ra[k]) !== JSON.stringify(rb[k]));
      expect(differ.filter((k) => k !== 'id' && k !== 'createdAt')).toEqual([]);
      // Control: the owner reads the two apart.
      const [oa, ob] = [await read(a), await read(b)];
      expect(oa.haltKey).not.toBe(ob.haltKey);
    }
  });

  // What the limit rests on: the two causes follow from the target. An unchecked write form is
  // one only a provider has, so a local run never halts on it; a changed table is raised only where
  // a local table is read or written. Should either change, the run's history and a mandate's push,
  // which word the two causes apart, would say more than the target does: this fails first.
  it('halts on an unchecked write form only on a provider\'s run, never on a local one', async () => {
    const ledger = new BulkLedger(db(), null);
    for (const targetSystem of ['workspace', 'data_store'] as const) {
      const id = ledger.recordDryRun({
        createdBy: await newChat(), principal: OWNER_PRINCIPAL, targetSystem, scope: 'mem',
        ...(targetSystem === 'data_store' ? { targetCollection: 'items' } : {}),
        targets: [{ key: 'k1', before: { absent: false, value: 'a' }, after: 'b' }],
      }).id;
      expect(ledger.writeFormUnconfirmed(id), targetSystem).toBe(false);
    }
  });

  it('raises a changed table only where a local table is read or written', () => {
    const sites: string[] = [];
    const root = join(import.meta.dirname, '..');
    const files = (readdirSync(root, { recursive: true }) as string[])
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.d.ts'));
    // The census reads the source: one that finds none would pass for the wrong reason.
    expect(files.length).toBeGreaterThan(100);
    for (const file of files) {
      const text = readFileSync(join(root, file), 'utf8');
      if (!text.includes('targetCollectionChanged')) continue;
      const sf = parseSource(text, file);
      for (const node of mentions(sf, 'targetCollectionChanged')) {
        const at = node.parent;
        // Raised: handed to a call (`halt(…)`, `ledger.halt(…)`) or to `new BulkWriterHalt(…)`.
        const raised = ts.isPropertyAccessExpression(at) && at.name === node && printed(at.expression, sf) === 'BULK_HALT_REASONS'
          && (ts.isCallExpression(at.parent) || ts.isNewExpression(at.parent));
        if (raised) sites.push(`${file} ${enclosingName(node) ?? '?'}`);
      }
    }
    // A new site: check that it is a local table's, then name it here.
    expect(sites.sort()).toEqual(['core/bulk-apply.ts bulkWriterFor', 'core/bulk-apply.ts dataStoreWriter', 'core/bulk-judge.ts runBulkJudge']);
  });

  it('gives a model one line for both owner-only causes, so the line names neither', () => {
    const lines = OWNER_ONLY.map(([, text]) => bulkHaltForModel(text, 'status', 'en'));
    expect(lines).toEqual([BULK_HALT_OWNER_ONLY_STATUS, BULK_HALT_OWNER_ONLY_STATUS]);
    expect(bulkHaltForModel(BULK_HALT_REASONS.consentOutdated, 'status', 'en')).toBeNull();
  });

  it('gives a mandate a halt that is not owner-only as it gives the owner', async () => {
    const id = await haltedOn(BULK_HALT_REASONS.consentOutdated);
    for (const shown of [await detail(id, mandateCookie()), await listed(id, mandateCookie()), await detail(id), await listed(id)]) {
      expect(shown.haltKey).toBe('consentOutdated');
      expect(shown.haltReason).toBe(BULK_HALT_REASONS.consentOutdated);
    }
  });
  it('gives a mandate the neutral key and sentence in the list of the chat a run was planned from, and the owner the cause', async () => {
    const origin = await newChat();
    const planner = await newChat();
    expect(recordPlannerOrigin(db(), planner, origin)).toBe(true);
    const id = await haltedOn(BULK_HALT_REASONS.targetCollectionChanged, planner);
    const inChat = async (cookie?: string): Promise<Shown> => {
      const res = await call(`/api/threads/${origin}/bulk-runs`, cookie !== undefined ? { cookie } : {});
      expect(res.status).toBe(200);
      const run = ((await res.json()) as { runs: Shown[] }).runs.find((r) => r.id === id);
      if (run === undefined) throw new Error(`run ${id} not listed in the chat`);
      return run;
    };
    const mandate = await inChat(mandateCookie());
    expect([mandate.haltKey, mandate.haltReason]).toEqual([BULK_HALT_OWNER_ONLY_KEY, BULK_HALT_OWNER_ONLY_SHOWN]);
    const owner = await inChat();
    expect([owner.haltKey, owner.haltReason]).toEqual(['targetCollectionChanged', BULK_HALT_REASONS.targetCollectionChanged]);
  });

  // The guard for the next field: every field the owner reads of a run, in the run and in the list,
  // of a data-store run and of an external one, is named for any other reader, and reads for a mandate
  // as it is named: as the owner reads it, or its neutral value.
  it('names every field of the owner\'s answer for a mandate, and gives a mandate each as it is named', async () => {
    const ledger = new BulkLedger(db(), null);
    const key = 'https://shop-a.example/products/1';
    const ext = ledger.recordExternalPlan({
      createdBy: await newChat(), principal: OWNER_PRINCIPAL, ownerWatching: true,
      host: 'shop-a.example', targets: [{ key, after: { title: 'x' } }], contract: mintBulkContract('shop-a.example', [key]),
    });
    if (!ext.ok) throw new Error(ext.reason);
    const runs = [await haltedOn(BULK_HALT_REASONS.consentOutdated), ext.status.id];
    let named = 0;
    for (const id of runs) {
      for (const [owner, mandate] of [[await detail(id), await detail(id, mandateCookie())], [await listed(id), await listed(id, mandateCookie())]] as const) {
        const ownerFields = owner as unknown as Record<string, unknown>;
        const mandateFields = mandate as unknown as Record<string, unknown>;
        for (const field of Object.keys(ownerFields)) {
          named++;
          if (Object.hasOwn(BULK_RUN_MANDATE_NEUTRAL, field)) expect(mandateFields[field], field).toBe(BULK_RUN_MANDATE_NEUTRAL[field]);
          else {
            expect(BULK_RUN_MANDATE_SEES.has(field), `${field} is named for a mandate`).toBe(true);
            expect(mandateFields[field], field).toEqual(ownerFields[field]);
          }
        }
        expect(Object.keys(mandateFields).sort()).toEqual(Object.keys(ownerFields).sort());
      }
    }
    // The detail alone has more than 70 fields: a walk over far fewer read the wrong answer.
    expect(named).toBeGreaterThan(200);
  });
  // The guard by name for the owner's own reading: a field at any depth whose name speaks of being
  // seen, acknowledged, confirmed, read, reviewed, opened, viewed, shown or dismissed reaches a mandate
  // only neutral, unless it is named below with why it is the run's state and not the owner's reading.
  const OWNER_STATE_NAME = /seen|ack|confirm|read|review|open|view|shown|dismiss/i;
  const RUN_STATE: Record<string, string> = {
    'probeConfirmed': 'whether a confirmed probe covers the run\'s host and verb, always so for a local run: what the run may write',
    'unread': 'targets the run has not read from its source yet: the run\'s progress',
    'unsourced.read': 'whether the run kept what its preview read: the run\'s own data',
    'heads.open': 'targets of the run in no other head (`BULK_HEADS`) yet: the run\'s progress',
    'resumeOpen': 'targets writing on would still send to: the run\'s progress',
  };
  const neutral = (v: unknown): boolean => v === null || v === false || v === 0 || v === undefined;
  /** Each field of that name whose value the owner reads non-neutral, with what a mandate reads there. */
  function ownerState(owner: unknown, mandate: unknown, path: string, out: Array<{ at: string; theirs: unknown }>): void {
    if (owner === null || typeof owner !== 'object') return;
    for (const [k, v] of Object.entries(owner as Record<string, unknown>)) {
      const at = Array.isArray(owner) ? path : path === '' ? k : `${path}.${k}`;
      const theirs = mandate !== null && typeof mandate === 'object' ? (mandate as Record<string, unknown>)[k] : undefined;
      if (!Array.isArray(owner) && OWNER_STATE_NAME.test(k) && !neutral(v)) out.push({ at, theirs });
      ownerState(v, theirs, at, out);
    }
  }

  it('gives a mandate no field at any depth named for the owner\'s reading unless it is named as the run\'s state', async () => {
    const ledger = new BulkLedger(db(), null);
    const key = 'https://shop-a.example/products/2';
    const ext = ledger.recordExternalPlan({
      createdBy: await newChat(), principal: OWNER_PRINCIPAL, ownerWatching: true,
      host: 'shop-a.example', targets: [{ key, after: { title: 'y' } }], contract: mintBulkContract('shop-a.example', [key]),
    });
    if (!ext.ok) throw new Error(ext.reason);
    // A preview whose new text states a number its before-image does not carry, marked as a claim
    // without a source, which the owner then went through: the owner reads `unsourced.seen` 1.
    const previewed = ledger.recordDryRun({
      createdBy: await newChat(), principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem',
      targets: [{ key: 'k1', before: { absent: false, value: 'Kanne\n% Baumwolle' }, after: 'Kanne 90\n% Baumwolle' }],
    }).id;
    ledger.ackUnsourced(previewed, ledger.getPreview(previewed).flatMap((t) => (t.unsourcedHash !== undefined ? [{ seq: t.seq, hash: t.unsourcedHash }] : [])));
    expect(ledger.unsourcedCounts(previewed)).toMatchObject({ targets: 1, seen: 1 });
    const found: Array<{ at: string; theirs: unknown }> = [];
    for (const id of [await haltedOn(BULK_HALT_REASONS.consentOutdated), ext.status.id, previewed]) {
      for (const [owner, mandate] of [[await detail(id), await detail(id, mandateCookie())], [await listed(id), await listed(id, mandateCookie())]] as const) {
        ownerState(owner, mandate, '', found);
      }
    }
    expect(found.filter((f) => RUN_STATE[f.at] === undefined && !neutral(f.theirs)).map((f) => f.at)).toEqual([]);
    // The walk met the owner's reading below the top level with a value, so a walk that read none would not pass.
    expect(found.map((f) => f.at)).toContain('unsourced.seen');
    for (const id of [ext.status.id, previewed]) ledger.discardRun(id);
  });
});

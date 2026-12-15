import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import BetterSqlite3 from 'better-sqlite3';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import type { ThreadStore } from '../core/thread-store.js';
import type { KnowledgeStore } from '../core/knowledge-store.js';
import type { KnowledgeLayer } from '../core/knowledge-layer.js';
import type { DataStore } from '../core/data-store.js';
import type { SecretStore } from '../core/secret-store.js';
import type { CRM } from '../core/crm.js';
import type { FlatFileMemory } from '../core/memory.js';
import { HISTORY_KEPT_ON_ERASURE, type RunHistory } from '../core/run-history.js';
import { MEMORY_KEPT_ON_ERASURE } from '../core/agent-memory-db.js';
import type { PromptStore } from '../core/prompt-store.js';
import type { TaskManager } from '../core/task-manager.js';
import type { EngineDb } from '../core/engine-db.js';
import { SubjectStore } from '../core/subject-store.js';
import { acceptWorkflowGrant, prepareWorkflowGrant } from '../core/workflow-grant.js';
import { forgetPipeline, getPipeline } from '../tools/builtin/pipeline.js';
import { TEST_STAMP } from '../../tests/helpers/row-stamp.js';

/**
 * The property `GET /api/export` and `DELETE /api/data` owe each other:
 * **every store the export reads is emptied by the erasure.**
 *
 * ⚠ Why this file exists rather than another case in `http-api.test.ts`, and the
 * reason is not thoroughness — a mocked version of this test CANNOT measure the
 * property, and one was written and deleted before this one. Two of the stores are
 * erased TRANSITIVELY, by a path that never names them:
 *
 *   · the Durable Knowledge Substrate (`knowledge_entries`, `memory_blocks`) is
 *     cleared by `engineDb.deleteAllData()`, because `KnowledgeStore` shares the
 *     engine.db connection and that wipe enumerates tables from `sqlite_master`
 *   · CRM contacts and deals are cleared by `ds.dropCollection`, because the CRM
 *     is a view over two DataStore collections
 *
 * With mocks, both coverages are properties of the FIXTURE: wire the fakes
 * faithfully and it passes, wire them as independent objects — as the deleted
 * version did — and it reports a leftover that does not exist. Either way the
 * control is built from the test, so the day DK moves to its own database file the
 * mocked test stays green and a tenant's facts outlive their erasure request. Only
 * a real engine over real stores can see the difference, which is also why
 * "remove one delete path" is a mutation that belongs here.
 *
 * ONE boot for the whole file: a real `LynoxHTTPApi.init()` opens every store.
 */
describe('Art. 17 erasure covers every surface the Art. 15 export reads (real engine)', () => {
  // Built at RUNTIME, never written as a literal: a key-SHAPED string in a fixture
  // is what the commit-time secret scan looks for, and this repo is public.
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  let api: LynoxHTTPApi;
  let baseUrl: string;
  let dir: string;
  const saved: Record<string, string | undefined> = {};

  /** Each marker is the seeded datum itself, so its ABSENCE from the second export
   *  is the property — not a stand-in for it. Distinctive enough that a substring
   *  search over the whole dump cannot match anything the engine wrote itself. */
  const MARK = {
    thread_title: 'ZZMARKER-thread-title-7f3a',
    thread_message: 'ZZMARKER-thread-message-7f3a',
    // An ARCHIVED thread and a titled one with NO messages. Both were unseeded
    // until a refuter pointed out what that costs: the overview listing filters
    // `message_count > 0` and defaults `is_archived = 0`, so with neither seeded a
    // route that reads through that listing passes this file — which is how the
    // export came to omit a row class the erasure destroys.
    archived_thread: 'ZZMARKER-archived-thread-7f3a',
    empty_titled_thread: 'ZZMARKER-empty-titled-thread-7f3a',
    memory: 'ZZMARKER-flatfile-memory-7f3a',
    knowledge_graph: 'ZZMARKER-kg-entity-7f3a',
    durable_knowledge: 'ZZMARKER-durable-fact-7f3a',
    memory_block: 'ZZMARKER-memory-block-7f3a',
    contact: 'ZZMARKER-contact-7f3a',
    deal: 'ZZMARKER-deal-7f3a',
    datastore: 'ZZMARKER-datastore-cell-7f3a',
    // Secret NAMES are exported, values never are — so the marker has to live in
    // the name or this surface cannot be checked at all.
    secret_name: 'ZZMARKER_SECRET_NAME_7F3A',
    // The DK REVIEW QUEUE. The export emits it as `durable_knowledge.pending_entries`
    // and it was unseeded, so a regression sparing `status='pending_review'` rows —
    // or a queue that moves to its own file — left an un-erased personal-data row
    // sitting in export #2's own payload with every assertion green. A refuter
    // demonstrated exactly that.
    durable_pending: 'ZZMARKER-durable-pending-7f3a',
    // A REJECTED entry: still stored, so the export carries it as
    // `durable_knowledge.rejected_or_superseded_entries`, and the erasure must take it too.
    durable_rejected: 'ZZMARKER-durable-rejected-7f3a',
    // A stored subject, carried by the export's `subjects` block of its own.
    subject: 'ZZMARKER-subject-7f3a',
    // `config` is exported (redacted) and reset by the erasure. With nothing seeded
    // it was `{}` in both exports, so the reset was witnessed by nothing and
    // deleting it survived every test.
    config: 'ZZMARKER-config-7f3a',
    // A file the agent wrote into the workspace. The export's manifest lists paths, not
    // content, so the marker is the file's NAME.
    workspace_file: 'ZZMARKER-workspace-file-7f3a',
  } as const;

  /** Which top-level export key each marker must appear in — the control is
   *  PER KEY, not a substring search over the whole dump.
   *
   *  ⚠ The whole-dump search was the flaw a refuter demonstrated: `MARK.contact`
   *  also appears in `deals` (as `contact_name`) and in `datastore` (the CRM is a
   *  view over two DataStore collections, which `listCollections` returns). Seeding
   *  only the deal and never calling `upsertContact` therefore satisfied the
   *  control while the `contacts` surface was never reached — so its absence from
   *  export #2 proved nothing about it. A control that cannot say WHICH key
   *  produced the hit is not a per-surface control. */
  const MARKER_HOME: Record<keyof typeof MARK, string> = {
    thread_title: 'threads',
    thread_message: 'threads',
    archived_thread: 'threads',
    empty_titled_thread: 'threads',
    memory: 'memory',
    knowledge_graph: 'knowledge_graph',
    durable_knowledge: 'durable_knowledge',
    durable_pending: 'durable_knowledge',
    durable_rejected: 'durable_knowledge',
    subject: 'subjects',
    memory_block: 'durable_knowledge',
    contact: 'contacts',
    deal: 'deals',
    datastore: 'datastore',
    secret_name: 'secrets',
    config: 'config',
    workspace_file: 'workspace',
  };

  function engineOf(): {
    getThreadStore: () => ThreadStore | null;
    getMemory: () => FlatFileMemory | null;
    getKnowledgeLayer: () => KnowledgeLayer | null;
    getKnowledgeStore: () => KnowledgeStore | null;
    getCRM: () => CRM | null;
    getDataStore: () => DataStore | null;
    getSecretStore: () => SecretStore | null;
    getRunHistory: () => RunHistory | null;
    getPromptStore: () => PromptStore | null;
    getTaskManager: () => TaskManager | null;
    getEngineDb: () => EngineDb | null;
  } {
    return (api as unknown as { engine: ReturnType<typeof engineOf> }).engine;
  }

  function portOf(): number {
    const srv = (api as unknown as { server: Server | null }).server;
    const addr = srv?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('no port');
    return addr.port;
  }

  async function get(path: string): Promise<Response> {
    return fetch(`${baseUrl}${path}`, { headers: { Authorization: `Bearer ${SECRET}` } });
  }

  async function erase(): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(`${baseUrl}/api/data`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: 'DELETE_ALL_DATA' }),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-erasure-'));
    for (const k of [
      'LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY',
      'LYNOX_DURABLE_MEMORY_ENABLED', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE',
      'LYNOX_SUBJECT_GRAPH_ENABLED',
    ]) {
      saved[k] = process.env[k];
    }
    process.env['LYNOX_DATA_DIR'] = dir;
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    // The substrate the whole DK half of this test is about. Off by default, so
    // without this `getKnowledgeStore()` is null and `durable_knowledge` would be
    // empty for a reason that has nothing to do with erasure.
    process.env['LYNOX_DURABLE_MEMORY_ENABLED'] = 'true';
    // `denyOnManagedInstance` 403s the erasure on any instance with a billing tier
    // set, so a stray env var makes this file fail for a reason that has nothing to
    // do with the property — and `readEnvAlias` falls back to `LYNOX_MANAGED_MODE`,
    // so deleting only the canonical name left half a guard.
    delete process.env['LYNOX_BILLING_TIER'];
    delete process.env['LYNOX_MANAGED_MODE'];
    // This one selects which DATABASE the export's entity list comes from:
    // flag-on, `KnowledgeLayer.listEntities` reads engine.db via the subject store,
    // while the erasure always deletes from agent-memory.db. The fixture's legacy
    // entity would then be missing from export #1 and the positive control would
    // fail on a correct erasure. `process.env` is per-fork and shared across test
    // files, and at least one other file leaves this set, so the configuration
    // under test has to be pinned rather than inherited.
    delete process.env['LYNOX_SUBJECT_GRAPH_ENABLED'];
    reloadConfig();
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    baseUrl = `http://127.0.0.1:${portOf()}`;
  }, 120_000);

  afterAll(async () => {
    // `finally`, and the shutdown is optional-chained: if `beforeAll` throws before
    // the server exists — a full disk on `mkdtempSync` is the realistic one — then
    // `api` is undefined, `await api.shutdown()` throws out of the hook, and
    // `LYNOX_DATA_DIR` plus `LYNOX_DURABLE_MEMORY_ENABLED=true` leak into every
    // later file in this fork. A cleanup hook that can fail before it cleans up is
    // the one place where the recovery depends on the thing that broke.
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

  /** Writes one marker into every surface the export reads, through the real
   *  stores. Returns the markers it actually managed to write. */
  async function seedEverySurface(): Promise<void> {
    const e = engineOf();

    const ts = e.getThreadStore();
    if (ts === null) throw new Error('fixture: no thread store');
    ts.createThread('t-marked', { title: MARK.thread_title });
    ts.appendMessages('t-marked', [{ role: 'user', content: MARK.thread_message }], 0, { message_count: 1 });
    ts.createThread('t-archived', { title: MARK.archived_thread });
    ts.appendMessages('t-archived', [{ role: 'user', content: 'archived body' }], 0, { message_count: 1 });
    ts.updateThread('t-archived', { is_archived: true });
    // No `appendMessages` — the rollup counter stays 0, which is the state
    // `escalation.ts` leaves behind between its two transactions, and the state a
    // user leaves by opening a thread and typing nothing.
    ts.createThread('t-empty-titled', { title: MARK.empty_titled_thread });

    const mem = e.getMemory();
    if (mem === null) throw new Error('fixture: no memory');
    await mem.save('knowledge', MARK.memory);

    const kg = e.getKnowledgeLayer();
    if (kg === null) throw new Error('fixture: no knowledge layer');
    kg.getDb().createEntity({ canonicalName: MARK.knowledge_graph, entityType: 'person', scopeType: 'global', scopeId: '' });

    const ks = e.getKnowledgeStore();
    if (ks === null) throw new Error('fixture: no knowledge store — is LYNOX_DURABLE_MEMORY_ENABLED set?');
    ks.write({ text: MARK.durable_knowledge, sourceChannel: 'user', sourceUntrusted: false });
    // `sourceUntrusted` routes the write to `pending_review` — the queue half of
    // the substrate, which the export reads and nothing here used to seed. A queued
    // fact is stored personal data whether or not it was ever approved.
    ks.write({ text: MARK.durable_pending, sourceChannel: 'agent', sourceUntrusted: true });
    const rejected = ks.write({ text: MARK.durable_rejected, sourceChannel: 'agent', sourceUntrusted: false });
    e.getEngineDb()!.getDb().prepare("UPDATE knowledge_entries SET status = 'rejected' WHERE id = ?").run(rejected.id);
    ks.setBlockContent('profile', MARK.memory_block);
    new SubjectStore(e.getEngineDb()!).createSubject({ kind: 'service', name: MARK.subject });

    const crm = e.getCRM();
    if (crm === null) throw new Error('fixture: no CRM');
    crm.upsertContact({ name: MARK.contact, email: 'marked@example.invalid' }, TEST_STAMP);
    crm.upsertDeal({ title: MARK.deal, contact_name: MARK.contact, stage: 'lead' }, TEST_STAMP);

    const ds = e.getDataStore();
    if (ds === null) throw new Error('fixture: no data store');
    ds.createCollection({
      name: 'marked_rows',
      scope: { type: 'global', id: '' },
      columns: [{ name: 'note', type: 'string' }],
    }, { kind: 'owner' });
    ds.insertRecords({ collection: 'marked_rows', records: [{ note: MARK.datastore }], stamp: TEST_STAMP }, { kind: 'owner' });

    const ss = e.getSecretStore();
    if (ss === null) throw new Error('fixture: no secret store');
    ss.set(MARK.secret_name, 'the-value-which-is-never-exported');

    // The config file, through the same writer the erasure's reset uses. `language`
    // is a plain, non-secret field, so `redactConfigForResponse` leaves it in the
    // dump — a redacted field would have made this marker unobservable and the
    // surface uncheckable, which is what `config` already was.
    const { saveUserConfig } = await import('../core/config.js');
    saveUserConfig({ language: MARK.config } as unknown as Parameters<typeof saveUserConfig>[0]);

    // The workspace, at its default root inside the data directory.
    mkdirSync(join(dir, 'workspace'), { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'workspace', `${MARK.workspace_file}.txt`), 'agent output');
  }

  it('leaves not one seeded datum behind, and only then says so', async () => {
    await seedEverySurface();
    const e0 = engineOf();

    const beforeRes = await get('/api/export');
    expect(beforeRes.status).toBe(200);
    const before = await beforeRes.text();
    const beforeJson = JSON.parse(before) as Record<string, unknown>;

    // POSITIVE CONTROL, and the assertion this test would be worthless without:
    // a marker missing HERE means the fixture never reached that surface, in which
    // case its absence from the second export proves nothing at all.
    //
    // Checked inside its OWN key (`MARKER_HOME`) rather than anywhere in the dump.
    // The whole-dump version passed while a surface went unseeded: `MARK.contact`
    // also occurs in `deals` as `contact_name` and in `datastore`, because the CRM
    // is a view over two DataStore collections — so seeding only the deal satisfied
    // the control with `contacts` never written.
    const unseeded = Object.entries(MARK)
      .filter(([k, v]) => !JSON.stringify(beforeJson[MARKER_HOME[k as keyof typeof MARK]]).includes(v))
      .map(([k]) => `${k}→${MARKER_HOME[k as keyof typeof MARK]}`);
    expect(unseeded, 'the export must show every seeded surface, in its own key, before anything is erased').toEqual([]);

    const { status, body } = await erase();
    expect(status).toBe(200);
    expect(body['message']).toBe('All user data has been permanently deleted');

    // ⚠ BEFORE anything else reads the CRM, and the position is the assertion.
    // `roles.ts` admits `contacts_search` to the READ-ONLY tool surface with the
    // justification that `ensureSchema` is "a latch already closed during boot; the
    // CRM's DDL is therefore unreachable here". The erasure drops the collections
    // that memo describes, so a repair that only re-opened the latch would leave
    // the next `contacts_search` from a read-only spawned agent running
    // `CREATE TABLE`. `rebuildSchema` re-ensures in the same synchronous call, so
    // no other caller can observe it open.
    //
    // Asserted here rather than at the end of this test because the export below
    // performs a CRM read, which closes the latch by itself — further down, the
    // line is satisfied by a repair that did nothing.
    expect(e0.getCRM()!.initialized, 'the CRM schema latch must be closed again, before any reader').toBe(true);

    // ⚠ The STATUS first, and this file's own near-miss is the reason the line is
    // here. The second export used to 500 — the erasure drops the CRM's two
    // collections and `CRM.ensureSchema` had memoised that they exist, so every
    // later CRM read threw `Collection "contacts" not found`. A 500 body contains
    // no markers, so the survivor check below PASSED on an error page: a route
    // that had stopped answering at all read as a clean erasure. A "no marker
    // found" result points in the reassuring direction whatever the reason, so it
    // is only worth having once the response is known to be the dump.
    const afterRes = await get('/api/export');
    expect(afterRes.status, 'the export must still ANSWER after an erasure').toBe(200);
    const after = await afterRes.text();
    // And it must still be the dump, not any 200 — every surface present, so a key
    // that quietly stopped being exported cannot pass as an emptied one.
    const afterJson = JSON.parse(after) as Record<string, unknown>;
    expect(Object.keys(afterJson).sort()).toEqual([
      'config', 'contacts', 'contacts_may_be_incomplete', 'contained_threads', 'contained_unknown_threads', 'datastore', 'datastore_may_be_incomplete',
      'deals', 'deals_may_be_incomplete', 'durable_knowledge', 'exported_at',
      'knowledge_graph', 'knowledge_graph_may_be_incomplete', 'memory', 'memory_scopes', 'memory_scopes_may_be_incomplete',
      'secrets', 'secrets_may_be_incomplete', 'secrets_note', 'subjects', 'subjects_may_be_incomplete', 'subjects_note', 'threads', 'threads_may_be_incomplete', 'version', 'workspace', 'workspace_archive',
    ]);

    const survivors = Object.entries(MARK).filter(([, v]) => after.includes(v)).map(([k]) => k);
    expect(survivors, 'these surfaces still hold data the export returns').toEqual([]);

    // And at the SOURCE as well as in the answer.
    //
    // ⚠ What this half does and does not do, corrected twice after refuters
    // demonstrated the overclaim twice. It catches a dropped export key and an
    // accessor gone null. For the stores read through their own API below
    // (`listActive`, `getBlock`, `listNames`, `load`) it is NOT an independent
    // witness: those are the same methods the export route calls, so a listing that
    // stopped returning rows which are still on disk satisfies both halves at once.
    // The DataStore is the exception and deliberately so — it is read from the FILE
    // further down, because that is exactly the case a refuter demonstrated. For the
    // rest, the independent check is the re-seed at the end of this test.
    const e = engineOf();
    // Through the EXHAUSTIVE reader, not the overview listing: the listing caps at
    // 200 and filters `message_count > 0`, so it reports "no threads" for a table
    // that still holds the archived and the empty-titled one. A source check read
    // through a capped listing is the same instrument the defect came from.
    expect(e.getThreadStore()!.listThreadsForExport({ limit: 500 })).toEqual([]);
    // `save(ns, '')` leaves the namespace EMPTY, which `load` reports as either ''
    // or null depending on whether the file survives — the property is that the
    // text is gone, not which of the two empties it became.
    expect(await e.getMemory()!.load('knowledge') ?? '').toBe('');
    expect(e.getKnowledgeStore()!.listActive(500)).toEqual([]);
    // The review queue, which the export emits as `durable_knowledge.pending_entries`
    // and which nothing checked: a wipe that spared `status='pending_review'` left a
    // personal-data row in export #2's own payload with every other line green.
    expect(e.getKnowledgeStore()!.listPendingMasked(500)).toEqual([]);
    expect(e.getKnowledgeStore()!.listRejectedOrSupersededMasked(500)).toEqual([]);
    expect(e.getKnowledgeStore()!.getBlock('profile')?.content ?? '').not.toContain(MARK.memory_block);
    expect(e.getCRM()!.listContacts(undefined, 500)).toEqual([]);
    expect(e.getCRM()!.getAllDeals(undefined, 500)).toEqual([]);
    // ⚠ Read from the FILE, with our own connection, and this is not belt-and-
    // braces — it is the one assertion here that does not go through the same store
    // method the export route goes through.
    //
    // What the `listCollections()` version missed, measured end to end by a
    // refuter: an erasure that removes a collection's `ds_collections` META row and
    // leaves its `ds_<name>` data table on disk. Every check pointed the reassuring
    // way — `survivors` was empty (the dump no longer lists the collection),
    // "no collection holds rows" was empty (it iterates the same listing), and
    // `not.toContain('marked_rows')` was *satisfied by the defect*. The marker row
    // was still there after a 200 "All user data has been permanently deleted".
    //
    // `datastore.db` is also its own file, so `engineDb.deleteAllData()`'s
    // `sqlite_master` sweep — the thing that makes the DK coverage transitive — does
    // not reach it at all.
    const dsDb = new BetterSqlite3(join(dir, 'datastore.db'), { readonly: true });
    try {
      const tables = (dsDb.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'ds_%' AND name != 'ds_collections'",
      ).all() as Array<{ name: string }>).map(t => t.name);
      const populated = tables.filter(t =>
        (dsDb.prepare(`SELECT COUNT(*) c FROM "${t}"`).get() as { c: number }).c > 0).map(t => t.name);
      expect(populated, 'a DataStore table still holds rows on disk').toEqual([]);
      // And the fixture's own table is gone as a TABLE, not merely absent from the
      // catalogue — the distinction the old assertion could not make.
      expect(tables, 'the seeded data table survived as a table').not.toContain('ds_marked_rows');
      // The INVERSE defect, which the assertion this replaced did cover: the table
      // dropped and the catalogue row left behind. That row carries the collection
      // name the user chose and its `schema_json` column names, and the export
      // substitutes `[]` for a collection whose table is missing — so without this
      // line the state is invisible to the whole file.
      const metaNames = (dsDb.prepare('SELECT name FROM ds_collections').all() as Array<{ name: string }>).map(r => r.name);
      expect(metaNames, 'a catalogue row outlived its table').not.toContain('marked_rows');
    } finally {
      dsDb.close();
    }
    expect(e.getSecretStore()!.listNames()).not.toContain(MARK.secret_name);

    // ⚠ The discriminator, and without it this test's central assertion has a
    // second explanation. "No marker survived" is satisfied just as well by a
    // surface that STOPPED BEING READ as by one that was emptied — and three of the
    // export's sections substitute an empty block on a caught error
    // (`knowledge_graph`, `durable_knowledge`, and `datastore` per collection), so
    // a store left unusable by the erasure yields 200, all keys present, no
    // markers: every check above points the reassuring way. Re-seeding and
    // re-exporting is what tells the two apart — a section that is still wired
    // shows the new datum, a silently-quiet one does not.
    const RESEED = 'ZZMARKER-after-erasure-7f3a';
    // `datastore` is in the re-seed list below, and its absence was the gap: the
    // comment above names it as one of the three sections that substitute an empty
    // block on a caught error, and then the loop did not check it.
    const ts2 = e.getThreadStore()!;
    ts2.createThread('t-reseed', { title: RESEED });
    ts2.appendMessages('t-reseed', [{ role: 'user', content: 'reseeded' }], 0, { message_count: 1 });
    await e.getMemory()!.save('knowledge', RESEED);
    e.getKnowledgeStore()!.write({ text: `${RESEED} is a durable fact`, sourceChannel: 'user', sourceUntrusted: false });
    e.getCRM()!.upsertContact({ name: RESEED, email: 'reseed@example.invalid' }, TEST_STAMP);
    e.getSecretStore()!.set('ZZMARKER_RESEED_7F3A', 'v');
    e.getKnowledgeLayer()!.getDb().createEntity({ canonicalName: RESEED, entityType: 'person', scopeType: 'global', scopeId: '' });
    const dsAfter = e.getDataStore()!;
    dsAfter.createCollection({ name: 'reseeded_rows', scope: { type: 'global', id: '' }, columns: [{ name: 'note', type: 'string' }] }, { kind: 'owner' });
    dsAfter.insertRecords({ collection: 'reseeded_rows', records: [{ note: RESEED }], stamp: TEST_STAMP }, { kind: 'owner' });

    const reRes = await get('/api/export');
    expect(reRes.status).toBe(200);
    const reText = await reRes.text();
    for (const section of ['threads', 'memory', 'durable_knowledge', 'contacts', 'knowledge_graph', 'datastore'] as const) {
      expect(
        (JSON.stringify((JSON.parse(reText) as Record<string, unknown>)[section])).includes(RESEED),
        `${section} stopped being read — an empty section is not an emptied store`,
      ).toBe(true);
    }
    expect(reText).toContain('ZZMARKER_RESEED_7F3A');
  }, 120_000);

  it('reads and erases ALL threads past the 200-row page, in both routes', async () => {
    const e = engineOf();
    const ts = e.getThreadStore()!;
    // Start from empty rather than from whatever the previous case left: the two
    // tests share one booted engine, so a count asserted against "250 seeded" is
    // only true if nothing else is in the table. Without this the case passes or
    // fails depending on test ORDER, which is the worst kind of green.
    const firstErase = await erase();
    expect(firstErase.status, 'the fixture reset must itself have succeeded').toBe(200);
    expect(ts.listThreadsForExport({ limit: 500 }), 'fixture guard').toEqual([]);
    // 600, and the number is load-bearing twice over. It is past the old
    // `listThreads` cap of 200, which is the defect: the export returned 200 of
    // these and the erasure deleted 200, both answering success. And it is past the
    // export route's own page size, which is what makes the route's WALK run at
    // all — at 250 the first page returned everything, the loop broke immediately,
    // and a reader that ignored its `after` cursor entirely passed this test. A
    // refuter's mutant proved it: the file was green with the keyset discarded.
    const SEEDED = 600;
    for (let i = 0; i < SEEDED; i++) {
      const id = `bulk-${String(i).padStart(4, '0')}`;
      ts.createThread(id, { title: `Bulk ${i}` });
      ts.appendMessages(id, [{ role: 'user', content: `m${i}` }], 0, { message_count: 1 });
    }

    const dumpRes = await get('/api/export');
    expect(dumpRes.status).toBe(200);
    const dump = await dumpRes.json() as { threads: Array<{ id: string }> };
    expect(dump.threads).toHaveLength(SEEDED);
    // Not just the count: a second page that repeated page one would also be 250.
    expect(new Set(dump.threads.map(t => t.id)).size, 'a second page that repeated the first would also be long enough').toBe(SEEDED);

    const { status, body } = await erase();
    expect(status).toBe(200);
    expect(body['deleted']).toBe(true);
    expect(ts.listThreadsForExport({ limit: 500 }), 'an erasure must leave zero threads').toEqual([]);
  }, 120_000);
  /**
   * The run SPINE in `history.db`: the user's prompt and the model's answer per turn
   * (`runs`), every tool argument (`run_tool_calls`), the last user message per turn
   * (`wire_snapshots`), the assembled system prompt (`prompt_snapshots`) and the
   * TYPED answer to an `ask_user` (`pending_prompts`). None of it is in the export,
   * which is why the property above could not see it: the erasure used to clear
   * exactly two tables of this file, `threads` and `thread_messages`.
   *
   * The assertion is over the FILE, not over a list. Every table `sqlite_master`
   * names must be empty afterwards except the ones this test names as kept — a list
   * written here, independently of the one the code keeps, so a table the code
   * quietly adds to its own exceptions fails this test instead of agreeing with it.
   */
  const HISTORY_KEPT = new Set(['schema_version', 'model_provenance_backfill_marker']);

  // The independence above only holds if the code's set cannot grow on its own: a
  // table the seed below never writes (e.g. `security_events`) would otherwise pass
  // the emptiness check as "kept" and agree with the code by accident.
  it('keeps exactly the tables this test names as kept', () => {
    expect([...HISTORY_KEPT_ON_ERASURE].sort()).toEqual([...HISTORY_KEPT].sort());
  });

  function historyTables(): Array<{ name: string; rows: number }> {
    const db = new BetterSqlite3(join(dir, 'history.db'), { readonly: true });
    try {
      const names = (db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      ).all() as Array<{ name: string }>).map(r => r.name);
      return names.map(name => ({
        name,
        rows: (db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n: number }).n,
      }));
    } finally {
      db.close();
    }
  }

  let spineSeq = 0;
  function seedRunSpine(): void {
    // A fresh session per seed: the prompt store allows one pending prompt per
    // session, so a second seed into the same one fails on the FIXTURE.
    const session = `spine-session-${String(++spineSeq)}`;
    const rh = engineOf().getRunHistory();
    if (rh === null) throw new Error('fixture: no run history');
    const runId = rh.insertRun({
      sessionId: session, taskText: 'ZZMARKER-run-task-7f3a', modelTier: 'balanced', modelId: 'fixture-model',
    });
    rh.updateRun(runId, { responseText: 'ZZMARKER-run-response-7f3a', status: 'completed' });
    rh.insertToolCall({
      runId, toolName: 'http_request', inputJson: '{"note":"ZZMARKER-tool-input-7f3a"}', outputJson: '{}',
      durationMs: 1, sequenceOrder: 0,
    });
    rh.insertWireSnapshot({
      runId, turnIndex: 0, model: 'fixture-model', provider: 'fixture', systemPromptHash: 'h',
      userMessage: 'ZZMARKER-wire-user-message-7f3a', userMessageChars: 30, toolNames: [], toolCount: 0,
      toolChoice: undefined, temperature: undefined, maxTokens: 1, ephemeralTailPresent: false,
      ephemeralTailChars: 0, capturedAt: Date.now(),
    });
    rh.insertPromptSnapshot('spine-hash', 'fixture', 'ZZMARKER-system-prompt-7f3a');
    const ps = engineOf().getPromptStore();
    if (ps === null) throw new Error('fixture: no prompt store');
    ps.insertAskUser(session, 'ZZMARKER-ask-user-question-7f3a');
  }

  it('empties every table of history.db, the run spine included, except what it names as kept', async () => {
    seedRunSpine();
    const before = new Map(historyTables().map(t => [t.name, t.rows]));
    // POSITIVE CONTROL: the seed reached the tables this test is about. Without it
    // an empty `runs` after the erasure would prove nothing.
    for (const t of ['runs', 'run_tool_calls', 'wire_snapshots', 'prompt_snapshots', 'pending_prompts']) {
      expect(before.get(t), `fixture: ${t} must hold the seeded row before the erasure`).toBeGreaterThan(0);
    }

    const stderr = vi.spyOn(process.stderr, 'write');
    let erased: Awaited<ReturnType<typeof erase>>;
    let logged: string[];
    try {
      erased = await erase();
      logged = stderr.mock.calls.map(c => String(c[0]));
    } finally {
      stderr.mockRestore();
    }
    const { status, body } = erased;
    expect(status).toBe(200);
    expect(body['message']).toBe('All user data has been permanently deleted');
    // `security_events` is gone with the rest, so the process log is the one place
    // the outcome is recorded — with counts, and with none of the erased content.
    const outcome = logged.filter(l => l.includes('data erasure ran at'));
    expect(outcome).toHaveLength(1);
    expect(outcome[0]).toMatch(/failed=0 degraded=0 skipped=0\n$/);
    expect(outcome[0]).not.toContain('ZZMARKER');

    const left = historyTables()
      .filter(t => !HISTORY_KEPT.has(t.name) && t.rows > 0)
      // The migration seeds ONE scope, `global`, which `scopes.parent_id` points at.
      // Its re-seeding is asserted below; any OTHER scope row is a leftover.
      .filter(t => !(t.name === 'scopes' && t.rows === 1))
      .map(t => `${t.name}=${String(t.rows)}`);
    expect(left, 'every table of history.db must be empty after an Art. 17 erasure').toEqual([]);

    const db = new BetterSqlite3(join(dir, 'history.db'), { readonly: true });
    try {
      // The erasure's acceptance sentence, verbatim.
      expect(db.prepare('SELECT task_text, response_text FROM runs').all()).toEqual([]);
      expect(db.prepare('SELECT id FROM scopes').all(), 'the seeded global scope must be back').toEqual([{ id: 'global' }]);
      expect(
        db.prepare('SELECT done FROM model_provenance_backfill_marker WHERE id = 1').all(),
        'the backfill marker must survive as DONE, or every boot re-runs the backfill',
      ).toEqual([{ done: 1 }]);
    } finally {
      db.close();
    }

    // And the engine still WORKS on the emptied file: a run can be written again.
    const rh = engineOf().getRunHistory()!;
    expect(() => rh.insertRun({ taskText: 'after', modelTier: 'balanced', modelId: 'fixture-model' })).not.toThrow();
  }, 120_000);

  /**
   * The grant record of a reviewed workflow grant: what accepting it writes, through the same
   * function the scheduling route calls (`acceptWorkflowGrant`), and what a run under it adds.
   * - engine.db `workflow_grants`: the contract as shown, the auth-origin label, the typed name.
   * - engine.db `workflows`: the stamp and contract the acceptance writes into the workflow.
   * - the schedule the acceptance creates, which carries the bound values.
   * - history.db `pipeline_runs.workflow_grant_id` and `started_via` of a run under the grant.
   * The owner decided that nothing of it outlives an erasure. The table-wide checks above do not
   * show that here: no other erasure test seeds these tables, so an empty table afterwards
   * proves nothing.
   */
  it('leaves nothing of a grant record: neither the acceptance, its schedule, nor the run that names it', async () => {
    const e = engineOf();
    const rh = e.getRunHistory();
    const tm = e.getTaskManager();
    const engineDb = e.getEngineDb();
    if (rh === null || tm === null || engineDb === null) throw new Error('fixture: run history, task manager and engine.db must be open');
    rh.insertPlannedPipeline({
      id: 'wf-granted', name: 'wf-granted', goal: 'post the weekly report', reasoning: 'r', estimatedCost: 0,
      createdAt: '2026-10-01T00:00:00.000Z', template: true,
      steps: [{ id: 's1', task: 'post the weekly report', tools: ['http_request'] }],
      // `insertPlannedPipeline` does not declare `parameters` in its type but stores the whole object; the
      // acceptance below only binds `recipient` because the stored workflow declares it.
      ...{ parameters: [{ name: 'recipient', description: '', type: 'string', source: 'user_input' }] },
    } as Parameters<RunHistory['insertPlannedPipeline']>[0], null);
    forgetPipeline('wf-granted');
    const planned = getPipeline('wf-granted', rh);
    if (planned === undefined) throw new Error('fixture: the saved workflow did not load');
    const entry = { method: 'POST', host: GRANT_HOST, paths: ['/v1/reports'], params: { recipient: GRANT_VALUE }, cron: '0 9 * * 1', afterUntrusted: false };
    const shown = prepareWorkflowGrant(planned, entry, engineDb);
    if (!shown.ok) throw new Error(`fixture: ${shown.error}`);
    const accepted = acceptWorkflowGrant(planned, { ...entry, checksum: shown.checksum, name: GRANT_NAME, title: GRANT_TITLE }, 'cookie:zzmarker', { history: rh, taskManager: tm, hasher: engineDb });
    if (!accepted.ok) throw new Error(`fixture: ${accepted.error}`);
    forgetPipeline('wf-granted');
    const grantId = (rows => rows[0]?.id)(grants());
    if (grantId === undefined) throw new Error('fixture: the acceptance wrote no grant row');
    rh.insertPipelineRun({
      id: 'run-granted', manifestName: 'wf-granted', status: 'completed', manifestJson: '{}',
      workflowId: 'wf-granted', grantId, startedVia: 'library:cookie:zzmarker',
    });

    // POSITIVE CONTROL: every part of the record is on disk before the erasure.
    expect(grants()).toEqual([expect.objectContaining({ name: GRANT_NAME })]);
    expect(grants()[0]!.contract_json).toContain(GRANT_HOST);
    expect(stampedWorkflows()).toEqual(['wf-granted']);
    // Where the schedule lives today. A schedule written anywhere else as well shows up here first.
    expect(schedulesNamed(GRANT_TITLE), 'fixture: the acceptance must have created its schedule').toEqual(['engine.db:triggers=1']);
    expect(attributedRuns()).toEqual([{ id: 'run-granted', workflow_grant_id: grantId, started_via: 'library:cookie:zzmarker' }]);
    expect(boundValuesHeld(), 'fixture: the bound value must be in the grant row and in its schedule').toEqual(['engine.db:triggers.params_json', 'engine.db:workflow_grants.bound_params_json']);

    const { status } = await erase();
    expect(status).toBe(200);
    expect(boundValuesHeld(), 'no bound value of a grant may outlive an Art. 17 erasure').toEqual([]);
    expect(grants(), 'the acceptance must not outlive an Art. 17 erasure').toEqual([]);
    expect(stampedWorkflows(), 'no workflow may still carry a grant stamp after an Art. 17 erasure').toEqual([]);
    expect(schedulesNamed(GRANT_TITLE), 'the schedule a grant created must not outlive an Art. 17 erasure').toEqual([]);
    expect(attributedRuns(), 'no run may still name a grant or how it was started after an Art. 17 erasure').toEqual([]);
  }, 120_000);

  const GRANT_HOST = 'zzmarker-grant-7f3a.example.com';
  const GRANT_NAME = 'ZZMARKER-grant-name-7f3a';
  const GRANT_TITLE = 'ZZMARKER-grant-schedule-7f3a';
  const GRANT_VALUE = 'ZZMARKER-grant-bound-value-7f3a';

  function readDb<T>(file: 'engine.db' | 'history.db', read: (db: BetterSqlite3.Database) => T): T {
    const db = new BetterSqlite3(join(dir, file), { readonly: true });
    try { return read(db); } finally { db.close(); }
  }
  function grants(): Array<{ id: string; name: string | null; contract_json: string }> {
    return readDb('engine.db', db => db.prepare('SELECT id, name, contract_json FROM workflow_grants').all() as Array<{ id: string; name: string | null; contract_json: string }>);
  }
  function stampedWorkflows(): string[] {
    return readDb('engine.db', db => (db.prepare("SELECT id FROM workflows WHERE json_extract(definition_json, '$.reviewedGrant') IS NOT NULL").all() as Array<{ id: string }>).map(r => r.id));
  }
  /** Every row, in either file, of a table with a `title` column that holds `title`. */
  function schedulesNamed(title: string): string[] {
    const found: string[] = [];
    for (const file of ['engine.db', 'history.db'] as const) {
      readDb(file, db => {
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
        for (const { name } of tables) {
          const cols = db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string }>;
          if (!cols.some(c => c.name === 'title')) continue;
          const n = (db.prepare(`SELECT COUNT(*) AS n FROM "${name}" WHERE title = ?`).get(title) as { n: number }).n;
          if (n > 0) found.push(`${file}:${name}=${String(n)}`);
        }
      });
    }
    return found;
  }
  /** The two places a grant's bound values are kept, each listed when it still holds `GRANT_VALUE`. */
  function boundValuesHeld(): string[] {
    return readDb('engine.db', db => [
      ...(db.prepare('SELECT 1 FROM triggers WHERE instr(params_json, ?) > 0').all(GRANT_VALUE).length > 0 ? ['engine.db:triggers.params_json'] : []),
      ...(db.prepare('SELECT 1 FROM workflow_grants WHERE instr(bound_params_json, ?) > 0').all(GRANT_VALUE).length > 0 ? ['engine.db:workflow_grants.bound_params_json'] : []),
    ]);
  }
  function attributedRuns(): unknown[] {
    return readDb('history.db', db => db.prepare('SELECT id, workflow_grant_id, started_via FROM pipeline_runs WHERE workflow_grant_id IS NOT NULL OR started_via IS NOT NULL').all());
  }

  /**
   * The legacy memory store, `agent-memory.db`. The erasure used to SOFT-delete its
   * memories (`UPDATE memories SET is_active = 0`): every row, its text plaintext
   * by design on this store, stayed readable until a later `gc()`, and a row that
   * was already inactive stayed exactly as it was. And it reached the other tables only through
   * the entity listing, so `metrics` and anything not hanging off an entity stayed.
   *
   * Same shape as the history.db test above: over the FILE, against a list written
   * here. The seed includes a memory that is ALREADY inactive, because that is the
   * row a soft delete never touches.
   */
  const MEMORY_KEPT = new Set(['schema_version']);

  function memoryTables(): Array<{ name: string; rows: number }> {
    const path = join(dir, 'agent-memory.db');
    expect(existsSync(path), 'fixture: agent-memory.db must exist where the engine keeps it').toBe(true);
    const db = new BetterSqlite3(path, { readonly: true });
    try {
      const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
      return names.map(({ name }) => ({
        name,
        rows: (db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n: number }).n,
      }));
    } finally {
      db.close();
    }
  }

  function seedLegacyMemory(): void {
    const kg = engineOf().getKnowledgeLayer();
    if (kg === null) throw new Error('fixture: no knowledge layer');
    const am = kg.getDb();
    const scope = { namespace: 'knowledge', scopeType: 'global', scopeId: '', embedding: [0.1, 0.2, 0.3] };
    const live = am.createMemory({ text: 'ZZMARKER-memory-live-7f3a', ...scope });
    const old = am.createMemory({ text: 'ZZMARKER-memory-retired-7f3a', ...scope });
    // ALREADY inactive before the erasure: the row a soft delete never touches.
    am.supersedMemory(old, live);
    am.createSupersedes(live, old, 'ZZMARKER-supersede-reason-7f3a');
    const person = am.createEntity({ canonicalName: 'ZZMARKER-memory-entity-7f3a', entityType: 'person', scopeType: 'global', scopeId: '' });
    const org = am.createEntity({ canonicalName: 'ZZMARKER-memory-org-7f3a', entityType: 'organization', scopeType: 'global', scopeId: '' });
    am.createMention(live, person);
    am.createRelation(person, org, 'works_at', 'ZZMARKER-relation-7f3a', live);
    am.upsertMetric({ metricName: 'zzmarker_metric', value: 1 });
  }

  it('empties every table of agent-memory.db, retired memories included, except what it names as kept', async () => {
    seedLegacyMemory();
    const before = new Map(memoryTables().map(t => [t.name, t.rows]));
    // POSITIVE CONTROL: the seed reached every table this test is about.
    for (const t of ['memories', 'entities', 'mentions', 'relations', 'supersedes', 'metrics']) {
      expect(before.get(t), `fixture: ${t} must hold the seeded row before the erasure`).toBeGreaterThan(0);
    }

    const { status } = await erase();
    expect(status).toBe(200);

    const left = memoryTables()
      .filter(t => !MEMORY_KEPT.has(t.name) && t.rows > 0)
      .map(t => `${t.name}=${String(t.rows)}`);
    expect(left, 'every table of agent-memory.db must be empty after an Art. 17 erasure').toEqual([]);

    const db = new BetterSqlite3(join(dir, 'agent-memory.db'), { readonly: true });
    try {
      // Zero memories, the rows that were inactive before included.
      expect((db.prepare('SELECT COUNT(*) AS n FROM memories').get() as { n: number }).n).toBe(0);
    } finally {
      db.close();
    }

    // And the store still WORKS on the emptied file.
    const am = engineOf().getKnowledgeLayer()!.getDb();
    expect(() => am.createMemory({ text: 'after', namespace: 'knowledge', scopeType: 'global', scopeId: '', embedding: [0.1, 0.2, 0.3] })).not.toThrow();
  }, 120_000);

  it('keeps exactly the agent-memory.db tables this test names as kept', () => {
    expect([...MEMORY_KEPT_ON_ERASURE].sort()).toEqual([...MEMORY_KEPT].sort());
  });

  it('rolls agent-memory.db back and names the store when its wipe fails midway', async () => {
    // The old per-entity loop could stop half done; one transaction cannot. A
    // trigger refuses the delete of `metrics`, which comes after `memories` in the
    // file, so the memories are deleted first and must come back.
    seedLegacyMemory();
    const path = join(dir, 'agent-memory.db');
    const before = memoryTables().find(t => t.name === 'memories')!.rows;
    expect(before, 'fixture: memories seeded').toBeGreaterThan(0);
    const w = new BetterSqlite3(path);
    try {
      // Proves rollback only if `memories` is deleted BEFORE the refused table.
      const order = memoryTables().map(t => t.name);
      expect(order.indexOf('memories'), 'fixture: memories must come before metrics').toBeLessThan(order.indexOf('metrics'));
      w.exec("CREATE TRIGGER refuse_metrics BEFORE DELETE ON metrics BEGIN SELECT RAISE(ABORT, 'refused'); END");
      const { status, body } = await erase();
      expect(status).toBe(500);
      // The store once, plus its scrub as not run: a store that still holds its data
      // is not VACUUMed.
      expect((body['failed'] as string[]).filter(k => k.startsWith('knowledge_graph'))).toEqual(['knowledge_graph', 'knowledge_graph#scrub']);
      expect(memoryTables().find(t => t.name === 'memories')!.rows, 'a failed wipe must leave every memory in place').toBe(before);
    } finally {
      w.exec('DROP TRIGGER IF EXISTS refuse_metrics');
      w.close();
    }
  }, 120_000);

  /**
   * The BYTES, not the rows. A `DELETE` takes a row out of every query, but SQLite
   * puts the page on its freelist without clearing it, and the WAL keeps the page
   * images it was written with — so a value a query can no longer return can still
   * be read from the file with `strings`. Every file under the data directory is
   * scanned after the erasure, the `-wal` files included, for every seeded value.
   * Its scope is what this fixture creates there: the stores the route wipes. The
   * data directory is fresh, so it has no freelist from before secure_delete; that
   * case is pinned on a bare connection in `sqlite-constants.test.ts`.
   */
  function filesUnder(root: string): string[] {
    const out: string[] = [];
    for (const name of readdirSync(root)) {
      const p = join(root, name);
      if (statSync(p).isDirectory()) out.push(...filesUnder(p));
      else out.push(p);
    }
    return out;
  }

  it('leaves no erased value in the bytes of any store it wipes, the WAL included', async () => {
    await seedEverySurface();
    seedRunSpine();
    const needle = Buffer.from('ZZMARKER');
    const holding = (): string[] => filesUnder(dir).filter(f => readFileSync(f).includes(needle)).map(f => relative(dir, f));
    // POSITIVE CONTROL, per store: an empty scan below proves something only for a
    // file that held a seeded value in clear beforehand. engine.db is NOT in this
    // list: the values this fixture writes there are encrypted at rest, so the scan
    // cannot see them either way.
    const before = holding();
    for (const f of ['history.db-wal', 'agent-memory.db-wal', 'datastore.db-wal', 'vault.db-wal']) {
      expect(before, `fixture: ${f} must hold a seeded value in clear before the erasure`).toContain(f);
    }

    const { status } = await erase();
    expect(status).toBe(200);

    expect(holding(), 'an erased value is still readable from these files').toEqual([]);
  }, 120_000);

  /**
   * The condition that makes taking the cost history acceptable. `runs` carries the
   * spend that the daily and monthly limits are counted from, so erasing it resets
   * them. That is harmless only because this route answers 403 on every instance the
   * control plane runs — a tenant who could call it would erase the month's counter
   * and with it the budget. This pins the refusal, and the data surviving it, for
   * each value that sets a tier: `hosted` (the BYOK tier) and `managed`, and the
   * legacy alias the guard falls back to.
   */
  it.each([
    ['LYNOX_BILLING_TIER', 'hosted'],
    ['LYNOX_BILLING_TIER', 'managed'],
    ['LYNOX_MANAGED_MODE', 'managed'],
  ])('refuses with 403 and erases nothing when %s=%s', async (name, value) => {
    seedRunSpine();
    const runsBefore = historyTables().find(t => t.name === 'runs')!.rows;
    expect(runsBefore, 'fixture guard').toBeGreaterThan(0);
    process.env[name] = value;
    try {
      const { status } = await erase();
      expect(status).toBe(403);
    } finally {
      delete process.env[name];
    }
    expect(historyTables().find(t => t.name === 'runs')!.rows, 'a refused erasure must leave the runs in place').toBe(runsBefore);
  }, 120_000);
});

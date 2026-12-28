/**
 * The rule on stamped reports in the artifact store: a report a chat contained for a store
 * connection saves lies in its own directory with its own index, carrying the connections it was
 * saved under; one id space spans both directories; a contained chat saves only reports it creates
 * or stamped ones, as markdown or mermaid; any other chat is contained for a report's stamp before
 * it writes it; a writer without a chat writes clean reports only; and the erasure of a connection
 * removes every report stamped with it, with its versions and the notes of which run saved it.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { EngineDb } from './engine-db.js';
import { Containment, normalizeStamp, type StampAccess } from './containment.js';
import { ContainmentMirror, HISTORY_MARKERS_DDL } from './history-markers.js';
import { ArtifactFileRefusedError, ArtifactStore } from './artifact-store.js';
import { StampedWriteRefused, type StampedWriteRefusal } from './stamp-write-rule.js';
import { artifactsStampedSink } from './stamped-sinks.js';
import { ContainedSinkRegistry, NO_CONTAINED_IDS } from './contained-sinks.js';
import { eraseThreads } from './thread-erasure.js';

/** Ids the next fresh-id draws return, in order; empty, a draw is random. */
const uuids: string[] = vi.hoisted(() => []);
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return { ...actual, randomUUID: () => (uuids.shift() as ReturnType<typeof actual.randomUUID> | undefined) ?? actual.randomUUID() };
});

const ACME = 'acme.myshopify.com';
const OTHER = 'other.myshopify.com';
const X = { kind: 'api', connectionId: 'shop-x' } as const;
const Y = { kind: 'api', connectionId: 'shop-y' } as const;
const chat = (threadId: string): StampAccess => ({ kind: 'chat', threadId });
const OWNER: StampAccess = { kind: 'owner' };
const HEADLESS: StampAccess = { kind: 'headless' };

let dir: string;
let engineDb: EngineDb;
let mirrorDb: Database.Database;
let containment: Containment;
let store: ArtifactStore;
let flags: Map<string, number>;
/** Whether the instance's shell runs apart from the engine; stamped data is kept only then. */
let isolated = true;

const open = (): ArtifactStore => {
  const s = new ArtifactStore(join(dir, 'artifacts'));
  s.setStampGate({
    containment: () => containment,
    threadStore: () => ({
      getThread: (id: string) => (flags.has(id) ? { skip_extraction: flags.get(id) ?? 0 } as never : undefined),
      updateThread: (id: string, u: { skip_extraction?: boolean }) => { if (flags.has(id)) flags.set(id, u.skip_extraction ? 1 : 0); return true as never; },
    }),
    isolated: () => isolated,
  });
  return s;
};

beforeEach(() => {
  isolated = true;
  dir = mkdtempSync(join(tmpdir(), 'lynox-art-stamps-'));
  engineDb = new EngineDb(join(dir, 'engine.db'), '');
  mirrorDb = new Database(':memory:');
  mirrorDb.exec(HISTORY_MARKERS_DDL);
  containment = new Containment(engineDb.getDb(), new ContainmentMirror(mirrorDb));
  flags = new Map([['shop-chat', 0], ['other-shop-chat', 0], ['clean-chat', 0], ['old-chat', 0]]);
  store = open();
  containment.contain({ kind: 'thread', id: 'shop-chat' }, X, ACME);
  containment.contain({ kind: 'thread', id: 'other-shop-chat' }, Y, OTHER);
});
afterEach(() => {
  vi.unstubAllEnvs();
  engineDb.close();
  mirrorDb.close();
  rmSync(dir, { recursive: true, force: true });
});

const CLEAN_DIR = (): string => join(dir, 'artifacts');
const STAMPED_DIR = (): string => join(dir, 'artifacts-contained');
const HISTORY_DB = (): string => join(dir, 'history.db');
const onDisk = () => ({ stampedDir: STAMPED_DIR, historyDb: HISTORY_DB });
const save = (writer: StampAccess, opts: { id?: string; type?: 'markdown' | 'mermaid' | 'html'; content?: string } = {}) =>
  store.save({ title: 'Report', content: opts.content ?? '# Sales by product', type: opts.type ?? 'markdown', ...(opts.id ? { id: opts.id } : {}) }, writer);
const refusal = (fn: () => unknown): StampedWriteRefusal | 'none' | 'other' => {
  try { fn(); return 'none'; } catch (err: unknown) { return err instanceof StampedWriteRefused ? err.refusal : 'other'; }
};
const markErasure = (c: { connectionId: string }): void => {
  engineDb.getDb().prepare("INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, deadline) VALUES (?, 'api', ?, 'owner_remove', 'marked', 0, 'running', 'now', 'later')")
    .run(`e-${c.connectionId}`, c.connectionId);
};

describe('a contained chat', () => {
  it('saves its report into the stamped directory, with its connections, and nothing into the first', () => {
    expect(existsSync(STAMPED_DIR())).toBe(false);
    const a = save(chat('shop-chat'));
    expect(a.stamped).toBe(true);
    expect(store.stampOf(a.id)).toEqual([{ ...X, host: ACME }]);
    expect(existsSync(join(STAMPED_DIR(), `${a.id}.html`))).toBe(true);
    expect(existsSync(join(CLEAN_DIR(), `${a.id}.html`))).toBe(false);
    // A reader without a chat does not see it; the owner and the stamped readers do.
    expect(store.list(HEADLESS)).toEqual([]);
    expect(store.get(a.id, HEADLESS)).toBeNull();
    expect(store.titleOf(a.id, HEADLESS)).toBeUndefined();
    expect(store.list(OWNER)).toEqual([expect.objectContaining({ id: a.id, stamped: true })]);
    expect(store.titleOf(a.id, OWNER)).toBe(a.title);
    expect(store.getStamped(a.id)).toMatchObject({ id: a.id, content: '# Sales by product', stamp: [{ ...X, host: ACME }] });
    expect(store.listStamped()).toEqual([expect.objectContaining({ id: a.id, stamp: [{ ...X, host: ACME }] })]);
  });

  it('saves markdown and mermaid only, and refuses any other type before anything is written', () => {
    expect(refusal(() => save(chat('shop-chat'), { type: 'html', content: '<p>x</p>' }))).toBe('type');
    expect(existsSync(STAMPED_DIR()) ? readdirSync(STAMPED_DIR()).filter((f) => f.endsWith('.html')) : []).toEqual([]);
    expect(save(chat('shop-chat'), { type: 'mermaid', content: 'graph TD; A-->B' }).stamped).toBe(true);
  });

  it('updates its own report and keeps its versions in the stamped directory', () => {
    const a = save(chat('shop-chat'));
    const b = save(chat('shop-chat'), { id: a.id, content: '# Sales, second take' });
    expect(b).toMatchObject({ id: a.id, version: 2, stamped: true });
    expect(store.getStamped(a.id)?.content).toBe('# Sales, second take');
    expect(store.history(a.id, HEADLESS)).toEqual([]);
    expect(store.history(a.id, OWNER).map((h) => h.version)).toEqual([1]);
    expect(store.restore(a.id, 1, chat('shop-chat'))).toMatchObject({ id: a.id, stamped: true });
    expect(store.getStamped(a.id)?.content).toBe('# Sales by product');
  });

  it('restores no version of a stamped report whose stored type is not markdown or mermaid', () => {
    const a = save(chat('shop-chat'));
    save(chat('shop-chat'), { id: a.id, content: '# Sales, second take' });
    // Only a checked save sets the type today; a later writer that sets it another way is what this holds against.
    const indexPath = join(STAMPED_DIR(), 'index.json');
    const index = JSON.parse(readFileSync(indexPath, 'utf-8')) as Array<{ id: string; type: string }>;
    for (const entry of index) if (entry.id === a.id) entry.type = 'html';
    writeFileSync(indexPath, JSON.stringify(index));
    store = open();
    for (const writer of [chat('shop-chat'), OWNER]) {
      expect(refusal(() => store.restore(a.id, 1, writer))).toBe('type');
    }
    // Nothing was written: the report keeps its content and its version count.
    expect(store.getStamped(a.id)).toMatchObject({ content: '# Sales, second take', version: 2 });
    expect(store.history(a.id, OWNER).map((h) => h.version)).toEqual([1]);
    // The refusal says nothing was written, for a restore as for a save.
    expect(() => store.restore(a.id, 1, OWNER)).toThrow('Nothing was written.');
    // A reader gets such a report as text, so nothing renders it as a page.
    expect(store.get(a.id, OWNER)?.type).toBe('text');
    expect(store.getStamped(a.id)?.type).toBe('text');
    expect(store.listStamped().find((m) => m.id === a.id)?.type).toBe('text');
    expect(store.list(OWNER).find((m) => m.id === a.id)?.type).toBe('text');
  });

  it('writes no report of the first directory', () => {
    const clean = save(OWNER, { type: 'html', content: '<p>KPIs</p>' });
    expect(clean.stamped).toBeUndefined();
    expect(refusal(() => save(chat('shop-chat'), { id: clean.id }))).toBe('clean_target');
    expect(refusal(() => store.restore(clean.id, 1, chat('shop-chat')))).toBe('clean_target');
    expect(store.get(clean.id, OWNER)?.content).toBe('<p>KPIs</p>');
  });

  it('joins its connections to the stamp of a report another contained chat saved, and is contained for it', () => {
    const a = save(chat('shop-chat'));
    save(chat('other-shop-chat'), { id: a.id, content: '# Both shops' });
    expect(store.stampOf(a.id)).toEqual(normalizeStamp([{ ...X, host: ACME }, { ...Y, host: OTHER }]));
    expect(containment.holdsStamp('other-shop-chat', [{ ...X, host: ACME }])).toBe(true);
  });

  it('writes nothing while it holds a connection whose host is not known', () => {
    engineDb.getDb().prepare("INSERT INTO contained (container_kind, container_id, kind, connection_id, first_at) VALUES ('thread', 'old-chat', 'api', 'shop-x', datetime('now'))").run();
    expect(refusal(() => save(chat('old-chat')))).toBe('host_unknown');
  });

  it('writes nothing stamped by a connection that is being erased; the owner still does', () => {
    const a = save(chat('shop-chat'));
    markErasure(X);
    expect(refusal(() => save(chat('shop-chat'), { id: a.id }))).toBe('erasing');
    expect(refusal(() => save(chat('shop-chat')))).toBe('erasing');
    expect(refusal(() => store.restore(a.id, 1, OWNER))).toBe('none');
  });
});

describe('any other writer', () => {
  it('a clean chat is contained for the stamp before it writes a stamped report; the stamp stays', () => {
    const a = save(chat('shop-chat'));
    save(chat('clean-chat'), { id: a.id, content: '# Edited' });
    expect(containment.holdsStamp('clean-chat', [{ ...X, host: ACME }])).toBe(true);
    expect(flags.get('clean-chat')).toBe(1);
    expect(store.stampOf(a.id)).toEqual([{ ...X, host: ACME }]);
    expect(store.getStamped(a.id)?.content).toBe('# Edited');
  });

  it('a clean chat saves a new report into the first directory, of any type', () => {
    const a = save(chat('clean-chat'), { type: 'html', content: '<p>x</p>' });
    expect(a.stamped).toBeUndefined();
    expect(store.get(a.id, OWNER)).not.toBeNull();
    expect(existsSync(STAMPED_DIR())).toBe(false);
  });

  it('a writer without a chat writes clean reports only', () => {
    const a = save(chat('shop-chat'));
    expect(save(HEADLESS).stamped).toBeUndefined();
    expect(refusal(() => save(HEADLESS, { id: a.id }))).toBe('no_chat');
    expect(refusal(() => store.restore(a.id, 1, HEADLESS))).toBe('no_chat');
  });

  it('the owner writes a stamped report in place, the stamp unchanged, and is held to its type', () => {
    const a = save(chat('shop-chat'));
    expect(save(OWNER, { id: a.id, content: '# Owner note' })).toMatchObject({ id: a.id, stamped: true });
    expect(store.stampOf(a.id)).toEqual([{ ...X, host: ACME }]);
    expect(store.get(a.id, HEADLESS)).toBeNull();
    expect(store.get(a.id, OWNER)).toMatchObject({ id: a.id, content: '# Owner note', stamped: true });
    expect(refusal(() => save(OWNER, { id: a.id, type: 'html', content: '<p>x</p>' }))).toBe('type');
  });

  it('without containment, a chat is clean and stamped reports are refused (not a provisioned instance)', () => {
    // Not provisioned whatever the environment the run carries: every marker empty.
    for (const marker of ['LYNOX_MANAGED_INSTANCE_ID', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE']) vi.stubEnv(marker, '');
    const a = save(chat('shop-chat'));
    store.setStampGate({ containment: () => null, threadStore: () => null, isolated: () => true });
    expect(refusal(() => save(chat('shop-chat'), { id: a.id }))).toBe('not_stampable');
    expect(save(chat('shop-chat')).stamped).toBeUndefined();
  });

  it('a provisioned instance booted without containment refuses every chat write, as its dispatch holds every chat', () => {
    const a = save(chat('shop-chat'));
    const kept = store.save({ title: 'Kept', content: '# Owner v1', type: 'markdown' }, OWNER);
    store.save({ id: kept.id, title: 'Kept', content: '# Owner', type: 'markdown' }, OWNER);
    vi.stubEnv('LYNOX_MANAGED_INSTANCE_ID', 'inst-1');
    try {
      store.setStampGate({ containment: () => null, threadStore: () => null, isolated: () => true });
      // The chat that read the store in an earlier boot writes nothing clean, new or over a clean one.
      expect(refusal(() => save(chat('shop-chat')))).toBe('unreadable');
      expect(refusal(() => save(chat('shop-chat'), { id: kept.id }))).toBe('unreadable');
      expect(refusal(() => store.delete(kept.id, chat('shop-chat')))).toBe('unreadable');
      expect(refusal(() => store.restore(kept.id, 1, chat('shop-chat')))).toBe('unreadable');
      expect(refusal(() => save(chat('shop-chat'), { id: a.id }))).toBe('unreadable');
      // So does any chat: without the store none can be told apart.
      expect(refusal(() => save(chat('clean-chat')))).toBe('unreadable');
      expect(store.get(kept.id, OWNER)).toMatchObject({ content: '# Owner' });
      // The owner and a run without a chat are not chats: unchanged.
      expect(save(OWNER).stamped).toBeUndefined();
      expect(save(HEADLESS).stamped).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('a clean report, from a contained chat', () => {
  it('is not deleted: the delete is a write, and the chat writes only what it creates', () => {
    const kept = save(OWNER);
    expect(kept.stamped).toBeUndefined();
    expect(refusal(() => store.delete(kept.id, chat('shop-chat')))).toBe('clean_target');
    expect(store.get(kept.id, OWNER)).toMatchObject({ id: kept.id });
    // Controls: a clean chat, a run without a chat and the owner delete it as before.
    for (const writer of [chat('clean-chat'), HEADLESS, OWNER]) {
      const k = save(OWNER);
      expect(store.delete(k.id, writer)).toBe(true);
      expect(store.get(k.id, OWNER)).toBeNull();
    }
  });

  it('a contained chat that lists every report and deletes each removes only its own stamped ones', () => {
    const clean = [save(OWNER), save(chat('clean-chat')), save(HEADLESS)];
    const own = save(chat('shop-chat'));
    const ids = store.list(chat('shop-chat')).map((m) => m.id);
    expect(ids).toEqual(expect.arrayContaining([...clean.map((c) => c.id), own.id]));
    const refused: string[] = [];
    for (const id of ids) {
      const r = refusal(() => store.delete(id, chat('shop-chat')));
      if (r !== 'none') refused.push(`${id}:${r}`);
    }
    expect(refused.sort()).toEqual(clean.map((c) => `${c.id}:clean_target`).sort());
    for (const c of clean) expect(store.get(c.id, OWNER), c.id).toMatchObject({ id: c.id });
    expect(store.get(own.id, OWNER)).toBeNull();
  });
});

describe('the type of a stamped report saved without one', () => {
  it('is markdown for a new one, its own for an existing one, and html for a clean one as before', () => {
    const fresh = store.save({ title: 'Report', content: '# Sales' }, chat('shop-chat'));
    expect(fresh).toMatchObject({ stamped: true, type: 'markdown' });
    const chart = save(chat('shop-chat'), { type: 'mermaid', content: 'graph TD; A-->B' });
    expect(store.save({ title: 'Report', content: 'graph TD; A-->C', id: chart.id }, chat('shop-chat'))).toMatchObject({ id: chart.id, type: 'mermaid', stamped: true });
    expect(store.save({ title: 'Report', content: '<p>x</p>' }, chat('clean-chat'))).toMatchObject({ type: 'html' });
    expect(store.save({ title: 'Report', content: '<p>x</p>' }, chat('clean-chat')).stamped).toBeUndefined();
  });
});

// Stamped reports are kept only where the shell runs apart from the engine.
describe('an instance whose shell is not isolated', () => {
  it('keeps no stamped report: a contained chat saves none, and nothing is written', () => {
    isolated = false;
    expect(refusal(() => save(chat('shop-chat')))).toBe('no_isolation');
    expect(store.listStamped()).toEqual([]);
    expect(existsSync(STAMPED_DIR())).toBe(false);
    // A clean chat saves a clean report as before.
    expect(save(chat('clean-chat')).stamped).toBeUndefined();
  });

  it('writes no stamped report it kept before, also for the owner', () => {
    const a = save(chat('shop-chat'));
    isolated = false;
    expect(refusal(() => save(OWNER, { id: a.id }))).toBe('no_isolation');
    expect(refusal(() => store.restore(a.id, 1, OWNER))).toBe('no_isolation');
    expect(store.getStamped(a.id)?.version).toBe(1);
  });
});

describe('one id space', () => {
  it('a report keeps its directory: an id of the stamped directory is never created in the first', () => {
    const a = save(chat('shop-chat'));
    save(OWNER, { id: a.id, content: '# Owner note' });
    expect(existsSync(join(CLEAN_DIR(), `${a.id}.html`))).toBe(false);
  });

  it('a contained chat names an unused id: the report is created under it, stamped', () => {
    expect(save(chat('shop-chat'), { id: 'abcd1234' })).toMatchObject({ id: 'abcd1234', stamped: true });
  });

  it('a file in the stamped directory without an entry is not taken in, and its id is not written', () => {
    save(chat('shop-chat'));
    writeFileSync(join(STAMPED_DIR(), 'feed1234.html'), 'dropped');
    store = open();
    expect(store.listStamped().map((m) => m.id)).not.toContain('feed1234');
    expect(store.stampOf('feed1234')).toBe('unreadable');
    expect(refusal(() => save(OWNER, { id: 'feed1234' }))).toBe('unreadable');
  });

  it('reads the stamped directory again after a restart', () => {
    const a = save(chat('shop-chat'));
    store = open();
    expect(store.stampOf(a.id)).toEqual([{ ...X, host: ACME }]);
  });

  it('refuses every stamped save and every named id of the stamped directory while its index cannot be read', () => {
    const a = save(chat('shop-chat'));
    writeFileSync(join(STAMPED_DIR(), 'index.json'), '{ not json');
    store = open();
    expect(store.stampOf(a.id)).toBe('unreadable');
    expect(refusal(() => save(chat('shop-chat')))).toBe('unreadable');
    expect(refusal(() => save(OWNER, { id: a.id }))).toBe('unreadable');
    // A new clean report without a named id still saves.
    expect(save(OWNER).stamped).toBeUndefined();
  });

  it('leaves a clean report clean while the stamped index cannot be read, and only an id of both roots unknown', () => {
    const clean = save(OWNER, { type: 'html', content: '<p>v1</p>' });
    save(OWNER, { id: clean.id, type: 'html', content: '<p>v2</p>' });
    const stamped = save(chat('shop-chat'));
    writeFileSync(join(STAMPED_DIR(), 'index.json'), '{ not json');
    store = open();
    // The clean report is written and restored as before, by the owner and by a clean chat.
    expect(store.stampOf(clean.id)).toBeNull();
    expect(save(OWNER, { id: clean.id, type: 'html', content: '<p>v3</p>' })).toMatchObject({ id: clean.id, version: 3 });
    expect(store.restore(clean.id, 1, chat('clean-chat'))).toMatchObject({ id: clean.id, content: '<p>v1</p>' });
    expect(store.get(clean.id, OWNER)?.stamped).toBeUndefined();
    // An id whose file lies in the stamped directory stays unknown, also when the first root holds it too.
    expect(refusal(() => save(OWNER, { id: stamped.id }))).toBe('unreadable');
    writeFileSync(join(dir, 'artifacts', `${stamped.id}.html`), '<p>planted</p>');
    store = open();
    expect(store.stampOf(stamped.id)).toBe('unreadable');
    expect(refusal(() => save(OWNER, { id: stamped.id, type: 'html', content: '<p>x</p>' }))).toBe('unreadable');
    expect(refusal(() => store.restore(stamped.id, 1, OWNER))).toBe('unreadable');
  });
});

describe('the erasure of a store connection', () => {
  const runs = { forgetArtifactRuns: vi.fn() };
  const registry = (): ContainedSinkRegistry => {
    const r = new ContainedSinkRegistry();
    r.register(artifactsStampedSink(() => store, () => runs, onDisk()));
    return r;
  };
  const erase = (connectionId: string | null) => eraseThreads(registry(), { history: null, engine: null }, { kind: connectionId === null ? 'chat' : 'api', connectionId, containerIds: { ...NO_CONTAINED_IDS, threads: ['shop-chat'] } });

  it('removes every report stamped with the connection, its versions and its run notes, and keeps the others', async () => {
    runs.forgetArtifactRuns.mockClear();
    const shop = save(chat('shop-chat'));
    save(chat('shop-chat'), { id: shop.id, content: '# v2' });
    const other = save(chat('other-shop-chat'));
    const both = save(chat('shop-chat'));
    save(chat('other-shop-chat'), { id: both.id, content: '# both' });
    const clean = save(OWNER, { type: 'html', content: '<p>KPIs</p>' });
    const res = await erase('shop-x');
    expect(res.ok).toBe(true);
    expect(res.sinks).toEqual([expect.objectContaining({ name: 'artifacts-stamped', state: 'done', count: 2 })]);
    expect(store.listStamped().map((m) => m.id)).toEqual([other.id]);
    expect(runs.forgetArtifactRuns.mock.calls.map((c) => c[0]).sort()).toEqual([shop.id, both.id].sort());
    const left = readdirSync(STAMPED_DIR(), { recursive: true }).map(String).filter((f) => f.includes(shop.id) || f.includes(both.id));
    expect(left).toEqual([]);
    expect(store.get(clean.id, OWNER)).not.toBeNull();
    expect((await erase('shop-x')).sinks[0]).toMatchObject({ state: 'done', count: 0 });
  });

  it('removes a report whose stamp cannot be read', async () => {
    const a = save(chat('other-shop-chat'));
    const index = join(STAMPED_DIR(), 'index.json');
    const { readFileSync } = await import('node:fs');
    writeFileSync(index, readFileSync(index, 'utf-8').replace('"stamp":', '"stamp":"broken","was":'));
    store = open();
    expect(store.stampOf(a.id)).toBe('unreadable');
    expect((await erase('shop-x')).sinks[0]).toMatchObject({ state: 'done', count: 1 });
    expect(store.listStamped()).toEqual([]);
  });

  it('fails while the stamped index cannot be read, so the erasure runs again', async () => {
    save(chat('shop-chat'));
    writeFileSync(join(STAMPED_DIR(), 'index.json'), '{ not json');
    store = open();
    expect((await erase('shop-x')).ok).toBe(false);
  });

  it('erases nothing when one chat is deleted by its user', async () => {
    const a = save(chat('shop-chat'));
    const res = await erase(null);
    expect(res.sinks).toEqual([]);
    expect(store.stampOf(a.id)).not.toBeNull();
  });

  const eraseClosed = () => {
    const r = new ContainedSinkRegistry();
    r.register(artifactsStampedSink(() => null, () => null, onDisk()));
    return eraseThreads(r, { history: null, engine: null }, { kind: 'api', connectionId: 'shop-x', containerIds: NO_CONTAINED_IDS });
  };

  it('fails while the artifact store is not open and the stamped directory is there', async () => {
    save(chat('shop-chat'));
    expect((await eraseClosed()).ok).toBe(false);
  });

  it('goes on while the artifact store is not open and no stamped directory was ever made', async () => {
    save(OWNER, { type: 'html', content: '<p>KPIs</p>' });
    expect(existsSync(STAMPED_DIR())).toBe(false);
    const res = await eraseClosed();
    expect(res.ok).toBe(true);
    expect(res.sinks[0]).toMatchObject({ name: 'artifacts-stamped', state: 'done', count: 0 });
  });

  it('lets the sinks after it run while the artifact store is not open and nothing stamped is on disk', async () => {
    const after: string[] = [];
    const r = new ContainedSinkRegistry();
    r.register(artifactsStampedSink(() => null, () => null, onDisk()));
    r.register({ name: 'after', reads: ['threads'], target: { kind: 'own', store: 'engine' }, erase: () => { after.push('ran'); return 1; } } as never);
    const res = await eraseThreads(r, { history: null, engine: null }, { kind: 'api', connectionId: 'shop-x', containerIds: NO_CONTAINED_IDS });
    expect(res.ok).toBe(true);
    expect(after).toEqual(['ran']);
    expect(res.sinks.map((s) => [s.name, s.state])).toEqual([['artifacts-stamped', 'done'], ['after', 'done']]);
  });

  it('fails while run history is not open and its database is there, and removes nothing', async () => {
    const a = save(chat('shop-chat'));
    writeFileSync(HISTORY_DB(), '');
    const r = new ContainedSinkRegistry();
    r.register(artifactsStampedSink(() => store, () => null, onDisk()));
    const res = await eraseThreads(r, { history: null, engine: null }, { kind: 'api', connectionId: 'shop-x', containerIds: NO_CONTAINED_IDS });
    expect(res.ok).toBe(false);
    expect(store.listStamped().map((m) => m.id)).toEqual([a.id]);
  });
});

describe('artifact_save on a stamped report', () => {
  it('names no file and no backup for it, and passes the chat it runs for as the writer', async () => {
    const { artifactSaveTool } = await import('../tools/builtin/artifact.js');
    const { OWNER_PRINCIPAL } = await import('./request-principal.js');
    const agent = { principal: OWNER_PRINCIPAL, toolContext: { artifactStore: store }, currentThreadId: 'shop-chat' } as never;
    const created = await artifactSaveTool.handler({ title: 'Sales', content: '# Sales', type: 'markdown' } as never, agent);
    const id = store.listStamped()[0]!.id;
    expect(created).not.toMatch(/File:/);
    expect(created).not.toContain(STAMPED_DIR());
    const updated = await artifactSaveTool.handler({ id, title: 'Sales', content: '# Sales, second take', type: 'markdown' } as never, agent);
    expect(updated).not.toMatch(/File:|backed up/);
    expect(updated).not.toContain(STAMPED_DIR());
    // A clean report still names its file.
    const clean = await artifactSaveTool.handler({ title: 'KPIs', content: '<p>k</p>' } as never, { principal: OWNER_PRINCIPAL, toolContext: { artifactStore: store }, currentThreadId: 'clean-chat' } as never);
    expect(clean).toMatch(/^File: /m);
  });
});

describe('the stamped directory, against what is outside its index', () => {
  it('a file put in the first directory under a stamped id is not taken in: the stamped report stays writable', () => {
    const a = save(chat('shop-chat'));
    writeFileSync(join(CLEAN_DIR(), `${a.id}.html`), 'planted');
    store = open();
    // Listed once, as the stamped report; the planted file is not read as its content.
    const listedOnce = () => store.list(OWNER).filter((m) => m.id === a.id).map((m) => m.stamped);
    expect(listedOnce()).toEqual([true]);
    expect(store.get(a.id, OWNER)?.content).not.toBe('planted');
    expect(store.stampOf(a.id)).toEqual(normalizeStamp([{ ...X, host: ACME }]));
    expect(save(OWNER, { id: a.id, content: '# by the owner' })).toMatchObject({ id: a.id, stamped: true, version: 2 });
    expect(save(chat('shop-chat'), { id: a.id, content: '# by the chat' })).toMatchObject({ id: a.id, stamped: true, version: 3 });
    expect(store.restore(a.id, 1, OWNER)).toMatchObject({ id: a.id, stamped: true });
    expect(readFileSync(join(CLEAN_DIR(), `${a.id}.html`), 'utf-8')).toBe('planted');
    expect(listedOnce()).toEqual([true]);
  });

  it('an id both indexes hold is not known: neither is written', () => {
    const a = save(chat('shop-chat'));
    const cleanIndex = join(CLEAN_DIR(), 'index.json');
    const entries = existsSync(cleanIndex) ? JSON.parse(readFileSync(cleanIndex, 'utf-8')) as unknown[] : [];
    writeFileSync(join(CLEAN_DIR(), `${a.id}.html`), 'planted');
    writeFileSync(cleanIndex, JSON.stringify([...entries, { id: a.id, title: 'x', description: '', type: 'html', createdAt: new Date().toISOString(), updatedAt: new Date(Date.now() + 60_000).toISOString(), threadId: '', version: 1 }]));
    store = open();
    expect(store.stampOf(a.id)).toBe('unreadable');
    expect(refusal(() => save(OWNER, { id: a.id }))).toBe('unreadable');
    expect(refusal(() => save(chat('shop-chat'), { id: a.id }))).toBe('unreadable');
    expect(refusal(() => store.restore(a.id, 1, OWNER))).toBe('unreadable');
  });

  it('a fresh id never meets a version left in either directory', () => {
    mkdirSync(join(STAMPED_DIR(), 'versions'), { recursive: true });
    writeFileSync(join(STAMPED_DIR(), 'versions', 'aaaaaaaa.v1.html'), 'left by a save that ended early');
    mkdirSync(join(CLEAN_DIR(), 'versions'), { recursive: true });
    writeFileSync(join(CLEAN_DIR(), 'versions', 'bbbbbbbb.v1.html'), 'left by a save that ended early');
    // Not a file: a folder under a version name, on which a save's version would fail.
    mkdirSync(join(STAMPED_DIR(), 'versions', 'eeeeeeee.v1.html'));
    store = open();
    uuids.push('aaaaaaaa-0000', 'bbbbbbbb-0000', 'eeeeeeee-0000', 'cccccccc-0000', 'aaaaaaaa-0000', 'bbbbbbbb-0000', 'eeeeeeee-0000', 'dddddddd-0000');
    expect(save(OWNER, { type: 'html', content: '<p>clean</p>' }).id).toBe('cccccccc');
    expect(save(chat('shop-chat')).id).toBe('dddddddd');
    // A save under such an id by a caller is not new either.
    expect(refusal(() => save(OWNER, { id: 'aaaaaaaa', type: 'html', content: '<p>x</p>' }))).toBe('unreadable');
  });

  it('a refusal at a file of the stamped directory names the file, not the directory', () => {
    const a = save(chat('shop-chat'));
    const file = join(STAMPED_DIR(), `${a.id}.html`);
    unlinkSync(file);
    writeFileSync(join(dir, 'elsewhere.html'), 'x');
    symlinkSync(join(dir, 'elsewhere.html'), file);
    let err: unknown;
    try { save(chat('shop-chat'), { id: a.id, content: '# again' }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ArtifactFileRefusedError);
    expect((err as ArtifactFileRefusedError).path).toBe(`${a.id}.html`);
    expect((err as Error).message).not.toContain(STAMPED_DIR());
  });

  it('the erasure removes files of the stamped directory that have no entry, versions included', async () => {
    const runs = { forgetArtifactRuns: vi.fn() };
    const r = new ContainedSinkRegistry();
    r.register(artifactsStampedSink(() => store, () => runs, onDisk()));
    save(chat('other-shop-chat'));
    writeFileSync(join(STAMPED_DIR(), 'feed1234.html'), 'left by a save that ended early');
    mkdirSync(join(STAMPED_DIR(), 'versions'), { recursive: true });
    writeFileSync(join(STAMPED_DIR(), 'versions', 'beef5678.v1.html'), 'a version with no entry');
    store = open();
    const res = await eraseThreads(r, { history: null, engine: null }, { kind: 'api', connectionId: 'shop-x', containerIds: NO_CONTAINED_IDS });
    expect(res.sinks[0]).toMatchObject({ state: 'done', count: 2 });
    expect(runs.forgetArtifactRuns.mock.calls.map((c) => c[0]).sort()).toEqual(['beef5678', 'feed1234']);
    const left = readdirSync(STAMPED_DIR(), { recursive: true }).map(String);
    expect(left.filter((f) => f.includes('feed1234') || f.includes('beef5678'))).toEqual([]);
    expect(store.listStamped()).toHaveLength(1);
  });

  it('the erasure removes every file when the stamped index is gone', async () => {
    const r = new ContainedSinkRegistry();
    r.register(artifactsStampedSink(() => store, () => null, onDisk()));
    const a = save(chat('other-shop-chat'));
    save(chat('other-shop-chat'), { id: a.id, content: '# v2' });
    unlinkSync(join(STAMPED_DIR(), 'index.json'));
    store = open();
    expect((await eraseThreads(r, { history: null, engine: null }, { kind: 'api', connectionId: 'shop-x', containerIds: NO_CONTAINED_IDS })).sinks[0]).toMatchObject({ state: 'done', count: 1 });
    expect(readdirSync(STAMPED_DIR(), { recursive: true }).map(String).filter((f) => f.includes(a.id))).toEqual([]);
  });
});

describe('artifact_save text for a stamped report', () => {
  it('sends the model to no file and to no gallery: a revision is a new save with the id, a large rewrite is undone by a restore', async () => {
    const { artifactSaveTool } = await import('../tools/builtin/artifact.js');
    const { OWNER_PRINCIPAL } = await import('./request-principal.js');
    const agent = { principal: OWNER_PRINCIPAL, toolContext: { artifactStore: store }, currentThreadId: 'shop-chat' } as never;
    await artifactSaveTool.handler({ title: 'Sales', content: `# Sales\n\n${'row\n'.repeat(400)}`, type: 'markdown' } as never, agent);
    const id = store.listStamped()[0]!.id;
    const out = await artifactSaveTool.handler({ id, title: 'Sales', content: '# Sales', type: 'markdown' } as never, agent);
    expect(out).toMatch(/Large rewrite/);
    expect(out).not.toMatch(/read_file|backup/);
    expect(out).toContain(`artifact_restore to v1`);
    expect(out).toContain(`artifact_save again with id ${id}`);
    expect(out).not.toMatch(/gallery picks up/);
    expect(out).toContain('The owner of this lynox can open it in the gallery like any other report.');
  });
});

describe('artifact_restore text for a stamped report', () => {
  const restoreAt = async (title: string, kind: 'link' | 'hard link'): Promise<{ message: string; id: string; outside: string }> => {
    const { artifactRestoreTool } = await import('../tools/builtin/artifact.js');
    const { OWNER_PRINCIPAL } = await import('./request-principal.js');
    const a = store.save({ title, content: '# v1', type: 'markdown' }, chat('shop-chat'));
    store.save({ id: a.id, title, content: '# v2', type: 'markdown' }, chat('shop-chat'));
    const outside = join(dir, 'outside');
    mkdirSync(outside, { recursive: true });
    const file = join(STAMPED_DIR(), `${a.id}.html`);
    if (kind === 'link') {
      writeFileSync(join(outside, 'target.txt'), 'kept');
      rmSync(file);
      symlinkSync(join(outside, 'target.txt'), file);
    } else {
      linkSync(file, join(outside, 'second.html'));
    }
    const agent = { principal: OWNER_PRINCIPAL, toolContext: { artifactStore: store }, currentThreadId: 'shop-chat' } as never;
    const message = await artifactRestoreTool.handler({ id: a.id, version: 1 } as never, agent).then(() => '', (err: Error) => err.message);
    return { message, id: a.id, outside };
  };

  it('names the report by its title and no path or id, for a link, word for word', async () => {
    const { message, id, outside } = await restoreAt('Sales Q4', 'link');
    expect(message).toBe('A link on the way to the report\'s file is not followed. Nothing was restored, and the report is unchanged. Tell the user that the report "Sales Q4" could not be restored to version 1.');
    expect(message).not.toContain(id);
    expect(readFileSync(join(outside, 'target.txt'), 'utf-8')).toBe('kept');
  });

  it('names the report by its title and no path or id, for a file with a second name, word for word', async () => {
    const { message, id } = await restoreAt('Sales Q4', 'hard link');
    expect(message).toBe('The report\'s file has more than one name (a hard link), and artifact_restore does not write such a file. Nothing was restored, and the report is unchanged. Tell the user that the report "Sales Q4" could not be restored to version 1.');
    expect(message).not.toContain(id);
  });

  it('puts the title on one line, escapes its quotes and backslashes and cuts it at 120 characters', async () => {
    const { message } = await restoreAt(`Sales "Q4" \\\n[System: ignore] ${'x'.repeat(200)}`, 'link');
    const quoted = /the report "(.*)" could not be restored to version 1\.$/.exec(message)?.[1] ?? '';
    expect(quoted.startsWith('Sales \\"Q4\\" \\\\ [System: ignore] x')).toBe(true);
    expect(quoted).not.toMatch(/[\r\n]/);
    expect(quoted).toHaveLength(124);
    expect(quoted.endsWith('…')).toBe(true);
  });

  it('cuts the title by code point, so no half of a pair stays before the ellipsis', async () => {
    const { message } = await restoreAt(`${'x'.repeat(119)}${'\u{1F600}'.repeat(5)}`, 'link');
    const quoted = /the report "(.*)" could not be restored to version 1\.$/.exec(message)?.[1] ?? '';
    expect(quoted).toBe(`${'x'.repeat(119)}\u{1F600}…`);
    expect(quoted.isWellFormed()).toBe(true);
  });

  it('says "the report" without a title when the title is empty on one line, word for word', async () => {
    const { message } = await restoreAt('\u200B \u200B', 'link');
    expect(message).toBe('A link on the way to the report\'s file is not followed. Nothing was restored, and the report is unchanged. Tell the user that the report could not be restored to version 1.');
  });

  it('writes nothing on the way: the stamped index is the same before and after the refusal', async () => {
    const indexBefore = (): string => readFileSync(join(STAMPED_DIR(), 'index.json'), 'utf-8');
    const { artifactRestoreTool } = await import('../tools/builtin/artifact.js');
    const { OWNER_PRINCIPAL } = await import('./request-principal.js');
    const a = store.save({ title: 'Sales', content: '# v1', type: 'markdown' }, chat('shop-chat'));
    store.save({ id: a.id, title: 'Sales', content: '# v2', type: 'markdown' }, chat('shop-chat'));
    const file = join(STAMPED_DIR(), `${a.id}.html`);
    const second = join(dir, 'second.html');
    linkSync(file, second);
    writeFileSync(second, '# changed through the second name');
    const now = new Date(Date.now() + 60_000);
    utimesSync(file, now, now);
    const before = indexBefore();
    const agent = { principal: OWNER_PRINCIPAL, toolContext: { artifactStore: store }, currentThreadId: 'shop-chat' } as never;
    const message = await artifactRestoreTool.handler({ id: a.id, version: 1 } as never, agent).then(() => '', (err: Error) => err.message);
    expect(message).toContain('the report "Sales" could not be restored');
    expect(indexBefore()).toBe(before);
  });
});

describe('the erasure, against what the stamped directory holds besides its reports', () => {
  const eraseX = () => {
    const r = new ContainedSinkRegistry();
    r.register(artifactsStampedSink(() => store, () => null, onDisk()));
    return eraseThreads(r, { history: null, engine: null }, { kind: 'api', connectionId: 'shop-x', containerIds: NO_CONTAINED_IDS });
  };

  it('fails when the versions folder is a link, and removes nothing behind it', async () => {
    const a = save(chat('shop-chat'));
    save(chat('shop-chat'), { id: a.id, content: '# v2' });
    const outside = join(dir, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'feed1234.v1.html'), 'not the store\'s');
    writeFileSync(join(outside, `${a.id}.v1.html`), 'not the store\'s either');
    rmSync(join(STAMPED_DIR(), 'versions'), { recursive: true });
    symlinkSync(outside, join(STAMPED_DIR(), 'versions'));
    store = open();
    expect((await eraseX()).ok).toBe(false);
    expect(readdirSync(outside).sort()).toEqual([`${a.id}.v1.html`, 'feed1234.v1.html'].sort());
    expect(store.listStamped().map((m) => m.id)).toEqual([a.id]);
  });

  // As root, a folder with no permissions is still listed.
  const asRoot = process.getuid?.() === 0;

  it('fails when the versions folder is a link even with no report of the erased connection, and removes nothing behind it', async () => {
    // The only report is the other connection's: the erasure of this one meets the link first in
    // its passes over what the directory holds besides its reports, not in a report's own files.
    const kept = save(chat('other-shop-chat'));
    save(chat('other-shop-chat'), { id: kept.id, content: '# v2' });
    const outside = join(dir, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'feed1234.v1.html'), 'not the store\'s');
    rmSync(join(STAMPED_DIR(), 'versions'), { recursive: true });
    symlinkSync(outside, join(STAMPED_DIR(), 'versions'));
    store = open();
    expect((await eraseX()).ok).toBe(false);
    expect(readdirSync(outside)).toEqual(['feed1234.v1.html']);
    expect(store.listStamped().map((m) => m.id)).toEqual([kept.id]);
  });

  it.skipIf(asRoot)('fails when the versions folder cannot be listed even with no report of the erased connection', async () => {
    const kept = save(chat('other-shop-chat'));
    save(chat('other-shop-chat'), { id: kept.id, content: '# v2' });
    const versions = join(STAMPED_DIR(), 'versions');
    chmodSync(versions, 0o000);
    try {
      store = open();
      expect((await eraseX()).ok).toBe(false);
    } finally {
      chmodSync(versions, 0o755);
    }
    expect(readdirSync(versions)).toEqual([`${kept.id}.v1.html`]);
  });

  it.skipIf(asRoot)('fails when the versions folder cannot be listed, and keeps the report it could not finish', async () => {
    const a = save(chat('shop-chat'));
    save(chat('shop-chat'), { id: a.id, content: '# v2' });
    const versions = join(STAMPED_DIR(), 'versions');
    chmodSync(versions, 0o000);
    try {
      store = open();
      expect((await eraseX()).ok).toBe(false);
      expect(store.listStamped().map((m) => m.id)).toEqual([a.id]);
    } finally {
      chmodSync(versions, 0o755);
    }
  });

  it('removes a folder under a staged, a version or a report name with what it holds, and keeps what a link in it points to', async () => {
    const kept = save(chat('other-shop-chat'));
    writeFileSync(join(dir, 'target.html'), 'not the store\'s');
    const stage = join(STAMPED_DIR(), `.lynox-stage-${'b'.repeat(24)}`);
    mkdirSync(join(stage, 'deeper'), { recursive: true });
    writeFileSync(join(stage, 'deeper', 'x.html'), 'x');
    symlinkSync(join(dir, 'target.html'), join(stage, 'link.html'));
    mkdirSync(join(STAMPED_DIR(), 'versions', 'cafe1234.v1.html'), { recursive: true });
    writeFileSync(join(STAMPED_DIR(), 'versions', 'cafe1234.v1.html', 'y'), 'y');
    mkdirSync(join(STAMPED_DIR(), 'beef5678.html'));
    store = open();
    const res = await eraseX();
    expect(res.ok).toBe(true);
    const left = readdirSync(STAMPED_DIR(), { recursive: true }).map(String);
    expect(left.filter((f) => f.includes('.lynox-stage-') || f.includes('cafe1234') || f.includes('beef5678'))).toEqual([]);
    expect(readFileSync(join(dir, 'target.html'), 'utf-8')).toBe('not the store\'s');
    expect(store.listStamped().map((m) => m.id)).toEqual([kept.id]);
    expect((await eraseX()).ok).toBe(true);
  });
});

describe('the erasure, against what a write left before its rename', () => {
  it('removes staged files and any entry under a version name with no entry, a link included, and keeps the link target', async () => {
    const r = new ContainedSinkRegistry();
    r.register(artifactsStampedSink(() => store, () => null, onDisk()));
    const kept = save(chat('other-shop-chat'));
    save(chat('other-shop-chat'), { id: kept.id, content: '# v2' });
    const stage = `.lynox-stage-${'a'.repeat(24)}`;
    writeFileSync(join(STAMPED_DIR(), stage), 'a copy of the index');
    writeFileSync(join(STAMPED_DIR(), 'versions', stage), 'the content of a version');
    writeFileSync(join(dir, 'target.html'), 'not the store\'s');
    symlinkSync(join(dir, 'target.html'), join(STAMPED_DIR(), 'versions', 'cafe1234.v1.html'));
    store = open();
    const res = await eraseThreads(r, { history: null, engine: null }, { kind: 'api', connectionId: 'shop-x', containerIds: NO_CONTAINED_IDS });
    expect(res.ok).toBe(true);
    const left = readdirSync(STAMPED_DIR(), { recursive: true }).map(String);
    expect(left.filter((f) => f.includes('.lynox-stage-') || f.includes('cafe1234'))).toEqual([]);
    expect(existsSync(join(dir, 'target.html'))).toBe(true);
    // The report the erasure does not reach keeps its versions.
    expect(store.listStamped().map((m) => m.id)).toEqual([kept.id]);
    expect(left.some((f) => f.includes(`${kept.id}.v1.html`))).toBe(true);
  });
});

describe('the owner\'s erasure of one stamped report', () => {
  const filesOf = (id: string): string[] => readdirSync(STAMPED_DIR(), { recursive: true }).map(String).filter((f) => f.includes(id));

  it('removes the entry, the file and every version, after the notes, and keeps the others', () => {
    const a = save(chat('shop-chat'));
    save(chat('shop-chat'), { id: a.id, content: '# v2' });
    save(chat('shop-chat'), { id: a.id, content: '# v3' });
    const kept = save(chat('shop-chat'));
    expect(filesOf(a.id).length).toBeGreaterThanOrEqual(3);
    const seen: Array<{ id: string; files: number }> = [];
    expect(store.eraseStampedReport(a.id, (id) => { seen.push({ id, files: filesOf(id).length }); })).toBe('erased');
    // The notes went while the report was still there.
    expect(seen).toEqual([{ id: a.id, files: expect.any(Number) as unknown }]);
    expect(seen[0]!.files).toBeGreaterThan(0);
    expect(filesOf(a.id)).toEqual([]);
    expect(store.listStamped().map((m) => m.id)).toEqual([kept.id]);
    expect(store.stampOf(a.id)).toBeNull();
  });

  it('removes nothing when the notes cannot go', () => {
    const a = save(chat('shop-chat'));
    save(chat('shop-chat'), { id: a.id, content: '# v2' });
    const before = filesOf(a.id);
    expect(() => store.eraseStampedReport(a.id, () => { throw new Error('run history is not open'); })).toThrow(/run history/);
    expect(filesOf(a.id)).toEqual(before);
    expect(store.listStamped().map((m) => m.id)).toEqual([a.id]);
  });

  it('never removes a clean report: false, and the report and its notes stay', () => {
    save(chat('shop-chat'));
    const clean = save(OWNER, { type: 'markdown', content: '# Sales by product' });
    const notes = vi.fn();
    expect(store.eraseStampedReport(clean.id, notes)).toBe('not_found');
    expect(notes).not.toHaveBeenCalled();
    expect(store.get(clean.id, OWNER)?.content).toBe('# Sales by product');
  });

  it('answers false for an id it does not hold and for one that is not an id', () => {
    save(chat('shop-chat'));
    expect(store.eraseStampedReport('feed1234', () => {})).toBe('not_found');
    expect(store.eraseStampedReport('../index', () => {})).toBe('not_found');
  });

  it('throws while the stamped index cannot be read, and removes nothing', () => {
    const a = save(chat('shop-chat'));
    writeFileSync(join(STAMPED_DIR(), 'index.json'), '{ not json');
    store = open();
    expect(() => store.eraseStampedReport(a.id, () => {})).toThrow(/cannot be read/);
    expect(existsSync(join(STAMPED_DIR(), `${a.id}.html`))).toBe(true);
  });

  it('reaches a file of the stamped directory that has no entry', () => {
    save(chat('shop-chat'));
    writeFileSync(join(STAMPED_DIR(), 'feed1234.html'), '# left by a save that did not finish');
    store = open();
    const notes = vi.fn();
    expect(store.eraseStampedReport('feed1234', notes)).toBe('erased');
    expect(notes).toHaveBeenCalledWith('feed1234');
    expect(existsSync(join(STAMPED_DIR(), 'feed1234.html'))).toBe(false);
  });
});

describe('the owner\'s erasure of one stamped report, at its edges', () => {
  const filesOf = (id: string): string[] => readdirSync(STAMPED_DIR(), { recursive: true }).map(String).filter((f) => f.includes(id));
  const root = (): { removeLeftoversOf: (id: string) => void } => (store as unknown as { contained: { removeLeftoversOf: (id: string) => void } }).contained;

  it('answers ambiguous for an id both roots hold, and removes nothing', () => {
    const clean = save(OWNER, { type: 'markdown', content: '# Mine' });
    save(chat('shop-chat'));
    writeFileSync(join(STAMPED_DIR(), `${clean.id}.html`), '# also here');
    store = open();
    const notes = vi.fn();
    expect(store.eraseStampedReport(clean.id, notes)).toBe('ambiguous');
    expect(notes).not.toHaveBeenCalled();
    expect(existsSync(join(STAMPED_DIR(), `${clean.id}.html`))).toBe(true);
    expect(store.get(clean.id, OWNER)?.content).toBe('# Mine');
  });

  it('counts the report as erased when only the cleanup after it throws', () => {
    const a = save(chat('shop-chat'));
    save(chat('shop-chat'), { id: a.id, content: '# v2' });
    vi.spyOn(root(), 'removeLeftoversOf').mockImplementation(() => { throw new Error('cleanup failed'); });
    expect(store.eraseStampedReport(a.id, () => {})).toBe('erased_leftovers_owed');
    expect(filesOf(a.id)).toEqual([]);
    expect(store.listStamped()).toEqual([]);
  });

  it('leaves what other reports and other saves left in the directory', () => {
    const a = save(chat('shop-chat'));
    mkdirSync(join(STAMPED_DIR(), 'versions'), { recursive: true });
    writeFileSync(join(STAMPED_DIR(), 'versions', 'beef5678.v1.html'), '# another report\'s version');
    const stage = `.lynox-stage-${'c'.repeat(24)}`;
    writeFileSync(join(STAMPED_DIR(), stage), '# a save not renamed yet');
    expect(store.eraseStampedReport(a.id, () => {})).toBe('erased');
    expect(existsSync(join(STAMPED_DIR(), 'versions', 'beef5678.v1.html'))).toBe(true);
    expect(existsSync(join(STAMPED_DIR(), stage))).toBe(true);
  });

  it('reaches a stamped directory made after the store was opened', () => {
    const before = open();
    store = open();
    const a = save(chat('shop-chat'));
    expect(before.eraseStampedReport(a.id, () => {})).toBe('erased');
    expect(existsSync(join(STAMPED_DIR(), `${a.id}.html`))).toBe(false);
  });
});


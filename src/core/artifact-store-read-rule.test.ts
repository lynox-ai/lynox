/**
 * The read rule on stamped reports (`stamp-read-rule.ts`), as the artifact store holds it: the
 * owner reads and deletes every report; a chat that reads or deletes a stamped report by its id is
 * contained for its stamp first, or refused; a list shows a stamped report to the owner and to a
 * chat that holds its stamp already, and contains nobody; a reader without a chat gets for a
 * stamped report exactly what an id that does not exist gets; and no bulk rule is taken from a
 * stamped report.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { EngineDb } from './engine-db.js';
import { Containment, STORE_HOST_UNKNOWN, type StampAccess } from './containment.js';
import { ContainmentMirror, HISTORY_MARKERS_DDL } from './history-markers.js';
import { ArtifactStore } from './artifact-store.js';
import { StampedReadRefused, type StampedReadRefusal } from './stamp-read-rule.js';
import { StampedWriteRefused } from './stamp-write-rule.js';
import { judgeRuleFromArtifact, judgeRuleSourceChanged } from './bulk-judge-rule.js';

const ACME = 'acme.myshopify.com';
const OTHER = 'other.myshopify.com';
const X = { kind: 'api', connectionId: 'shop-x' } as const;
const Y = { kind: 'api', connectionId: 'shop-y' } as const;
const STAMP = [{ ...X, host: ACME }];
const chat = (threadId: string): StampAccess => ({ kind: 'chat', threadId });
const OWNER: StampAccess = { kind: 'owner' };
const HEADLESS: StampAccess = { kind: 'headless' };
const MISSING = 'deadbeef';

let dir: string;
let engineDb: EngineDb;
let mirrorDb: Database.Database;
let containment: Containment;
let store: ArtifactStore;
let flags: Map<string, number>;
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
  dir = mkdtempSync(join(tmpdir(), 'lynox-art-read-'));
  engineDb = new EngineDb(join(dir, 'engine.db'), '');
  mirrorDb = new Database(':memory:');
  mirrorDb.exec(HISTORY_MARKERS_DDL);
  containment = new Containment(engineDb.getDb(), new ContainmentMirror(mirrorDb));
  flags = new Map([['shop-chat', 0], ['other-shop-chat', 0], ['clean-chat', 0], ['unknown-host-chat', 0]]);
  store = open();
  containment.contain({ kind: 'thread', id: 'shop-chat' }, X, ACME);
  containment.contain({ kind: 'thread', id: 'other-shop-chat' }, Y, OTHER);
});
afterEach(() => {
  engineDb.close();
  mirrorDb.close();
  rmSync(dir, { recursive: true, force: true });
});

const saveStamped = (content = '# Sales by product') => {
  const a = store.save({ title: 'Shop report', content, type: 'markdown' }, chat('shop-chat'));
  // A store whose gate stamps nothing would make every case below a clean one.
  expect(store.stampOf(a.id)).toEqual([expect.objectContaining(X)]);
  return a;
};
const saveClean = () => store.save({ title: 'KPIs', content: '<p>KPIs</p>', type: 'html' }, OWNER);
const readRefusal = (fn: () => unknown): StampedReadRefusal | 'none' | 'other' => {
  try { fn(); return 'none'; } catch (err: unknown) { return err instanceof StampedReadRefused ? err.refusal : 'other'; }
};
const markErasure = (c: { connectionId: string }): void => {
  engineDb.getDb().prepare("INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, deadline) VALUES (?, 'api', ?, 'owner_remove', 'marked', 0, 'running', 'now', 'later')")
    .run(`e-${c.connectionId}`, c.connectionId);
};

describe('the owner', () => {
  it('reads, lists, names, and sees the versions of a stamped report beside the clean ones', () => {
    const a = saveStamped();
    store.save({ id: a.id, title: 'Shop report', content: '# Second take', type: 'markdown' }, chat('shop-chat'));
    const clean = saveClean();
    expect(store.get(a.id, OWNER)).toMatchObject({ id: a.id, content: '# Second take', version: 2, stamped: true });
    expect(store.list(OWNER).map((m) => [m.id, m.stamped === true]).sort()).toEqual([[a.id, true], [clean.id, false]].sort());
    expect(store.titleOf(a.id, OWNER)).toBe('Shop report');
    expect(store.history(a.id, OWNER).map((h) => h.version)).toEqual([1]);
    expect(containment.holdsStamp('clean-chat', STAMP)).toBe(false);
  });

  it('deletes a stamped report freely, also where the shell is not isolated', () => {
    const a = saveStamped();
    isolated = false;
    expect(store.delete(a.id, OWNER)).toBe(true);
    expect(store.get(a.id, OWNER)).toBeNull();
    expect(store.listStamped()).toEqual([]);
  });

  it('reads a stamped report where the shell is not isolated', () => {
    const a = saveStamped();
    isolated = false;
    expect(store.get(a.id, OWNER)?.content).toBe('# Sales by product');
  });
});

describe('a chat', () => {
  it('reading a stamped report by its id is contained for its stamp first', () => {
    const a = saveStamped();
    expect(containment.holdsStamp('clean-chat', STAMP)).toBe(false);
    expect(store.get(a.id, chat('clean-chat'))).toMatchObject({ id: a.id, content: '# Sales by product', stamped: true });
    expect(containment.holdsStamp('clean-chat', STAMP)).toBe(true);
  });

  it('reading the versions of a stamped report is contained for its stamp first', () => {
    const a = saveStamped();
    store.save({ id: a.id, title: 'Shop report', content: '# v2', type: 'markdown' }, chat('shop-chat'));
    expect(store.history(a.id, chat('clean-chat')).map((h) => h.version)).toEqual([1]);
    expect(containment.holdsStamp('clean-chat', STAMP)).toBe(true);
  });

  it('sees a stamped report listed only once it holds the stamp, and a list contains nobody', () => {
    const a = saveStamped();
    const clean = saveClean();
    expect(store.list(chat('clean-chat')).map((m) => m.id)).toEqual([clean.id]);
    expect(store.titleOf(a.id, chat('clean-chat'))).toBeUndefined();
    expect(containment.holdsStamp('clean-chat', STAMP)).toBe(false);
    expect(store.list(chat('shop-chat')).map((m) => m.id).sort()).toEqual([a.id, clean.id].sort());
    expect(store.titleOf(a.id, chat('shop-chat'))).toBe('Shop report');
  });

  it('is refused a stamped report whose connection is being erased, and is not contained', () => {
    const a = saveStamped();
    markErasure(X);
    expect(readRefusal(() => store.get(a.id, chat('clean-chat')))).toBe('erasing');
    expect(store.list(chat('shop-chat')).map((m) => m.id)).toEqual([]);
    expect(containment.holdsStamp('clean-chat', STAMP)).toBe(false);
  });

  it('is refused a stamped report where the shell is not isolated', () => {
    const a = saveStamped();
    isolated = false;
    expect(readRefusal(() => store.get(a.id, chat('clean-chat')))).toBe('no_isolation');
    expect(readRefusal(() => store.history(a.id, chat('shop-chat')))).toBe('no_isolation');
    expect(store.list(chat('shop-chat')).map((m) => m.id)).toEqual([]);
    expect(containment.holdsStamp('clean-chat', STAMP)).toBe(false);
  });

  it('is refused a report whose stamp cannot be read; a reader without a chat finds nothing', () => {
    const a = saveStamped();
    const clean = saveClean();
    writeFileSync(join(dir, 'artifacts-contained', 'index.json'), '{ not json');
    store = open();
    expect(store.stampOf(a.id)).toBe('unreadable');
    expect(readRefusal(() => store.get(a.id, chat('clean-chat')))).toBe('unreadable');
    expect(readRefusal(() => store.delete(a.id, chat('clean-chat')))).toBe('unreadable');
    expect(store.get(a.id, HEADLESS)).toBeNull();
    expect(store.delete(a.id, HEADLESS)).toBe(false);
    // The owner is not shown what cannot be told apart; the clean report reads as before.
    expect(store.get(a.id, OWNER)).toBeNull();
    expect(store.get(clean.id, chat('clean-chat'))?.content).toBe('<p>KPIs</p>');
    expect(containment.holdsStamp('clean-chat', STAMP)).toBe(false);
  });

  it('deleting a stamped report is contained for its stamp first, then deletes it', () => {
    const a = saveStamped();
    expect(store.delete(a.id, chat('clean-chat'))).toBe(true);
    expect(containment.holdsStamp('clean-chat', STAMP)).toBe(true);
    expect(store.get(a.id, OWNER)).toBeNull();
  });

  it('deleting a stamped report while its connection is being erased is refused, and nothing goes', () => {
    const a = saveStamped();
    markErasure(X);
    expect(readRefusal(() => store.delete(a.id, chat('clean-chat')))).toBe('erasing');
    expect(store.getStamped(a.id)).not.toBeNull();
  });

  it('deleting a stamped report where the shell is not isolated is refused, and nothing goes', () => {
    const a = saveStamped();
    isolated = false;
    expect(readRefusal(() => store.delete(a.id, chat('shop-chat')))).toBe('no_isolation');
    expect(store.getStamped(a.id)).not.toBeNull();
  });

  it('a chat contained for another connection is contained for the report\'s stamp too, and then deletes it', () => {
    const a = saveStamped();
    expect(store.delete(a.id, chat('other-shop-chat'))).toBe(true);
    expect(containment.holdsStamp('other-shop-chat', STAMP)).toBe(true);
    expect(store.getStamped(a.id)).toBeNull();
  });

  it('a chat the read rule admits is still held to the write rule: one with a connection of unknown host deletes nothing', () => {
    const a = saveStamped();
    containment.contain({ kind: 'thread', id: 'unknown-host-chat' }, Y, STORE_HOST_UNKNOWN);
    let refusal: string = 'none';
    try { store.delete(a.id, chat('unknown-host-chat')); } catch (err: unknown) {
      refusal = err instanceof StampedWriteRefused ? err.refusal : err instanceof StampedReadRefused ? `read:${err.refusal}` : 'other';
    }
    expect(refusal).toBe('host_unknown');
    expect(store.getStamped(a.id)).not.toBeNull();
  });
});

describe('a reader without a chat', () => {
  it('gets for a stamped report what an id that does not exist gets', () => {
    const a = saveStamped();
    store.save({ id: a.id, title: 'Shop report', content: '# v2', type: 'markdown' }, chat('shop-chat'));
    const clean = saveClean();
    for (const id of [a.id, MISSING]) {
      expect(store.get(id, HEADLESS), id).toBeNull();
      expect(store.history(id, HEADLESS), id).toEqual([]);
      expect(store.titleOf(id, HEADLESS), id).toBeUndefined();
      expect(store.delete(id, HEADLESS), id).toBe(false);
    }
    expect(store.list(HEADLESS).map((m) => m.id)).toEqual([clean.id]);
    expect(store.getStamped(a.id)?.content).toBe('# v2');
    expect(store.get(clean.id, HEADLESS)?.content).toBe('<p>KPIs</p>');
  });
});

describe('a bulk rule', () => {
  it('is never taken from a stamped report, which reads as one that does not exist', () => {
    const a = saveStamped('only rows with stock');
    const planner = () => ({ store, ownerPlans: true });
    const fromStamped = (): unknown => judgeRuleFromArtifact({ rule_artifact: a.id }, planner);
    const fromMissing = (): unknown => judgeRuleFromArtifact({ rule_artifact: MISSING }, planner);
    const message = (fn: () => unknown): string => { try { fn(); return 'none'; } catch (err: unknown) { return err instanceof Error ? err.message : 'other'; } };
    expect(message(fromStamped)).toBe(message(fromMissing).replace(MISSING, a.id));
    expect(message(fromStamped)).toBe(`There is no saved artifact ${a.id}.`);
  });

  it('whose source became a stamped id is gone at the run, not read', () => {
    const a = saveStamped('only rows with stock');
    const refusal = judgeRuleSourceChanged({ source: { artifact: a.id, version: 1, sha256: 'x' } }, store);
    expect(refusal?.code).toBe('rule_source_gone');
  });
});

describe('the artifact tools on a stamped report', () => {
  const agentIn = async (threadId: string): Promise<never> => {
    const { OWNER_PRINCIPAL } = await import('./request-principal.js');
    return { principal: OWNER_PRINCIPAL, toolContext: { artifactStore: store }, currentThreadId: threadId } as never;
  };

  it('artifact_list shows a holder the stamped report without a path, and a clean chat not at all', async () => {
    const { artifactListTool } = await import('../tools/builtin/artifact.js');
    const a = saveStamped();
    const holder = await artifactListTool.handler({} as never, await agentIn('shop-chat'));
    expect(holder).toContain(a.id);
    expect(holder).toContain('holds data read through a store connection: no file path; revise it with artifact_save');
    expect(holder).not.toContain('artifacts-contained');
    expect(await artifactListTool.handler({} as never, await agentIn('clean-chat'))).not.toContain(a.id);
    // Listing contained nobody.
    expect(containment.holdsStamp('clean-chat', STAMP)).toBe(false);
  });

  it('artifact_delete answers a refusal with its text and deletes nothing', async () => {
    const { artifactDeleteTool } = await import('../tools/builtin/artifact.js');
    const a = saveStamped();
    isolated = false;
    const out = await artifactDeleteTool.handler({ id: a.id } as never, await agentIn('shop-chat'));
    expect(out).toBe(new StampedReadRefused('no_isolation', 'report').message);
    expect(store.getStamped(a.id)).not.toBeNull();
  });

  it('artifact_delete answers the write rule\'s refusal with its text', async () => {
    const { artifactDeleteTool } = await import('../tools/builtin/artifact.js');
    const a = saveStamped();
    containment.contain({ kind: 'thread', id: 'unknown-host-chat' }, Y, STORE_HOST_UNKNOWN);
    const out = await artifactDeleteTool.handler({ id: a.id } as never, await agentIn('unknown-host-chat'));
    expect(out).toBe(new StampedWriteRefused('host_unknown', 'report').message);
    expect(store.getStamped(a.id)).not.toBeNull();
  });

  it('artifact_history answers a refusal with its text', async () => {
    const { artifactHistoryTool } = await import('../tools/builtin/artifact.js');
    const a = saveStamped();
    isolated = false;
    const out = await artifactHistoryTool.handler({ id: a.id } as never, await agentIn('shop-chat'));
    expect(out).toBe(new StampedReadRefused('no_isolation', 'report').message);
  });
});

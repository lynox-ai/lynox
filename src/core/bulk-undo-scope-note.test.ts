import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EngineDb } from './engine-db.js';
import { BulkLedger } from './bulk-ledger.js';
import type { PlannedTarget } from './bulk-ledger.js';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { runBulkEffect, type TargetWriter } from './bulk-apply.js';
import { formatStatus, undoScopeNote } from '../tools/builtin/bulk.js';

/**
 * What the bulk tools tell the model an undo takes back, held against what an undo of the same run
 * really does. Each sentence is built from the run's state; each test below runs the undo it
 * describes, so a sentence that says more than the undo does fails here.
 */

const ATOMIC = 'This run is atomic, and so is its undo: if even one target was changed since, the undo changes none of them.';
const KEEPS_NEWER = 'a target changed since keeps its newer value';

let dir: string;
let engineDb: EngineDb;
let ledger: BulkLedger;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-bulk-undo-scope-')));
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  ledger = new BulkLedger(engineDb, null);
});

afterEach(() => {
  engineDb.close();
  rmSync(dir, { recursive: true, force: true });
});

/** An in-memory target system: a key holds a text, or is absent. */
function memory(initial: Record<string, string>): { writer: TargetWriter; state: Map<string, string> } {
  const state = new Map(Object.entries(initial));
  return {
    state,
    writer: {
      async read(key) {
        return state.has(key) ? { absent: false, value: state.get(key)! } : { absent: true };
      },
      async write(key, after) {
        if (after.absent) state.delete(key);
        else state.set(key, after.value as string);
        return 'ok';
      },
    },
  };
}

function approve(runId: string): void {
  const total = ledger.getStatus(runId)?.total ?? 0;
  ledger.markSeen(runId, Array.from({ length: total }, (_, i) => i));
  ledger.ackUnsourced(runId, ledger.getPreview(runId).flatMap((t) => (t.unsourcedHash !== undefined ? [{ seq: t.seq, hash: t.unsourcedHash }] : [])));
  const out = ledger.approve(runId, { checksum: ledger.computeChecksum(runId)! });
  if (!out.ok) throw new Error(`approve refused: ${out.reason}`);
}

const deps = (writer: TargetWriter) => ({ ledger, trailFor: () => null, writerFor: () => writer });

/** Record, approve and apply a run over `initial`: k<i> from v<i> to w<i>, plus `created` new keys. */
async function appliedRun(n: number, opts: { atomic?: boolean; created?: number } = {}): Promise<{ runId: string; state: Map<string, string>; writer: TargetWriter }> {
  const initial: Record<string, string> = {};
  const targets: PlannedTarget[] = [];
  for (let i = 0; i < n; i++) {
    const key = `k${String(i)}`;
    initial[key] = `v${String(i)}`;
    targets.push({ key, before: { absent: false, value: `v${String(i)}` }, after: `w${String(i)}` });
  }
  for (let i = 0; i < (opts.created ?? 0); i++) targets.push({ key: `new${String(i)}`, before: { absent: true }, after: `n${String(i)}` });
  const s = ledger.recordDryRun({ createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem', targets, atomic: opts.atomic });
  approve(s.id);
  const { writer, state } = memory(initial);
  expect((await runBulkEffect(s.id, 'bulk_apply', deps(writer))).status).toBe('done');
  return { runId: s.id, state, writer };
}

async function undoOf(runId: string, writer: TargetWriter): Promise<{ id: string; status: string }> {
  const undo = ledger.planUndo(runId);
  if (!undo.ok) throw new Error(undo.reason);
  approve(undo.status.id);
  return { id: undo.status.id, status: (await runBulkEffect(undo.status.id, 'bulk_undo', deps(writer))).status };
}

describe('the undo sentence against the undo it describes', () => {
  it('says an atomic run\'s undo changes none of them when one target changed since, and that undo changes none', async () => {
    const { runId, state, writer } = await appliedRun(4, { atomic: true });
    const note = undoScopeNote(ledger.getStatus(runId)!)!;
    expect(note).toContain(ATOMIC);
    expect(formatStatus(ledger.getStatus(runId)!)).toContain(ATOMIC);
    state.set('k0', 'someone else');
    expect((await undoOf(runId, writer)).status).toBe('aborted');
    // None of the four is back: the one changed since keeps its value, the other three the run's.
    expect([...state.entries()]).toEqual([['k0', 'someone else'], ['k1', 'w1'], ['k2', 'w2'], ['k3', 'w3']]);
  });

  it('says a run that is not atomic keeps only the changed target, and its undo restores the rest', async () => {
    const { runId, state, writer } = await appliedRun(4);
    const note = undoScopeNote(ledger.getStatus(runId)!)!;
    expect(note).not.toContain('atomic');
    expect(note).toContain(KEEPS_NEWER);
    state.set('k0', 'someone else');
    expect((await undoOf(runId, writer)).status).toBe('done');
    expect([...state.entries()]).toEqual([['k0', 'someone else'], ['k1', 'v1'], ['k2', 'v2'], ['k3', 'v3']]);
  });

  it('says an undo removes the targets the run created, and an undo of that undo re-creates them, as each does', async () => {
    const { runId, state, writer } = await appliedRun(1, { created: 1 });
    expect(undoScopeNote(ledger.getStatus(runId)!)).toContain('An undo restores the values this run replaced and removes the targets it created, and only where');
    const undo = await undoOf(runId, writer);
    expect(undo.status).toBe('done');
    expect(state.has('new0')).toBe(false);
    expect(state.get('k0')).toBe('v0');
    // The undo itself removed a target and replaced a value: its own undo puts both back.
    const undoStatus = ledger.getStatus(undo.id)!;
    expect(undoStatus.kind).toBe('undo');
    expect(undoScopeNote(undoStatus)).toContain('An undo restores the values this run replaced and re-creates the targets it removed, and only where');
    expect((await undoOf(undo.id, writer)).status).toBe('done');
    expect(state.get('new0')).toBe('n0');
    expect(state.get('k0')).toBe('w0');
  });

  it('names the provider only for a run on a host, and says nothing once the run is taken back', async () => {
    const { runId, writer } = await appliedRun(2);
    const s = ledger.getStatus(runId)!;
    expect(undoScopeNote(s)).not.toContain('provider');
    expect(undoScopeNote({ ...s, targetSystem: 'http:shop.example.com' })).toContain('what the run\'s changes set off at the provider');
    await undoOf(runId, writer);
    const after = ledger.getStatus(runId)!;
    expect(after.phase).toBe('undone');
    expect(undoScopeNote(after)).toBeNull();
    expect(ledger.planUndo(runId).ok).toBe(false);
  });
});

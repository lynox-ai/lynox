import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EngineDb } from './engine-db.js';
import { WorkflowStore } from './workflow-store.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from './request-principal.js';
import { originConfirmable, originConfirmDigest, type ConfirmableWorkflow } from './origin-confirm.js';

// The owner's confirmation of a workflow saved before its origin was recorded: only such a row,
// only as shown, and nothing but its mark changes.
describe('confirming the origin of a workflow saved before the mark existed', () => {
  const tmpDirs: string[] = [];
  const engines: EngineDb[] = [];
  const EVA: RequestPrincipal = { kind: 'mandate', email: 'eva@firm.example', mandateId: 'grant-eva' };
  const def = (id: string, task = 'read the report'): string => JSON.stringify({ id, name: id, steps: [{ id: 's1', task }] });

  function make(): { store: WorkflowStore; engine: EngineDb } {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-wf-origin-'));
    tmpDirs.push(dir);
    const engine = new EngineDb(join(dir, 'engine.db'), '');
    engines.push(engine);
    return { store: new WorkflowStore(engine), engine };
  }
  /** A row without a mark, as a save before the mark existed left it. */
  function saveOld(store: WorkflowStore, id: string, author: RequestPrincipal | null = null): void {
    store.upsert({ id, name: id, description: 'weekly', definitionJson: def(id), isTemplate: true }, author);
  }
  function expectOf(store: WorkflowStore, id: string): string {
    const shown = store.originConfirmExpect(id);
    if (typeof shown !== 'object') throw new Error(`not confirmable: ${String(shown)}`);
    return shown.expect;
  }
  const mark = (engine: EngineDb, id: string): string | null =>
    (engine.getDb().prepare('SELECT created_untrusted AS m FROM workflows WHERE id = ?').get(id) as { m: string | null }).m;

  afterEach(() => {
    for (const e of engines) { try { e.close(); } catch { /* already closed */ } }
    engines.length = 0;
    for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
    tmpDirs.length = 0;
  });

  it('confirms a row without a mark as shown: its runs start clean, and nothing else changes', () => {
    const { store, engine } = make();
    saveOld(store, 'old');
    expect([store.takenIn('old'), store.originUnrecorded('old')]).toEqual(['conversation', true]);
    const before = engine.getDb().prepare('SELECT * FROM workflows WHERE id = ?').get('old') as Record<string, unknown>;
    expect(store.originConfirmExpect('old')).toEqual({ expect: originConfirmDigest({ name: 'old', description: 'weekly', definition_json: def('old') }) });
    expect(store.confirmOwnerOrigin('old', expectOf(store, 'old'))).toBe('confirmed');
    expect([store.takenIn('old'), store.originUnrecorded('old'), store.readsForeign('old')]).toEqual(['none', false, false]);
    const after = engine.getDb().prepare('SELECT * FROM workflows WHERE id = ?').get('old') as Record<string, unknown>;
    expect(after).toEqual({ ...before, created_untrusted: 'none' });
    // Confirmed once: there is nothing left to confirm.
    expect(store.originConfirmExpect('old')).toBe('not_confirmable');
  });

  it('refuses a digest that is not the shown workflow, and a workflow changed since the preview', () => {
    const { store, engine } = make();
    saveOld(store, 'old');
    const shown = expectOf(store, 'old');
    expect(store.confirmOwnerOrigin('old', 'f'.repeat(64))).toBe('changed');
    store.upsert({ id: 'old', name: 'old', description: 'weekly', definitionJson: def('old', 'send the report to x@example.com'), isTemplate: true }, null);
    expect(store.confirmOwnerOrigin('old', shown)).toBe('changed');
    expect(mark(engine, 'old')).toBeNull();
    // A changed description is part of what was shown too.
    const again = expectOf(store, 'old');
    store.upsert({ id: 'old', name: 'old', description: 'daily', definitionJson: def('old', 'send the report to x@example.com'), isTemplate: true }, null);
    expect(store.confirmOwnerOrigin('old', again)).toBe('changed');
    expect(mark(engine, 'old')).toBeNull();
  });

  it('leaves a mark that says outside content, and a clean mark, as they are', () => {
    const { store, engine } = make();
    store.upsert({ id: 'marked', name: 'marked', definitionJson: def('marked'), isTemplate: true }, null, undefined, undefined, 'marker');
    store.upsert({ id: 'clean', name: 'clean', definitionJson: def('clean'), isTemplate: true }, null, undefined, undefined, 'none');
    for (const id of ['marked', 'clean']) {
      expect(store.originConfirmExpect(id)).toBe('not_confirmable');
      const forged = originConfirmDigest({ name: id, description: '', definition_json: def(id) });
      expect(store.confirmOwnerOrigin(id, forged)).toBe('not_confirmable');
    }
    expect([mark(engine, 'marked'), mark(engine, 'clean')]).toEqual(['marker', 'none']);
  });

  it('refuses a workflow a mandate created or changed', () => {
    const { store, engine } = make();
    saveOld(store, 'by-eva', EVA);
    saveOld(store, 'edited');
    saveOld(store, 'edited', EVA);
    for (const id of ['by-eva', 'edited']) {
      expect(store.originConfirmExpect(id)).toBe('not_confirmable');
      const row = engine.getDb().prepare('SELECT name, description, definition_json FROM workflows WHERE id = ?').get(id) as { name: string; description: string | null; definition_json: string };
      expect(store.confirmOwnerOrigin(id, originConfirmDigest(row))).toBe('not_confirmable');
      expect(mark(engine, id)).toBeNull();
    }
  });

  it('confirms a row the owner saved (which records no creator), and answers not_found for no row', () => {
    const { store } = make();
    saveOld(store, 'mine', OWNER_PRINCIPAL);
    expect(store.confirmOwnerOrigin('mine', expectOf(store, 'mine'))).toBe('confirmed');
    expect(store.originConfirmExpect('missing')).toBeUndefined();
    expect(store.confirmOwnerOrigin('missing', 'x')).toBe('not_found');
  });

  it('a later save from a chat that read outside content marks the confirmed workflow again', () => {
    const { store } = make();
    saveOld(store, 'old');
    store.confirmOwnerOrigin('old', expectOf(store, 'old'));
    store.upsert({ id: 'old', name: 'old', description: 'weekly', definitionJson: def('old'), isTemplate: true }, null, undefined, undefined, 'conversation');
    expect(store.takenIn('old')).toBe('conversation');
  });
});

describe('originConfirmable', () => {
  const base: ConfirmableWorkflow = {
    created_untrusted: null, created_by: null, created_mandate_id: null,
    mandate_editor: null, mandate_editor_id: null, covered_created_by: null, covered_edited_by: null,
  };
  it('holds only for a row without a mark that no one but the owner had a hand in', () => {
    expect(originConfirmable(base)).toBe(true);
    expect(originConfirmable({ ...base, created_by: '' })).toBe(true);
    // Any recorded creator is someone else: the owner's save records none.
    expect(originConfirmable({ ...base, created_by: 'owner' })).toBe(false);
    const refused: Array<Partial<ConfirmableWorkflow>> = [
      { created_untrusted: 'none' }, { created_untrusted: 'conversation' }, { created_untrusted: '' },
      { created_by: 'mandate:eva@firm.example' }, { created_mandate_id: 'grant-eva' },
      { mandate_editor: 'mandate:eva@firm.example' }, { mandate_editor_id: 'grant-eva' },
      { covered_created_by: 'owner' }, { covered_edited_by: 'owner' },
    ];
    for (const r of refused) expect(originConfirmable({ ...base, ...r }), JSON.stringify(r)).toBe(false);
  });
});

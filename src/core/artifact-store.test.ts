import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, utimesSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ArtifactStore } from './artifact-store.js';

describe('ArtifactStore', () => {
  let dir: string;
  let store: ArtifactStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-artifacts-'));
    store = new ArtifactStore(dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('creates an artifact at version 1', () => {
    const a = store.save({ title: 'Doc', content: '# hi', type: 'markdown' }, { kind: 'owner' });
    expect(a.version).toBe(1);
    expect(store.get(a.id, { kind: 'owner' })?.version).toBe(1);
  });

  it('bumps version on every update via save(id)', () => {
    const a = store.save({ title: 'Doc', content: 'v1' }, { kind: 'owner' });
    const b = store.save({ id: a.id, title: 'Doc', content: 'v2' }, { kind: 'owner' });
    expect(b.version).toBe(2);
    const c = store.save({ id: a.id, title: 'Doc', content: 'v3' }, { kind: 'owner' });
    expect(c.version).toBe(3);
  });

  it('titleOf gives the title of an indexed artifact whose file is there, and nothing else', () => {
    const a = store.save({ title: 'angebot-brunner.md', content: '<p>x</p>' }, { kind: 'owner' });
    expect(store.titleOf(a.id, { kind: 'owner' })).toBe('angebot-brunner.md');
    store.save({ id: a.id, title: 'angebot-brunner-v2.md', content: '<p>y</p>' }, { kind: 'owner' });
    expect(store.titleOf(a.id, { kind: 'owner' })).toBe('angebot-brunner-v2.md');
    // Nothing the index has not: not a made-up id, and not a file that lies there without an entry.
    writeFileSync(join(dir, 'deadbeef.html'), '<p>z</p>');
    for (const id of ['../index', '..%2Fx', 'ZZZZZZZZ', '', 'deadbeef']) expect(store.titleOf(id, { kind: 'owner' }), id).toBeUndefined();
    // The file removed behind the index's back.
    rmSync(store.pathFor(a.id));
    expect(store.titleOf(a.id, { kind: 'owner' })).toBeUndefined();
  });

  it('titleOf gives no title for an index entry whose id is not an artifact id', () => {
    // The index is a file the agent's file tools can reach; an entry put there by hand with an id
    // that is not one is not named, even where the file that id would name is there.
    const inner = join(dir, 'store');
    const first = new ArtifactStore(inner);
    const a = first.save({ title: 'real.md', content: '<p>x</p>' }, { kind: 'owner' });
    writeFileSync(join(inner, 'ZZZZZZZZ.html'), '<p>y</p>');
    writeFileSync(join(dir, 'escape.html'), '<p>z</p>');
    const index = JSON.parse(readFileSync(join(inner, 'index.json'), 'utf-8')) as Array<Record<string, unknown>>;
    index.push({ ...index[0], id: 'ZZZZZZZZ', title: 'planted.md' }, { ...index[0], id: '../escape', title: 'outside.md' });
    writeFileSync(join(inner, 'index.json'), JSON.stringify(index));
    const reopened = new ArtifactStore(inner);
    expect(reopened.titleOf(a.id, { kind: 'owner' })).toBe('real.md');
    expect(reopened.titleOf('ZZZZZZZZ', { kind: 'owner' })).toBeUndefined();
    expect(reopened.titleOf('../escape', { kind: 'owner' })).toBeUndefined();
  });

  it('pathFor returns the content file path the agent can edit', () => {
    const a = store.save({ title: 'Doc', content: 'body' }, { kind: 'owner' });
    const p = store.pathFor(a.id);
    expect(p).toBe(join(dir, `${a.id}.html`));
    expect(readFileSync(p, 'utf-8')).toBe('body');
  });

  it('reconcile() bumps version + updatedAt when the file is edited externally', () => {
    const a = store.save({ title: 'Doc', content: 'original' }, { kind: 'owner' });
    const p = store.pathFor(a.id);

    // Simulate an edit via the standard file tools / bash, with a future mtime.
    writeFileSync(p, 'edited by file tool', 'utf-8');
    const future = new Date(Date.now() + 60_000);
    utimesSync(p, future, future);

    const got = store.get(a.id, { kind: 'owner' });
    expect(got?.content).toBe('edited by file tool');
    expect(got?.version).toBe(2); // 1 (create) → 2 (external edit)
    // list() also reflects it without a second bump (idempotent)
    expect(store.list({ kind: 'owner' }).find(m => m.id === a.id)?.version).toBe(2);
  });

  it('adopts orphan <id>.html files dropped in directly', () => {
    const orphanId = 'abcdef12';
    writeFileSync(join(dir, `${orphanId}.html`), '<p>dropped in</p>', 'utf-8');
    const listed = store.list({ kind: 'owner' });
    const adopted = listed.find(m => m.id === orphanId);
    expect(adopted).toBeDefined();
    expect(adopted?.version).toBe(1);
    expect(store.get(orphanId, { kind: 'owner' })?.content).toBe('<p>dropped in</p>');
  });

  it('backs up the previous content and reports overwrite info on update', () => {
    const a = store.save({ title: 'Deck', content: 'A'.repeat(1000) }, { kind: 'owner' });
    expect(a.overwrite).toBeUndefined(); // create → no overwrite

    const b = store.save({ id: a.id, title: 'Deck', content: 'B'.repeat(1200) }, { kind: 'owner' });
    expect(b.overwrite).toBeDefined();
    expect(b.overwrite?.previousVersion).toBe(1);
    expect(b.overwrite?.previousBytes).toBe(1000);
    expect(b.overwrite?.newBytes).toBe(1200);
    expect(b.overwrite?.significant).toBe(false); // grew, not a destructive shrink
    // Prior content recoverable from the snapshotted version (in versions/).
    expect(readFileSync(b.overwrite!.backupPath, 'utf-8')).toBe('A'.repeat(1000));
    expect(b.overwrite!.backupPath).toContain('versions');
    expect(b.overwrite!.backupPath).toContain(`${a.id}.v1.html`); // the replaced version
  });

  it('flags a destructive shrink (content <50% of prior) as significant', () => {
    const a = store.save({ title: 'Deck', content: 'X'.repeat(2000) }, { kind: 'owner' });
    const b = store.save({ id: a.id, title: 'Deck', content: 'tiny' }, { kind: 'owner' });
    expect(b.overwrite?.significant).toBe(true);
    // The good prior version is still recoverable.
    expect(readFileSync(b.overwrite!.backupPath, 'utf-8')).toBe('X'.repeat(2000));
  });

  it('does not adopt version snapshots as phantom artifacts', () => {
    const a = store.save({ title: 'Doc', content: 'one' }, { kind: 'owner' });
    store.save({ id: a.id, title: 'Doc', content: 'two' }, { kind: 'owner' });
    // The versions/ subdir + its files are invisible to the orphan scan.
    expect(store.list({ kind: 'owner' }).filter(m => m.id === a.id)).toHaveLength(1);
    expect(store.list({ kind: 'owner' })).toHaveLength(1);
  });

  it('keeps a version history and restores a prior version (itself reversible)', () => {
    const a = store.save({ title: 'Doc', content: 'v1-content' }, { kind: 'owner' });        // v1
    store.save({ id: a.id, title: 'Doc', content: 'v2-content' }, { kind: 'owner' });        // v2 (snapshots v1)
    store.save({ id: a.id, title: 'Doc', content: 'v3-content' }, { kind: 'owner' });        // v3 (snapshots v2)
    expect(store.get(a.id, { kind: 'owner' })?.version).toBe(3);

    const hist = store.history(a.id, { kind: 'owner' });
    expect(hist.map(h => h.version)).toEqual([2, 1]); // newest-first, prior versions only
    expect(hist[0]).toMatchObject({ version: 2 });
    expect(typeof hist[0]!.bytes).toBe('number');
    expect(hist[0]!.savedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // Restore v1: content comes back AND the restore is a new version (the
    // current v3 is snapshotted first, so restore is reversible).
    const restored = store.restore(a.id, 1, { kind: 'owner' });
    expect(restored?.content).toBe('v1-content');
    expect(restored?.version).toBe(4);
    expect(store.get(a.id, { kind: 'owner' })?.content).toBe('v1-content');
    // v3 was snapshotted during the restore → now in history.
    expect(store.history(a.id, { kind: 'owner' }).map(h => h.version)).toEqual([3, 2, 1]);

    expect(store.restore(a.id, 99, { kind: 'owner' })).toBeNull(); // missing version
    expect(store.restore('ffffffff', 1, { kind: 'owner' })).toBeNull(); // missing artifact
  });

  it('prunes the version ring to the newest MAX_VERSIONS (10)', () => {
    const a = store.save({ title: 'Doc', content: 'gen-0' }, { kind: 'owner' });
    for (let i = 1; i <= 14; i++) store.save({ id: a.id, title: 'Doc', content: `gen-${i}` }, { kind: 'owner' });
    // 15 total saves → 14 prior versions exist, but only the newest 10 kept.
    const versions = store.history(a.id, { kind: 'owner' }).map(h => h.version);
    expect(versions).toHaveLength(10);
    expect(versions[0]).toBe(14);  // newest prior
    expect(versions[versions.length - 1]).toBe(5); // oldest kept (14..5)
    // The load-bearing contract: a pruned-away version is genuinely gone.
    expect(store.restore(a.id, 4, { kind: 'owner' })).toBeNull(); // v4 was pruned
    expect(store.restore(a.id, 5, { kind: 'owner' })?.content).toBe('gen-4'); // v5 (kept) restores its content
  });

  it('removes version snapshots when the artifact is deleted', () => {
    const a = store.save({ title: 'Doc', content: 'one' }, { kind: 'owner' });
    store.save({ id: a.id, title: 'Doc', content: 'two' }, { kind: 'owner' });
    expect(store.history(a.id, { kind: 'owner' })).toHaveLength(1);
    store.delete(a.id, { kind: 'owner' });
    expect(store.history(a.id, { kind: 'owner' })).toHaveLength(0);
  });

  it('normalizes legacy index entries without a version field to 1', () => {
    const a = store.save({ title: 'Doc', content: 'x' }, { kind: 'owner' });
    // Rewrite index.json stripping the version field (legacy shape).
    const indexPath = join(dir, 'index.json');
    const legacy = (JSON.parse(readFileSync(indexPath, 'utf-8')) as Array<Record<string, unknown>>)
      .map(({ version, ...rest }) => rest);
    writeFileSync(indexPath, JSON.stringify(legacy), 'utf-8');

    const reloaded = new ArtifactStore(dir);
    expect(reloaded.get(a.id, { kind: 'owner' })?.version).toBe(1);
  });

  it('reads an index entry that names a run, written by an older version or by hand, without the run', () => {
    const a = store.save({ title: 'Doc', content: 'x' }, { kind: 'owner' });
    const indexPath = join(dir, 'index.json');
    const named = (JSON.parse(readFileSync(indexPath, 'utf-8')) as Array<Record<string, unknown>>)
      .map((e) => ({ ...e, runId: '0b6f9a52-1c1e-4d43-9b7e-2f0b1c9d8e11' }));
    writeFileSync(indexPath, JSON.stringify(named), 'utf-8');

    const reloaded = new ArtifactStore(dir);
    expect(reloaded.get(a.id, { kind: 'owner' })?.title).toBe('Doc');
    expect('runId' in reloaded.get(a.id, { kind: 'owner' })!).toBe(false);
    expect('runId' in reloaded.list({ kind: 'owner' })[0]!).toBe(false);
    // The next write of the index leaves it out too.
    reloaded.save({ id: a.id, title: 'Doc', content: 'y' }, { kind: 'owner' });
    expect(readFileSync(indexPath, 'utf-8')).not.toContain('runId');
  });

  it('honors a well-formed supplied id when the artifact is not yet in the index', () => {
    // An intended UPDATE to an id the store has never seen must NOT silently
    // fork a divergent random-id duplicate — it creates AT that id, so a retry
    // updates the same artifact (idempotent) instead of spawning a second one.
    const wanted = 'a1b2c3d4';
    const created = store.save({ id: wanted, title: 'Doc', content: 'v1' }, { kind: 'owner' });
    expect(created.id).toBe(wanted);
    expect(created.version).toBe(1);
    expect(store.get(wanted, { kind: 'owner' })?.content).toBe('v1');

    // Same id again → update in place, no duplicate.
    const updated = store.save({ id: wanted, title: 'Doc', content: 'v2' }, { kind: 'owner' });
    expect(updated.id).toBe(wanted);
    expect(updated.version).toBe(2);
    expect(store.list({ kind: 'owner' })).toHaveLength(1);
  });

  it('falls back to a generated id when the supplied id is not well-formed', () => {
    // A malformed id can't be used as a content-file name (SAFE_ID guards path
    // traversal), so the store mints a safe random id rather than throwing.
    const a = store.save({ id: '../../etc/passwd', title: 'Doc', content: 'x' }, { kind: 'owner' });
    expect(a.id).not.toBe('../../etc/passwd');
    expect(a.id).toMatch(/^[a-f0-9]{8}$/);
    expect(store.get(a.id, { kind: 'owner' })?.content).toBe('x');
  });
});

describe('ArtifactStore — lostOnSave marks a file that holds the save placeholder', () => {
  // The engine's placeholder as a damaged file holds it (measured on a real instance: 176 bytes).
  const PH = '[evicted after successful save — 5251 chars. The artifact is persisted; its id and file path are in the tool result below. read_file that path if you need the content again.]';
  let dir: string;
  let store: ArtifactStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-artifacts-lost-'));
    store = new ArtifactStore(dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const listed = (id: string) => store.list({ kind: 'owner' }).find(a => a.id === id);
  const LIMIT = 2048;
  // The store refuses to save the placeholder, so a damaged file is made the way it arrived on an
  // instance before that: written over a saved artifact.
  const damaged = (opts: { title: string; content: string; type?: 'markdown' }) => {
    const a = store.save({ ...opts, content: 'x' }, { kind: 'owner' });
    writeFileSync(store.pathFor(a.id), opts.content);
    return a;
  };

  it('marks the damaged artifact in list() and get(), and not the fine one', () => {
    const lost = damaged({ title: 'Pitch', content: PH, type: 'markdown' });
    const under = damaged({ title: 'Under a heading', content: `# Pitch\n\n${PH}\n`, type: 'markdown' });
    const fine = store.save({ title: 'Fine', content: '# A real document', type: 'markdown' }, { kind: 'owner' });
    expect(listed(lost.id)?.lostOnSave).toBe(true);
    expect(listed(under.id)?.lostOnSave).toBe(true);
    expect(listed(fine.id)?.lostOnSave).toBeUndefined();
    expect(store.get(lost.id, { kind: 'owner' })?.lostOnSave).toBe(true);
    expect(store.get(under.id, { kind: 'owner' })?.lostOnSave).toBe(true);
    expect(store.get(fine.id, { kind: 'owner' })?.lostOnSave).toBeUndefined();
  });

  it('does not mark a file larger than a placeholder can leave, and the edge is inclusive', () => {
    // A document that quotes the placeholder is still a document: the notice would hide it and
    // say "only a placeholder was stored", which is false.
    const pad = (n: number) => `${PH}\n${'x'.repeat(n - Buffer.byteLength(PH) - 1)}`;
    const atEdge = damaged({ title: 'Edge', content: pad(LIMIT) });
    const over = damaged({ title: 'Over', content: pad(LIMIT + 1) });
    expect(Buffer.byteLength(store.get(atEdge.id, { kind: 'owner' })!.content)).toBe(LIMIT);
    expect(listed(atEdge.id)?.lostOnSave).toBe(true);
    expect(store.get(atEdge.id, { kind: 'owner' })?.lostOnSave).toBe(true);
    expect(listed(over.id)?.lostOnSave).toBeUndefined();
    expect(store.get(over.id, { kind: 'owner' })?.lostOnSave).toBeUndefined();
  });

  it('list() and get() agree on a file that is not valid UTF-8', () => {
    // Decoding turns each invalid byte into U+FFFD (3 bytes), so the string is longer than the file.
    const a = store.save({ title: 'Edge', content: 'x' }, { kind: 'owner' });
    const p = store.pathFor(a.id);
    const head = Buffer.from(`${PH}\n`);
    writeFileSync(p, Buffer.concat([head, Buffer.alloc(LIMIT - head.length - 2, 0x78), Buffer.from([0xff, 0xfe])]));
    expect(statSync(p).size).toBe(LIMIT);
    expect(listed(a.id)?.lostOnSave).toBe(true);
    expect(store.get(a.id, { kind: 'owner' })?.lostOnSave).toBe(true);
  });

  it('never writes the mark into index.json', () => {
    const lost = damaged({ title: 'Pitch', content: PH });
    store.list({ kind: 'owner' });
    store.get(lost.id, { kind: 'owner' });
    store.save({ title: 'Other', content: 'x' }, { kind: 'owner' });
    expect(readFileSync(join(dir, 'index.json'), 'utf-8')).not.toContain('lostOnSave');
  });

  it('reads a file again when its size changes at the same mtime', () => {
    const a = store.save({ title: 'Doc', content: '# A real document' }, { kind: 'owner' });
    const p = store.pathFor(a.id);
    // Whole seconds, set before the first read and again after the write: a mtime read back
    // through `statSync().mtime` loses its sub-millisecond part and would not be the same.
    const t = Math.floor(Date.now() / 1000) - 100;
    utimesSync(p, t, t);
    expect(listed(a.id)?.lostOnSave).toBeUndefined();
    writeFileSync(p, PH);
    utimesSync(p, t, t);
    expect(statSync(p).mtimeMs).toBe(t * 1000);
    expect(listed(a.id)?.lostOnSave).toBe(true);
  });

  it('reads a file again when its mtime changes at the same size', () => {
    const fine = 'y'.repeat(Buffer.byteLength(PH));
    const a = store.save({ title: 'Doc', content: fine }, { kind: 'owner' });
    const p = store.pathFor(a.id);
    expect(listed(a.id)?.lostOnSave).toBeUndefined();
    writeFileSync(p, PH);
    const later = new Date(Date.now() + 5000);
    utimesSync(p, later, later);
    expect(listed(a.id)?.lostOnSave).toBe(true);
    // And back: a repaired file loses the mark.
    writeFileSync(p, fine);
    const later2 = new Date(Date.now() + 10000);
    utimesSync(p, later2, later2);
    expect(listed(a.id)?.lostOnSave).toBeUndefined();
  });
});

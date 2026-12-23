import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ArtifactFileRefusedError, ArtifactStore, ArtifactVersionRefusedError } from './artifact-store.js';

/**
 * The store reaches its files through an open handle on its directory: a link put into the
 * directory is neither written through nor read through, and a content file with a second name
 * is not written. Each case has a control with an ordinary file.
 */

let dir: string;
let outside: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-store-links-')));
  outside = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-store-out-')));
  writeFileSync(join(outside, 'secret.txt'), 'SECRET\n');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const refusalOf = (run: () => unknown): ArtifactFileRefusedError | null => {
  try { run(); } catch (err) { if (err instanceof ArtifactFileRefusedError) return err; throw err; }
  return null;
};

/** Every file below `root`, with its content, so a test can say no copy of a text landed there. */
function contents(root: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(root)) {
    const p = join(root, name);
    const st = lstatSync(p);
    if (st.isDirectory()) out.push(...contents(p));
    else if (st.isFile()) out.push(readFileSync(p, 'utf-8'));
  }
  return out;
}

describe('an update by id', () => {
  it('control: writes an ordinary content file and keeps the prior content as a version', () => {
    const store = new ArtifactStore(dir);
    const a = store.save({ title: 't', content: 'first' }, { kind: 'owner' });
    const b = store.save({ id: a.id, title: 't', content: 'second' }, { kind: 'owner' });
    expect(readFileSync(join(dir, `${a.id}.html`), 'utf-8')).toBe('second');
    expect(readFileSync(b.overwrite!.backupPath, 'utf-8')).toBe('first');
    expect(b.version).toBe(2);
  });

  it('refuses a link at the content file, writes nothing through it, copies nothing from it, and leaves the entry as it was', () => {
    const store = new ArtifactStore(dir);
    const a = store.save({ title: 't', content: 'first' }, { kind: 'owner' });
    rmSync(join(dir, `${a.id}.html`));
    symlinkSync(join(outside, 'secret.txt'), join(dir, `${a.id}.html`));
    const err = refusalOf(() => store.save({ id: a.id, title: 'changed', content: 'second' }, { kind: 'owner' }));
    expect(err?.reason).toBe('link');
    expect(err?.path).toBe(join(dir, `${a.id}.html`));
    expect(err?.message).toBe(`${join(dir, `${a.id}.html`)}: a link on the way to the file is not followed; nothing was written`);
    expect(readFileSync(join(outside, 'secret.txt'), 'utf-8')).toBe('SECRET\n');
    // The prior content was read through the handle, so the link's target was not snapshotted.
    expect(contents(dir).some(c => c.includes('SECRET'))).toBe(false);
    const meta = new ArtifactStore(dir).list({ kind: 'owner' }).find(m => m.id === a.id);
    expect(meta?.version).toBe(1);
    expect(meta?.title).toBe('t');
  });

  it('refuses a content file with a second name and leaves the other name as it was', () => {
    const store = new ArtifactStore(dir);
    const a = store.save({ title: 't', content: 'first' }, { kind: 'owner' });
    linkSync(join(dir, `${a.id}.html`), join(outside, 'second.html'));
    const err = refusalOf(() => store.save({ id: a.id, title: 't', content: 'second' }, { kind: 'owner' }));
    expect(err?.reason).toBe('second-name');
    expect(err?.message).toBe(`${join(dir, `${a.id}.html`)} has more than one name (a hard link); nothing was written`);
    expect(readFileSync(join(outside, 'second.html'), 'utf-8')).toBe('first');
  });
});

describe('a file with a second name outside is not read', () => {
  it('by the snapshot before an update, so its content lands in no version', () => {
    const store = new ArtifactStore(dir);
    const a = store.save({ title: 't', content: 'first' }, { kind: 'owner' });
    rmSync(join(dir, `${a.id}.html`));
    linkSync(join(outside, 'secret.txt'), join(dir, `${a.id}.html`));
    expect(refusalOf(() => store.save({ id: a.id, title: 't', content: 'second' }, { kind: 'owner' }))?.reason).toBe('second-name');
    expect(contents(join(dir)).filter(c => c.includes('SECRET'))).toEqual(['SECRET\n']); // the linked file itself only
    expect(readFileSync(join(outside, 'secret.txt'), 'utf-8')).toBe('SECRET\n');
  });

  it('by a restore of a version with a second name', () => {
    const store = new ArtifactStore(dir);
    const a = store.save({ title: 't', content: 'first' }, { kind: 'owner' });
    mkdirSync(join(dir, 'versions'));
    linkSync(join(outside, 'secret.txt'), join(dir, 'versions', `${a.id}.v3.html`));
    expect(() => store.restore(a.id, 3, { kind: 'owner' })).toThrow(ArtifactVersionRefusedError);
    expect(readFileSync(join(dir, `${a.id}.html`), 'utf-8')).toBe('first');
  });

  it('by get', () => {
    const store = new ArtifactStore(dir);
    const a = store.save({ title: 't', content: 'first' }, { kind: 'owner' });
    rmSync(join(dir, `${a.id}.html`));
    linkSync(join(outside, 'secret.txt'), join(dir, `${a.id}.html`));
    expect(store.get(a.id, { kind: 'owner' })).toBeNull();
  });
});

describe('the index', () => {
  it('control: is written as a regular file', () => {
    new ArtifactStore(dir).save({ title: 't', content: 'x' }, { kind: 'owner' });
    expect(lstatSync(join(dir, 'index.json')).isFile()).toBe(true);
  });

  it('replaces a link at index.json instead of writing through it', () => {
    symlinkSync(join(outside, 'secret.txt'), join(dir, 'index.json'));
    const store = new ArtifactStore(dir);
    store.save({ title: 't', content: 'x' }, { kind: 'owner' });
    expect(readFileSync(join(outside, 'secret.txt'), 'utf-8')).toBe('SECRET\n');
    expect(lstatSync(join(dir, 'index.json')).isFile()).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, 'index.json'), 'utf-8'))).toHaveLength(1);
  });

  it('is not read through a link', () => {
    writeFileSync(join(outside, 'index.json'), JSON.stringify([{ id: 'abcdef12', title: 'planted', description: '', type: 'html', createdAt: '', updatedAt: '', threadId: '', version: 1 }]));
    symlinkSync(join(outside, 'index.json'), join(dir, 'index.json'));
    expect(new ArtifactStore(dir).list({ kind: 'owner' })).toEqual([]);
  });
});

describe('versions', () => {
  it('replaces a link at a version file instead of writing through it', () => {
    const store = new ArtifactStore(dir);
    const a = store.save({ title: 't', content: 'first' }, { kind: 'owner' });
    mkdirSync(join(dir, 'versions'));
    symlinkSync(join(outside, 'secret.txt'), join(dir, 'versions', `${a.id}.v1.html`));
    store.save({ id: a.id, title: 't', content: 'second' }, { kind: 'owner' });
    expect(readFileSync(join(outside, 'secret.txt'), 'utf-8')).toBe('SECRET\n');
    expect(lstatSync(join(dir, 'versions', `${a.id}.v1.html`)).isFile()).toBe(true);
    expect(readFileSync(join(dir, 'versions', `${a.id}.v1.html`), 'utf-8')).toBe('first');
  });

  it('writes no version into a linked versions folder and prunes nothing there', () => {
    const store = new ArtifactStore(dir);
    const a = store.save({ title: 't', content: 'v1' }, { kind: 'owner' });
    // Files there named like this artifact's versions: pruning by name would remove some.
    for (let n = 1; n <= 12; n++) writeFileSync(join(outside, `${a.id}.v${n}.html`), `kept ${n}`);
    symlinkSync(outside, join(dir, 'versions'));
    for (let n = 2; n <= 4; n++) store.save({ id: a.id, title: 't', content: `v${n}` }, { kind: 'owner' });
    expect(readFileSync(join(dir, `${a.id}.html`), 'utf-8')).toBe('v4');
    const left = readdirSync(outside).sort();
    expect(left).toHaveLength(13);
    for (let n = 1; n <= 12; n++) expect(readFileSync(join(outside, `${a.id}.v${n}.html`), 'utf-8')).toBe(`kept ${n}`);
    expect(store.history(a.id, { kind: 'owner' })).toEqual([]);
  });

  it('control: prunes its own versions beyond the ring', () => {
    const store = new ArtifactStore(dir);
    const a = store.save({ title: 't', content: 'v1' }, { kind: 'owner' });
    for (let n = 2; n <= 13; n++) store.save({ id: a.id, title: 't', content: `v${n}` }, { kind: 'owner' });
    expect(readdirSync(join(dir, 'versions'))).toHaveLength(10);
  });

  it('restores no version that is a link, and copies nothing from its target', () => {
    const store = new ArtifactStore(dir);
    const a = store.save({ title: 't', content: 'first' }, { kind: 'owner' });
    mkdirSync(join(dir, 'versions'));
    symlinkSync(join(outside, 'secret.txt'), join(dir, 'versions', `${a.id}.v3.html`));
    expect(() => store.restore(a.id, 3, { kind: 'owner' })).toThrow(ArtifactVersionRefusedError);
    expect(readFileSync(join(dir, `${a.id}.html`), 'utf-8')).toBe('first');
    expect(contents(dir).some(c => c.includes('SECRET'))).toBe(false);
  });

  it('control: restores an ordinary version', () => {
    const store = new ArtifactStore(dir);
    const a = store.save({ title: 't', content: 'first' }, { kind: 'owner' });
    store.save({ id: a.id, title: 't', content: 'second' }, { kind: 'owner' });
    expect(store.restore(a.id, 1, { kind: 'owner' })?.content).toBe('first');
  });
});

describe('reading an artifact', () => {
  it('returns nothing for a content file that is a link', () => {
    const store = new ArtifactStore(dir);
    const a = store.save({ title: 't', content: 'first' }, { kind: 'owner' });
    rmSync(join(dir, `${a.id}.html`));
    symlinkSync(join(outside, 'secret.txt'), join(dir, `${a.id}.html`));
    expect(store.get(a.id, { kind: 'owner' })).toBeNull();
  });

  it('control: returns an ordinary artifact', () => {
    const store = new ArtifactStore(dir);
    const a = store.save({ title: 't', content: 'first' }, { kind: 'owner' });
    expect(store.get(a.id, { kind: 'owner' })?.content).toBe('first');
  });
});

describe('a new artifact under an id the index does not hold', () => {
  it('refuses a link at its file and adds no entry', () => {
    symlinkSync(join(outside, 'secret.txt'), join(dir, 'abcdef12.html'));
    const store = new ArtifactStore(dir);
    expect(refusalOf(() => store.save({ id: 'abcdef12', title: 't', content: 'x' }, { kind: 'owner' }))?.reason).toBe('link');
    expect(readFileSync(join(outside, 'secret.txt'), 'utf-8')).toBe('SECRET\n');
    expect(store.list({ kind: 'owner' }).some(m => m.id === 'abcdef12')).toBe(false);
    store.save({ title: 'other', content: 'y' }, { kind: 'owner' }); // writes the index
    expect(new ArtifactStore(dir).list({ kind: 'owner' }).map(m => m.title)).toEqual(['other']);
  });
});

describe('a new artifact', () => {
  it('is created with the mode a write by name gives it', () => {
    const umask = process.umask();
    const a = new ArtifactStore(dir).save({ title: 't', content: 'x' }, { kind: 'owner' });
    expect(statSync(join(dir, `${a.id}.html`)).mode & 0o777).toBe(0o666 & ~umask);
    expect(statSync(join(dir, 'index.json')).mode & 0o777).toBe(0o666 & ~umask);
  });
});

describe('a store directory that is itself a link', () => {
  it('works through the directory it resolved to when it was made', () => {
    const real = join(outside, 'real-artifacts');
    mkdirSync(real);
    const linked = join(dir, 'artifacts');
    symlinkSync(real, linked);
    const a = new ArtifactStore(linked).save({ title: 't', content: 'x' }, { kind: 'owner' });
    expect(readFileSync(join(real, `${a.id}.html`), 'utf-8')).toBe('x');
  });
});

describe('the held handle on the store directory', () => {
  it('stays with the directory when a folder above it is swapped for a link', () => {
    const base = join(dir, 'data');
    mkdirSync(join(base, 'artifacts'), { recursive: true });
    mkdirSync(join(outside, 'artifacts'));
    const store = new ArtifactStore(join(base, 'artifacts'));
    renameSync(base, join(dir, 'data.old'));
    symlinkSync(outside, base);
    const a = store.save({ title: 't', content: 'x' }, { kind: 'owner' });
    expect(readdirSync(join(outside, 'artifacts'))).toEqual([]);
    expect(readFileSync(join(dir, 'data.old', 'artifacts', `${a.id}.html`), 'utf-8')).toBe('x');
  });

  it('deletes in the directory it holds, not through a folder above it swapped for a link', () => {
    const base = join(dir, 'data');
    mkdirSync(join(base, 'artifacts'), { recursive: true });
    mkdirSync(join(outside, 'artifacts'));
    const store = new ArtifactStore(join(base, 'artifacts'));
    const a = store.save({ title: 't', content: 'x' }, { kind: 'owner' });
    writeFileSync(join(outside, 'artifacts', `${a.id}.html`), 'kept');
    renameSync(base, join(dir, 'data.old'));
    symlinkSync(outside, base);
    expect(store.delete(a.id, { kind: 'owner' })).toBe(true);
    expect(readFileSync(join(outside, 'artifacts', `${a.id}.html`), 'utf-8')).toBe('kept');
    expect(existsSync(join(dir, 'data.old', 'artifacts', `${a.id}.html`))).toBe(false);
  });

  it('opens the directory again when it was deleted, and writes there', () => {
    const store = new ArtifactStore(join(dir, 'artifacts'));
    store.save({ title: 'before', content: 'x' }, { kind: 'owner' });
    rmSync(join(dir, 'artifacts'), { recursive: true, force: true });
    const a = store.save({ title: 'after', content: 'y' }, { kind: 'owner' });
    expect(readFileSync(join(dir, 'artifacts', `${a.id}.html`), 'utf-8')).toBe('y');
  });

  it('refuses, and keeps refusing, when a link stands where the deleted directory was', () => {
    const store = new ArtifactStore(join(dir, 'artifacts'));
    store.save({ title: 'before', content: 'x' }, { kind: 'owner' });
    rmSync(join(dir, 'artifacts'), { recursive: true, force: true });
    mkdirSync(join(outside, 'planted'));
    symlinkSync(join(outside, 'planted'), join(dir, 'artifacts'));
    // Twice: the second attempt must meet the same refusal, not a descriptor closed by the first.
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(() => store.save({ title: 'after', content: 'y' }, { kind: 'owner' })).toThrow(/artifacts is a symlink/);
    }
    expect(readdirSync(join(outside, 'planted'))).toEqual([]);
  });

  it('after the erasure, forgetAll writes to the directory again', () => {
    const store = new ArtifactStore(join(dir, 'artifacts'));
    store.save({ title: 'before', content: 'x' }, { kind: 'owner' });
    rmSync(join(dir, 'artifacts'), { recursive: true, force: true });
    store.forgetAll();
    const a = store.save({ title: 'after', content: 'y' }, { kind: 'owner' });
    expect(readFileSync(join(dir, 'artifacts', `${a.id}.html`), 'utf-8')).toBe('y');
    expect(new ArtifactStore(join(dir, 'artifacts')).list({ kind: 'owner' }).map(m => m.title)).toEqual(['after']);
  });
});

/** A store in `<dir>/data/artifacts` whose `data` folder is then renamed to `data.old` and replaced
 *  by a link to `outside`: what a name-based access would now reach is below `outside`. */
function storeWithFolderAboveSwapped(prepare?: (store: ArtifactStore) => void): ArtifactStore {
  const base = join(dir, 'data');
  mkdirSync(join(base, 'artifacts'), { recursive: true });
  const store = new ArtifactStore(join(base, 'artifacts'));
  prepare?.(store);
  renameSync(base, join(dir, 'data.old'));
  symlinkSync(outside, base);
  return store;
}

describe('a deleted store directory, opened again', () => {
  it('is made again in the folder the store was in, not through a folder above swapped for a link', () => {
    const store = storeWithFolderAboveSwapped(s => {
      s.save({ title: 'before', content: 'x' }, { kind: 'owner' });
      rmSync(join(dir, 'data', 'artifacts'), { recursive: true, force: true });
    });
    const a = store.save({ title: 'after', content: 'y' }, { kind: 'owner' });
    expect(existsSync(join(outside, 'artifacts'))).toBe(false);
    expect(readFileSync(join(dir, 'data.old', 'artifacts', `${a.id}.html`), 'utf-8')).toBe('y');
  });

  it('is not made through a folder above swapped for a link by forgetAll', () => {
    const store = storeWithFolderAboveSwapped(s => {
      s.save({ title: 'before', content: 'x' }, { kind: 'owner' });
      rmSync(join(dir, 'data', 'artifacts'), { recursive: true, force: true });
    });
    store.forgetAll();
    expect(existsSync(join(outside, 'artifacts'))).toBe(false);
  });

  it('is refused, and not made by name, when the folder it was in is gone too', () => {
    const store = new ArtifactStore(join(dir, 'data', 'artifacts'));
    store.save({ title: 'before', content: 'x' }, { kind: 'owner' });
    rmSync(join(dir, 'data'), { recursive: true, force: true });
    expect(() => store.save({ title: 'after', content: 'y' }, { kind: 'owner' })).toThrow(/removed while held open/);
    expect(existsSync(join(dir, 'data'))).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)('is refused by its own path, not by the process handle, when it cannot be made', () => {
    const store = new ArtifactStore(join(dir, 'data', 'artifacts'));
    store.save({ title: 'before', content: 'x' }, { kind: 'owner' });
    rmSync(join(dir, 'data', 'artifacts'), { recursive: true, force: true });
    chmodSync(join(dir, 'data'), 0o500);
    let err: (Error & { code?: string }) | undefined;
    try { store.save({ title: 'after', content: 'y' }, { kind: 'owner' }); } catch (e) { err = e as Error & { code?: string }; } finally { chmodSync(join(dir, 'data'), 0o700); }
    expect(err?.message).toBe(`EACCES: ${join(dir, 'data', 'artifacts')}`);
    expect(err?.code).toBe('EACCES');
  });
});

describe('sizes and times', () => {
  it('in history() are the store\'s own versions, not files reached through a folder above swapped for a link', () => {
    let id = '';
    const store = storeWithFolderAboveSwapped(s => {
      id = s.save({ title: 't', content: 'first' }, { kind: 'owner' }).id;
      s.save({ id, title: 't', content: 'second' }, { kind: 'owner' });
    });
    mkdirSync(join(outside, 'artifacts', 'versions'), { recursive: true });
    writeFileSync(join(outside, 'artifacts', 'versions', `${id}.v1.html`), 'x'.repeat(4096));
    expect(store.history(id, { kind: 'owner' }).map(h => h.bytes)).toEqual([5]);
  });

  it('control: history() gives the size of each stored version', () => {
    const store = new ArtifactStore(dir);
    const a = store.save({ title: 't', content: 'first' }, { kind: 'owner' });
    store.save({ id: a.id, title: 't', content: 'second!' }, { kind: 'owner' });
    store.save({ id: a.id, title: 't', content: 'third' }, { kind: 'owner' });
    expect(store.history(a.id, { kind: 'owner' }).map(h => [h.version, h.bytes])).toEqual([[2, 7], [1, 5]]);
  });

  it('of an indexed file are read through the handle: a newer file reached through a folder above swapped for a link bumps no version', () => {
    let id = '';
    const store = storeWithFolderAboveSwapped(s => { id = s.save({ title: 't', content: 'x' }, { kind: 'owner' }).id; });
    mkdirSync(join(outside, 'artifacts'));
    writeFileSync(join(outside, 'artifacts', `${id}.html`), 'elsewhere');
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(outside, 'artifacts', `${id}.html`), later, later);
    expect(store.list({ kind: 'owner' }).map(m => m.version)).toEqual([1]);
  });

  it('control: an indexed file edited in the store bumps its version', () => {
    const store = new ArtifactStore(dir);
    const a = store.save({ title: 't', content: 'x' }, { kind: 'owner' });
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(dir, `${a.id}.html`), later, later);
    expect(store.list({ kind: 'owner' }).map(m => m.version)).toEqual([2]);
  });

  it('adopt no file named like an artifact that is reached through a folder above swapped for a link', () => {
    const store = storeWithFolderAboveSwapped();
    mkdirSync(join(outside, 'artifacts'));
    writeFileSync(join(outside, 'artifacts', 'abcdef12.html'), 'elsewhere');
    expect(store.list({ kind: 'owner' })).toEqual([]);
  });

  it('mark a stored placeholder as lost by its own size, not by a larger file reached through a folder above swapped for a link', () => {
    let id = '';
    const store = storeWithFolderAboveSwapped(s => {
      id = s.save({ title: 't', content: 'x' }, { kind: 'owner' }).id;
      writeFileSync(join(dir, 'data', 'artifacts', `${id}.html`), PLACEHOLDER);
    });
    mkdirSync(join(outside, 'artifacts'));
    writeFileSync(join(outside, 'artifacts', `${id}.html`), 'x'.repeat(4096));
    expect(store.list({ kind: 'owner' }).map(m => m.lostOnSave)).toEqual([true]);
  });

  it('name an artifact in the log by its file in the store, not by what a folder above swapped for a link holds', () => {
    let id = '';
    const store = storeWithFolderAboveSwapped(s => { id = s.save({ title: 'kept', content: 'x' }, { kind: 'owner' }).id; });
    expect(store.titleOf(id, { kind: 'owner' })).toBe('kept');
  });
});

/** The in-field placeholder form older threads carry: a stored file holding only it lost its document. */
const PLACEHOLDER = '[evicted after successful save — 5251 chars. The artifact is persisted; its id and file path are in the tool result below. read_file that path if you need the content again.]';

describe('a save under an id the index does not hold, over a file that stands there', () => {
  it('keeps that file as version 1, dated when it was written, and says it replaced it', () => {
    const store = new ArtifactStore(dir);
    // Written after the index was read, as the file tools may: the store has not seen it.
    writeFileSync(join(dir, 'abcdef12.html'), 'written by hand');
    const written = new Date('2026-01-02T03:04:05.000Z');
    utimesSync(join(dir, 'abcdef12.html'), written, written);
    const a = store.save({ id: 'abcdef12', title: 't', content: 'saved' }, { kind: 'owner' });
    expect(a.createdAt).toBe(written.toISOString());
    expect(a.overwrite?.previousVersion).toBe(1);
    expect(readFileSync(a.overwrite!.backupPath, 'utf-8')).toBe('written by hand');
    expect(a.version).toBe(2);
    expect(readFileSync(join(dir, 'abcdef12.html'), 'utf-8')).toBe('saved');
    expect(store.history('abcdef12', { kind: 'owner' }).map(h => h.version)).toEqual([1]);
    expect(new ArtifactStore(dir).list({ kind: 'owner' }).map(m => [m.id, m.version])).toEqual([['abcdef12', 2]]);
  });

  it('control: with no file there, makes a new artifact and replaces nothing', () => {
    const store = new ArtifactStore(dir);
    const a = store.save({ id: 'abcdef12', title: 't', content: 'saved' }, { kind: 'owner' });
    expect(a.overwrite).toBeUndefined();
    expect(a.version).toBe(1);
    expect(store.history('abcdef12', { kind: 'owner' })).toEqual([]);
  });
});

describe('an error from the kernel', () => {
  it.skipIf(process.getuid?.() === 0)('names the file by its path below the store, not by the process handle', () => {
    const store = new ArtifactStore(dir);
    const a = store.save({ title: 't', content: 'x' }, { kind: 'owner' });
    chmodSync(join(dir, `${a.id}.html`), 0o444);
    let err: (Error & { code?: string }) | undefined;
    try { store.save({ id: a.id, title: 't', content: 'y' }, { kind: 'owner' }); } catch (e) { err = e as Error & { code?: string }; }
    expect(err?.message).toBe(`EACCES: ${join(dir, `${a.id}.html`)}`);
    expect(err?.code).toBe('EACCES');
  });
});

describe('a refused update', () => {
  it('leaves the version ring as it was', () => {
    const store = new ArtifactStore(dir);
    const a = store.save({ title: 't', content: 'v1' }, { kind: 'owner' });
    for (let n = 2; n <= 12; n++) store.save({ id: a.id, title: 't', content: `v${n}` }, { kind: 'owner' });
    const before = readdirSync(join(dir, 'versions')).sort();
    expect(before).toHaveLength(10);
    rmSync(join(dir, `${a.id}.html`));
    symlinkSync(join(outside, 'secret.txt'), join(dir, `${a.id}.html`));
    expect(refusalOf(() => store.save({ id: a.id, title: 't', content: 'v13' }, { kind: 'owner' }))?.reason).toBe('link');
    expect(readdirSync(join(dir, 'versions')).sort()).toEqual(before);
  });

  it.skipIf(process.getuid?.() === 0)('that the snapshot could read leaves the version ring as it was too', () => {
    const store = new ArtifactStore(dir);
    const a = store.save({ title: 't', content: 'v1' }, { kind: 'owner' });
    for (let n = 2; n <= 12; n++) store.save({ id: a.id, title: 't', content: `v${n}` }, { kind: 'owner' });
    const before = readdirSync(join(dir, 'versions')).sort();
    chmodSync(join(dir, `${a.id}.html`), 0o444); // readable for a snapshot, not writable
    expect(() => store.save({ id: a.id, title: 't', content: 'v13' }, { kind: 'owner' })).toThrow(/EACCES/);
    expect(readdirSync(join(dir, 'versions')).sort()).toEqual(before);
  });

  it('control: an update of a missing content file makes no empty version', () => {
    const store = new ArtifactStore(dir);
    const a = store.save({ title: 't', content: 'v1' }, { kind: 'owner' });
    rmSync(join(dir, `${a.id}.html`));
    const b = store.save({ id: a.id, title: 't', content: 'v2' }, { kind: 'owner' });
    expect(b.overwrite?.backupPath).toBe('');
    expect(existsSync(join(dir, 'versions'))).toBe(false);
  });
});

describe('the index file', () => {
  it('keeps the mode it has', () => {
    const store = new ArtifactStore(dir);
    store.save({ title: 't', content: 'x' }, { kind: 'owner' });
    chmodSync(join(dir, 'index.json'), 0o600);
    store.save({ title: 'u', content: 'y' }, { kind: 'owner' });
    expect(statSync(join(dir, 'index.json')).mode & 0o777).toBe(0o600);
  });
});

describe('a store that is made', () => {
  it('does not adopt a file with a second name as an artifact', () => {
    linkSync(join(outside, 'secret.txt'), join(dir, 'abcdef12.html'));
    expect(new ArtifactStore(dir).list({ kind: 'owner' })).toEqual([]);
  });

  it('control: adopts an ordinary file named like an artifact', () => {
    writeFileSync(join(dir, 'abcdef12.html'), 'x');
    expect(new ArtifactStore(dir).list({ kind: 'owner' }).map(m => m.id)).toEqual(['abcdef12']);
  });
});

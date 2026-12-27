import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ArtifactStore } from './artifact-store.js';

// A save takes its time before it writes. When the write lands more than a second later (a busy
// host, a slow disk), the file is newer than the entry, and reconcile() took the store's own save
// for an edit outside it: one more version, with no snapshot behind it, so history had a gap.
// The clock is set back while the save runs, which is the same as a write that lands late.

let dir: string;
let store: ArtifactStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-artifact-late-write-'));
  store = new ArtifactStore(dir);
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

/** Run `fn` with the clock five seconds behind the file system's. */
function lateWrite<T>(fn: () => T): T {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() - 5000);
  try {
    return fn();
  } finally {
    vi.useRealTimers();
  }
}

describe('a save whose write lands after the time it took', () => {
  it('a new artifact stays at version 1', () => {
    const doc = lateWrite(() => store.save({ title: 'Pitch', content: '<p>v1</p>' }, { kind: 'owner' }));
    expect(store.get(doc.id, { kind: 'owner' })?.version).toBe(1);
  });

  it('an update counts once, and history has a snapshot for every version before the current', () => {
    const doc = store.save({ title: 'Pitch', content: '<p>v1</p>' }, { kind: 'owner' });
    lateWrite(() => store.save({ id: doc.id, title: 'Pitch', content: '<p>v2</p>' }, { kind: 'owner' }));
    const version = store.get(doc.id, { kind: 'owner' })?.version ?? 0;
    const before = Array.from({ length: version - 1 }, (_, i) => version - 1 - i);
    expect(store.history(doc.id).map(v => v.version)).toEqual(before);
    expect(version).toBe(2);
  });

  it('control: an edit outside a save after it still counts as a new version', () => {
    const doc = lateWrite(() => store.save({ title: 'Pitch', content: '<p>v1</p>' }, { kind: 'owner' }));
    const future = new Date(Date.now() + 60_000);
    utimesSync(join(dir, `${doc.id}.html`), future, future);
    expect(store.get(doc.id, { kind: 'owner' })?.version).toBe(2);
  });
});

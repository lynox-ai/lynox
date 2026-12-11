import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * `namesFoldAt` on a filesystem that folds, simulated: this machine's does not, so a hook on
 * `lstatSync` answers for the probe's upper-case or NFD name as a folding filesystem would.
 */
const fold = vi.hoisted(() => ({ as: null as 'upper' | 'nfd' | null }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    lstatSync: ((...args: Parameters<typeof fs.lstatSync>) => {
      const name = String(args[0]).split('/').pop() ?? '';
      const upper = /^\.LYNOX-FOLD-PROBE-[0-9A-F]{12}-ÉA$/.test(name);
      const nfd = name.startsWith('.lynox-fold-probe-') && name.endsWith('éa');
      if ((fold.as === 'upper' && upper) || (fold.as === 'nfd' && nfd)) return fs.lstatSync(String(args[0]).slice(0, -name.length - 1));
      return fs.lstatSync(...args);
    }) as typeof fs.lstatSync,
  };
});

const { closeAnchor, namesFoldAt, openAnchor } = await import('./workspace-fd.js');

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-fold-')));
  mkdirSync(join(root, 'sub'));
});
afterEach(() => {
  fold.as = null;
  rmSync(root, { recursive: true, force: true });
});

describe('namesFoldAt', () => {
  it.each([['upper'], ['nfd']] as const)('answers true where the filesystem finds the probe by its %s name, and removes the probe', (as) => {
    fold.as = as;
    const anchor = openAnchor(root);
    try {
      expect(namesFoldAt(anchor, 'sub')).toBe(true);
    } finally {
      closeAnchor(anchor);
    }
    expect(readdirSync(join(root, 'sub'))).toEqual([]);
  });

  it('control: answers false on this filesystem, and removes the probe', () => {
    const anchor = openAnchor(root);
    try {
      expect(namesFoldAt(anchor, 'sub')).toBe(false);
      expect(namesFoldAt(anchor, '')).toBe(false);
    } finally {
      closeAnchor(anchor);
    }
    expect(readdirSync(join(root, 'sub'))).toEqual([]);
    expect(readdirSync(root)).toEqual(['sub']);
  });

  it('removes a probe file and a probe link a crash left in the folder it asks, and keeps names that only look like one', () => {
    const left = join(root, 'sub', '.lynox-fold-probe-0123456789ab-\u00e9a');
    writeFileSync(left, '');
    const outside = join(root, 'outside.txt');
    writeFileSync(outside, 'kept');
    const leftLink = join(root, 'sub', '.lynox-fold-probe-ba9876543210-\u00e9a');
    symlinkSync(outside, leftLink);
    // Not of the probe's exact shape: a user's own files stay, and so does a folder of the shape.
    const users = ['.lynox-fold-probe-mine', '.lynox-fold-probe-0123456789ab-\u00e9a.bak', '.lynox-fold-probe-0123456789AB-\u00e9a', 'notes.md'];
    for (const n of users) writeFileSync(join(root, 'sub', n), 'mine');
    const folder = '.lynox-fold-probe-aaaaaaaaaaaa-\u00e9a';
    mkdirSync(join(root, 'sub', folder));
    const anchor = openAnchor(root);
    try {
      expect(namesFoldAt(anchor, 'sub')).toBe(false);
    } finally {
      closeAnchor(anchor);
    }
    expect(readdirSync(join(root, 'sub')).sort()).toEqual([...users, folder].sort());
    for (const n of users) expect(readFileSync(join(root, 'sub', n), 'utf8'), n).toBe('mine');
    // The link was removed, not followed.
    expect(readFileSync(outside, 'utf8')).toBe('kept');
  });

  it('control: a probe left in another folder is not the asked folder\'s, and stays', () => {
    const left = join(root, '.lynox-fold-probe-0123456789ab-\u00e9a');
    writeFileSync(left, '');
    const anchor = openAnchor(root);
    try {
      expect(namesFoldAt(anchor, 'sub')).toBe(false);
    } finally {
      closeAnchor(anchor);
    }
    expect(readdirSync(root).sort()).toEqual(['.lynox-fold-probe-0123456789ab-\u00e9a', 'sub'].sort());
  });
});

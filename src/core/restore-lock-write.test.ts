import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A lock file whose write fails is removed again, and the lock is not taken: otherwise an empty file
// would stand under the lock name and hold every later taker off for the garbled window.

const failWrite = vi.hoisted(() => ({ on: false }));
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const writeFileSync = ((...args: Parameters<typeof real.writeFileSync>) => {
    if (failWrite.on && typeof args[0] === 'number') throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
    return real.writeFileSync(...args);
  }) as typeof real.writeFileSync;
  return { ...real, default: { ...real, writeFileSync }, writeFileSync };
});

// The node project's setup file has loaded the module already, unmocked: load it afresh. The lock
// itself lives on `globalThis`, so both copies share it.
vi.resetModules();
const { RESTORE_LOCK_FILE, _resetRestoreLockForTests, restoreLockHolder, takeRestoreLock } = await import('./restore-lock.js');

let data: string;

beforeEach(() => {
  _resetRestoreLockForTests();
  data = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-restore-lock-write-')));
});

afterEach(() => {
  failWrite.on = false;
  _resetRestoreLockForTests();
  rmSync(data, { recursive: true, force: true });
});

it('a failed write of the lock file throws, leaves no file, and does not take the lock', () => {
  failWrite.on = true;
  expect(() => takeRestoreLock('restore', data)).toThrow('could not be taken (ENOSPC)');
  expect(existsSync(join(data, RESTORE_LOCK_FILE))).toBe(false);
  expect(restoreLockHolder()).toBeNull();
  failWrite.on = false;
  expect(takeRestoreLock('restore', data)).toBeNull();
});

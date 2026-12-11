/**
 * Runs before every test file in the node project: frees the process-wide restore lock before each
 * test. A restore or migration import that succeeds keeps the lock until the process exits (its
 * route ends the process); a test worker runs many cases in one process and never exits between
 * them. The lock lives on `globalThis`, so this frees it for every copy of the module a test loads.
 */
import { beforeEach } from 'vitest';
import { _resetRestoreLockForTests } from '../src/core/restore-lock.js';

beforeEach(() => {
  _resetRestoreLockForTests();
});

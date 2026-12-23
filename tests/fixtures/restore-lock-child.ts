import { RESTORE_LOCK_FILE, restoreLockHolder, takeRestoreLock } from '../../src/core/restore-lock.js';

// A second process on the same data dir: takes the restore lock, says so, then either holds it
// until its stdin closes or exits at once (its exit hook removes the lock file).
const [dataDir, mode] = process.argv.slice(2);
if (dataDir === undefined || (mode !== 'hold' && mode !== 'exit')) {
  process.stderr.write('usage: restore-lock-child <dataDir> <hold|exit>\n');
  process.exit(2);
}
const refused = takeRestoreLock('restore', dataDir);
if (refused !== null) {
  process.stdout.write(`refused ${refused.holder} ${String(refused.unchecked)}\n`);
  process.exit(3);
}
process.stdout.write(`taken ${String(restoreLockHolder())} ${RESTORE_LOCK_FILE}\n`);
if (mode === 'exit') process.exit(0);
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));

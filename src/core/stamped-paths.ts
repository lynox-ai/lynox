import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { getLynoxDir } from './config.js';

/**
 * The one answer to "is this the stamped directory?": directories of the data dir that hold stamped
 * data, what a chat read through a store connection. Only their store reads and writes there, under
 * the rule for stamped data (`stamp-write-rule.ts`), so no file tool and no shell command may reach
 * them. Stamped tables live in `datastore.db`, which the database rule of the permission guard covers.
 *
 * Names are compared folded (NFKC, then lower case), since a data dir on a file system that ignores
 * case (macOS) opens `Artifacts-Contained/` as the same directory; a path is compared segment by
 * segment, so `artifacts-contained-notes` is another directory. These checks keep the file tools
 * and a command that spells the name away; the boundary is the shell's isolation
 * (`StampGate.isolated`), without which no stamped data is kept.
 */
export const STAMPED_DIRS = ['artifacts-contained'] as const;

/**
 * The directory of the stamped reports beside `cleanDir` (`<data>/artifacts-contained` by default).
 * One derivation for the artifact store and for whoever must find that directory while no store is
 * open (the erasure of a connection).
 */
export function stampedArtifactsDir(cleanDir?: string): string {
  // In the data dir by its own name, which the data-dir inventory declares (`data-dir-inventory.ts`).
  if (cleanDir === undefined) return join(getLynoxDir(), 'artifacts-contained');
  return join(dirname(resolve(cleanDir)), `${basename(resolve(cleanDir))}-contained`);
}

/** A text as names are compared: compatibility forms joined (NFKC), then lower case. */
export const fold = (text: string): string => text.normalize('NFKC').toLowerCase();

/** Whether one path segment names a stamped directory, letter case ignored. */
export function isStampedDirName(segment: string): boolean {
  const name = fold(segment);
  return STAMPED_DIRS.some((dir) => name === dir);
}

/** The path with its closest existing ancestor resolved through links, the rest kept as written. */
export function realOf(path: string): string {
  const abs = resolve(path);
  let probe = abs;
  while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe);
  try {
    const real = realpathSync(probe);
    return probe === abs ? real : join(real, relative(probe, abs));
  } catch {
    return abs;
  }
}

/**
 * Whether a path is a stamped directory of the data dir or lies in one: the data dir as configured
 * and resolved through links, letter case folded, the first segment below it compared by name. The
 * path is read as given: a caller that may be handed a link passes the resolved path too, as the
 * permission guard does with the path as written, as resolved and as the tool will open it.
 */
export function isStampedPath(path: string): boolean {
  if (path === '') return false;
  const dataDir = getLynoxDir();
  const dirs = new Set([resolve(dataDir), realOf(dataDir)]);
  const p = fold(resolve(path));
  for (const dir of dirs) {
    const rel = relative(fold(dir), p);
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
    if (isStampedDirName(rel.split(sep)[0]!)) return true;
  }
  return false;
}

/** The name of a stamped directory as a word of its own, letter case ignored, in linear time. */
const STAMPED_NAME_IN_TEXT = new RegExp(`(?<![\\w-])(?:${STAMPED_DIRS.join('|')})(?![\\w-])`, 'i');

/**
 * Whether a text, such as a shell command in one of the forms the permission guard reads it in,
 * names a stamped directory as a word of its own. Not a boundary: a command can reach the directory
 * without spelling it (a variable, a glob, `cd` and a relative path, a script). The boundary is the
 * isolation of the shell (`StampGate.isolated`): stamped data is kept only where no command reaches
 * the data dir, and this check only keeps a command that spells the name from running at all.
 */
export function namesStampedDir(text: string): boolean {
  return STAMPED_NAME_IN_TEXT.test(fold(text));
}

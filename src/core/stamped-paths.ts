import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { getLynoxDir } from './config.js';

/**
 * The one answer to "is this the stamped directory?": directories of the data dir that hold stamped
 * data, what a chat read through a store connection. Only their store reads and writes there, under
 * the rule for stamped data (`stamp-write-rule.ts`), so no file tool and no shell command may reach
 * them. Stamped tables live in `datastore.db`, which the database rule of the permission guard covers.
 *
 * Names are compared with letter case folded, since a data dir on a file system that ignores case
 * (macOS) opens `Artifacts-Contained/` as the same directory; a path is compared segment by segment,
 * so `artifacts-contained-notes` is another directory.
 */
export const STAMPED_DIRS = ['artifacts-contained'] as const;

/** Whether one path segment names a stamped directory, letter case ignored. */
export function isStampedDirName(segment: string): boolean {
  const name = segment.toLowerCase();
  return STAMPED_DIRS.some((dir) => name === dir);
}

/** The path with its closest existing ancestor resolved through links, the rest kept as written. */
function realOf(path: string): string {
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
  const p = resolve(path).toLowerCase();
  for (const dir of dirs) {
    const rel = relative(dir.toLowerCase(), p);
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
    if (isStampedDirName(rel.split(sep)[0]!)) return true;
  }
  return false;
}

const BRACE_VARIANTS_MAX = 64;

/** A word's brace expansions, innermost group first, at most {@link BRACE_VARIANTS_MAX}. */
function braceVariants(word: string): string[] {
  let out = [word];
  for (let round = 0; round < 8; round++) {
    let grew = false;
    const next: string[] = [];
    for (const w of out) {
      const m = /\{([^{}]*,[^{}]*)\}/.exec(w);
      if (m === null) { next.push(w); continue; }
      grew = true;
      for (const alt of m[1]!.split(',')) next.push(w.slice(0, m.index) + alt + w.slice(m.index + m[0].length));
    }
    out = next.slice(0, BRACE_VARIANTS_MAX);
    if (!grew) break;
  }
  return out;
}

/** A glob segment as a case-insensitive pattern over one name: `*`, `?` and `[…]` classes. */
function globSegment(segment: string): RegExp | null {
  let src = '';
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (ch === '*') src += '[^/]*';
    else if (ch === '?') src += '[^/]';
    else if (ch === '[') {
      const end = segment.indexOf(']', i + 2);
      if (end < 0) return null;
      const body = segment.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\');
      src += `[${body}]`;
      i = end;
    } else src += ch.replace(/[.+^${}()|\\\]-]/g, '\\$&');
  }
  try { return new RegExp(`^${src}$`, 'i'); } catch { return null; }
}

/** The characters of a glob segment that are not glob syntax. */
const literalLength = (segment: string): number => segment.replace(/\[[^\]]*\]|[*?]/g, '').length;

/**
 * Whether a shell command text names a stamped directory in any word: each word split at the shell's
 * separators, its braces expanded, read segment by segment; a glob segment counts when it matches the
 * name and holds at least three characters of its own (a bare `*` names every directory, not this
 * one). A command that reaches the directory without naming it (a variable, `cd` into the data dir
 * then `*`, a script) is not seen: matching the text is a bar, not a boundary.
 */
export function namesStampedDir(command: string): boolean {
  for (const word of command.split(/[\s'"`;|&<>()=:]+/)) {
    if (word === '') continue;
    for (const variant of braceVariants(word)) {
      for (const segment of variant.split('/')) {
        if (segment === '') continue;
        if (isStampedDirName(segment)) return true;
        if (/[*?[]/.test(segment) && literalLength(segment) >= 3) {
          const re = globSegment(segment);
          if (re !== null && STAMPED_DIRS.some((dir) => re.test(dir))) return true;
        }
      }
    }
  }
  return false;
}

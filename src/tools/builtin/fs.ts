import { openSync, closeSync, constants, fstatSync, ftruncateSync, readSync, writeFileSync, mkdirSync, realpathSync, existsSync, lstatSync } from 'node:fs';
import { dirname, resolve, basename, join, isAbsolute, relative } from 'node:path';
import type { ToolEntry, IAgent, ToolCallContext } from '../../types/index.js';
import { getWorkspaceDir, isWorkspaceActive, validatePath, isPathWithin } from '../../core/workspace.js';
import { getLynoxDir } from '../../core/config.js';
import { getWorkspaceRoot, namesSidecarLabel } from '../../core/workspace-root.js';
import { wrapUntrustedData } from '../../core/data-boundary.js';
import { checkWriteContent } from '../../core/output-guard.js';
import { containsEvictionMarker } from '../../core/artifact-eviction.js';
import { isArtifactId } from '../../core/artifact-store.js';
import { creatingUmask, processUmask, toWorkspaceRel, workspaceBase } from '../../core/workspace-rel.js';
import { sidecarWriteModes } from '../../core/workspace-write-modes.js';
import {
  FILE_TOOL_READ_CAP_BYTES, closeAnchor, isReadLimit, openAnchor, openRead, openWrite, readFdCapped, WorkspaceAccessError, type WorkspaceAnchor,
} from '../../core/workspace-fd.js';

/**
 * Per-Session byte budget for write_file. Previously enforced via the
 * module-level `sessionWriteBytes`; that masqueraded as per-session but
 * actually accumulated for the lifetime of the process (no reset between
 * Sessions outside the test-only `resetWriteByteCounter` helper). Now
 * charged against `agent.sessionCounters.writeBytes`, which the owning
 * Session allocates fresh on construction and the spawn-agent path
 * shares with sub-agents.
 */
const MAX_WRITE_BYTES_PER_SESSION = 100 * 1024 * 1024; // 100MB

// Soft-cap: truncate + nudge toward spawn_agent collector. Hard-cap: refuse.
// Without these one multi-MB read could consume the main agent's context.
const READ_FILE_SOFT_CAP_BYTES = 256 * 1024;
const READ_FILE_HARD_CAP_BYTES = FILE_TOOL_READ_CAP_BYTES;

/**
 * The way out of a refusal for a file over {@link FILE_TOOL_READ_CAP_BYTES}, by what was refused
 * and whether this agent has bash (the `creator` role has not):
 * - `replace` (write_file under the review): a new file, which needs nothing saved.
 * - `change` (edit_file, a batch_files transform): under the review, the changed content goes to a
 *   new file by bash and the original stays (a change by bash in place would not be in the review);
 *   without the review, bash changes it in place. Without bash, the user downloads and changes it.
 * Never a split: a CSV or log the user changes should stay one file (ux U-036).
 */
export function oversizeWayOut(agent: Pick<IAgent, 'getAvailableTools'>, kind: 'replace' | 'change', reviewed: boolean): string {
  if (kind === 'replace') return 'Write the new content to a new file instead and tell the user its name; the old file stays as it was.';
  if (!agent.getAvailableTools().some((t) => t.definition.name === 'bash')) {
    return 'There is no bash here: tell the user the file is too large for the file tools, that they can download it under Artifacts › Files and change it outside lynox.';
  }
  return reviewed
    ? 'Write the changed content to a new file with bash instead (for example `sed \'…\' file > file.new`), tell the user its name, and that the original stays as it was.'
    : 'Change it with bash instead (for example sed for a line).';
}

interface ReadFileInput {
  path: string;
}

interface WriteFileInput {
  path: string;
  content: string;
}

interface EditFileInput {
  path: string;
  old_string: string;
  new_string: string;
  replace_all?: boolean | undefined;
}

/**
 * Non-isolation (CLI/headless) confinement for a writable path. The documented
 * policy is "ALL paths → the workspace root" (`~/.lynox/workspace/` by default): an ABSOLUTE path is reduced to
 * its basename ("strip leading /"), and a relative path is workspace-relative.
 * But a relative path was previously taken verbatim, so `../apis/x` resolved to
 * ~/.lynox/apis/x and enough `../` escaped ~/.lynox entirely — an arbitrary
 * write primitive (config, DBs, api profiles). Fold the path into the workspace
 * root and reject anything that still escapes.
 *
 * The containment check runs on the REAL path (symlinks resolved), mirroring
 * `validatePath` (workspace.ts): resolve the path, or — when the leaf doesn't
 * exist yet — realpath its closest existing ancestor and re-attach the tail.
 * A purely-logical check would miss a symlinked INTERMEDIATE dir inside the
 * workspace (`sub` → /outside): `sub/x` reads as in-workspace logically, but the
 * write follows the symlink out. Absolute paths are basenamed first, so the
 * escape check only ever bites a relative `..` or a symlinked component.
 */
function confineToWorkspace(rawPath: string): string {
  const workspaceRootRaw = resolve(getWorkspaceRoot());
  const workspaceRoot = existsSync(workspaceRootRaw) ? realpathSync(workspaceRootRaw) : workspaceRootRaw;
  const name = isAbsolute(rawPath) ? basename(rawPath) : rawPath;
  const resolved = resolve(workspaceRoot, name);
  // Resolve symlinks BEFORE the containment check (parity with validatePath).
  let real: string;
  if (existsSync(resolved)) {
    real = realpathSync(resolved);
  } else if (existsSync(dirname(resolved))) {
    real = join(realpathSync(dirname(resolved)), basename(resolved));
  } else {
    let ancestor = dirname(resolved);
    let tail = basename(resolved);
    while (!existsSync(ancestor) && ancestor !== dirname(ancestor)) {
      tail = join(basename(ancestor), tail);
      ancestor = dirname(ancestor);
    }
    real = existsSync(ancestor) ? join(realpathSync(ancestor), tail) : resolved;
  }
  if (!isPathWithin(real, workspaceRoot)) {
    throw new Error(
      `Blocked: path '${rawPath}' escapes the workspace directory. Use a path inside the workspace.`,
    );
  }
  return real;
}

/** The artifact store's directory (`ArtifactStore`'s default), symlinks resolved. */
export function artifactsRoot(): string {
  const raw = resolve(join(getLynoxDir(), 'artifacts'));
  return existsSync(raw) ? realpathSync(raw) : raw;
}

/** Whether an already-resolved path lies inside the artifacts directory. */
export function isInArtifactsRoot(realPath: string): boolean {
  const root = artifactsRoot();
  return realPath !== root && isPathWithin(realPath, root);
}

/** The file-tool half of the check `artifact_save` makes: text carrying the
 *  eviction placeholder must not be written into an artifact file. File tools
 *  bypass the artifact store's version ring, so a placeholder written this way
 *  leaves no earlier version to restore. Scoped to the artifacts directory: a
 *  source file that legitimately names the placeholder (this repo has one) can
 *  still be edited. */
export function refuseEvictionPlaceholder(written: string, realPath: string): void {
  if (!isInArtifactsRoot(realPath) || !containsEvictionMarker(written)) return;
  throw new Error(
    'refused: the text contains the engine\'s placeholder ("[evicted after ' +
    'successful save …]", "[The body of this document was removed …]" or "[The content of this ' +
    'call was the engine\'s placeholder …]"). The engine leaves it in your context in place ' +
    'of text it took out of an earlier call; a copy of it is not content. ' +
    'Nothing was written. Write the actual text instead; artifact_history lists earlier versions ' +
    'of an artifact.',
  );
}

/** A file the tool reaches: through the context workspace's open directory, or by a checked path. */
type Target =
  | { readonly kind: 'anchored'; readonly anchor: WorkspaceAnchor; readonly rel: string; readonly shown: string }
  | { readonly kind: 'path'; readonly path: string };

/**
 * With isolation: a path in the context workspace is reached through its open directory, every
 * component opened with O_NOFOLLOW, so a symlink on the way is refused instead of followed. Any
 * other path keeps `validatePath` (`/tmp`, the artifacts directory, `/app` for reads) — but one that
 * lands in the workspace through a link is refused: it would reach workspace files by name.
 */
function isolatedTarget(raw: string, operation: 'read' | 'write'): Target {
  const base = reachWorkspace(raw);
  if (base === null) return { kind: 'path', path: validatePath(raw, operation) };
  const mapped = toWorkspaceRel(raw, base.ws);
  if (mapped.kind === 'inside') {
    if (mapped.rel === '') throw new Error(`${raw} is the workspace directory itself, not a file.`);
    if (raw.endsWith('/')) throw new Error(`${raw} names a directory, not a file.`);
    return { kind: 'anchored', anchor: base.anchor, rel: mapped.rel, shown: mapped.shown };
  }
  const real = validatePath(mapped.abs, operation);
  const wsReal = !namesSidecarLabel(base.ws) && existsSync(base.ws) ? realpathSync(base.ws) : base.ws;
  if (isPathWithin(real, base.ws) || isPathWithin(real, wsReal)) {
    throw new Error(`${raw} reaches the workspace through a link. Name the file by its path in the workspace (${base.ws}).`);
  }
  return { kind: 'path', path: real };
}

/**
 * The context workspace's open directory, or null without isolation. A failure to reach the
 * directory itself is said by the workspace's path (`raw` only when no workspace is set).
 */
export function reachWorkspace(raw: string): ReturnType<typeof workspaceBase> {
  try {
    return workspaceBase();
  } catch (err) {
    // Reaching the workspace directory itself failed (e.g. while the erasure makes it again, or the
    // directory is a link): said so, by the workspace's path, and without the advice for a link at
    // a file. A WorkspaceRootError (no code) is written for the model already and passes as it is.
    const code = (err as NodeJS.ErrnoException).code;
    if (typeof code !== 'string') throw err;
    const why = err instanceof WorkspaceAccessError ? err.message : errnoText(code, err);
    throw new Error(
      `The workspace directory ${getWorkspaceDir() ?? raw} cannot be reached (${why}). ` +
      'The file tools cannot work until it can.',
      { cause: err },
    );
  }
}

/** The description libuv puts after the code: words only, so no path can come along with it. */
const ERRNO_DESCRIPTION = /^[A-Za-z][A-Za-z ]*$/;

/**
 * `CODE: description` from an errno whose message reads `CODE: description, syscall 'path'`, or
 * the bare code for any other message: the path in it is the process-handle path, never shown.
 */
function errnoText(code: string, err: unknown): string {
  const message = err instanceof Error ? err.message : '';
  const description = message.startsWith(`${code}: `) ? message.slice(code.length + 2).split(', ')[0] : '';
  return description !== undefined && ERRNO_DESCRIPTION.test(description) ? `${code}: ${description}` : code;
}

/**
 * An errno from an fd operation names the file by its workspace path, not by the process-handle
 * path the walk opened it through: the model would copy that path, and it is refused.
 */
export function anchoredError(shown: string, err: unknown): Error {
  const code = (err as NodeJS.ErrnoException).code;
  if (err instanceof WorkspaceAccessError && err.code === 'SYMLINK') {
    return new Error(
      `${err.message}. Links in the workspace are not followed; name the file it points to by its own path in the workspace.`,
      { cause: err },
    );
  }
  // Any other refusal of the walk itself already names the file by its workspace path.
  if (!(err instanceof WorkspaceAccessError) && typeof code === 'string') {
    return new Error(`${errnoText(code, err)}: ${shown}`, { cause: err });
  }
  return err instanceof Error ? err : new Error(String(err));
}

/**
 * Write a workspace file IN PLACE through the workspace's open directory, as a write by name did:
 * the same inode, so the file keeps its owner and permissions, and a file the engine may not write
 * stays unwritten (EACCES). Like that write it truncates first, so a write that fails part-way
 * (disk full) leaves the file partly written, and a new file that fails stays as far as it got;
 * the kernel clears setuid/setgid on the write. A symlink
 * at the file is refused, not written through. A file with more than one link is refused: the
 * other name may be outside the workspace. The check sees the links as they are after the open;
 * that nobody links in a file they could not read and write themselves is the kernel's rule
 * (`fs.protected_hardlinks`), which the sidecar start requires (`shell-isolation.ts`). With `create`, a missing file (and missing directories) are made
 * with the modes a write by name gives them: 0666 and 0777 less the umask.
 */
export function writeInPlace(target: { readonly anchor: WorkspaceAnchor; readonly rel: string; readonly shown: string }, data: string | Uint8Array, create: boolean): void {
  let fd: number;
  try {
    // In sidecar mode the shell's pool must read and write what is created here: the modes and
    // group of the layout document, not the umask (`workspace-write-modes.ts`).
    const sidecar = create ? sidecarWriteModes() : null;
    // `processUmask`, not `creatingUmask`, as before: without /proc a new file here stays 0600.
    const umask = create && sidecar === null ? processUmask() : 0;
    ({ fd } = openWrite(target.anchor, target.rel, !create ? {}
      : sidecar !== null ? { createMode: sidecar.fileMode, dirMode: sidecar.dirMode, group: sidecar.group }
      : { createMode: 0o666 & ~umask, dirMode: 0o777 & ~umask }));
  } catch (err) {
    throw anchoredError(target.shown, err);
  }
  try {
    const st = fstatSync(fd);
    if (st.nlink > 1) {
      throw new Error(secondNameRefusal(target.shown));
    }
    // Only a file with content is cut, as O_TRUNC does: on ext4 a cut to zero makes the next close
    // flush the file synchronously, which a fresh file does not need.
    if (st.size > 0) ftruncateSync(fd, 0);
    // On the fd just opened (offset 0): the same write a write by name does.
    if (typeof data === 'string') writeFileSync(fd, data, 'utf-8');
    else writeFileSync(fd, data);
  } catch (err) {
    throw anchoredError(target.shown, err);
  } finally {
    closeSync(fd);
  }
}

/** Resolve + boundary-validate a writable path with the same rules as
 *  write_file: validatePath when workspace isolation is active, else
 *  workspace-relative + escape-symlink rejection. Exported for the diff preview
 *  the agent shows before a write (agent.ts): it reads the file the write would
 *  change, so it resolves the path exactly as write_file and edit_file do. */
export function resolveWritablePath(rawPath: string): string {
  // In shell sidecar mode a path in the context workspace is reached through its open directory
  // (the diff preview maps it there), so it is handed on by its workspace spelling, not resolved
  // by name. Any other path below the label is refused by `validatePath` (D3).
  const ws = getWorkspaceDir();
  if (ws !== null && namesSidecarLabel(ws)) {
    const mapped = toWorkspaceRel(rawPath, ws);
    if (mapped.kind === 'inside') return mapped.shown;
  }
  if (isWorkspaceActive()) {
    return validatePath(rawPath, 'write');
  }
  // CLI/headless (no isolation): artifacts live at ~/.lynox/artifacts/<id>.html,
  // NOT under the workspace dir. Honour an absolute path inside the artifacts
  // root as-is so the advertised "read_file the artifact path, then edit_file
  // it" flow works here too instead of basename-stripping into ~/.lynox/workspace/.
  const absRaw = resolve(rawPath);
  // Resolve symlinks on the FINAL path before the containment check so a
  // symlink planted inside the artifacts dir (evil.html → /etc/passwd) can't
  // redirect the write outside it. A target that escapes the artifacts root fails the
  // relative()-check and falls through to the workspace-relative branch below.
  const realAbs = existsSync(absRaw)
    ? realpathSync(absRaw)
    : existsSync(dirname(absRaw))
      ? join(realpathSync(dirname(absRaw)), basename(absRaw))
      : absRaw;
  if (isInArtifactsRoot(realAbs)) {
    return realAbs;
  }
  const resolved = confineToWorkspace(rawPath);
  if (existsSync(resolved) && lstatSync(resolved).isSymbolicLink()) {
    const realTarget = realpathSync(resolved);
    const parentDir = realpathSync(dirname(resolved));
    if (!realTarget.startsWith(parentDir + '/') && realTarget !== parentDir) {
      throw new Error(`Blocked: that file link points outside the allowed directory. This is a security restriction.`);
    }
  }
  return existsSync(resolved)
    ? realpathSync(resolved)
    : existsSync(dirname(resolved))
      ? join(realpathSync(dirname(resolved)), basename(resolved))
      : resolved;
}

/** write_file's file without an active workspace: the path confined to the data dir's workspace,
 *  a link that leaves its folder refused, links resolved. The handler writes this file, and the
 *  permission guard reads the same resolution through `writeTarget`. */
function cliWriteTarget(rawPath: string): string {
  const resolved = confineToWorkspace(rawPath);
  // Reject symlinks that escape their parent directory (path traversal via symlink)
  if (existsSync(resolved) && lstatSync(resolved).isSymbolicLink()) {
    const realTarget = realpathSync(resolved);
    const parentDir = realpathSync(dirname(resolved));
    if (!realTarget.startsWith(parentDir + '/') && realTarget !== parentDir) {
      throw new Error(`Blocked: that file link points outside the allowed directory. This is a security restriction.`);
    }
  }
  return existsSync(resolved)
    ? realpathSync(resolved)
    : existsSync(dirname(resolved))
      ? join(realpathSync(dirname(resolved)), basename(resolved))
      : resolved;
}

/** The file write_file or edit_file writes for `rawPath`, resolved as its handler resolves it, or
 *  null when the handler would refuse the path (the refusal is the handler's to say). */
function writeTargetOf(rawPath: string, tool: 'write_file' | 'edit_file'): string | null {
  try {
    if (isWorkspaceActive()) {
      const target = isolatedTarget(rawPath, 'write');
      return target.kind === 'anchored' ? target.shown : target.path;
    }
    return tool === 'edit_file' ? resolveWritablePath(rawPath) : cliWriteTarget(rawPath);
  } catch {
    return null;
  }
}

/** The file write_file or edit_file writes for `rawPath`, resolved by name now (links followed),
 *  as `writeTargetOf` resolves it for the guard. Throws the handler's refusal. */
function resolveNow(rawPath: string, tool: 'write_file' | 'edit_file'): Target {
  if (isWorkspaceActive()) return isolatedTarget(rawPath, 'write');
  return { kind: 'path', path: tool === 'edit_file' ? resolveWritablePath(rawPath) : cliWriteTarget(rawPath) };
}

/** Said when the file the guard judged is not the file the path names any more. */
function changedRefusal(rawPath: string): string {
  return `${rawPath} changed after it was checked; nothing was written. Call again to have it checked anew.`;
}

/**
 * The file a write of this call goes to. With the engine's resolution (`call.writeTarget`, the
 * file the permission guard judged), exactly that file: a workspace file through the workspace's
 * open directory, mapped from the path by name only, any other file by the resolved path, each
 * walked with O_NOFOLLOW by the write, so a link set after the judgement is refused, never
 * followed. The path is not resolved again: a second resolution would follow such a link to a
 * file nobody judged. Resolved to nothing writable (`null`), the call is refused; the path is
 * resolved again only to say why, and nothing is written either way. Without a resolution (a
 * direct call), the path is resolved here.
 */
function judgedTarget(rawPath: string, call: ToolCallContext | undefined, tool: 'write_file' | 'edit_file'): Target {
  const judged = call?.writeTarget;
  if (judged === undefined) return resolveNow(rawPath, tool);
  if (judged === null) {
    resolveNow(rawPath, tool);
    throw new Error(changedRefusal(rawPath));
  }
  const base = isWorkspaceActive() ? reachWorkspace(rawPath) : null;
  if (base !== null && toWorkspaceRel(rawPath, base.ws).kind === 'inside') {
    const target = isolatedTarget(rawPath, 'write');
    if (target.kind !== 'anchored' || target.shown !== judged) throw new Error(changedRefusal(rawPath));
    return target;
  }
  return { kind: 'path', path: judged };
}

/**
 * The nearest of `path` and the folders above it that exists as an entry and is a link that cannot
 * be followed to anything read_file can reach (its target missing, a link loop, a folder on the way
 * that may not be searched), or null. The first entry that exists decides.
 */
function unfollowableLinkOnWay(path: string): string | null {
  for (let at = path; ; at = dirname(at)) {
    let isLink: boolean;
    try {
      isLink = lstatSync(at).isSymbolicLink();
    } catch {
      if (at === dirname(at)) return null;
      continue;
    }
    return isLink && !existsSync(at) ? at : null;
  }
}

/**
 * The file read_file reads without isolation: the path from the process cwd, a link at the file
 * refused when it leads out of the file's folder, a link on the way that cannot be followed refused
 * as such, and every link on the way resolved, so the file read is reached by a path without links.
 * The permission guard reads the same resolution through `readTarget`.
 */
function cliReadTarget(rawPath: string): string {
  const resolved = resolve(rawPath);
  // A link that cannot be followed: said as such, not as a link set while the file was read.
  const unfollowable = unfollowableLinkOnWay(resolved);
  if (unfollowable !== null) {
    throw new Error(`${unfollowable} is a link that leads to nothing read_file can reach; nothing was read. Ask the user for a path read_file can reach.`);
  }
  let isLink = false;
  try {
    isLink = lstatSync(resolved).isSymbolicLink();
  } catch {
    // The path cannot be looked at (missing, or a folder on the way is not one): the read says why.
  }
  // Reject symlinks that escape their parent directory (path traversal via symlink)
  if (isLink) {
    const realTarget = realpathSync(resolved);
    const parentDir = realpathSync(dirname(resolved));
    if (!realTarget.startsWith(parentDir + '/') && realTarget !== parentDir) {
      throw new Error(`Blocked: that file link points outside the allowed directory. This is a security restriction.`);
    }
  }
  return existsSync(resolved)
    ? realpathSync(resolved)
    : existsSync(dirname(resolved))
      ? join(realpathSync(dirname(resolved)), basename(resolved))
      : resolved;
}

/** The file read_file reads for `rawPath`, resolved as its handler resolves it, or null when the
 *  handler would refuse the path (the refusal is the handler's to say). */
function readTargetOf(rawPath: string): string | null {
  try {
    if (isWorkspaceActive()) {
      const target = isolatedTarget(rawPath, 'read');
      return target.kind === 'anchored' ? target.shown : target.path;
    }
    return cliReadTarget(rawPath);
  } catch {
    return null;
  }
}

/** The file read_file reads for `rawPath`, resolved by name now, as `readTargetOf` resolves it for
 *  the guard. Throws the handler's refusal. */
function resolveReadNow(rawPath: string): Target {
  if (isWorkspaceActive()) return isolatedTarget(rawPath, 'read');
  return { kind: 'path', path: cliReadTarget(rawPath) };
}

/** Said when the file the guard judged for a read is not the file the path names any more. */
function readChangedRefusal(rawPath: string): string {
  return `${rawPath} changed after it was checked; nothing was read. Call again to have it checked anew.`;
}

/**
 * The file a read of this call opens. With the engine's resolution (`call.readTarget`, the file
 * the permission guard judged), exactly that file, as `judgedTarget` hands a write its file: a
 * workspace file through the workspace's open directory, any other file by the resolved path,
 * walked with O_NOFOLLOW, so on Linux a link set after the judgement is refused, never followed to
 * a file the sensitive-path question never saw (elsewhere a folder swapped on the way is followed,
 * as `openResolvedRead` says). Resolved to nothing readable (`null`), the call is
 * refused; the path is resolved again only to say why, and nothing is read either way. Without a
 * resolution (a direct call), the path is resolved here.
 */
function judgedReadTarget(rawPath: string, call: ToolCallContext | undefined): Target {
  const judged = call?.readTarget;
  if (judged === undefined) return resolveReadNow(rawPath);
  if (judged === null) {
    resolveReadNow(rawPath);
    throw new Error(readChangedRefusal(rawPath));
  }
  const base = isWorkspaceActive() ? reachWorkspace(rawPath) : null;
  if (base !== null && toWorkspaceRel(rawPath, base.ws).kind === 'inside') {
    const target = isolatedTarget(rawPath, 'read');
    if (target.kind !== 'anchored' || target.shown !== judged) throw new Error(readChangedRefusal(rawPath));
    return target;
  }
  return { kind: 'path', path: judged };
}

/**
 * The refusal for a link on the way to an artifact. A retry by the same path meets the same link (a
 * dead one stays unresolved), so the text names the way out: a new artifact, under a fresh name no
 * link can be waiting at. A model holding the artifact's id from its own save passes it back unless
 * the text names that id and says why it does not fit; and the user hears first, or not at all.
 */
function linkRefusal(path: string, rel: string): string {
  return artifactRefusal(`${path}: a link on the way to the file is not followed; nothing was written`, rel);
}

/** The refusal for an artifact with a second name (a hard link): the same way out as for a link. */
function artifactSecondNameRefusal(path: string, rel: string): string {
  return artifactRefusal(`${path} has more than one name (a hard link); the file tools do not write such a file, so nothing was written`, rel);
}

/**
 * A refusal in the artifacts directory, with the way out: a new artifact. `rel` is the file's path
 * below that directory; a top-level `<id>.html` names the id. Also worded by artifact_save.
 */
export function artifactRefusal(cause: string, rel: string): string {
  const id = rel.endsWith('.html') ? rel.slice(0, -'.html'.length) : '';
  if (isArtifactId(id)) {
    return `${cause}, and artifact ${id} is unchanged. ` +
      'Tell the user that this artifact could not be changed, and that you are saving the changed version as a new artifact. ' +
      `Then call artifact_save without an id: passing ${id} would write to the same file. ` +
      'In your reply, name the new artifact as the one that replaces it.';
  }
  return `${cause}. ` +
    'Tell the user that this file could not be changed, and that you are saving the changed version as a new artifact. ' +
    'Then call artifact_save without an id. In your reply, name the new artifact as the one that replaces it.';
}

/**
 * The refusal for a file with a second name outside the artifacts directory. The way out is a new
 * file: it has one name, so the refusal does not meet it, and the second name stays unchanged,
 * which is what the refusal protects. Not `bash` on the link: that would go around the refusal.
 */
function secondNameRefusal(path: string): string {
  return `${path} has more than one name (a hard link); the file tools do not write such a file, so nothing was written. ` +
    'Write the changed content to a new file under another name instead, and tell the user which file now holds it.';
}

/**
 * The refusal for reading a file with a second name, in the workspace or, with a workspace active,
 * outside it. The way out goes through the user:
 * a file they upload again is stored under a new name of its own, with one name. For a file
 * outside the workspace (with a workspace active) the other name may be any file the process can
 * read, one the check would refuse, and the user never uploaded this one.
 */
function readSecondNameRefusal(path: string, inWorkspace: boolean): string {
  const other = inWorkspace ? 'a file outside the workspace' : 'a file you are not allowed to read';
  const upload = inWorkspace ? 'uploading it again' : 'uploading it';
  return `${path} has more than one name (a hard link); the file tools do not read such a file, because its other name may be ${other}. ` +
    'Nothing was read. Do not read it with bash either, for the same reason. ' +
    `Tell the user that this file could not be read, and ask them to give you its content another way, for example by ${upload}.`;
}

/**
 * The refusal for a link on the way to a file written by its resolved path. A link set while the
 * file was written is met once; a dead link is met every time (the check does not resolve a path
 * whose target does not exist), so the text says what to do when the refusal comes back — and why
 * not the shell: a model reads "link" as an obstacle and writes the path through bash, which
 * follows the dead link and creates a file wherever it points.
 */
function resolvedLinkRefusal(path: string): string {
  const name = basename(path) || 'this file';
  return `${path}: a link on the way to the file is not followed here; nothing was written. ` +
    'If the link was set while the file was being written, writing it once more checks the path anew. ' +
    'If the same refusal comes back, the link leads to nothing that exists. ' +
    'Do not write, remove or change anything at this path, with any tool, bash included: ' +
    'bash would follow the link and create a file wherever it points. ' +
    `Write the file under another file name instead, and tell the user where it is and that ${name} could not be written because of a link.`;
}

/**
 * Write a file in the artifacts directory through that directory's open handle: each component
 * below it is opened with O_NOFOLLOW, so a link set in after the path was resolved is refused,
 * not written through. A file with more than one name is refused, as in the workspace. With
 * `create`, a missing file and missing directories get the modes a write by name gives them.
 */
export function writeArtifactFile(path: string, data: string, create: boolean): void {
  const root = artifactsRoot();
  const rel = relative(root, path);
  if (rel === '' || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
    throw new Error(`${path} is not in the artifacts directory.`);
  }
  if (create) mkdirSync(root, { recursive: true });
  writeBelow(root, rel, path, data, create, { link: () => linkRefusal(path, rel), secondName: () => artifactSecondNameRefusal(path, rel) });
}

/**
 * Write a file whose path was resolved when it was checked (every link in it followed then, and
 * the target judged): each component is opened again from the root with O_NOFOLLOW, so a link
 * that turns up on the way after the check is refused instead of followed. A link that was there
 * at the check was followed by the resolution and is not on the path any more. A file with more
 * than one name is refused, as in the workspace and the artifacts directory.
 *
 * The walk holds every folder open only on Linux (each step goes through /proc/self/fd, which
 * Linux therefore needs mounted, as the workspace already does). Elsewhere each step is opened by
 * the path joined so far: a link at the file is still refused, a folder swapped for a link after
 * the check is not.
 */
export function writeResolvedFile(path: string, data: string, create: boolean): void {
  if (!isAbsolute(path) || path === '/') throw new Error(`${path} is not a resolved file path.`);
  writeBelow('/', path.slice(1), path, data, create, { link: () => resolvedLinkRefusal(path), secondName: () => secondNameRefusal(path) });
}

/**
 * Open a file outside the workspace, whose path was resolved when it was checked, for reading the
 * way `writeResolvedFile` and `writeArtifactFile` write it: from the root (the artifacts directory
 * for a file in it), every component opened again with O_NOFOLLOW. A folder on the way swapped for
 * a link after the check is refused before anything is read, so nothing another file holds reaches
 * the reader. As for the write, the walk holds every folder open only on Linux; elsewhere each step
 * is opened by the path joined so far, and a platform without O_NOFOLLOW (Windows) opens by name.
 * The caller closes the descriptor. Every refusal names the file by `path`, never by the process
 * handle the walk went through: `link` says a link on the way, `notFile` a file that is no regular file.
 */
export function openResolvedRead(path: string, refusal: { readonly link: () => string; readonly notFile: () => string }): number {
  if (!isAbsolute(path) || path === '/') throw new Error(`${path} is not a resolved file path.`);
  const inArtifacts = isInArtifactsRoot(path);
  const root = inArtifacts ? artifactsRoot() : '/';
  const rel = inArtifacts ? relative(root, path) : path.slice(1);
  let anchor: WorkspaceAnchor;
  try {
    anchor = openAnchor(root);
  } catch (err) {
    if (err instanceof WorkspaceAccessError && err.code === 'UNSUPPORTED') {
      // O_NONBLOCK: a FIFO at the file must not hold the process until a writer comes.
      // O_NOFOLLOW where the platform has it: a link at the file is refused, as before the walk.
      try {
        return openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
      } catch (openErr) {
        if ((openErr as NodeJS.ErrnoException).code === 'ELOOP') throw new Error(refusal.link(), { cause: openErr });
        throw openErr;
      }
    }
    throw readOpenError(path, err, refusal);
  }
  try {
    return openRead(anchor, rel);
  } catch (err) {
    throw readOpenError(path, err, refusal);
  } finally {
    closeAnchor(anchor);
  }
}

/**
 * A failed read open outside the workspace, said by the file's own path (the walk's errors name it
 * by the process handle it went through, which the model would copy). A missing file or folder
 * keeps its ENOENT code, so a caller can say the file does not exist.
 */
function readOpenError(path: string, err: unknown, refusal: { readonly link: () => string; readonly notFile: () => string }): Error {
  if (err instanceof WorkspaceAccessError) {
    if (err.code === 'SYMLINK') return new Error(refusal.link(), { cause: err });
    if (err.code === 'NOT_FILE') return new Error(refusal.notFile(), { cause: err });
    if (err.code === 'NOT_DIR') return new Error(`a folder on the way to ${path} is not a folder; nothing was read.`, { cause: err });
    return new Error(`${path} cannot be read (${err.code}).`, { cause: err });
  }
  const code = (err as NodeJS.ErrnoException).code;
  if (typeof code !== 'string') return err instanceof Error ? err : new Error(String(err));
  const out = new Error(`${errnoText(code, err)}: ${path}`, { cause: err }) as NodeJS.ErrnoException;
  out.code = code;
  return out;
}

/**
 * The refusal read_file gives for a link on the way to a file outside the workspace that turned up
 * after the path was checked: nothing was read, and bash is no way around it.
 */
function resolvedReadLinkRefusal(path: string): string {
  return `${path}: a link on the way to the file is not followed; nothing was read. ` +
    'If the link was set while the file was being read, reading it once more checks the path anew. ' +
    'If the same refusal comes back, do not read it again. ' +
    'Do not read it with any other tool, bash included: bash would follow the link.';
}


/**
 * An open that failed for another reason than a link, said by the file's own path: the walk's
 * errors name it by the process handle it went through (a path in the process's fd table), which
 * the model would copy.
 */
function writeOpenError(path: string, err: unknown): Error {
  if (err instanceof WorkspaceAccessError) {
    if (err.code === 'NOT_FILE') return new Error(`${path} is not a regular file; nothing was written.`, { cause: err });
    if (err.code === 'NOT_DIR') return new Error(`a folder on the way to ${path} is not a folder; nothing was written.`, { cause: err });
    return err;
  }
  const code = (err as NodeJS.ErrnoException).code;
  return typeof code === 'string' ? new Error(`${errnoText(code, err)}: ${path}`, { cause: err }) : err instanceof Error ? err : new Error(String(err));
}

/**
 * Write `data` to `rel` below the directory `root`, opened once: every component below it with
 * O_NOFOLLOW, a file with a second name refused, the file emptied and then written. With `create`,
 * a missing file and missing directories get the modes a write by name gives them. A platform
 * without O_NOFOLLOW (Windows) writes by name, as before.
 */
function writeBelow(
  root: string, rel: string, path: string, data: string, create: boolean,
  refusal: { readonly link: () => string; readonly secondName: () => string },
): void {
  let anchor: WorkspaceAnchor;
  try {
    anchor = openAnchor(root);
  } catch (err) {
    // A platform without O_NOFOLLOW (Windows) has no handle-based write: the file is written by
    // name, as before handles were used here.
    if (err instanceof WorkspaceAccessError && err.code === 'UNSUPPORTED') {
      if (create) mkdirSync(dirname(path), { recursive: true });
      // Without `create` the file must exist, as the handle-based open requires. Emptied, then
      // written, through one descriptor — the same order as the handle-based write.
      const fd = openSync(path, create ? 'w' : 'r+');
      try {
        ftruncateSync(fd, 0);
        writeFileSync(fd, data, 'utf-8');
      } finally {
        closeSync(fd);
      }
      return;
    }
    throw err;
  }
  try {
    const umask = create ? creatingUmask() : 0;
    let fd: number;
    try {
      ({ fd } = openWrite(anchor, rel, create ? { createMode: 0o666 & ~umask, dirMode: 0o777 & ~umask } : {}));
    } catch (err) {
      if (err instanceof WorkspaceAccessError && err.code === 'SYMLINK') {
        throw new Error(refusal.link(), { cause: err });
      }
      throw writeOpenError(path, err);
    }
    try {
      const st = fstatSync(fd);
      if (st.nlink > 1) {
        throw new Error(refusal.secondName());
      }
      if (st.size > 0) ftruncateSync(fd, 0);
      writeFileSync(fd, data, 'utf-8');
    } finally {
      closeSync(fd);
    }
  } finally {
    closeAnchor(anchor);
  }
}

export const readFileTool: ToolEntry<ReadFileInput> = {
  definition: {
    name: 'read_file',
    description: 'Read the contents of a file at the given path.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object' as const,
      properties: {
        path: { type: 'string', description: 'Absolute path to the file' },
      },
      required: ['path'],
    },
  },
  readTarget: (path) => readTargetOf(path),
  handler: async (input: ReadFileInput, _agent: IAgent, call?: ToolCallContext): Promise<string> => {
    try {
      let fd: number;
      // The file the guard judged, when the engine resolved it (`judgedReadTarget`).
      const target = judgedReadTarget(input.path, call);
      if (target.kind === 'anchored') {
        try {
          fd = openRead(target.anchor, target.rel);
        } catch (err) {
          throw anchoredError(target.shown, err);
        }
        // A second name may be a file of the engine's outside the workspace, as for a write.
        if (fstatSync(fd).nlink > 1) {
          closeSync(fd);
          throw new Error(readSecondNameRefusal(target.shown, true));
        }
      } else {
        // Resolved by the check, so a link on the way was either followed then (a live one) or
        // stood at the file and pointed at nothing (a dead one): either way the walk refuses a link
        // it meets now instead of following it.
        const resolvedPath = target.path;
        fd = openResolvedRead(resolvedPath, {
          link: () => resolvedReadLinkRefusal(resolvedPath),
          notFile: () => `${resolvedPath} is not a regular file; read_file reads only regular files.`,
        });
        // With a workspace, a file outside it is one the check judged by this name; another name
        // of the same file it never saw. Without one (the CLI on the user's own machine) a second
        // name is common (a pnpm store, Nix, git objects) and the file is read as before.
        if (isWorkspaceActive() && fstatSync(fd).nlink > 1) {
          closeSync(fd);
          throw new Error(readSecondNameRefusal(resolvedPath, false));
        }
      }
      // Wrap file content in untrusted-data envelope. The content originates
      // outside the agent's trust boundary (user-provided file, attacker-
      // controllable in shared/managed workspaces) so any prompt-injection
      // payload it carries must be presented to the LLM as data, not framing.
      // See H-001 (OVERNIGHT-PUNCH-LIST-2026-05-25) — read_file used to be
      // exempt from the wrap via the INTERNAL_TOOLS allowlist in agent.ts.
      //
      // Open-once + fstat: same fd for stat and read closes the TOCTOU
      // window where an attacker could swap the file between two separate
      // path-based calls.
      let content: string;
      try {
        const stats = fstatSync(fd);
        if (stats.size > READ_FILE_HARD_CAP_BYTES) {
          const sizeMb = (stats.size / 1024 / 1024).toFixed(1);
          const hardMb = READ_FILE_HARD_CAP_BYTES / 1024 / 1024;
          throw new Error(
            `file too large (${sizeMb} MB exceeds ${hardMb} MB hard cap). ` +
            `Use \`spawn_agent\` with role='collector' to summarize this file, ` +
            `or read specific sections via shell tools (head, tail, sed).`,
          );
        }
        const oversized = stats.size > READ_FILE_SOFT_CAP_BYTES;
        const readLen = oversized ? READ_FILE_SOFT_CAP_BYTES : stats.size;
        const buf = Buffer.alloc(readLen);
        if (readLen > 0) readSync(fd, buf, 0, readLen, 0);
        // Slicing utf-8 mid-codepoint produces a trailing U+FFFD; strip it
        // so the visible payload ends cleanly.
        content = buf.toString('utf-8').replace(/�+$/, '');
        if (oversized) {
          const sizeKb = (stats.size / 1024).toFixed(1);
          const capKb = READ_FILE_SOFT_CAP_BYTES / 1024;
          content =
            `${content}\n\n[truncated: file is ${sizeKb} KB, only first ${capKb} KB shown. ` +
            `Spawn a collector agent (\`spawn_agent\` role='collector') to summarize the full file, ` +
            `or read specific sections via shell tools.]`;
        }
      } finally {
        closeSync(fd);
      }
      // Labelled by the name the call gave, not by the file a link at that name leads to.
      return wrapUntrustedData(content, `file:${basename(resolve(input.path))}`);
    } catch (err: unknown) {
      const cause = err instanceof Error ? err : new Error(String(err));
      throw new Error(`read_file: ${cause.message}`, { cause });
    }
  },
};

export const writeFileTool: ToolEntry<WriteFileInput> = {
  undo: 'restorable',
  writeTarget: (path) => writeTargetOf(path, 'write_file'),
  definition: {
    name: 'write_file',
    description: 'Write content to a file in the workspace, creating directories as needed. For something the user should see/download (a document, report, dataset), prefer `artifact_save` — it shows in the gallery with preview + export; write_file lands in the easily-missed files area.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object' as const,
      properties: {
        path: { type: 'string', description: 'Absolute path to the file' },
        content: { type: 'string', description: 'Content to write' },
      },
      required: ['path', 'content'],
    },
  },
  handler: async (input: WriteFileInput, agent: IAgent, call?: ToolCallContext): Promise<string> => {
    try {
      const contentBytes = Buffer.byteLength(input.content, 'utf-8');
      if (agent.sessionCounters.writeBytes + contentBytes > MAX_WRITE_BYTES_PER_SESSION) {
        throw new Error(`Session write limit (${MAX_WRITE_BYTES_PER_SESSION} bytes) exceeded.`);
      }
      // Block writing known-malicious payloads (reverse shells, miners, cron/SSH
      // persistence) — e.g. content laundered in from an untrusted tool result.
      const writeCheck = checkWriteContent(input.content, input.path);
      if (!writeCheck.safe) throw new Error(writeCheck.warning);
      // Without active workspace: ALL paths → ~/.lynox/workspace/ (absolute →
      // basename; relative → workspace-relative but confined — a `..` must NOT
      // escape, see confineToWorkspace).
      // With active workspace: resolve normally (validatePath enforces boundaries)
      // Either way the file the guard judged, when the engine resolved it (`judgedTarget`).
      const target = judgedTarget(input.path, call, 'write_file');
      if (target.kind === 'anchored') {
        refuseEvictionPlaceholder(input.content, target.shown);
        writeInPlace(target, input.content, true);
        agent.sessionCounters.writeBytes += contentBytes;
        return `Written to ${target.shown}`;
      }
      refuseEvictionPlaceholder(input.content, target.path);
      if (isInArtifactsRoot(target.path)) {
        writeArtifactFile(target.path, input.content, true);
      } else {
        writeResolvedFile(target.path, input.content, true);
      }
      agent.sessionCounters.writeBytes += contentBytes;
      return `Written to ${target.path}`;
    } catch (err: unknown) {
      const cause = err instanceof Error ? err : new Error(String(err));
      throw new Error(`write_file: ${cause.message}`, { cause });
    }
  },
};

export const editFileTool: ToolEntry<EditFileInput> = {
  undo: 'restorable',
  writeTarget: (path) => writeTargetOf(path, 'edit_file'),
  definition: {
    name: 'edit_file',
    description:
      'Make a targeted edit to an existing file by replacing an exact string — far cheaper than rewriting the whole file with write_file. ' +
      '`old_string` must match the file exactly (including whitespace) and be unique unless `replace_all` is true. ' +
      'Prefer this for revising artifacts (read_file the path returned by artifact_save first), long documents, configs, or code.',
    input_schema: {
      type: 'object' as const,
      properties: {
        path: { type: 'string', description: 'Absolute path to the file to edit' },
        old_string: { type: 'string', description: 'Exact text to find. Must be unique in the file unless replace_all is set.' },
        new_string: { type: 'string', description: 'Text to replace it with' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence instead of requiring a unique match (default: false)' },
      },
      required: ['path', 'old_string', 'new_string'],
    },
  },
  handler: async (input: EditFileInput, agent: IAgent, call?: ToolCallContext): Promise<string> => {
    try {
      if (input.old_string === input.new_string) {
        throw new Error('old_string and new_string are identical — nothing to change.');
      }
      const target = judgedTarget(input.path, call, 'edit_file');
      const realPath = target.kind === 'anchored' ? target.shown : target.path;
      // In the workspace the read and the write both go through its open directory.
      let fd: number;
      if (target.kind === 'anchored') {
        try {
          fd = openRead(target.anchor, target.rel);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            throw new Error(`file does not exist: ${realPath}. Use write_file to create it.`);
          }
          throw anchoredError(target.shown, err);
        }
      } else {
        try {
          // The path is resolved, so a link on the way to the file was set after that, or is the
          // file's own dead link, which the resolution could not follow. The read walks the path as
          // the write does, every folder without links, and refuses such a link before anything is
          // read or compared with old_string.
          fd = openResolvedRead(realPath, {
            link: () => isInArtifactsRoot(realPath) ? linkRefusal(realPath, relative(artifactsRoot(), realPath)) : resolvedLinkRefusal(realPath),
            notFile: () => `${realPath} is not a regular file; edit_file edits only regular files.`,
          });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            throw new Error(`file does not exist: ${realPath}. Use write_file to create it.`);
          }
          throw err;
        }
      }
      let original: string;
      try {
        const st = fstatSync(fd);
        // Before anything is compared: whether old_string matches would tell the content of a
        // file the write then refuses. A folder comes first: it has more than one link (`.`), and
        // only a regular file can have a second name.
        if (!st.isFile()) throw new Error(`${realPath} is not a regular file; edit_file edits only regular files.`);
        if (st.nlink > 1) {
          throw new Error(
            target.kind === 'path' && isInArtifactsRoot(realPath)
              ? artifactSecondNameRefusal(realPath, relative(artifactsRoot(), realPath))
              : secondNameRefusal(realPath),
          );
        }
        original = readFdCapped(fd, FILE_TOOL_READ_CAP_BYTES, realPath).toString('utf-8');
      } catch (err) {
        if (isReadLimit(err)) {
          const capMb = FILE_TOOL_READ_CAP_BYTES / 1024 / 1024;
          throw new Error(
            `${realPath} is larger than ${capMb} MB, too large for edit_file; nothing was changed. ${oversizeWayOut(agent, 'change', agent.changeset !== undefined)}`,
          );
        }
        throw err;
      } finally {
        closeSync(fd);
      }
      const segments = original.split(input.old_string);
      const matches = segments.length - 1;
      if (matches === 0) {
        throw new Error('old_string not found. Read the file first and copy the exact text, including whitespace.');
      }
      const replaceAll = input.replace_all === true;
      if (matches > 1 && !replaceAll) {
        throw new Error(`old_string matches ${matches} times — add surrounding context to make it unique, or set replace_all: true.`);
      }
      const updated = segments.join(input.new_string);
      // On the inserted text, not on `updated`: what is refused is WRITING the
      // placeholder. A file that already holds one can still be edited elsewhere.
      refuseEvictionPlaceholder(input.new_string, realPath);

      // Scan the post-edit content too, so an edit can't assemble a malicious
      // payload that a single write_file would have been blocked from creating.
      const writeCheck = checkWriteContent(updated, realPath);
      if (!writeCheck.safe) throw new Error(writeCheck.warning);

      // Charge only the net growth against the write budget (an edit usually
      // shrinks or barely grows the file — unlike a full write_file rewrite).
      const delta = Math.max(0, Buffer.byteLength(updated, 'utf-8') - Buffer.byteLength(original, 'utf-8'));
      if (agent.sessionCounters.writeBytes + delta > MAX_WRITE_BYTES_PER_SESSION) {
        throw new Error(`Session write limit (${MAX_WRITE_BYTES_PER_SESSION} bytes) exceeded.`);
      }
      if (target.kind === 'anchored') {
        writeInPlace(target, updated, false);
      } else if (isInArtifactsRoot(realPath)) {
        writeArtifactFile(realPath, updated, false);
      } else {
        writeResolvedFile(realPath, updated, false);
      }
      agent.sessionCounters.writeBytes += delta;
      const n = replaceAll ? matches : 1;
      return `Edited ${realPath} (${n} replacement${n === 1 ? '' : 's'})`;
    } catch (err: unknown) {
      const cause = err instanceof Error ? err : new Error(String(err));
      throw new Error(`edit_file: ${cause.message}`, { cause });
    }
  },
};

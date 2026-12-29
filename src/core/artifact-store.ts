/**
 * ArtifactStore — persistent storage for agent-generated artifacts.
 *
 * Artifacts are interactive creations (dashboards, diagrams, reports) that
 * the user wants to keep beyond the chat session. Stored as JSON index +
 * individual content files in ~/.lynox/artifacts/, and the reports a chat
 * contained for store connections saved in ~/.lynox/artifacts-contained/.
 */
import { basename, dirname, join, resolve } from 'node:path';
import { closeSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, unlinkSync, existsSync, readdirSync, type Stats } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { getLynoxDir } from './config.js';
import { stampedArtifactsDir } from './stamped-paths.js';
import { containsEvictionMarker } from './artifact-eviction.js';
import {
  closeAnchor, ensureSubAnchor, listDir, lstatAt, onAnchorMount, openAnchor, openRead, openSubAnchor, openWrite, readFdCapped, readFileAt, rmdirAt, statEntry, unlinkAt, walk, writeFileAt,
  STAGE_PREFIX, WorkspaceAccessError, type WorkspaceAnchor,
} from './workspace-fd.js';
import { creatingUmask } from './workspace-rel.js';
import { readStamp, type ContainedConnection, type Stamp, type StampAccess } from './containment.js';
import { StampedWriteRefused, stampAfterWrite, type StampGate } from './stamp-write-rule.js';
import { StampedReadRefused, admitRead, listShows, type StampReader } from './stamp-read-rule.js';

const SAFE_ID = /^[a-f0-9-]{8}$/;

/** Whether `id` has the shape of an artifact id: a row may name it then, and `save` keeps it. */
export function isArtifactId(id: unknown): id is string {
  return typeof id === 'string' && SAFE_ID.test(id);
}

/** How many prior versions to retain per artifact. A small ring — enough to
 *  recover from an accidental clobber (the "v2 → v7 wrong-name" case) without
 *  growing the store unbounded. Oldest beyond this are pruned on each save. */
const MAX_VERSIONS = 10;

/** `csv`/`tsv`/`json`/`text` are downloadable data files — they render in the
 *  chat as a code preview with a download button, not as an HTML iframe. */
export type ArtifactType = 'html' | 'mermaid' | 'svg' | 'markdown' | 'csv' | 'tsv' | 'json' | 'text';

export interface ArtifactMeta {
  id: string;
  title: string;
  description: string;
  type: ArtifactType;
  createdAt: string;
  updatedAt: string;
  threadId: string;
  /** Bumped on every save AND on every external edit (file tools / bash)
   *  detected by reconcile(). Legacy entries without it normalize to 1. */
  version: number;
  /** Set when the content file is the engine's placeholder rather than a document: a save that
   *  stored the placeholder lost the document. `artifact_save` and the file tools refuse such
   *  content now; this marks files written before they did, or by a path without that check.
   *  Computed on read, never written to the index; absent when the file is fine, larger than a
   *  placeholder can leave, or unreadable. */
  lostOnSave?: true;
  /** Set when the report is stamped: it lies in the stamped root, where no file tool reads. */
  stamped?: true;
}

export interface Artifact extends ArtifactMeta {
  content: string;
  /** Populated ONLY when save() overwrote an existing artifact. Lets the
   *  caller surface the overwrite (and a recovery path) instead of silently
   *  replacing good content — the "v2 → v7 wrong-name clobber" failure mode
   *  (2026-06-04, lynox Marktanalyse). Absent on create. */
  overwrite?: ArtifactOverwrite;
}

export interface ArtifactOverwrite {
  previousVersion: number;
  previousBytes: number;
  newBytes: number;
  /** The prior content, snapshotted into the version history before the
   *  overwrite (a `versions/<id>.v<n>.html` file) — recover with read_file or
   *  artifact_restore. Up to MAX_VERSIONS steps are kept. */
  backupPath: string;
  /** Large replacement (content shrank to <50% of the previous size) — a
   *  likely accidental full-rewrite worth a second look. */
  significant: boolean;
}

/** The placeholder forms are a few hundred bytes at most, so a document lost
 *  by saving one left a file of about that size, a heading at most around it.
 *  Its own number, not EVICTION_MIN_CHARS: that is a minimum BODY length in
 *  chars, and lowering it must not stop lost files from being marked. A larger file that contains the placeholder is a document that
 *  quotes it, or one with a copied placeholder inside — it is still readable,
 *  and the notice the UI shows ("only a placeholder was stored") would be false. */
const LOST_ON_SAVE_MAX_BYTES = 2048;

/** `bytes` is the file's size on disk, the number list() reads by stat — not
 *  the decoded string's length, which grows where the file is not valid UTF-8. */
function isLostOnSave(bytes: number, content: string): boolean {
  return bytes <= LOST_ON_SAVE_MAX_BYTES && containsEvictionMarker(content);
}

/** Thrown by {@link ArtifactStore.save} for content that holds only the engine's placeholder, not
 *  a document ({@link isLostOnSave}). Each caller words it for whoever reads it. */
export class ArtifactPlaceholderError extends Error {
  constructor() {
    super('The content holds only the engine\'s placeholder, not a document. Nothing was saved.');
    this.name = 'ArtifactPlaceholderError';
  }
}

/**
 * Thrown by {@link ArtifactStore.save} when the artifact's file is a link, or has a second name (a
 * hard link): the store writes neither through, so nothing was written. Each caller words it.
 */
export class ArtifactFileRefusedError extends Error {
  constructor(readonly reason: 'link' | 'second-name', readonly path: string) {
    super(reason === 'link'
      ? `${path}: a link on the way to the file is not followed; nothing was written`
      : `${path} has more than one name (a hard link); nothing was written`);
    this.name = 'ArtifactFileRefusedError';
  }
}

/** A kernel error said by the file's path, its `code` kept for callers that branch on it. */
function errnoError(code: string, path: string, cause: unknown): Error {
  return Object.assign(new Error(`${code}: ${path}`, { cause }), { code });
}

/**
 * Thrown by {@link ArtifactStore.restore} when the version to restore is a link or has a second
 * name: it was not read, and nothing was restored.
 */
export class ArtifactVersionRefusedError extends Error {
  constructor(readonly id: string, readonly version: number) {
    super(`v${version} of artifact ${id} is a link or has more than one name, so it was not read; nothing was restored`);
    this.name = 'ArtifactVersionRefusedError';
  }
}

/**
 * The store reaches its files through a handle on its directory, opened once and held, each
 * component below it opened without following links: a link put into the directory (by bash, say)
 * is neither written through nor read through, and a folder above it swapped for a link later
 * does not move the store. The handle is opened again only when the directory was deleted (the
 * erasure removes it), and then from a second handle, held on the folder it was in, so a folder
 * above swapped for a link meanwhile is not followed either. Sizes and times are read through the
 * handle as well. On Linux this needs
 * /proc, as the workspace does. A platform without that kind of open (Windows) uses names, as
 * before.
 */
/** An entry of a root's index: a report in the stamped root carries its stamp as stored. */
type IndexEntry = ArtifactMeta & { stamp?: unknown };

/** The types a stamped report may have: neither is a file export, and neither loads anything. */
const STAMPED_TYPES: ReadonlySet<ArtifactType> = new Set<ArtifactType>(['markdown', 'mermaid']);

/**
 * A stamped report as a reader gets it: a type other than markdown or mermaid, which only a write
 * outside the store can leave in the stamped index, is handed out as text, so nothing renders it.
 */
function asStampedRead<T extends { type: ArtifactType }>(a: T): T {
  return STAMPED_TYPES.has(a.type) ? a : { ...a, type: 'text' };
}

class ArtifactRoot {
  private readonly dir: string;
  private readonly indexPath: string;
  private index: IndexEntry[] = [];
  /** Whether a file dropped into the directory is taken in as an artifact (`reconcile`). */
  private readonly adoptOrphans: boolean;
  /** An id whose file is never taken in here: it belongs to the other root. */
  private readonly notAdopted: (id: string) => boolean;
  /** The index file is there and could not be read: nothing in it can be told. */
  private unreadable = false;
  /** The directory as resolved when the store was made (an operator may have linked it). */
  private readonly anchorDir: string;
  /** The held handle; null where the platform has none. */
  private anchor: WorkspaceAnchor | null;
  /** A handle on the folder the directory is in, held to make the directory again after a
   *  deletion; null where the platform has none, or where that folder cannot be opened (off
   *  Linux a folder opens only with read permission): a deleted directory is then refused. */
  private readonly parent: WorkspaceAnchor | null;

  constructor(dir: string, opts: { readonly adoptOrphans: boolean; readonly notAdopted?: (id: string) => boolean }) {
    this.dir = dir;
    this.adoptOrphans = opts.adoptOrphans;
    this.notAdopted = opts.notAdopted ?? (() => false);
    mkdirSync(this.dir, { recursive: true });
    this.anchorDir = realpathSync(this.dir);
    ({ parent: this.parent, anchor: this.anchor } = this.openStoreAnchors());
    this.indexPath = join(this.dir, 'index.json');
    this.loadIndex();
  }

  /**
   * The folder handle, and the directory opened below it, so the two are the same folder and its
   * child: a folder on the way swapped between two opens by name would part them. Where the
   * folder cannot be opened, the directory is opened by its resolved name, without a folder handle.
   */
  private openStoreAnchors(): { parent: WorkspaceAnchor | null; anchor: WorkspaceAnchor | null } {
    let parent: WorkspaceAnchor;
    try {
      parent = openAnchor(dirname(this.anchorDir));
    } catch (err) {
      if (err instanceof WorkspaceAccessError && err.code === 'UNSUPPORTED') return { parent: null, anchor: null };
      if ((err as NodeJS.ErrnoException).code !== 'EACCES') throw err;
      return { parent: null, anchor: openAnchor(this.anchorDir) };
    }
    try {
      return { parent, anchor: openSubAnchor(parent, basename(this.anchorDir)) };
    } catch (err) {
      closeAnchor(parent);
      throw err;
    }
  }

  /**
   * The held handle, opened again if its directory was deleted (or its filesystem no longer
   * answers for it); null where there is none. A directory renamed away is not noticed: the
   * store keeps writing into it. Comparing the handle with what the path names now would
   * follow a folder above the store that was swapped for a link — the move the handle is held
   * against.
   */
  private liveAnchor(): WorkspaceAnchor | null {
    if (this.anchor === null) return null;
    let gone: boolean;
    try {
      gone = fstatSync(this.anchor.fd).nlink === 0;
    } catch (err) {
      // A filesystem that no longer answers for the directory. Anything else (EBADF: the
      // descriptor itself is wrong) is passed on: reopening would close a number that may
      // belong to someone else now.
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ESTALE' && code !== 'EIO' && code !== 'ENOENT') throw err;
      gone = true;
    }
    if (gone) this.reopen(this.anchor);
    return this.anchor;
  }

  /**
   * Make and open the directory again below the held folder handle, its name opened without
   * following a link, then let go of the old handle. A folder handle whose own folder is gone
   * is refused, not made again by name. If the open fails, the old handle stays held — its
   * directory is still gone, so the next use tries again and fails the same way, never on a
   * closed descriptor that may have been handed out again.
   */
  private reopen(old: WorkspaceAnchor): void {
    if (this.parent === null) throw new Error(`${this.anchorDir} is gone, and there is no handle on its folder to make it again from`);
    let next: WorkspaceAnchor;
    try {
      next = ensureSubAnchor(this.parent, basename(this.anchorDir), 0o777 & ~creatingUmask());
    } catch (err) {
      // A kernel error is said by the directory's path, not by the process handle path it went through.
      const code = (err as NodeJS.ErrnoException).code;
      if (!(err instanceof WorkspaceAccessError) && typeof code === 'string') throw errnoError(code, this.anchorDir, err);
      throw err;
    }
    this.anchor = next;
    closeAnchor(old);
  }

  /**
   * GDPR Art. 17: forget every artifact this instance has indexed. The erasure removes the
   * directory; without this the gallery keeps listing the erased titles from memory, and
   * the next save writes them back into `index.json`.
   */
  forgetAll(): void {
    this.index = [];
    this.unreadable = false;
    // The handle is opened again on its next use: its directory is gone (see liveAnchor). Only
    // a store without one makes it here, by name.
    if (this.anchor === null) mkdirSync(this.dir, { recursive: true });
  }

  /**
   * Run `op` on the store's handle; `byName` where the platform has none. An error from the
   * kernel names the file by its path below the store, not by the process handle path it went
   * through, which the model would copy.
   */
  private atDir<T>(rel: string, op: (anchor: WorkspaceAnchor) => T, byName: () => T): T {
    const anchor = this.liveAnchor();
    if (anchor === null) return byName();
    try {
      return op(anchor);
    } catch (err) {
      if (err instanceof WorkspaceAccessError || err instanceof ArtifactFileRefusedError) throw err;
      const code = (err as NodeJS.ErrnoException).code;
      if (typeof code === 'string') throw errnoError(code, join(this.dir, rel), err);
      throw err;
    }
  }

  /** Read a file below the directory; a link on the way is refused, not followed. */
  private readRel(rel: string): Buffer {
    return this.atDir(rel, anchor => readFileAt(anchor, rel), () => readFileSync(join(this.dir, rel)));
  }

  /**
   * lstat of an entry below the directory, through the handle: a link at it is reported as one,
   * and a link on the way, or an entry gone, gives null. Sizes and times read so are the store's.
   */
  private statRel(rel: string): Stats | null {
    try {
      return this.atDir(rel, anchor => lstatAt(anchor, rel), () => lstatSync(join(this.dir, rel)));
    } catch {
      return null;
    }
  }

  /**
   * Read an artifact's content or a version, as {@link readRel}, and refuse a file with a second
   * name too: that name may be a file outside the directory, which a snapshot or a restore would
   * copy into an artifact. (With hard-link protection off, a file the engine later replaced by
   * rename has one name again; this check is a second layer, not the boundary.) Not for the
   * index: an index read as missing is written anew, empty.
   */
  private readArtifactRel(rel: string): Buffer {
    return this.atDir(rel, anchor => {
      const fd = openRead(anchor, rel);
      try {
        if (fstatSync(fd).nlink > 1) throw new ArtifactFileRefusedError('second-name', join(this.dir, rel));
        return readFdCapped(fd, Number.MAX_SAFE_INTEGER, rel);
      } finally {
        closeSync(fd);
      }
    }, () => readFileSync(join(this.dir, rel)));
  }

  /**
   * Open an artifact's content file for writing in place, its inode kept (the file tools edit the
   * same file), creating it when missing. A link at the file and a file with a second name are
   * refused here, before anything else of the save happens. `fd` is null where the platform has
   * no handle: {@link fillContent} then writes by name. `created`: the file did not exist.
   */
  private openContent(rel: string): { fd: number | null; created: boolean } {
    const path = join(this.dir, rel);
    return this.atDir<{ fd: number | null; created: boolean }>(rel, anchor => {
      const umask = creatingUmask();
      let fd: number;
      let created: boolean;
      try {
        ({ fd, created } = openWrite(anchor, rel, { createMode: 0o666 & ~umask }));
      } catch (err) {
        if (err instanceof WorkspaceAccessError && err.code === 'SYMLINK') throw new ArtifactFileRefusedError('link', path);
        throw err;
      }
      try {
        if (fstatSync(fd).nlink > 1) throw new ArtifactFileRefusedError('second-name', path);
      } catch (err) {
        closeSync(fd);
        throw err;
      }
      return { fd, created };
    }, () => ({ fd: null, created: !existsSync(path) }));
  }

  /**
   * When a save wrote its file: the time {@link fillContent} read from the file it wrote, if that
   * is later than `now`, the time the save took before it wrote. reconcile() counts a file newer
   * than its entry as edited outside a save, so an entry dated before a write that landed late
   * would count the save twice.
   */
  private writtenAt(mtimeMs: number | null, now: string): string {
    return mtimeMs !== null && mtimeMs > Date.parse(now) ? new Date(mtimeMs).toISOString() : now;
  }

  /**
   * Empty and write the file {@link openContent} opened, and close it. Returns the file's
   * modification time, read through the handle before it closes (without a handle, by name
   * right after the write), or null if it cannot be read.
   */
  private fillContent(fd: number | null, rel: string, data: string): number | null {
    if (fd === null) {
      writeFileSync(join(this.dir, rel), data, 'utf-8');
      return this.statRel(rel)?.mtimeMs ?? null;
    }
    try {
      if (fstatSync(fd).size > 0) ftruncateSync(fd, 0);
      writeFileSync(fd, data, 'utf-8');
      try { return fstatSync(fd).mtimeMs; } catch { return null; }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      throw typeof code === 'string' ? errnoError(code, join(this.dir, rel), err) : err;
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Replace a file the store alone keeps (the index, a version): a new file renamed over it, so a
   * link there is replaced, not followed. A file already there keeps its mode.
   */
  private replaceRel(rel: string, data: string): void {
    const umask = creatingUmask();
    this.atDir(
      rel,
      anchor => {
        let before: ReturnType<typeof statEntry> = null;
        try { before = statEntry(anchor, rel); } catch { /* its folder is missing or refused; writeFileAt says which */ }
        const fileMode = before?.type === 'file' ? before.mode & 0o7777 : 0o666 & ~umask;
        writeFileAt(anchor, rel, data, { fileMode, dirMode: 0o777 & ~umask });
      },
      () => {
        mkdirSync(dirname(join(this.dir, rel)), { recursive: true });
        writeFileSync(join(this.dir, rel), data, 'utf-8');
      },
    );
  }

  private loadIndex(): void {
    try {
      if (this.statRel('index.json') !== null) {
        const raw = JSON.parse(this.readRel('index.json').toString('utf-8')) as Array<ArtifactMeta & { runId?: unknown }>;
        // Normalize legacy entries that predate the `version` field. A `runId` an older version
        // wrote here is dropped: which run saved a version is kept in run history.
        this.index = raw.map(({ runId: _legacyRunId, ...m }) => ({ ...m, version: m.version ?? 1 }));
      }
    } catch {
      this.index = [];
      this.unreadable = true;
    }
  }

  /** The index file is there and could not be read. */
  get indexUnreadable(): boolean {
    return this.unreadable;
  }

  /** Whether the id is this root's: in its index, or a file under its name that reconcile would take in. */
  has(id: string): boolean {
    if (this.index.some(a => a.id === id)) return true;
    if (!SAFE_ID.test(id)) return false;
    return this.statRel(`${id}.html`) !== null;
  }

  /** Whether the index holds the id. */
  indexes(id: string): boolean {
    return this.index.some(a => a.id === id);
  }

  /**
   * As {@link has}, and anything under a version name of the id counts too (a file, or a link or
   * folder a store write would fail on): what a fresh id must not meet.
   */
  holds(id: string): boolean {
    if (this.has(id)) return true;
    if (!SAFE_ID.test(id)) return false;
    const re = new RegExp(`^${id}\\.v\\d+\\.html$`);
    try {
      return this.atDir(
        'versions',
        anchor => listDir(anchor, 'versions').some(e => re.test(e.name)),
        () => readdirSync(this.versionsDir()).some(n => re.test(n)),
      );
    } catch {
      // As listVersionNumbers: a versions folder that cannot be listed holds no version here.
      return false;
    }
  }

  /** The index entry, as stored (with its stamp, in the stamped root). */
  entry(id: string): IndexEntry | undefined {
    return this.index.find(a => a.id === id);
  }

  /** Every entry, as stored. */
  entries(): readonly IndexEntry[] {
    return [...this.index];
  }

  /**
   * The names in the directory (`''`) or in its versions folder, through the store's handle, for
   * the erasure: a folder that is not there lists as empty, a link at it or any other error throws,
   * so the erasure never reads a listing it could not make as "nothing left". Each entry with its
   * type; a name that cannot be told exactly is the store's to report, never to guess at.
   */
  private listForErasure(rel: '' | 'versions'): Array<{ name: string; type: string; exact: boolean }> {
    try {
      return this.atDir<Array<{ name: string; type: string; exact: boolean }>>(
        rel,
        anchor => listDir(anchor, rel).map(e => ({ name: e.name, type: e.type, exact: e.exactName })),
        () => readdirSync(rel === '' ? this.dir : this.versionsDir(), { withFileTypes: true })
          .map(e => ({ name: e.name, type: e.isDirectory() ? 'dir' : e.isSymbolicLink() ? 'symlink' : e.isFile() ? 'file' : 'other', exact: true })),
      );
    } catch (err) {
      if (rel === 'versions' && (err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
  }

  /**
   * Ids with a content file or a version in the directory and no entry in the index: left by a
   * save that ended between its file and its index, or by an index that is gone. Listed as
   * {@link listForErasure} lists, so a listing that fails fails the erasure.
   */
  strayIds(): string[] {
    const ids = new Set<string>();
    // A folder under such a name is not a report's file: removeLeftovers takes it.
    for (const e of this.listForErasure('')) { const m = /^([a-f0-9-]{8})\.html$/.exec(e.name); if (e.exact && e.type !== 'dir' && m) ids.add(m[1]!); }
    for (const e of this.listForErasure('versions')) { const m = /^([a-f0-9-]{8})\.v\d+\.html$/.exec(e.name); if (e.exact && e.type !== 'dir' && m) ids.add(m[1]!); }
    return [...ids].filter(id => !this.index.some(a => a.id === id));
  }

  /**
   * For the owner's search: how many entries of the directory and its versions folder are a
   * staged file a write left before its rename (it may hold a version's content or a copy of the
   * index), carry a name that cannot be read exactly, or are a folder under a report's or a
   * version's name of an id the index does not hold ({@link strayIds} takes no folder, and
   * {@link removeLeftovers} removes it with what is in it). Their text is not searched, so each
   * makes the search incomplete. Listed as {@link listForErasure} lists: a listing that fails throws.
   */
  residueCount(): number {
    let n = 0;
    const unindexedFolder = (e: { name: string; type: string }, re: RegExp): boolean => {
      const m = re.exec(e.name);
      return m !== null && e.type === 'dir' && !this.index.some(a => a.id === m[1]);
    };
    for (const [rel, re] of [['', /^([a-f0-9-]{8})\.html$/], ['versions', /^([a-f0-9-]{8})\.v\d+\.html$/]] as const) {
      for (const e of this.listForErasure(rel)) if (!e.exact || e.name.startsWith(STAGE_PREFIX) || unindexedFolder(e, re)) n++;
    }
    return n;
  }

  /**
   * After {@link strayIds} went: every entry that is still not the store's own — a staged file a
   * write left before its rename (it holds a version's content or a copy of the index), an entry
   * of any type (a link, say) under a version name of an id the index does not hold, and a folder
   * under a report's name of such an id. Each
   * goes through the store's handle: a link is removed, not its target; a folder goes with what
   * is in it ({@link removeFolder}). One that cannot go fails the erasure, which runs again, and
   * a name that cannot be told exactly is named in the failure.
   */
  removeLeftovers(): void {
    const gone = (rel: string, type: string): void => {
      try {
        if (type === 'dir') this.removeFolder(rel);
        else this.atDir(rel, anchor => unlinkAt(anchor, rel), () => unlinkSync(join(this.dir, rel)));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    };
    const inexact = (e: { name: string; exact: boolean }, rel: string): void => {
      if (!e.exact) throw new Error(`an entry whose name cannot be read exactly is in ${rel === '' ? 'the folder' : rel}: ${JSON.stringify(e.name)}`);
    };
    for (const e of this.listForErasure('')) {
      const m = /^([a-f0-9-]{8})\.html$/.exec(e.name);
      if (!e.name.startsWith(STAGE_PREFIX) && !(m && e.type === 'dir' && !this.index.some(a => a.id === m[1]))) continue;
      inexact(e, '');
      gone(e.name, e.type);
    }
    for (const e of this.listForErasure('versions')) {
      const m = /^([a-f0-9-]{8})\.v\d+\.html$/.exec(e.name);
      if (!e.name.startsWith(STAGE_PREFIX) && !(m && !this.index.some(a => a.id === m[1]))) continue;
      inexact(e, 'versions');
      gone(`versions/${e.name}`, e.type);
    }
  }

  /**
   * As {@link removeLeftovers}, for ONE id the index no longer holds: a folder under its report's
   * name and an entry of any type under one of its version names. Nothing of another id is
   * touched, and no staged file either: its random name says nothing of which report it belongs
   * to, and it may be a save another process has not renamed yet.
   */
  removeLeftoversOf(id: string): void {
    if (!SAFE_ID.test(id) || this.index.some(a => a.id === id)) return;
    const gone = (rel: string, type: string): void => {
      try {
        if (type === 'dir') this.removeFolder(rel);
        else this.atDir(rel, anchor => unlinkAt(anchor, rel), () => unlinkSync(join(this.dir, rel)));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    };
    for (const e of this.listForErasure('')) {
      if (e.exact && e.name === `${id}.html` && e.type === 'dir') gone(e.name, e.type);
    }
    const version = new RegExp(`^${id}\\.v\\d+\\.html$`);
    for (const e of this.listForErasure('versions')) {
      if (e.exact && version.test(e.name)) gone(`versions/${e.name}`, e.type);
    }
  }

  /**
   * The text of every prior version of `id`, for the owner's search, listed strictly as the
   * erasure lists: a versions folder that cannot be listed throws, never reads as "no versions".
   * A version that cannot be read (a link, a file with a second name, a read error) is counted
   * under `unreadable`, not left out in silence.
   */
  versionTextsOf(id: string): { texts: string[]; unreadable: number } {
    if (!SAFE_ID.test(id)) return { texts: [], unreadable: 0 };
    const re = new RegExp(`^${id}\\.v(\\d+)\\.html$`);
    const texts: string[] = [];
    let unreadable = 0;
    for (const e of this.listForErasure('versions')) {
      const m = re.exec(e.name);
      if (!m) continue;
      if (!e.exact || e.type !== 'file') { unreadable++; continue; }
      try {
        texts.push(this.readArtifactRel(`versions/${e.name}`).toString('utf-8'));
      } catch {
        unreadable++;
      }
    }
    return { texts, unreadable };
  }

  /**
   * Remove a folder below the directory with all it holds, through the store's handle: nothing
   * below it is followed (a link goes as a link), the deepest entries first. A folder on another
   * mount (the folder itself or one in it), or a name that cannot be told exactly, is not reached:
   * the removal fails and names it, before anything is removed. An entry gone meanwhile is passed.
   */
  private removeFolder(rel: string): void {
    const passGone = (fn: () => void): void => {
      try { fn(); } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
    };
    this.atDir(rel, anchor => {
      if (!onAnchorMount(anchor, rel)) throw new Error(`${rel} is on another mount`);
      const tree = walk(anchor, rel);
      if (tree.mountBoundaries.length > 0) throw new Error(`${rel} holds a folder on another mount: ${tree.mountBoundaries.join(', ')}`);
      const odd = tree.entries.find(e => !e.exactName);
      if (odd !== undefined) throw new Error(`an entry whose name cannot be read exactly is in ${rel}: ${JSON.stringify(odd.rel)}`);
      // Pre-order: reversed, every entry comes before the folder it is in.
      for (const e of [...tree.entries].reverse()) {
        passGone(() => { if (e.type === 'dir') rmdirAt(anchor, `${rel}/${e.rel}`); else unlinkAt(anchor, `${rel}/${e.rel}`); });
      }
      rmdirAt(anchor, rel);
    }, () => rmSync(join(this.dir, rel), { recursive: true }));
  }

  /**
   * Remove an artifact for the erasure: its content file, every version, then its entry. Unlike
   * {@link delete}, a file that cannot be removed fails it (a file already gone does not), and the
   * entry stays until its files are gone, so running it again reaches them.
   */
  erase(id: string): void {
    this.contentPath(id); // validates the id
    const gone = (fn: () => void): void => {
      try { fn(); } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
    };
    const rel = `${id}.html`;
    gone(() => this.atDir(rel, anchor => unlinkAt(anchor, rel), () => unlinkSync(this.contentPath(id))));
    // Listed strictly: a versions folder that cannot be listed fails the erasure, never reads as empty.
    const versions = (): number[] => this.listForErasure('versions')
      .flatMap(e => { const m = new RegExp(`^${id}\\.v(\\d+)\\.html$`).exec(e.name); return e.exact && e.type === 'file' && m ? [parseInt(m[1]!, 10)] : []; });
    for (const n of versions()) gone(() => this.unlinkVersion(id, n));
    if (versions().length > 0) throw new Error(`versions of artifact ${id} are still there`);
    const idx = this.index.findIndex(a => a.id === id);
    if (idx !== -1) {
      this.index.splice(idx, 1);
      this.saveIndex();
    }
  }

  /**
   * Read-through reconciliation: artifacts live at a fixed path the agent can
   * reach with the standard file tools (read_file / edit / bash). When a
   * content file is edited externally, its mtime moves ahead of the index —
   * we detect that here and bump version + updatedAt so the gallery stays
   * truthful without a filesystem watcher. Also adopts content files created
   * directly via file tools (named `<id>.html`). Called on every list()/get().
   */
  private reconcile(): void {
    let changed = false;

    for (const meta of this.index) {
      try { this.contentPath(meta.id); } catch { continue; }
      const st = this.statRel(`${meta.id}.html`);
      if (st === null || !st.isFile()) continue;
      const mtimeMs = st.mtimeMs;
      const indexedMs = Date.parse(meta.updatedAt);
      // 1s tolerance: our own writeFileSync sets mtime ~= updatedAt.
      if (Number.isFinite(indexedMs) && mtimeMs > indexedMs + 1000) {
        meta.updatedAt = new Date(mtimeMs).toISOString();
        // A new version: which run saved a version is noted per version (`RunHistory.recordArtifactRun`),
        // so text edited outside a save reads no run's links.
        meta.version += 1;
        changed = true;
      }
    }

    // Adopt orphan content files (well-formed `<id>.html`) dropped in directly.
    let entries: string[];
    try {
      entries = this.atDir(
        '',
        anchor => listDir(anchor, '').filter(e => e.exactName).map(e => e.name),
        () => readdirSync(this.dir),
      );
    } catch { entries = []; }
    for (const f of entries) {
      if (!f.endsWith('.html')) continue;
      const id = f.slice(0, -'.html'.length);
      if (!this.adoptOrphans || !SAFE_ID.test(id) || this.index.some(a => a.id === id) || this.notAdopted(id)) continue;
      // A regular file with one name only: a link named like an artifact is not adopted as one,
      // nor a file whose other name may be outside (get() would not read it).
      const st = this.statRel(f);
      if (st === null || !st.isFile() || st.nlink > 1) continue;
      const iso = new Date(st.mtimeMs).toISOString();
      this.index.push({
        id, title: id, description: '', type: 'html',
        createdAt: iso, updatedAt: iso, threadId: '', version: 1,
      });
      changed = true;
    }

    if (changed) this.saveIndex();
  }

  /** Absolute path of an artifact's content file — surfaced to the agent so it
   *  can read/edit artifacts with the standard file tools. */
  pathFor(id: string): string {
    return this.contentPath(id);
  }

  private versionsDir(): string {
    return join(this.dir, 'versions');
  }

  /** Path of a stored prior version. Versions live in a `versions/` subdir so
   *  reconcile()'s top-level `<id>.html` orphan scan never sees them. */
  private versionPath(id: string, n: number): string {
    if (!SAFE_ID.test(id)) throw new Error(`Invalid artifact ID: ${id}`);
    if (!Number.isInteger(n) || n < 1) throw new Error(`Invalid version: ${n}`);
    const dir = this.versionsDir();
    const p = resolve(dir, `${id}.v${n}.html`);
    if (!p.startsWith(dir)) throw new Error('Path traversal detected');
    return p;
  }

  private listVersionNumbers(id: string): number[] {
    // Defensive: every internal caller already holds a stored SAFE_ID, but
    // this guards the public history() path so an unvalidated id can never be
    // interpolated into the RegExp below. SAFE_ID's charset is regex-literal.
    if (!SAFE_ID.test(id)) return [];
    let entries: string[];
    try {
      // Regular files only: a link named like a version is not one of the store's.
      entries = this.atDir(
        'versions',
        anchor => listDir(anchor, 'versions').filter(e => e.type === 'file' && e.exactName).map(e => e.name),
        () => readdirSync(this.versionsDir()),
      );
    } catch { return []; }
    const re = new RegExp(`^${id}\\.v(\\d+)\\.html$`);
    const out: number[] = [];
    for (const f of entries) {
      const m = re.exec(f);
      if (m) out.push(parseInt(m[1]!, 10));
    }
    return out;
  }

  private versionRel(id: string, n: number): string {
    this.versionPath(id, n); // validates id and n
    return `versions/${id}.v${n}.html`;
  }

  private unlinkVersion(id: string, n: number): void {
    const rel = this.versionRel(id, n);
    this.atDir(rel, anchor => unlinkAt(anchor, rel), () => unlinkSync(this.versionPath(id, n)));
  }

  /** Snapshot content as version `n`, then prune to the newest MAX_VERSIONS. */
  private snapshotVersion(id: string, n: number, content: string): string {
    this.replaceRel(this.versionRel(id, n), content);
    const nums = this.listVersionNumbers(id).sort((a, b) => b - a);
    for (const old of nums.slice(MAX_VERSIONS)) {
      try { this.unlinkVersion(id, old); } catch { /* already gone */ }
    }
    return this.versionPath(id, n);
  }

  /** Prior versions available for rollback, newest first. Captures save()-path
   *  overwrites; external file-tool edits bump the version but can't be
   *  snapshotted retroactively (the prior bytes are already gone from disk). */
  history(id: string): Array<{ version: number; bytes: number; savedAt: string }> {
    const out: Array<{ version: number; bytes: number; savedAt: string }> = [];
    for (const n of this.listVersionNumbers(id).sort((a, b) => b - a)) {
      // Listed as a regular file through the handle; gone since, it is left out.
      const st = this.statRel(this.versionRel(id, n));
      if (st === null || !st.isFile()) continue;
      out.push({ version: n, bytes: st.size, savedAt: new Date(st.mtimeMs).toISOString() });
    }
    return out;
  }

  /** Absolute path of a stored prior version, for the agent to read_file. */
  versionPathFor(id: string, n: number): string {
    return this.versionPath(id, n);
  }

  /** Roll an artifact back to a stored prior version. The restore is itself a
   *  save(), so the CURRENT content is snapshotted first (rollback is
   *  reversible) and the artifact bumps to a fresh version. Returns null if the
   *  artifact or that version is missing; a version that is a link or has a second name is
   *  refused ({@link ArtifactVersionRefusedError}), and one that holds only the placeholder
   *  is refused like any save ({@link ArtifactPlaceholderError}). */
  restore(id: string, version: number, stamp?: Stamp): Artifact | null {
    const meta = this.index.find(a => a.id === id);
    if (!meta) return null;
    let content: string;
    try {
      content = this.readArtifactRel(this.versionRel(id, version)).toString('utf-8');
    } catch (err) {
      if ((err instanceof WorkspaceAccessError && err.code === 'SYMLINK') || err instanceof ArtifactFileRefusedError) {
        throw new ArtifactVersionRefusedError(id, version);
      }
      return null;
    }
    return this.save({ id, title: meta.title, content, type: meta.type, description: meta.description, ...(stamp ? { stamp } : {}) });
  }

  private saveIndex(): void {
    this.replaceRel('index.json', JSON.stringify(this.index, null, 2));
  }

  private contentPath(id: string): string {
    if (!SAFE_ID.test(id)) throw new Error(`Invalid artifact ID: ${id}`);
    const p = resolve(this.dir, `${id}.html`);
    if (!p.startsWith(this.dir)) throw new Error('Path traversal detected');
    return p;
  }

  save(opts: RootSaveOpts): Artifact {
    // In the store, so every way that saves (the gallery route, a restore, a later caller) is
    // held to it, before anything is written: an update cannot replace a real document with it.
    // The same test as the "lost on save" mark: content no larger than the placeholder leaves.
    // A larger document that quotes it is still a document and is saved. artifact_save refuses
    // any content that contains it, before it gets here.
    if (isLostOnSave(Buffer.byteLength(opts.content, 'utf-8'), opts.content)) throw new ArtifactPlaceholderError();
    const existing = opts.id ? this.index.find(a => a.id === opts.id) : undefined;
    const now = new Date().toISOString();

    if (existing) {
      // The content file is opened, and a link or a second name refused, before anything else:
      // a refused save leaves the entry and the version ring as they were.
      this.contentPath(existing.id); // validates the id
      return this.update(existing, this.openContent(`${existing.id}.html`), opts, now, false);
    }

    // Create new artifact. If the caller supplied an `id` we couldn't find
    // above (an intended UPDATE to an artifact missing from the index), honor
    // that id when it's well-formed instead of minting a fresh random one — so
    // the save is idempotent: a retry finds + updates THIS artifact rather than
    // silently forking another divergent duplicate the caller can't open.
    const id = opts.id && SAFE_ID.test(opts.id) ? opts.id : randomUUID().slice(0, 8);
    const meta: ArtifactMeta = {
      id,
      title: opts.title,
      description: opts.description ?? '',
      type: opts.type ?? 'html',
      createdAt: now,
      updatedAt: now,
      threadId: opts.threadId ?? '',
      version: 1,
      ...(opts.stamp ? { stamp: opts.stamp } : {}),
    };
    this.contentPath(id); // validates the id
    const opened = this.openContent(`${id}.html`);
    // A file already stood under this name, one the index does not hold (written by the file
    // tools after the index was read, say): it is taken in as version 1 and replaced like any
    // update, so its content is kept as a version and the save says it replaced something.
    if (!opened.created) {
      // Made when the file was last written, as reconcile() dates a file it adopts.
      const st = opened.fd !== null ? fstatSync(opened.fd) : this.statRel(`${id}.html`);
      if (st !== null) meta.createdAt = new Date(st.mtimeMs).toISOString();
      return this.update(meta, opened, opts, now, true);
    }
    meta.updatedAt = this.writtenAt(this.fillContent(opened.fd, `${id}.html`, opts.content), now);
    this.index.push(meta);
    this.saveIndex();
    return { ...meta, content: opts.content };
  }

  /**
   * Replace the content of `existing` through the file {@link openContent} opened: its prior
   * content snapshotted into the version ring first, then the new written, the entry bumped and
   * the index saved. `adopt`: the entry is not in the index yet and is added with the save.
   */
  private update(
    existing: ArtifactMeta,
    { fd, created }: { fd: number | null; created: boolean },
    opts: { title: string; content: string; type?: ArtifactType; description?: string; stamp?: Stamp },
    now: string,
    adopt: boolean,
  ): Artifact {
    // Snapshot the prior content to the version ring BEFORE overwriting so an
    // accidental full-rewrite is recoverable (2026-06-04: a later session
    // clobbered a good version with no trace). Best-effort — a missing or
    // unreadable prior file never blocks.
    const previousVersion = existing.version;
    let previousBytes = 0;
    let backupPath = '';
    // A file made just now holds nothing to back up.
    if (!created) {
      try {
        const prev = this.readArtifactRel(`${existing.id}.html`).toString('utf-8');
        previousBytes = Buffer.byteLength(prev, 'utf-8');
        backupPath = this.snapshotVersion(existing.id, previousVersion, prev);
      } catch { /* no prior content to back up */ }
    }

    const writtenMs = this.fillContent(fd, `${existing.id}.html`, opts.content);
    existing.title = opts.title || existing.title;
    existing.description = opts.description ?? existing.description;
    existing.type = opts.type ?? existing.type;
    if (opts.stamp) (existing as IndexEntry).stamp = opts.stamp;
    existing.updatedAt = this.writtenAt(writtenMs, now);
    existing.version += 1;
    if (adopt) this.index.push(existing);
    this.saveIndex();

    const newBytes = Buffer.byteLength(opts.content, 'utf-8');
    const overwrite: ArtifactOverwrite = {
      previousVersion,
      previousBytes,
      newBytes,
      backupPath,
      // Shrank to under half the prior size → likely a destructive rewrite.
      significant: previousBytes > 0 && newBytes < previousBytes * 0.5,
    };
    return { ...existing, content: opts.content, overwrite };
  }

  get(id: string): Artifact | null {
    this.reconcile();
    const meta = this.index.find(a => a.id === id);
    if (!meta) return null;
    try {
      this.contentPath(id); // validates the id
      const raw = this.readArtifactRel(`${id}.html`);
      const content = raw.toString('utf-8');
      return { ...meta, ...(isLostOnSave(raw.length, content) ? { lostOnSave: true as const } : {}), content };
    } catch {
      return null;
    }
  }

  /** An artifact's title, without reading its content: what the owner's access log names a read
   *  of it by (`nameReads`). Undefined for an id that is not an artifact id, that the index has
   *  not, or with nothing under its file's name. (A read also refuses a link, even one that leads
   *  nowhere, or a file with a second name; this does not, and names such an artifact by its own
   *  title.) No `reconcile()`: a page of the log
   *  can ask this for hundreds of rows, and opening the log must not write the index. */
  titleOf(id: string): string | undefined {
    try { this.contentPath(id); } catch { return undefined; }
    const meta = this.index.find(a => a.id === id);
    if (meta === undefined || this.statRel(`${id}.html`) === null) return undefined;
    return meta.title;
  }

  list(): ArtifactMeta[] {
    this.reconcile();
    return this.index
      .map(m => (this.isLostOnSave(m.id) ? { ...m, lostOnSave: true as const } : { ...m }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** `lostOnSave` for an indexed artifact, read from its file. A file larger
   *  than a placeholder can leave is not read at all. */
  private isLostOnSave(id: string): boolean {
    try {
      this.contentPath(id); // validates the id
      const st = this.statRel(`${id}.html`);
      if (st === null || st.size > LOST_ON_SAVE_MAX_BYTES) return false;
      return containsEvictionMarker(this.readArtifactRel(`${id}.html`).toString('utf-8'));
    } catch {
      return false;
    }
  }

  delete(id: string): boolean {
    const idx = this.index.findIndex(a => a.id === id);
    if (idx === -1) return false;
    this.index.splice(idx, 1);
    try {
      const rel = `${id}.html`;
      this.contentPath(id); // validates the id
      this.atDir(rel, anchor => unlinkAt(anchor, rel), () => unlinkSync(this.contentPath(id)));
    } catch { /* file may not exist */ }
    for (const n of this.listVersionNumbers(id)) {
      try { this.unlinkVersion(id, n); } catch { /* already gone */ }
    }
    this.saveIndex();
    return true;
  }
}

/** What a root's save takes: a report's fields, and the stamp a stamped report carries. */
interface RootSaveOpts {
  title: string;
  content: string;
  type?: ArtifactType;
  description?: string;
  threadId?: string;
  id?: string;
  stamp?: Stamp;
}

/** What {@link ArtifactStore.save} takes. */
export interface ArtifactSaveOpts {
  title: string;
  content: string;
  type?: ArtifactType;
  description?: string;
  threadId?: string;
  id?: string;
}

/** A stamped report as the stamped root holds it, with its stamp read back. */
export type StampedArtifactMeta = ArtifactMeta & { readonly stamp: Stamp | 'unreadable' };

/**
 * The artifact store: two roots with one id space. Reports a chat contained for store connections
 * saves live in their own directory (`<data>/artifacts-contained/`, beside `<data>/artifacts/`)
 * with their own index, each entry carrying its stamp; the directory is outside every root the file
 * tools may reach, the permission guard bars it to them also where no workspace confines them
 * (`permission-guard.ts`, `STAMPED_DIRS`), and only the store writes there. Every other report lives where it always did.
 * A report is stamped from its first save on or never, so nothing moves between the two.
 *
 * `get`, `list`, `titleOf`, `history` and `delete` take their reader and hold it to the read rule
 * for stamped data (`stamp-read-rule.ts`); `pathFor` and `versionPathFor` name files of the first
 * directory only, since no file tool reads the stamped one. Every save and restore goes through the
 * rule for stamped data (`stamp-write-rule.ts`) with its writer.
 */
export class ArtifactStore {
  private readonly clean: ArtifactRoot;
  private readonly containedDir: string;
  private contained: ArtifactRoot | null = null;
  private gate: StampGate | null = null;

  constructor(dir?: string, opts: { readonly containedDir?: string } = {}) {
    const cleanDir = dir ?? join(getLynoxDir(), 'artifacts');
    // A file put in the first directory under an id the stamped root holds is never taken in as a
    // clean report: the id stays the stamped report's, and an erasure of it reaches no clean notes.
    this.clean = new ArtifactRoot(cleanDir, { adoptOrphans: true, notAdopted: (id) => this.contained?.holds(id) ?? false });
    // Beside the first directory; with no directory given, in the data dir by its own name.
    this.containedDir = opts.containedDir ?? stampedArtifactsDir(dir);
    // Made with the first stamped report, not before.
    if (existsSync(this.containedDir)) this.contained = new ArtifactRoot(this.containedDir, { adoptOrphans: false });
  }

  /** Inject (or clear) what the rule for stamped data reads of the engine. */
  setStampGate(gate: StampGate | null): void {
    this.gate = gate;
  }

  private containedRoot(): ArtifactRoot {
    if (this.contained === null) this.contained = new ArtifactRoot(this.containedDir, { adoptOrphans: false });
    return this.contained;
  }

  /**
   * Where an id lives: the first root, the stamped one, neither, or not known (the stamped index
   * is unreadable, or both directories hold the id).
   */
  private whereIs(id: string): 'clean' | 'stamped' | 'new' | 'unreadable' {
    const inClean = this.clean.has(id);
    if (this.contained === null) return inClean ? 'clean' : 'new';
    // An unreadable stamped index leaves a clean report clean when the stamped directory holds no
    // report file under its id (its versions are not looked at): only an id the two roots cannot
    // tell apart is unknown.
    if (this.contained.indexUnreadable) return inClean && !this.contained.has(id) ? 'clean' : 'unreadable';
    // A version left in the stamped directory without an entry counts as there: unknown, never new.
    const inStamped = this.contained.holds(id);
    // The first directory's file under an id the stamped index holds is not taken in there (see
    // the constructor): the id is the stamped report's. Only an id both indexes hold is unknown.
    if (inStamped && this.contained.indexes(id) && !this.clean.indexes(id)) return 'stamped';
    if (inClean && inStamped) return 'unreadable';
    return inClean ? 'clean' : inStamped ? 'stamped' : 'new';
  }

  /** A refusal at a file of the stamped directory names the file, not where it lies. */
  private inStampedRoot<T>(fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      if (err instanceof ArtifactFileRefusedError) throw new ArtifactFileRefusedError(err.reason, basename(err.path));
      throw err;
    }
  }

  /**
   * The stamp a report carries: `null` for a report of the first root or an id the store does not
   * hold, `unreadable` when the stamped index cannot be read, the stamp is broken, or the id has a
   * file in the stamped root without an entry.
   */
  stampOf(id: string): Stamp | null | 'unreadable' {
    const where = this.whereIs(id);
    if (where === 'unreadable') return 'unreadable';
    if (where !== 'stamped') return null;
    const e = this.contained?.entry(id);
    return e === undefined ? 'unreadable' : readStamp(e.stamp);
  }

  /** A fresh id that neither root holds: not in either index, no file or version under its name in either directory. */
  private freshId(): string {
    for (let i = 0; i < 64; i++) {
      const id = randomUUID().slice(0, 8);
      if (!this.clean.holds(id) && !(this.contained?.holds(id) ?? false)) return id;
    }
    throw new Error('no free artifact id was found');
  }

  /**
   * Save a report as `writer`. Into the first root when it stays clean; into the stamped root when
   * the rule stamps it, where its type after the save is markdown or mermaid. Throws
   * {@link StampedWriteRefused} for what the rule refuses, before anything is written.
   */
  save(opts: ArtifactSaveOpts, writer: StampAccess): Artifact {
    const where = opts.id !== undefined && opts.id !== '' ? this.whereIs(opts.id) : 'new';
    if (where === 'unreadable') throw new StampedWriteRefused('unreadable', 'report');
    const current = where === 'stamped' ? this.stampOf(opts.id!) : null;
    const stamp = stampAfterWrite(this.gate, 'report', current, writer, where === 'new' ? 'create' : 'write');
    if (stamp === null) {
      if (where === 'stamped') throw new StampedWriteRefused('unreadable', 'report');
      if (where === 'new' && (opts.id === undefined || !isArtifactId(opts.id))) return this.clean.save({ ...opts, id: this.freshId() });
      return this.clean.save(opts);
    }
    // A stamped index that cannot be read is not written over: the stamps in it would be lost.
    if (this.contained?.indexUnreadable === true) throw new StampedWriteRefused('unreadable', 'report');
    const existing = where === 'stamped' ? this.contained?.entry(opts.id!) : undefined;
    // A new stamped report without a type is markdown, as the tool says, not the first root's html,
    // which this root does not take; an existing one keeps its own.
    const type = opts.type ?? existing?.type ?? 'markdown';
    if (!STAMPED_TYPES.has(type)) throw new StampedWriteRefused('type', 'report');
    const id = where === 'stamped' || (opts.id !== undefined && isArtifactId(opts.id)) ? opts.id! : this.freshId();
    const root = this.containedRoot();
    return { ...this.inStampedRoot(() => root.save({ ...opts, type, id, stamp })), stamped: true };
  }

  /** Roll a report back to a prior version, as `writer`: a save, held to the same rule. */
  restore(id: string, version: number, writer: StampAccess): Artifact | null {
    const where = this.whereIs(id);
    if (where === 'unreadable') throw new StampedWriteRefused('unreadable', 'report');
    if (where === 'new') return null;
    const stamp = stampAfterWrite(this.gate, 'report', where === 'stamped' ? this.stampOf(id) : null, writer, 'write');
    if (where === 'clean') return this.clean.restore(id, version);
    if (stamp === null) throw new StampedWriteRefused('unreadable', 'report');
    // A restore keeps the type stored with the report; it is held to the same types as a save,
    // so a type set some other way does not bring html or svg into the stamped root.
    const type = this.contained?.entry(id)?.type;
    if (type === undefined || !STAMPED_TYPES.has(type)) throw new StampedWriteRefused('type', 'report');
    const root = this.containedRoot();
    const restored = this.inStampedRoot(() => root.restore(id, version, stamp));
    return restored === null ? null : { ...restored, stamped: true };
  }

  /** A stamped report with its content, or null. For a reader the caller has checked. */
  getStamped(id: string): (Artifact & { readonly stamp: Stamp | 'unreadable' }) | null {
    if (this.whereIs(id) !== 'stamped') return null;
    const a = this.contained?.get(id) ?? null;
    return a === null ? null : { ...asStampedRead(a), stamp: readStamp((a as IndexEntry).stamp) };
  }

  /**
   * A stamped report's title as its index entry holds it, or undefined. Reads the entry only: it
   * opens no file and does not reconcile, so a refusal can name the report without writing.
   */
  stampedTitleOf(id: string): string | undefined {
    if (this.whereIs(id) !== 'stamped') return undefined;
    return this.contained?.entry(id)?.title;
  }

  /** Every stamped report, with its stamp read back. For a reader the caller has checked. */
  listStamped(): StampedArtifactMeta[] {
    if (this.contained === null) return [];
    return this.contained.list().map((m) => ({ ...asStampedRead(m), stamp: readStamp((m as IndexEntry).stamp) }));
  }

  /**
   * Remove every stamped report whose stamp names the connection (at any host), and every one
   * whose stamp cannot be read, with its versions; then every file of the stamped directory with
   * no entry, whose stamp cannot be told either, and what a write left there before its rename. `beforeEach` runs first for each, so the notes
   * of which run saved it go before it does. Returns how many went. Throws when the stamped index
   * cannot be read: what it holds cannot be told apart.
   */
  eraseStampedFor(connection: ContainedConnection, beforeEach: (id: string) => void): number {
    if (this.contained === null) return 0;
    if (this.contained.indexUnreadable) throw new Error('the index of stamped reports cannot be read');
    let n = 0;
    for (const e of this.contained.entries()) {
      const stamp = readStamp(e.stamp);
      if (stamp !== 'unreadable' && !stamp.some((c) => c.kind === connection.kind && c.connectionId === connection.connectionId)) continue;
      beforeEach(e.id);
      this.contained.erase(e.id);
      n++;
    }
    for (const id of this.contained.strayIds()) {
      beforeEach(id);
      this.contained.erase(id);
      n++;
    }
    this.contained.removeLeftovers();
    return n;
  }

  /**
   * The stamped root, opened if its directory appeared after this store was built (another
   * process saved the first stamped report): the owner's search and erasure must not read such a
   * directory as "nothing stamped". Null only when nothing is at the directory's path.
   */
  private containedIfPresent(): ArtifactRoot | null {
    if (this.contained !== null) return this.contained;
    try {
      lstatSync(this.containedDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    return this.containedRoot();
  }

  /**
   * Remove ONE stamped report for the owner, with its versions, then what is left under its id
   * alone ({@link ArtifactRoot.removeLeftoversOf}); what other reports or other saves left stays.
   * A file of the stamped directory without an entry is reached under its id.
   *
   * - `not_found`: not a report id, or no stamped report under it. A report of the first root is
   *   never removed here.
   * - `ambiguous`: both roots hold the id; nothing is removed.
   * - `erased`; `erased_leftovers_owed`: the report and its versions are gone, and only removing
   *   what is left under its id threw (a call again finishes it).
   *
   * `beforeErase` runs first, so the notes of which run saved it go before it does; when it
   * throws, nothing is removed. Throws when the stamped index cannot be read: what it holds
   * cannot be told apart. Takes no reader: only the owner's route calls it, never a tool.
   */
  eraseStampedReport(id: string, beforeErase: (id: string) => void): 'not_found' | 'ambiguous' | 'erased' | 'erased_leftovers_owed' {
    if (!isArtifactId(id)) return 'not_found';
    const root = this.containedIfPresent();
    if (root === null) return 'not_found';
    if (root.indexUnreadable) throw new Error('the index of stamped reports cannot be read');
    const where = this.whereIs(id);
    if (where === 'unreadable') return 'ambiguous';
    // Anything still under the id in the stamped directory, a version left by an erasure that did
    // not finish included, reads as `stamped` here: a call again reaches it.
    if (where !== 'stamped') return 'not_found';
    beforeErase(id);
    root.erase(id);
    try {
      root.removeLeftoversOf(id);
    } catch {
      return 'erased_leftovers_owed';
    }
    return 'erased';
  }

  /**
   * What the owner's search over stamped data reads of the stamped directory: every entry with
   * its stamp, whether the index could be read, the ids of files there without an entry (their
   * text is not searched; `null` when the directory could not be listed), how many staged files
   * and entries with an inexact name, and folders under a report's or a version's name of an id the
   * index does not hold, are there ({@link ArtifactRoot.residueCount}), and a reader of an
   * entry's prior versions ({@link ArtifactRoot.versionTextsOf}, which throws when the versions
   * folder cannot be listed). Throws when the stamped directory is there and cannot be opened.
   */
  stampedForSearch(): {
    entries: StampedArtifactMeta[];
    indexUnreadable: boolean;
    strays: string[] | null;
    residues: number | null;
    versionsOf: (id: string) => { texts: string[]; unreadable: number };
  } {
    const root = this.containedIfPresent();
    const none = (): { texts: string[]; unreadable: number } => ({ texts: [], unreadable: 0 });
    if (root === null) return { entries: [], indexUnreadable: false, strays: [], residues: 0, versionsOf: none };
    if (root.indexUnreadable) return { entries: [], indexUnreadable: true, strays: null, residues: null, versionsOf: none };
    let strays: string[] | null;
    try { strays = root.strayIds(); } catch { strays = null; }
    let residues: number | null;
    try { residues = root.residueCount(); } catch { residues = null; }
    return { entries: this.listStamped(), indexUnreadable: false, strays, residues, versionsOf: (id) => root.versionTextsOf(id) };
  }

  forgetAll(): void {
    this.clean.forgetAll();
    this.contained?.forgetAll();
  }

  /** The file of a report of the first root. A stamped report has no path a file tool may read. */
  pathFor(id: string): string { return this.clean.pathFor(id); }
  /** The file of a prior version of a report of the first root; none for a stamped report. */
  versionPathFor(id: string, n: number): string { return this.clean.versionPathFor(id, n); }

  /**
   * Admit `reader` to the stamped report `id` by the read rule (`stamp-read-rule.ts`): true when it
   * may be read, false for a reader without a chat, which is answered as for an id that does not
   * exist. A chat is contained for the stamp here; throws {@link StampedReadRefused} otherwise.
   */
  private admitStamped(id: string, reader: StampReader): boolean {
    if (reader.kind === 'headless') return false;
    admitRead(this.gate, 'report', this.stampOf(id), reader);
    return true;
  }

  /**
   * Where `id` lives, as `reader` may learn it: an id neither root can tell apart is the owner's
   * to see in the first root, refused to a chat, and missing to a reader without a chat.
   */
  private placeFor(id: string, reader: StampReader): 'clean' | 'stamped' | 'new' {
    const where = this.whereIs(id);
    if (where !== 'unreadable') return where;
    if (reader.kind === 'owner') return this.clean.has(id) ? 'clean' : 'new';
    if (reader.kind === 'headless') return 'new';
    throw new StampedReadRefused('unreadable', 'report');
  }

  /** Prior versions of a report, newest first, as `reader` may read them. */
  history(id: string, reader: StampReader): Array<{ version: number; bytes: number; savedAt: string }> {
    const where = this.placeFor(id, reader);
    if (where === 'clean') return this.clean.history(id);
    if (where === 'new' || !this.admitStamped(id, reader)) return [];
    return this.contained?.history(id) ?? [];
  }

  /** A report with its content, as `reader` may read it; null for an id it may not learn of. */
  get(id: string, reader: StampReader): Artifact | null {
    const where = this.placeFor(id, reader);
    if (where === 'clean') return this.clean.get(id);
    if (where === 'new' || !this.admitStamped(id, reader)) return null;
    const a = this.contained?.get(id) ?? null;
    return a === null ? null : { ...asStampedRead(a), stamped: true };
  }

  /**
   * A report's title without its content, for a reader that names reads of it (the owner's
   * access log): a stamped report's title is shown as a list shows it ({@link listShows}).
   */
  titleOf(id: string, reader: StampReader): string | undefined {
    const where = this.whereIs(id);
    if (where === 'clean') return this.clean.titleOf(id);
    if (where !== 'stamped' || !listShows(this.gate, this.stampOf(id), reader)) return undefined;
    return this.contained?.entry(id)?.title;
  }

  /**
   * Every report `reader` may see listed: the first root's, and the stamped ones the read rule
   * shows it ({@link listShows}), newest first. Lists contain nobody.
   */
  list(reader: StampReader): ArtifactMeta[] {
    const clean = this.clean.list();
    if (this.contained === null) return clean;
    const stamped = this.listStamped()
      .filter((m) => listShows(this.gate, m.stamp, reader))
      .map(({ stamp: _stamp, ...m }): ArtifactMeta => ({ ...m, stamped: true }));
    return [...clean, ...stamped].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /**
   * Delete a report as `reader`. A stamped one is a write: the owner deletes it freely; a chat is
   * admitted by the read rule and then held to the write rule (`stampAfterWrite`), so it holds the
   * stamp before anything goes; a reader without a chat is answered as for an id that does not
   * exist. Throws {@link StampedReadRefused} or {@link StampedWriteRefused} for what is refused.
   */
  delete(id: string, reader: StampReader): boolean {
    const where = this.placeFor(id, reader);
    if (where === 'clean') {
      // A clean report is a write too: a contained chat only removes what it may write, so it is
      // refused here as for a save (`clean_target`), and which clean reports go is no answer of it.
      if (reader.kind !== 'owner') stampAfterWrite(this.gate, 'report', null, reader, 'write');
      return this.clean.delete(id);
    }
    if (where === 'new' || !this.admitStamped(id, reader)) return false;
    if (reader.kind !== 'owner') stampAfterWrite(this.gate, 'report', this.stampOf(id), reader, 'write');
    return this.contained?.delete(id) ?? false;
  }
}

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { linkSync, realpathSync as realpathNow, renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

/**
 * A file outside the workspace is read from its path as resolved at the check, every component
 * opened again without following links, as the write does: a folder on the way swapped for a link
 * after the check is refused before anything is read, so nothing another file holds reaches the
 * edit or the reader. A one-shot hook on `realpathSync` swaps the folder right after the check
 * resolved the path (read_file); edit_file gets the path the check resolved in its call context.
 */

// Runs once, right after the check resolved this path.
let swap: { path: string; run: () => void } | null = null;
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    realpathSync: Object.assign(((...args: Parameters<typeof real.realpathSync>) => {
      const out = real.realpathSync(...args);
      if (swap !== null && String(args[0]) === swap.path) {
        const { run } = swap;
        swap = null;
        run();
      }
      return out;
    }) as typeof real.realpathSync, { native: real.realpathSync.native }),
  };
});

// The directories the walks start from, in order; the walk itself is the real one.
const walkRoots = vi.hoisted((): string[] => []);
vi.mock('../../core/workspace-fd.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/workspace-fd.js')>();
  return {
    ...actual,
    openAnchor: (dir: string) => {
      walkRoots.push(dir);
      return actual.openAnchor(dir);
    },
  };
});

const { editFileTool, readFileTool } = await import('./fs.js');
const { clearTenantWorkspace, setTenantWorkspace } = await import('../../core/workspace.js');

const LINUX = process.platform === 'linux';

let root: string;
let tmp: string;
let wsDir: string;
let prevDataDir: string | undefined;

beforeEach(async () => {
  root = realpathNow(await mkdtemp(join(tmpdir(), 'lynox-rr-')));
  // /tmp itself: the root validatePath lets the file tools reach besides the workspace.
  tmp = realpathNow(await mkdtemp('/tmp/lynox-rr-tmp-'));
  wsDir = realpathNow(await mkdtemp(join(tmpdir(), 'lynox-rr-ws-')));
  prevDataDir = process.env['LYNOX_DATA_DIR'];
  process.env['LYNOX_DATA_DIR'] = root;
  clearTenantWorkspace();
  await mkdir(join(tmp, 'judged'), { recursive: true });
  await writeFile(join(tmp, 'judged', 'notes.txt'), 'hello world\n');
  // The folder a link puts in its place: a file of the same name, with other content.
  await mkdir(join(tmp, 'other'), { recursive: true });
  await writeFile(join(tmp, 'other', 'notes.txt'), 'private other\nprivate again\n');
});

afterEach(async () => {
  swap = null;
  clearTenantWorkspace();
  if (prevDataDir === undefined) delete process.env['LYNOX_DATA_DIR'];
  else process.env['LYNOX_DATA_DIR'] = prevDataDir;
  await rm(root, { recursive: true, force: true });
  await rm(tmp, { recursive: true, force: true });
  await rm(wsDir, { recursive: true, force: true });
});

const agent = (): import('../../types/index.js').IAgent =>
  ({ sessionCounters: { writeBytes: 0 } } as unknown as import('../../types/index.js').IAgent);

/** Swap the folder `judged` for a link to `other`, keeping the old folder aside. */
const swapFolder = (): void => {
  renameSync(join(tmp, 'judged'), join(tmp, 'judged.old'));
  symlinkSync(join(tmp, 'other'), join(tmp, 'judged'));
};

/** The refusal read_file gives for a link on the way, whole. */
const readLinkText = (path: string): string =>
  `read_file: ${path}: a link on the way to the file is not followed; nothing was read. ` +
  'If the link was set while the file was being read, reading it once more checks the path anew. ' +
  'If the same refusal comes back, do not read it again. ' +
  'Do not read it with any other tool, bash included: bash would follow the link.';

const failure = (run: Promise<unknown>): Promise<string> => run.then(() => '', (err: Error) => err.message);

describe.runIf(LINUX)('edit_file outside the workspace, a folder on the way swapped for a link after the check', () => {
  it('is refused with the link text before anything is compared, and neither file changes', async () => {
    const judgedPath = join(tmp, 'judged', 'notes.txt');
    swapFolder();
    // `private` matches twice in the other file, and `zzz` not at all: a read through the link would
    // answer with the count or with "not found", and so tell about the other file.
    for (const old_string of ['private', 'zzz']) {
      const message = await failure(editFileTool.handler(
        { path: judgedPath, old_string, new_string: 'pwned' }, agent(), { writeTarget: judgedPath } as never));
      expect(message).toMatch(/^edit_file: .*: a link on the way to the file is not followed here; nothing was written\./);
      expect(message).not.toMatch(/not found|matches/);
    }
    expect(await readFile(join(tmp, 'other', 'notes.txt'), 'utf-8')).toBe('private other\nprivate again\n');
    expect(await readFile(join(tmp, 'judged.old', 'notes.txt'), 'utf-8')).toBe('hello world\n');
  });

  it('control: without the swap the edit is written', async () => {
    const judgedPath = join(tmp, 'judged', 'notes.txt');
    await editFileTool.handler({ path: judgedPath, old_string: 'hello', new_string: 'hi' }, agent(), { writeTarget: judgedPath } as never);
    expect(await readFile(judgedPath, 'utf-8')).toBe('hi world\n');
  });
});

describe.runIf(LINUX)('read_file with a workspace, a folder on the way to a file in /tmp swapped for a link after the check', () => {
  it('is refused with the read link text, and nothing of the other file comes back', async () => {
    setTenantWorkspace(wsDir);
    const path = join(tmp, 'judged', 'notes.txt');
    swap = { path, run: swapFolder };
    const message = await failure(readFileTool.handler({ path }));
    expect(swap).toBeNull(); // the hook ran
    expect(message).toBe(readLinkText(path));
    expect(message).not.toContain('private');
  });

  it('gives the same refusal, word for word, when a link at the file that leads nowhere is read again', async () => {
    setTenantWorkspace(wsDir);
    const path = join(tmp, 'judged', 'dead.txt');
    symlinkSync(join(tmp, 'nowhere.txt'), path);
    expect(await failure(readFileTool.handler({ path }))).toBe(readLinkText(path));
    expect(await failure(readFileTool.handler({ path }))).toBe(readLinkText(path));
  });

  it('control: without the swap the file is read', async () => {
    setTenantWorkspace(wsDir);
    const out = await readFileTool.handler({ path: join(tmp, 'judged', 'notes.txt') });
    expect(out).toContain('hello world');
  });
});

describe('read_file outside the workspace, a file with a second name', () => {
  /** The refusal, whole. */
  const secondNameText = (path: string): string =>
    `read_file: ${path} has more than one name (a hard link); the file tools do not read such a file, because its other name may be a file you are not allowed to read. ` +
    'Nothing was read. Do not read it with bash either, for the same reason. ' +
    'Tell the user that this file could not be read, and ask them to give you its content another way, for example by uploading it.';

  it('is refused with a workspace, and nothing of it comes back', async () => {
    setTenantWorkspace(wsDir);
    const path = join(tmp, 'judged', 'second.txt');
    linkSync(join(tmp, 'other', 'notes.txt'), path);
    const message = await failure(readFileTool.handler({ path }));
    expect(message).toBe(secondNameText(path));
    expect(message).not.toContain('private');
  });

  it('control: with a workspace, the same file under its one name is read', async () => {
    setTenantWorkspace(wsDir);
    const out = await readFileTool.handler({ path: join(tmp, 'other', 'notes.txt') });
    expect(out).toContain('private other');
  });

  // Without a workspace (the CLI on the user's own machine) a second name is common: a pnpm
  // store, Nix, git objects. Such a file is read as before.
  it('is read without a workspace', async () => {
    const path = join(tmp, 'judged', 'second.txt');
    linkSync(join(tmp, 'other', 'notes.txt'), path);
    const out = await readFileTool.handler({ path });
    expect(out).toContain('private other');
  });
});

describe.runIf(LINUX)('edit_file in the artifacts directory, a folder on the way swapped for a link after the check', () => {
  it('is refused with the artifact link text before anything is compared, and the other file is untouched', async () => {
    const art = join(root, 'artifacts');
    await mkdir(join(art, 'sub'), { recursive: true });
    const judgedPath = join(art, 'sub', 'report.html');
    await writeFile(judgedPath, 'hello world\n');
    renameSync(join(art, 'sub'), join(art, 'sub.old'));
    symlinkSync(join(tmp, 'other'), join(art, 'sub'));
    await writeFile(join(tmp, 'other', 'report.html'), 'private other\n');
    const message = await failure(editFileTool.handler(
      { path: judgedPath, old_string: 'private', new_string: 'pwned' }, agent(), { writeTarget: judgedPath } as never));
    expect(message).toMatch(/^edit_file: .*: a link on the way to the file is not followed; nothing was written/);
    expect(message).not.toMatch(/not followed here|not found|matches/);
    expect(await readFile(join(tmp, 'other', 'report.html'), 'utf-8')).toBe('private other\n');
  });

  it('control: without the swap the edit is written, and the read and the write both walk from the artifacts directory', async () => {
    const art = join(root, 'artifacts');
    await mkdir(join(art, 'sub'), { recursive: true });
    const judgedPath = join(art, 'sub', 'report.html');
    await writeFile(judgedPath, 'hello world\n');
    walkRoots.length = 0;
    await editFileTool.handler({ path: judgedPath, old_string: 'hello', new_string: 'hi' }, agent(), { writeTarget: judgedPath } as never);
    expect(walkRoots).toEqual([art, art]);
    expect(await readFile(judgedPath, 'utf-8')).toBe('hi world\n');
  });
});

describe('edit_file and read_file outside the workspace, what the walk says by the file\'s own path', () => {
  it('edit_file on a missing file in /tmp says it does not exist', async () => {
    const path = join(tmp, 'judged', 'missing.txt');
    const message = await failure(editFileTool.handler({ path, old_string: 'a', new_string: 'b' }, agent(), { writeTarget: path } as never));
    expect(message).toBe(`edit_file: file does not exist: ${path}. Use write_file to create it.`);
  });

  it('edit_file below a file in /tmp says the folder on the way is not a folder', async () => {
    const path = join(tmp, 'judged', 'notes.txt', 'below.txt');
    const message = await failure(editFileTool.handler({ path, old_string: 'a', new_string: 'b' }, agent(), { writeTarget: path } as never));
    expect(message).toBe(`edit_file: a folder on the way to ${path} is not a folder; nothing was read.`);
  });

  it('read_file on a folder in /tmp says it is not a regular file, without a process-handle path', async () => {
    setTenantWorkspace(wsDir);
    const path = join(tmp, 'judged');
    const message = await failure(readFileTool.handler({ path }));
    expect(message).toBe(`read_file: ${path} is not a regular file; read_file reads only regular files.`);
  });
});

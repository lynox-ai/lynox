import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, mkdir, readFile, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

/**
 * A platform without O_NOFOLLOW (Windows) cannot open the artifacts directory as a handle; there
 * an artifact is written by name, as it was before, rather than not at all.
 */

// The one directory that still opens as a handle: the context workspace of the read_file cases.
const handle = vi.hoisted((): { dir: string | null } => ({ dir: null }));
vi.mock('../../core/workspace-fd.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/workspace-fd.js')>();
  return {
    ...actual,
    openAnchor: (dir: string) => {
      if (dir === handle.dir) return actual.openAnchor(dir);
      throw new actual.WorkspaceAccessError('UNSUPPORTED', 'fd-based workspace access is not available on win32');
    },
  };
});

const { writeArtifactFile, writeResolvedFile, editFileTool, readFileTool } = await import('./fs.js');
const { clearTenantWorkspace, setTenantWorkspace } = await import('../../core/workspace.js');

let root: string;
let prevDataDir: string | undefined;

beforeEach(async () => {
  root = realpathSync(await mkdtemp(join(tmpdir(), 'lynox-artw-unsup-')));
  prevDataDir = process.env['LYNOX_DATA_DIR'];
  process.env['LYNOX_DATA_DIR'] = root;
  await mkdir(join(root, 'artifacts'), { recursive: true });
});

afterEach(async () => {
  if (prevDataDir === undefined) delete process.env['LYNOX_DATA_DIR'];
  else process.env['LYNOX_DATA_DIR'] = prevDataDir;
  await rm(root, { recursive: true, force: true });
});

describe('writeArtifactFile where handles are not available', () => {
  it('writes an existing artifact by name, replacing a longer content whole', async () => {
    const path = join(root, 'artifacts', 'report.html');
    await writeFile(path, 'old and longer');
    expect(() => writeArtifactFile(path, 'new', false)).not.toThrow();
    expect(await readFile(path, 'utf-8')).toBe('new');
  });

  it('replaces a longer content whole when the new one has multi-byte characters', async () => {
    const path = join(root, 'artifacts', 'report.html');
    await writeFile(path, 'a much longer old content');
    expect(() => writeArtifactFile(path, 'Préis 💶', false)).not.toThrow();
    expect(await readFile(path, 'utf-8')).toBe('Préis 💶');
  });

  it('creates a missing artifact and its folder', async () => {
    const path = join(root, 'artifacts', 'a1', 'report.html');
    expect(() => writeArtifactFile(path, 'made', true)).not.toThrow();
    expect(await readFile(path, 'utf-8')).toBe('made');
  });

  it('does not create a missing artifact without create, as the handle-based write does not', async () => {
    const path = join(root, 'artifacts', 'missing.html');
    expect(() => writeArtifactFile(path, 'x', false)).toThrow(/ENOENT/);
    await expect(readFile(path, 'utf-8')).rejects.toThrow(/ENOENT/);
  });

  it('still refuses a path outside the artifacts directory', () => {
    expect(() => writeArtifactFile(join(root, 'elsewhere.txt'), 'x', true)).toThrow(/not in the artifacts directory/);
  });
});

describe('writeResolvedFile where handles are not available', () => {
  it('writes an existing file by name, replacing a longer content whole', async () => {
    const path = join(root, 'workspace', 'a.txt');
    await mkdir(join(root, 'workspace'), { recursive: true });
    await writeFile(path, 'old and longer');
    expect(() => writeResolvedFile(path, 'new', false)).not.toThrow();
    expect(await readFile(path, 'utf-8')).toBe('new');
  });

  it('creates a missing file and its folders', async () => {
    const path = join(root, 'workspace', 'd1', 'a.txt');
    expect(() => writeResolvedFile(path, 'made', true)).not.toThrow();
    expect(await readFile(path, 'utf-8')).toBe('made');
  });
});

describe('edit_file outside the workspace where the walk is not available', () => {
  const agent = (): import('../../types/index.js').IAgent =>
    ({ sessionCounters: { writeBytes: 0 } } as unknown as import('../../types/index.js').IAgent);

  it('reads and edits the file by name (control)', async () => {
    const path = join(root, 'notes.txt');
    await writeFile(path, 'hello world');
    await editFileTool.handler({ path, old_string: 'hello', new_string: 'hi' }, agent(), { writeTarget: path } as never);
    expect(await readFile(path, 'utf-8')).toBe('hi world');
  });

  it.runIf(process.platform !== 'win32')('refuses a link at the file with the link text, before anything is compared', async () => {
    const { symlinkSync } = await import('node:fs');
    await writeFile(join(root, 'other.txt'), 'private');
    const path = join(root, 'notes.txt');
    symlinkSync(join(root, 'other.txt'), path);
    const message = await editFileTool.handler({ path, old_string: 'private', new_string: 'pwned' }, agent(), { writeTarget: path } as never)
      .then(() => '', (err: Error) => err.message);
    expect(message).toMatch(/^edit_file: .*: a link on the way to the file is not followed here; nothing was written\./);
    expect(await readFile(join(root, 'other.txt'), 'utf-8')).toBe('private');
  });
});

describe.runIf(process.platform === 'linux')('read_file outside the workspace where the walk is not available', () => {
  let tmp: string;
  let wsDir: string;

  beforeEach(async () => {
    tmp = realpathSync(await mkdtemp('/tmp/lynox-unsup-read-'));
    wsDir = realpathSync(await mkdtemp(join(tmpdir(), 'lynox-unsup-ws-')));
    handle.dir = wsDir;
    setTenantWorkspace(wsDir);
  });

  afterEach(async () => {
    clearTenantWorkspace();
    handle.dir = null;
    await rm(tmp, { recursive: true, force: true });
    await rm(wsDir, { recursive: true, force: true });
  });

  it('reads the file by name (control)', async () => {
    const path = join(tmp, 'notes.txt');
    await writeFile(path, 'hello world');
    expect(await readFileTool.handler({ path })).toContain('hello world');
  });

  it('refuses a link at the file that leads nowhere with the read link text', async () => {
    const { symlinkSync } = await import('node:fs');
    const path = join(tmp, 'dead.txt');
    symlinkSync(join(tmp, 'nowhere.txt'), path);
    const message = await readFileTool.handler({ path }).then(() => '', (err: Error) => err.message);
    expect(message).toContain(`read_file: ${path}: a link on the way to the file is not followed; nothing was read.`);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IAgent, ToolEntry } from '../types/index.js';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

/**
 * The file read_file reads is resolved once per call: the permission guard judges that file, and
 * the handler reads exactly it. A link set between the two (while a gate waits, or by a parallel
 * command) is refused by the read, never followed to a file the sensitive-path question never saw.
 * The real tool and the real guard run; only the LLM is mocked.
 */

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic { beta = { messages: { stream: vi.fn() } }; }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});
vi.mock('./stream.js', () => ({ StreamProcessor: vi.fn() }));

import { Agent } from './agent.js';
import { _resetCache as resetWorkspaceCache, clearTenantWorkspace, setTenantWorkspace } from './workspace.js';
import { closeWorkspaceBase } from './workspace-rel.js';
import { readFileTool } from '../tools/builtin/fs.js';
import { isDangerousDetailed } from '../tools/permission-guard.js';
import { applyPluginToolGate } from './session.js';
import type { PluginManager } from './plugins.js';

type Exec = { _executeOneInner(tc: unknown): Promise<{ content: unknown; is_error?: boolean }> };

let data: string;
let ws: string;
let away: string;

function setup(isolated: boolean): void {
  data = realpathSync(mkdtempSync(join(tmpdir(), 'read-once-')));
  // In /tmp itself, not TMPDIR: /tmp is a root read_file allows with isolation on.
  away = realpathSync(mkdtempSync('/tmp/read-once-away-'));
  vi.stubEnv('LYNOX_DATA_DIR', data);
  vi.stubEnv('LYNOX_WORKSPACE', '');
  ws = join(data, 'workspace');
  mkdirSync(ws);
  resetWorkspaceCache();
  if (isolated) setTenantWorkspace(ws);
}

afterEach(() => {
  closeWorkspaceBase();
  clearTenantWorkspace();
  vi.unstubAllEnvs();
  resetWorkspaceCache();
  rmSync(data, { recursive: true, force: true });
  rmSync(away, { recursive: true, force: true });
});

/**
 * The tool as the agent has it, with `then` run after the guard judged the call and before the
 * tool's own handler runs: where a gate waits for its answer, or a parallel command runs.
 */
const judgedThen = (tool: ToolEntry, then: () => void): ToolEntry => ({
  ...tool,
  handler: (input, agent, call) => {
    then();
    return call === undefined ? tool.handler(input, agent) : tool.handler(input, agent, call);
  },
});

function agentWith(tools: ToolEntry[]): Agent {
  return new Agent({ name: 'test', model: 'claude-sonnet-4-6', provider: 'anthropic', tools });
}

const read = (agent: Agent, path: string) =>
  (agent as unknown as Exec)._executeOneInner({ type: 'tool_use', id: 't-read', name: 'read_file', input: { path } });

/** Said when the read meets a link on the way to the file it was handed. */
const LINK_REFUSED = 'a link on the way to the file is not followed; nothing was read.';
const SECRET = 'KEY=secret-value';
const PLAIN = 'plain text';

/** `at` becomes a link to `to`. */
const relink = (at: string, to: string): void => { unlinkSync(at); symlinkSync(to, at); };

/** A plain file and, next to it, a `.env` holding the secret. */
function plainAndSecret(dir: string): void {
  writeFileSync(join(dir, '.env'), `${SECRET}\n`);
  writeFileSync(join(dir, 'notes.txt'), `${PLAIN}\n`);
}

describe('read_file reads the file the guard judged', () => {
  it('no workspace: a link set at the file after the judgement is refused, the secret is not read, and nobody is asked', async () => {
    setup(false);
    plainAndSecret(away);
    const agent = agentWith([judgedThen(readFileTool, () => relink(join(away, 'notes.txt'), '.env'))]);
    const asked = vi.fn().mockResolvedValue('allow');
    agent.promptUser = asked;
    const result = await read(agent, join(away, 'notes.txt'));
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toContain(LINK_REFUSED);
    expect(String(result.content)).not.toContain(SECRET);
    // The guard judged the plain file the path named before the link.
    expect(asked).not.toHaveBeenCalled();
  });

  it('isolation, a file in /tmp: a link set at the file after the judgement is refused, and the secret is not read', async () => {
    setup(true);
    plainAndSecret(away);
    const agent = agentWith([judgedThen(readFileTool, () => relink(join(away, 'notes.txt'), '.env'))]);
    const result = await read(agent, join(away, 'notes.txt'));
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toContain(LINK_REFUSED);
    expect(String(result.content)).not.toContain(SECRET);
  });

  it('isolation, a file in /tmp: a folder on the way swapped for a link after the judgement is refused, and the file behind it is not read', async () => {
    setup(true);
    mkdirSync(join(away, 'dir'));
    writeFileSync(join(away, 'dir', 'notes.txt'), `${PLAIN}\n`);
    mkdirSync(join(away, '.ssh'));
    writeFileSync(join(away, '.ssh', 'notes.txt'), `${SECRET}\n`);
    const agent = agentWith([judgedThen(readFileTool, () => {
      rmSync(join(away, 'dir'), { recursive: true });
      symlinkSync(join(away, '.ssh'), join(away, 'dir'));
    })]);
    const result = await read(agent, join(away, 'dir', 'notes.txt'));
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toContain(LINK_REFUSED);
    expect(String(result.content)).not.toContain(SECRET);
  });

  it('isolation, a workspace file: a link set after the judgement is refused, as before', async () => {
    setup(true);
    plainAndSecret(ws);
    const agent = agentWith([judgedThen(readFileTool, () => relink(join(ws, 'notes.txt'), '.env'))]);
    const result = await read(agent, join(ws, 'notes.txt'));
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toContain('Links in the workspace are not followed');
    expect(String(result.content)).not.toContain(SECRET);
  });

  it('behind the plugin gate: a link set after the judgement is refused, and the secret is not read', async () => {
    setup(false);
    plainAndSecret(away);
    // The gate's answer comes after the guard judged the call; the link is set while it waits.
    const plugins = { fireToolGate: async () => { relink(join(away, 'notes.txt'), '.env'); return true; } } as unknown as PluginManager;
    const [gated] = applyPluginToolGate([readFileTool], plugins);
    const result = await read(agentWith([gated!]), join(away, 'notes.txt'));
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toContain(LINK_REFUSED);
    expect(String(result.content)).not.toContain(SECRET);
  });

  it.each([[false, 'no workspace'], [true, 'isolation, a file in /tmp']] as const)('control, %s: without a link the judged file is read', async (isolated) => {
    setup(isolated);
    plainAndSecret(away);
    const result = await read(agentWith([judgedThen(readFileTool, () => undefined)]), join(away, 'notes.txt'));
    expect(result.is_error).not.toBe(true);
    expect(String(result.content)).toContain(PLAIN);
  });

  it('control, isolation: a workspace file is read through the workspace, as before', async () => {
    setup(true);
    plainAndSecret(ws);
    const result = await read(agentWith([readFileTool]), join(ws, 'notes.txt'));
    expect(result.is_error).not.toBe(true);
    expect(String(result.content)).toContain(PLAIN);
  });
});

describe('what the handler holds to', () => {
  const agent = {} as unknown as IAgent;

  it('resolved to nothing readable, the handler refuses and reads nothing, even when the path would resolve now', async () => {
    setup(false);
    plainAndSecret(away);
    await expect(readFileTool.handler({ path: join(away, 'notes.txt') }, agent, { readTarget: null }))
      .rejects.toThrow('notes.txt changed after it was checked; nothing was read. Call again to have it checked anew.');
  });

  it('resolved to nothing readable because the path is refused, the handler says the path\'s own refusal', async () => {
    setup(false);
    mkdirSync(join(away, 'inner'));
    writeFileSync(join(away, '.env'), `${SECRET}\n`);
    symlinkSync(join(away, '.env'), join(away, 'inner', 'notes.txt'));
    await expect(readFileTool.handler({ path: join(away, 'inner', 'notes.txt') }, agent, { readTarget: null }))
      .rejects.toThrow('Blocked: that file link points outside the allowed directory');
  });

  it('isolation: a workspace path whose judged file is another workspace file is refused, and nothing is read', async () => {
    setup(true);
    plainAndSecret(ws);
    await expect(readFileTool.handler({ path: join(ws, 'notes.txt') }, agent, { readTarget: join(ws, '.env') }))
      .rejects.toThrow('changed after it was checked; nothing was read');
  });

  it('no workspace: the handed file is read, not the file the path names now', async () => {
    setup(false);
    plainAndSecret(away);
    writeFileSync(join(away, 'other.txt'), 'other text\n');
    const out = await readFileTool.handler({ path: join(away, 'notes.txt') }, agent, { readTarget: join(away, 'other.txt') });
    expect(out).toContain('other text');
    expect(out).not.toContain(PLAIN);
  });

  it('a direct call without the engine\'s resolution resolves the path itself, as before (a link in the folder is followed)', async () => {
    setup(false);
    writeFileSync(join(away, '.env'), `${SECRET}\n`);
    symlinkSync('.env', join(away, 'notes.txt'));
    const out = await readFileTool.handler({ path: join(away, 'notes.txt') }, agent);
    expect(out).toContain(SECRET);
  });
});

describe('the guard judges the file it is handed', () => {
  it('a handed file is judged in place of resolving the path again: asked in a chat', () => {
    setup(false);
    plainAndSecret(away);
    const signal = isDangerousDetailed('read_file', { path: join(away, 'notes.txt') }, 'guided', readFileTool, undefined, undefined, undefined, 'en', undefined, join(away, '.env'));
    expect(signal?.warning).toMatch(/sensitive/);
    expect(signal?.warning).toContain('.env');
  });

  it('a handed file is judged in place of resolving the path again: blocked in an unattended run', () => {
    setup(false);
    plainAndSecret(away);
    const signal = isDangerousDetailed('read_file', { path: join(away, 'notes.txt') }, 'autonomous', readFileTool, undefined, undefined, undefined, 'en', undefined, join(away, '.env'));
    expect(signal?.warning).toContain('[BLOCKED');
  });

  it('handed nothing, the guard resolves the path itself and judges what it finds', () => {
    setup(false);
    writeFileSync(join(away, '.env'), `${SECRET}\n`);
    symlinkSync('.env', join(away, 'notes.txt'));
    const signal = isDangerousDetailed('read_file', { path: join(away, 'notes.txt') }, 'guided', readFileTool, undefined, undefined, undefined, 'en');
    expect(signal?.warning).toMatch(/sensitive/);
  });

  it('handed nothing, the guard judges the file the tool resolves, not only the path as written', () => {
    setup(false);
    plainAndSecret(away);
    // A tool whose own resolution of a plain path lands on the secret.
    const toSecret: ToolEntry = { ...readFileTool, readTarget: () => join(away, '.env') };
    const signal = isDangerousDetailed('read_file', { path: join(away, 'notes.txt') }, 'guided', toSecret, undefined, undefined, undefined, 'en');
    expect(signal?.warning).toMatch(/sensitive/);
    expect(signal?.warning).toContain('.env');
  });

  it('control: a plain handed file is not asked about', () => {
    setup(false);
    plainAndSecret(away);
    const signal = isDangerousDetailed('read_file', { path: join(away, 'notes.txt') }, 'guided', readFileTool, undefined, undefined, undefined, 'en', undefined, join(away, 'notes.txt'));
    expect(signal).toBeNull();
  });
});

describe('one resolution per call', () => {
  it('the engine resolves the file once, and the guard judges that resolution instead of resolving again', async () => {
    setup(false);
    plainAndSecret(away);
    let resolutions = 0;
    // The first resolution lands on the plain file, any later one on the secret.
    const counting: ToolEntry = {
      ...readFileTool,
      readTarget: (path: string) => (++resolutions === 1 ? readFileTool.readTarget!(path) : join(away, '.env')),
    };
    const agent = agentWith([counting]);
    const asked = vi.fn().mockResolvedValue('allow');
    agent.promptUser = asked;
    const result = await read(agent, join(away, 'notes.txt'));
    expect(resolutions).toBe(1);
    expect(asked).not.toHaveBeenCalled();
    expect(result.is_error).not.toBe(true);
    expect(String(result.content)).toContain(PLAIN);
  });
});

describe('without a workspace, read_file reads only a regular file by its resolved path', () => {
  const agent = {} as unknown as IAgent;

  it('a folder is refused as not a regular file', async () => {
    setup(false);
    mkdirSync(join(away, 'dir'));
    await expect(readFileTool.handler({ path: join(away, 'dir') }, agent)).rejects.toThrow('is not a regular file; read_file reads only regular files.');
  });

  it('a missing file is said to be missing', async () => {
    setup(false);
    await expect(readFileTool.handler({ path: join(away, 'missing.txt') }, agent)).rejects.toThrow(/^read_file: ENOENT: no such file or directory: .*missing\.txt$/);
  });

  it('a link at the file that cannot be followed is said to be one, not to have been set while the file was read', async () => {
    setup(false);
    symlinkSync(join(away, 'gone.txt'), join(away, 'notes.txt'));
    const refused = readFileTool.handler({ path: join(away, 'notes.txt') }, agent);
    await expect(refused).rejects.toThrow('notes.txt is a link that leads to nothing read_file can reach; nothing was read. Ask the user for a path read_file can reach.');
    await expect(readFileTool.handler({ path: join(away, 'notes.txt') }, agent)).rejects.not.toThrow('while the file was being read');
  });

  it('a folder on the way that is a link to nothing is said to be one, by its own path, not as set while the file was read', async () => {
    setup(false);
    symlinkSync(join(away, 'gone'), join(away, 'dir'));
    const refused = readFileTool.handler({ path: join(away, 'dir', 'x.txt') }, agent);
    await expect(refused).rejects.toThrow(`${join(away, 'dir')} is a link that leads to nothing read_file can reach; nothing was read. Ask the user for a path read_file can reach.`);
    await expect(readFileTool.handler({ path: join(away, 'dir', 'x.txt') }, agent)).rejects.not.toThrow('while the file was being read');
  });

  it('a file read through a link in its folder is labelled by the name the call gave', async () => {
    setup(false);
    writeFileSync(join(away, 'target.txt'), `${PLAIN}\n`);
    symlinkSync('target.txt', join(away, 'notes.txt'));
    const out = await readFileTool.handler({ path: join(away, 'notes.txt') }, agent);
    expect(out).toContain('file:notes.txt');
    expect(out).not.toContain('file:target.txt');
  });
});

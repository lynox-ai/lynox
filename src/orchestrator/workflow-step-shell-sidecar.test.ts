/**
 * Where a workflow step's shell runs when the engine is in sidecar mode. An inline step's agent
 * gets the engine's tool context, and `bash` reads the mode from it; a step on the agent runtime
 * gets only its definition's tools and `fail_step`, so it has no shell to run.
 *
 * A real step agent (only the provider is stubbed) and the real `bash` tool; the sidecar is a
 * daemon stand-in on a Unix socket, and a local shell would go through `child_process.spawn`,
 * which is stubbed so nothing runs here.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, type Server } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { mockProcess, streamParams } = vi.hoisted(() => ({ mockProcess: vi.fn(), streamParams: [] as Array<{ tools?: Array<{ name: string }> }> }));

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic {
    beta = { messages: { stream: (params: { tools?: Array<{ name: string }> }) => { streamParams.push(params); return {}; } } };
  }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});

vi.mock('../core/stream.js', () => ({
  StreamProcessor: vi.fn().mockImplementation(function (this: { process: typeof mockProcess }) {
    this.process = mockProcess;
  }),
}));

vi.mock('node:child_process', async (orig) => ({ ...(await orig<typeof import('node:child_process')>()), spawn: vi.fn() }));

import { spawn } from 'node:child_process';
import { spawnInline, spawnViaAgent } from './runtime-adapter.js';
import { bashTool } from '../tools/builtin/bash.js';
import { createToolContext, type ToolContext } from '../core/tool-context.js';
import type { LynoxUserConfig, ToolEntry } from '../types/index.js';
import type { AgentDef } from '../types/orchestration.js';

const CONFIG = { api_key: 'test-key' } as unknown as LynoxUserConfig;

let server: Server | null = null;
let dir = '';
let seen: Array<{ cmd?: string }> = [];

/** A sidecar stand-in: records each request and answers it with the command's output and exit 0. */
async function sidecar(): Promise<string> {
  dir = mkdtempSync(join(tmpdir(), 'step-sidecar-'));
  const sock = join(dir, 'exec.sock');
  server = createServer((s) => {
    let buf = '';
    s.on('data', (d) => {
      buf += d.toString('utf8');
      if (!buf.includes('\n')) return;
      seen.push(JSON.parse(buf.slice(0, buf.indexOf('\n'))) as { cmd?: string });
      s.end('{"t":"out","d":"from the sidecar\\n"}\n' + JSON.stringify({ t: 'exit', code: 0, signal: null, timedOut: false }) + '\n');
    });
  });
  await new Promise<void>((r) => server!.listen(sock, () => r()));
  return sock;
}

/** The engine's tool context in sidecar mode, as `shell-isolation.ts` hands it to every context. */
function sidecarContext(socket: string): ToolContext {
  return { ...createToolContext({}), shellIsolation: { kind: 'sidecar', socket, root: {} as never } } as ToolContext;
}

const bashCall = {
  content: [{ type: 'tool_use' as const, id: 'tu-bash', name: 'bash', input: { command: 'echo step-shell' } }],
  stop_reason: 'tool_use',
  usage: { input_tokens: 10, output_tokens: 5 },
};
const done = { content: [{ type: 'text' as const, text: 'done' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } };

beforeEach(() => {
  vi.clearAllMocks();
  mockProcess.mockReset();
  streamParams.length = 0;
  seen = [];
});
afterEach(async () => {
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  server = null;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = '';
});

describe('a workflow step on an engine in sidecar mode', () => {
  it('an inline step\'s bash call goes to the sidecar socket, and no local shell is started', async () => {
    const socket = await sidecar();
    mockProcess.mockResolvedValueOnce(bashCall).mockResolvedValueOnce(done);
    await spawnInline(
      { id: 'shell', agent: 'shell', runtime: 'inline', task: 'Run the command', tools: ['bash'] },
      { task: 'Run the command' }, CONFIG, [bashTool as unknown as ToolEntry], 'autonomous', sidecarContext(socket),
    );
    expect(seen.map((r) => r.cmd)).toEqual(['echo step-shell']);
    expect(vi.mocked(spawn)).not.toHaveBeenCalled();
  });

  it('a step on the agent runtime is offered its definition\'s tools and fail_step, and no bash', async () => {
    const socket = await sidecar();
    mockProcess.mockResolvedValueOnce(done);
    const def: AgentDef = {
      name: 'reporter', version: '1', defaultTier: 'balanced', systemPrompt: 'Report.',
      tools: [{ name: 'lookup', description: 'Look something up.', input_schema: { type: 'object', properties: {} }, execute: async () => 'ok' }],
    } as unknown as AgentDef;
    await spawnViaAgent(
      { id: 'report', agent: 'reporter', runtime: 'agent', task: 'Report' }, def, { task: 'Report' }, CONFIG, undefined, 'run-1',
      'autonomous', undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, sidecarContext(socket),
    );
    expect(streamParams.length).toBeGreaterThan(0);
    const offered = (streamParams[0]!.tools ?? []).map((t) => t.name);
    expect(offered).toEqual(expect.arrayContaining(['fail_step', 'lookup']));
    expect(offered).not.toContain('bash');
  });
});

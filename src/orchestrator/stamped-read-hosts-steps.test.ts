/**
 * The hosts the owner was shown when stamping a workflow's steps reach every step agent of its run
 * (`RunTaint.confirmedReadHosts` → `stepOriginConfig`), and a run that carries none hands none on.
 * Through the real runner and the real inline spawner; only the agent is replaced, so what it is
 * constructed with is what a real step would get.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { LynoxUserConfig } from '../types/index.js';
import type { Manifest } from '../types/orchestration.js';

const mockSend = vi.fn().mockResolvedValue('step done');

vi.mock('../core/agent.js', () => ({
  Agent: vi.fn().mockImplementation(function (this: { send: typeof mockSend; abort: ReturnType<typeof vi.fn> }) {
    this.send = mockSend;
    this.abort = vi.fn();
  }),
}));

import { Agent } from '../core/agent.js';
import { runManifest } from './runner.js';
import { newRunTaint, type RunTaint } from './runtime-adapter.js';

const CONFIG = { api_key: 'test-key' } as unknown as LynoxUserConfig;

const MANIFEST: Manifest = {
  manifest_version: '1.0',
  name: 'Prices',
  triggered_by: 'test',
  context: {},
  agents: [
    { id: 'a', agent: 'a', runtime: 'inline', task: 'Read https://shop.example.com/prices' },
    { id: 'b', agent: 'b', runtime: 'inline', task: 'Compare', input_from: ['a'] },
  ],
  gate_points: [],
  on_failure: 'stop',
};

const stepHosts = (): unknown[] => vi.mocked(Agent).mock.calls.map((c) => (c[0] as unknown as Record<string, unknown>)['confirmedReadHosts']);

describe('a stamped workflow\'s hosts reach its step agents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockResolvedValue('step done');
  });

  it('every step agent is built with the run\'s stamped hosts', async () => {
    const hosts = new Set(['shop.example.com']);
    const runTaint: RunTaint = { ...newRunTaint(), confirmedReadHosts: hosts };
    await runManifest(MANIFEST, CONFIG, { source: { kind: 'adhoc' as const }, parentTools: [], runTaint });
    expect(stepHosts()).toEqual([hosts, hosts]);
  });

  it('a run without them hands none on', async () => {
    await runManifest(MANIFEST, CONFIG, { source: { kind: 'adhoc' as const }, parentTools: [], runTaint: newRunTaint() });
    expect(stepHosts()).toEqual([undefined, undefined]);
  });

  it('a calling agent\'s own stamped hosts are not carried into a run it starts', () => {
    // The caller's hosts were shown to the owner beside its own words, not beside these steps.
    const caller = { confirmedReadHosts: new Set(['schedule.example']) };
    expect(newRunTaint(caller as never).confirmedReadHosts).toBeUndefined();
  });
});

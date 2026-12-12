import { describe, it, expect, vi } from 'vitest';
import type { IAgent } from '../../types/index.js';
import { OWNER_PRINCIPAL } from '../../core/request-principal.js';

// The engine ships no retired provider today, so the retired reading of a refused client secret
// is reached here through the one function that decides it: OLD_APP_CLIENT_SECRET stands in for
// the client secret of a provider the engine once had.
const RETIRED_NAME = 'OLD_APP_CLIENT_SECRET';
vi.mock('../../core/oauth-presets.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../core/oauth-presets.js')>();
  return {
    ...real,
    isRetiredPresetClientSecretName: (name: string): boolean => name === RETIRED_NAME,
    presetClientSecretGuidance: (name: string): string => real.presetClientSecretGuidanceWith(name, name === RETIRED_NAME ? ['old_app'] : []),
  };
});

const { askSecretTool } = await import('./ask-secret.js');

function agentAnswering(outcome: string): IAgent {
  return { name: 'test', model: 'test-model', memory: null, tools: [], onStream: null, principal: OWNER_PRINCIPAL, promptSecret: vi.fn().mockResolvedValue(outcome) } as unknown as IAgent;
}

describe('ask_secret: a vault refusal of a retired provider\'s client secret', () => {
  it('passes on the retired guidance without the ban on other names, which that guidance contradicts', async () => {
    const result = await askSecretTool.handler({ name: RETIRED_NAME, prompt: 'Enter it' }, agentAnswering('preset_client_secret'));
    expect(result).toContain('no longer has');
    expect(result).toMatch(/plaintext fallback/i);
    expect(result).not.toContain('under this name or any other');
    expect(result).not.toContain('connection form');
  });

  it('control: a name that is not retired keeps the ban on other names', async () => {
    const result = await askSecretTool.handler({ name: 'SHOP_APP_SECRET', prompt: 'Enter it' }, agentAnswering('preset_client_secret'));
    expect(result).toContain('under this name or any other');
  });
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { containedConfigView, type ContainedConfigEngine } from './contained-config.js';
import { setContainmentErasureForTests } from './containment-erasure.js';
import { DATAFORSEO_HOST } from './dataforseo-endpoints.js';
import type { ToolContext } from './tool-context.js';

const ENV = ['LYNOX_FEATURE_CONTAINED_TOOLS'] as const;
let saved: Record<string, string | undefined>;
let restoreErasure: (() => void) | null = null;

beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
});
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  restoreErasure?.(); restoreErasure = null;
});

const SPLIT = { type: 'basic', basic_format: 'user_pass_split' };
const ADMITTED = { networkPolicy: 'allow-list', allowedHosts: new Set([DATAFORSEO_HOST]), allowedWildcards: [], enforceHttps: true };
interface Setup {
  sidecar?: boolean;
  cards?: boolean;
  dfsAuth?: unknown;
  policy?: Record<string, unknown>;
}

function engine(s: Setup = {}): ContainedConfigEngine {
  const tc = {
    ...(s.policy ?? ADMITTED),
    shellIsolation: { kind: s.sidecar === false ? 'local' : 'sidecar' },
    keywordCards: s.cards === false ? null : ({} as object),
    apiStore: {
      getByHostname: (h: string) => (h === DATAFORSEO_HOST && s.dfsAuth !== undefined ? { id: 'dfs', auth: s.dfsAuth } : undefined),
    },
  } as unknown as ToolContext;
  return { getToolContext: () => tc };
}

describe('what the config says about a chat that read a store', () => {
  it('keeps store data only with the switch on and the shell in the sidecar', () => {
    expect(containedConfigView(engine()).keeps).toBe(false);
    process.env['LYNOX_FEATURE_CONTAINED_TOOLS'] = '1';
    expect(containedConfigView(engine()).keeps).toBe(true);
    expect(containedConfigView(engine({ sidecar: false })).keeps).toBe(false);
  });

  it('opens the DataForSEO way only with the cards, a fitting sign-in and the host admitted', () => {
    expect(containedConfigView(engine({ dfsAuth: SPLIT })).keyword_way).toBe(true);
    expect(containedConfigView(engine({ dfsAuth: SPLIT, cards: false })).keyword_way).toBe(false);
    expect(containedConfigView(engine({})).keyword_way).toBe(false);
    expect(containedConfigView(engine({ dfsAuth: { type: 'basic' } })).keyword_way).toBe(false);
    expect(containedConfigView(engine({ dfsAuth: SPLIT, policy: { networkPolicy: 'deny-all', allowedHosts: undefined, allowedWildcards: [], enforceHttps: true } })).keyword_way).toBe(false);
  });

  it('says the deletion only while removing a store connection erases', () => {
    expect(containedConfigView(engine()).erasure).toBe(false);
    restoreErasure = setContainmentErasureForTests(true);
    expect(containedConfigView(engine()).erasure).toBe(true);
  });
});

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import type { ToolEntry } from '../../types/index.js';

/**
 * How the agent uses the guard's lift for a fixed contract target: it asks the guard once more
 * with the tool's own write rule left out, and takes that answer. When the guard still names
 * another rule for the call, the call stays refused. The guard is wrapped so that, for the lifted
 * second question, it can report such a rule; everything else is the real guard and the real tool.
 */

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic { beta = { messages: { stream: vi.fn() } }; }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});
vi.mock('../../core/stream.js', () => ({ StreamProcessor: vi.fn() }));
vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn(async () => dnsLookupStub()) },
}));

/** Set by a test: the lifted second question reports another rule. */
const other = { rule: false };
vi.mock('../../tools/permission-guard.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../tools/permission-guard.js')>();
  return {
    ...real,
    isDangerousDetailed: (...args: Parameters<typeof real.isDangerousDetailed>) => {
      const lift = args[11];
      if (lift !== undefined && other.rule) return { warning: '⚠ google_sheets: another rule', prompt: '⚠ another rule' };
      return real.isDangerousDetailed(...args);
    },
  };
});

import { installPinnedFetchBridge, dnsLookupStub } from '../../../tests/helpers/pinned-fetch-bridge.js';
import { Agent } from '../../core/agent.js';
import { ConversationLatch } from '../../core/conversation-latch.js';
import type { CapabilityContract } from '../../types/capability-contract.js';
import { acceptedWorkflowContract } from '../../../tests/helpers/contract-brands.js';
import { createSheetsTool } from './google-sheets.js';
import type { GoogleAuth } from './google-auth.js';
import { FULL_SCOPES } from './google-auth.js';

let restoreBridge: (() => void) | undefined;
beforeAll(() => { restoreBridge = installPinnedFetchBridge(); });
afterAll(() => { restoreBridge?.(); });

const SHEET = 'NamedSheet_0123456789abc';
const sent: string[] = [];
/** Google's answer to the check before a lifted write: the file is the account's own, private, unpublished. */
function privateCheck(url: string): Response | undefined {
  if (url.includes('/drive/v3/files/') && url.includes('/revisions?')) return new Response(JSON.stringify({ revisions: [{ id: '1', published: false }] }), { status: 200 });
  if (url.includes('/drive/v3/files/') && url.includes('ownedByMe')) return new Response(JSON.stringify({ id: SHEET, name: 'Plan', mimeType: 'application/vnd.google-apps.spreadsheet', ownedByMe: true, shared: false }), { status: 200 });
  if (url.startsWith('https://sheets.googleapis.com/') && url.includes('?fields=')) return new Response(JSON.stringify({ sheets: [{ properties: { sheetId: 7, title: 'Data' } }] }), { status: 200 });
  return undefined;
}
vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
  const check = privateCheck(url);
  if (check !== undefined) return check;
  sent.push(`${init?.method ?? 'GET'} ${url}`);
  return new Response(JSON.stringify({ updatedRange: 'A1:B1', updatedRows: 1, updatedColumns: 2, updatedCells: 2 }), { status: 200 });
}));

beforeEach(() => { sent.length = 0; other.rule = false; vi.stubEnv('LYNOX_FEATURE_WORKFLOW_REVIEWED_TARGETS', '1'); });
afterEach(() => { vi.unstubAllEnvs(); });

const contract = acceptedWorkflowContract({
  version: 1, origin: 'reviewed', grantedTools: [], httpMethods: [], hostPatterns: [], pathPatterns: [], paramConstraints: {},
  targets: { documents: [SHEET], calendars: [], sheets: { [SHEET]: 7 } },
} satisfies CapabilityContract, { grantId: 'grant-1' });

function runAgent(): Agent {
  const auth = {
    getAccessToken: vi.fn().mockResolvedValue('mock-token'),
    hasScope: (s: string) => (FULL_SCOPES as readonly string[]).includes(s),
    hasOwnClientPair: () => true,
    usesServiceAccount: () => false,
  } as unknown as GoogleAuth;
  return new Agent({ name: 'a', model: 'claude-sonnet-4-6', provider: 'anthropic', noticeLanguage: 'en', tools: [createSheetsTool(() => auth)] as unknown as ToolEntry[], autonomy: 'autonomous', conversationLatch: ConversationLatch.detached(), capabilityContract: contract } as ConstructorParameters<typeof Agent>[0]);
}
type Result = { content: unknown; is_error?: boolean };
const call = (agent: Agent, input: Record<string, unknown>): Promise<Result> =>
  (agent as unknown as { _executeOneInner(tc: unknown): Promise<Result> })._executeOneInner({ type: 'tool_use', id: `t${Math.random()}`, name: 'google_sheets', input });
const write = { action: 'write', spreadsheet_id: SHEET, range: 'Data!A1:B1', values: [['a', 'b']] };

describe('a lifted call that trips another rule of the guard', () => {
  it('stays refused, and nothing is sent', async () => {
    other.rule = true;
    const result = await call(runAgent(), write);
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toMatch(/^Permission denied \(non-interactive\)/);
    expect(sent).toEqual([]);
  });

  it('CONTROL: without the other rule the same call is written', async () => {
    const result = await call(runAgent(), write);
    expect(result.is_error).not.toBe(true);
    expect(sent).toHaveLength(1);
  });
});

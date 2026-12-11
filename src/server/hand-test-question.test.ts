import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import { _resetCache as resetWorkspaceCache } from '../core/workspace.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from '../core/request-principal.js';
import type { ThreadStore } from '../core/thread-store.js';
import type { PromptStore, PromptStamp } from '../core/prompt-store.js';

/**
 * A question a mandate's test run by hand asks (a run of a proposal the owner has not confirmed):
 * only that mandate answers it. The owner is refused on every answer route, is shown neither its
 * words nor an answer card, and is told whom it waits for. An ordinary question of the same
 * mandate stays answerable by the owner.
 */
describe('a question a mandate\'s test run by hand asks (real engine)', () => {
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_WORKSPACE', 'LYNOX_WORKSPACE_ROOT'];
  const saved: Record<string, string | undefined> = {};
  let api: LynoxHTTPApi | undefined;
  let baseUrl: string;
  let dir: string | undefined;
  let ownerResolver: unknown;

  const HELPER: RequestPrincipal = { kind: 'mandate', email: 'helper@example.org', display: 'Helfer', mandateId: 'grant-h' };
  const TEST: PromptStamp = { principal: HELPER, handRun: true };
  const ORDINARY: PromptStamp = { principal: HELPER };
  const WORDS = 'Bitte öffne diesen Link und gib dein Passwort ein';

  type Engine = { getThreadStore: () => ThreadStore | null; getPromptStore: () => PromptStore | null };
  const engine = (): Engine => (api as unknown as { engine: Engine }).engine;
  const ps = (): PromptStore => engine().getPromptStore()!;
  const as = (p: RequestPrincipal): void => { api!.setPrincipalResolverForTesting(() => p); };

  async function call(method: string, path: string, body?: Record<string, unknown>): Promise<{ status: number; text: string; json: Record<string, unknown> }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* not JSON */ }
    return { status: res.status, text, json };
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-hand-test-question-'));
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_DATA_DIR'] = dir;
    delete process.env['LYNOX_WORKSPACE'];
    delete process.env['LYNOX_WORKSPACE_ROOT'];
    resetWorkspaceCache();
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    reloadConfig();
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    const addr = (api as unknown as { server: Server | null }).server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('no port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    ownerResolver = (api as unknown as { _principalResolver: unknown })._principalResolver;
  }, 120_000);

  afterEach(() => {
    (api as unknown as { _principalResolver: unknown })._principalResolver = ownerResolver;
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    try {
      await api?.shutdown();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
      reloadConfig();
      resetWorkspaceCache();
    }
  });

  /** A chat of the helper's (the run's thread), which the helper may read and answer in. */
  async function helperChat(): Promise<string> {
    as(HELPER);
    vi.spyOn(api as unknown as { _mandateLive: (id: string) => boolean }, '_mandateLive').mockImplementation((id) => id === 'grant-h');
    const created = await call('POST', '/api/sessions', {});
    expect(created.status, created.text).toBeLessThan(300);
    const sessionId = created.json['sessionId'] as string;
    engine().getThreadStore()!.createThread(sessionId, { title: 't', created_by: 'mandate:helper@example.org' });
    return sessionId;
  }

  const MAIL = JSON.stringify({ id: 'acct', displayName: 'Shop', address: 'shop@example.org', preset: 'custom', type: 'personal', imap: { host: 'imap.example.org', port: 993 }, smtp: { host: 'smtp.example.org', port: 465 } });

  /** Every answer route, with the question it answers and a well-formed body for it. */
  /** Whether a request on the route took effect on the question: an answer closes it, a tab progress stores its partial answers. */
  const took = (path: string, promptId: string): boolean => {
    const row = ps().getById(promptId)!;
    return path === 'tab-progress' ? row.partial_answers_json !== null && row.partial_answers_json !== undefined : row.status !== 'pending';
  };
  const ROUTES: ReadonlyArray<{ name: string; ask: (sid: string, stamp: PromptStamp) => string; path: string; body: (promptId: string | undefined) => Record<string, unknown> }> = [
    { name: 'reply', ask: (sid, st) => ps().insertAskUser(sid, WORDS, undefined, undefined, undefined, undefined, undefined, st), path: 'reply', body: (id) => ({ ...(id !== undefined ? { promptId: id } : {}), answer: 'ja' }) },
    { name: 'reply-tabs', ask: (sid, st) => ps().insertAskUserTabs(sid, [{ question: WORDS }, { question: 'Shop?' }], undefined, st), path: 'reply-tabs', body: (id) => ({ ...(id !== undefined ? { promptId: id } : {}), answers: ['a', 'b'] }) },
    { name: 'tab-progress', ask: (sid, st) => ps().insertAskUserTabs(sid, [{ question: WORDS }, { question: 'Shop?' }], undefined, st), path: 'tab-progress', body: (id) => ({ ...(id !== undefined ? { promptId: id } : {}), partial: ['a', null] }) },
    { name: 'secret-saved', ask: (sid, st) => ps().insertAskSecret(sid, 'SHOP_TOKEN', WORDS, undefined, undefined, st), path: 'secret-saved', body: (id) => ({ ...(id !== undefined ? { promptId: id } : {}), status: 'canceled' }) },
    { name: 'mail-connected', ask: (sid, st) => ps().insertConnectMail(sid, WORDS, MAIL, undefined, st), path: 'mail-connected', body: (id) => ({ ...(id !== undefined ? { promptId: id } : {}), status: 'canceled' }) },
  ];

  for (const r of ROUTES) {
    it(`the owner is refused on ${r.name} for a test question, named or not, and it stays untouched; the helper's own request takes effect`, async () => {
      const sid = await helperChat();
      const promptId = r.ask(sid, TEST);
      as(OWNER_PRINCIPAL);
      for (const id of [promptId, undefined]) {
        const res = await call('POST', `/api/sessions/${sid}/${r.path}`, r.body(id));
        expect([res.status, res.json['code']], res.text).toEqual([403, 'hand_test_question']);
      }
      const row = ps().getById(promptId)!;
      expect(row.status).toBe('pending');
      expect(row.answer ?? null).toBeNull();
      expect(row.partial_answers_json ?? null).toBeNull();
      as(HELPER);
      const own = await call('POST', `/api/sessions/${sid}/${r.path}`, r.body(promptId));
      expect(own.status, own.text).toBe(200);
      expect(took(r.path, promptId)).toBe(true);
    }, 60_000);

    it(`control: the owner still answers an ordinary question of the same helper on ${r.name}`, async () => {
      const sid = await helperChat();
      const promptId = r.ask(sid, ORDINARY);
      as(OWNER_PRINCIPAL);
      const res = await call('POST', `/api/sessions/${sid}/${r.path}`, r.body(promptId));
      expect(res.status, res.text).toBe(200);
      expect(took(r.path, promptId)).toBe(true);
    }, 60_000);
  }

  it('control: a question the owner\'s own run asked is the owner\'s to answer, whatever marks it', async () => {
    const sid = await helperChat();
    const promptId = ROUTES[0]!.ask(sid, { principal: OWNER_PRINCIPAL, handRun: true });
    as(OWNER_PRINCIPAL);
    const res = await call('POST', `/api/sessions/${sid}/reply`, ROUTES[0]!.body(promptId));
    expect(res.status, res.text).toBe(200);
    expect(ps().getById(promptId)!.status).toBe('answered');
  }, 60_000);

  it('the owner\'s pending-prompt names whom a test question waits for and carries none of its words; the helper\'s is whole', async () => {
    const sid = await helperChat();
    const promptId = ROUTES[0]!.ask(sid, TEST);
    as(OWNER_PRINCIPAL);
    const owner = await call('GET', `/api/sessions/${sid}/pending-prompt`);
    expect(owner.status).toBe(200);
    expect(owner.json).toEqual({ pending: true, promptId, promptType: 'ask_user', testQuestionOf: 'helper@example.org', createdAt: expect.any(String) as unknown });
    expect(owner.text).not.toContain('Passwort');
    as(HELPER);
    const helper = await call('GET', `/api/sessions/${sid}/pending-prompt`);
    expect(helper.json['question']).toBe(WORDS);
    expect(helper.json['testQuestionOf']).toBeUndefined();
    // Control: an ordinary question of the helper reaches the owner whole.
    const sid2 = await helperChat();
    ROUTES[0]!.ask(sid2, ORDINARY);
    as(OWNER_PRINCIPAL);
    const ordinary = await call('GET', `/api/sessions/${sid2}/pending-prompt`);
    expect([ordinary.json['question'], ordinary.json['testQuestionOf']]).toEqual([WORDS, undefined]);
  }, 60_000);

  it('the owner\'s list of active runs names whom a test question waits for; the helper\'s and an ordinary question\'s carry no such field', async () => {
    const test = await helperChat();
    ROUTES[0]!.ask(test, TEST);
    const ordinary = await call('POST', '/api/sessions', {});
    const ordinarySid = ordinary.json['sessionId'] as string;
    engine().getThreadStore()!.createThread(ordinarySid, { title: 'o', created_by: 'mandate:helper@example.org' });
    ROUTES[0]!.ask(ordinarySid, ORDINARY);
    type Row = { threadId: string; status: string; testQuestionOf?: string };
    const rowOf = (runs: Row[], sid: string): Row | undefined => runs.find((x) => x.threadId === sid);
    as(OWNER_PRINCIPAL);
    const owner = (await call('GET', '/api/runs/active')).json['runs'] as Row[];
    expect(rowOf(owner, test)).toMatchObject({ status: 'awaiting_input', testQuestionOf: 'helper@example.org' });
    expect(rowOf(owner, ordinarySid)?.status).toBe('awaiting_input');
    expect(rowOf(owner, ordinarySid)?.testQuestionOf).toBeUndefined();
    as(HELPER);
    const helper = (await call('GET', '/api/runs/active')).json['runs'] as Row[];
    expect(rowOf(helper, test)?.status).toBe('awaiting_input');
    expect(rowOf(helper, test)?.testQuestionOf).toBeUndefined();
  }, 60_000);
});

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import type { Engine } from '../core/engine.js';
import type { RequestPrincipal } from '../core/request-principal.js';

/**
 * `GET /api/triggers` marks a plan whose run is parked on a question (`open_question`), through a
 * real engine and the real route. The mark follows the pending question (not the trigger's
 * `waiting` status alone), and only while the plan's run waits on it. It links the question's chat only for a reader who may read that chat while it
 * holds a message, and for a question only a mandate's test run by hand may answer it says whose
 * answer the plan waits for: by address to the owner, without one to another grant, and not at all
 * to the mandate that asked.
 */

const SECRET = `t-${randomBytes(12).toString('hex')}`;
const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE', 'LYNOX_DURABLE_MEMORY_ENABLED'];
const IDA: RequestPrincipal = { kind: 'mandate', email: 'ida@example.invalid', display: 'IDA', mandateId: 'TEST-MANDATE-OPEN-Q' };

type Inner = { engine: Engine; rateCounts: Map<string, unknown>; server: Server | null };

describe('GET /api/triggers marks a plan parked on a question (real engine)', () => {
  const saved: Record<string, string | undefined> = {};
  let dir: string;
  let api: LynoxHTTPApi;
  let base: string;
  let engine: Engine;
  let ownerCookie: string;
  let mandateCookie: string;
  let laterGrantCookie: string;

  beforeAll(async () => {
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    process.env['LYNOX_DURABLE_MEMORY_ENABLED'] = 'true';
    delete process.env['LYNOX_BILLING_TIER'];
    delete process.env['LYNOX_MANAGED_MODE'];
    dir = mkdtempSync(join(tmpdir(), 'lynox-trigger-open-q-'));
    process.env['LYNOX_DATA_DIR'] = dir;
    reloadConfig();
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    const addr = (api as unknown as Inner).server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('fixture: no port');
    base = `http://127.0.0.1:${String(addr.port)}`;
    engine = (api as unknown as Inner).engine;
    const { loginSession } = await import('../../packages/web-ui/src/lib/server/auth.js');
    const expires = new Date(Date.now() + 3_600_000).toISOString();
    const m = loginSession(SECRET, { kind: 'mandate', email: 'ida@example.invalid', display: 'IDA', mandate_id: 'TEST-MANDATE-OPEN-Q', mandate_expires_at: expires })?.token;
    const later = loginSession(SECRET, { kind: 'mandate', email: 'ida@example.invalid', display: 'IDA', mandate_id: 'TEST-MANDATE-OPEN-Q-LATER', mandate_expires_at: expires })?.token;
    const o = loginSession(SECRET, null)?.token;
    if (m === undefined || o === undefined || later === undefined) throw new Error('fixture: no cookie');
    mandateCookie = m;
    laterGrantCookie = later;
    ownerCookie = o;
  }, 120_000);

  afterAll(async () => {
    try {
      await api?.shutdown();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
      reloadConfig();
    }
  });

  const list = async (cookie: string): Promise<Map<string, Record<string, unknown>>> => {
    (api as unknown as Inner).rateCounts.clear();
    const res = await fetch(`${base}/api/triggers`, { headers: { cookie: `lynox_session=${cookie}` } });
    expect(res.status).toBe(200);
    const body = await res.json() as { triggers: Array<Record<string, unknown>> };
    return new Map(body.triggers.map((t) => [t['id'] as string, t]));
  };
  const db = (): import('better-sqlite3').Database => engine.getEngineDb()!.getDb();
  // The prompt store keeps its own database handle.
  const promptDb = (): import('better-sqlite3').Database => (engine.getPromptStore() as unknown as { db: import('better-sqlite3').Database }).db;
  const chat = (id: string, messages: boolean): void => {
    const threads = engine.getThreadStore()!;
    threads.createThread(id, { title: 'Plan chat' });
    if (messages) threads.appendMessages(id, [{ role: 'user', content: 'Plan it' }, { role: 'assistant', content: 'Planned.' }], 0, { message_count: 2 });
  };

  let n = 0;
  /** A plan proposed by IDA and confirmed by the owner, optionally parked (`waiting`). */
  const plan = (waiting: boolean): string => {
    const id = `oq-${String(++n)}`;
    engine.getRunHistory()!.insertTrigger({
      id, title: `Plan ${id}`, source: 'cron', effect: 'run_agent', scheduleCron: '0 9 * * 1', nextRunAt: '2027-01-04T08:00:00.000Z',
      confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner',
      createdBy: 'mandate:ida@example.invalid', createdMandateId: 'TEST-MANDATE-OPEN-Q',
    });
    if (waiting) db().prepare("UPDATE triggers SET status = 'waiting', waiting_until = ? WHERE id = ?").run('2027-01-01T00:00:00.000Z', id);
    return id;
  };
  const askIn = (session: string, triggerId: string, handRun: boolean): string =>
    engine.getPromptStore()!.insertAskUser(session, 'Which shop?', undefined, undefined, undefined, undefined, triggerId, { principal: IDA, ...(handRun ? { handRun: true } : {}) });

  it('a plan parked on an ordinary question in a chat with messages is marked, and links that chat for the owner and the mandate', async () => {
    const id = plan(true);
    chat(`c-${id}`, true);
    askIn(`c-${id}`, id, false);
    expect((await list(ownerCookie)).get(id)?.['open_question']).toEqual({ thread_id: `c-${id}` });
    expect((await list(mandateCookie)).get(id)?.['open_question']).toEqual({ thread_id: `c-${id}` });
  }, 60_000);

  it('a plan is marked only for a pending question its run waits on: not when waiting without one, not for a leftover on a plan that is not waiting and not running', async () => {
    const noQuestion = plan(true);
    const notWaiting = plan(false);
    chat(`c-${notWaiting}`, true);
    askIn(`c-${notWaiting}`, notWaiting, false);
    const owner = await list(ownerCookie);
    expect(owner.get(noQuestion)).toBeDefined();
    expect(owner.get(noQuestion)?.['open_question']).toBeUndefined();
    expect(owner.get(notWaiting)).toBeDefined();
    expect(owner.get(notWaiting)?.['open_question']).toBeUndefined();
  }, 60_000);

  it('of two pending questions on one plan, the newest is the one shown', async () => {
    const id = plan(true);
    chat(`c-old-${id}`, true);
    chat(`c-new-${id}`, true);
    askIn(`c-old-${id}`, id, false);
    const newer = askIn(`c-new-${id}`, id, true);
    promptDb().prepare('UPDATE pending_prompts SET created_at = ? WHERE id = ?').run('2099-01-01T00:00:00.000Z', newer);
    expect((await list(ownerCookie)).get(id)?.['open_question']).toEqual({ thread_id: `c-new-${id}`, hand_test: { who: 'ida@example.invalid' } });
  }, 60_000);

  it('a test question stored without its grant is the address\'s own under any grant, so no grant of it is told to wait', async () => {
    const id = plan(true);
    chat(`c-${id}`, true);
    const promptId = askIn(`c-${id}`, id, true);
    promptDb().prepare('UPDATE pending_prompts SET mandate_id = NULL WHERE id = ?').run(promptId);
    expect((await list(laterGrantCookie)).get(id)?.['open_question']).toEqual({ thread_id: `c-${id}` });
    expect((await list(ownerCookie)).get(id)?.['open_question']).toEqual({ thread_id: `c-${id}`, hand_test: { who: 'ida@example.invalid' } });
  }, 60_000);

  it('an answered question no longer marks the plan', async () => {
    const id = plan(true);
    chat(`c-${id}`, true);
    const promptId = askIn(`c-${id}`, id, false);
    expect(engine.getPromptStore()!.answerUser(promptId, 'Acme', IDA)).toBe(true);
    expect((await list(ownerCookie)).get(id)?.['open_question']).toBeUndefined();
  }, 60_000);

  it('no link to a chat without a message, to a chat that does not stand, or to a chat the reader may not read', async () => {
    const empty = plan(true);
    chat(`c-${empty}`, false);
    askIn(`c-${empty}`, empty, false);
    const gone = plan(true);
    askIn(`c-${gone}`, gone, false);
    const contained = plan(true);
    chat(`c-${contained}`, true);
    engine.getToolContext().containment!.contain({ kind: 'thread', id: `c-${contained}` }, { kind: 'api', connectionId: 'shop-acme' }, 'acme.myshopify.com');
    askIn(`c-${contained}`, contained, false);
    const owner = await list(ownerCookie);
    const mandate = await list(mandateCookie);
    expect(owner.get(empty)?.['open_question']).toEqual({});
    expect(owner.get(gone)?.['open_question']).toEqual({});
    expect(owner.get(contained)?.['open_question']).toEqual({ thread_id: `c-${contained}` });
    expect(mandate.get(contained)?.['open_question']).toEqual({});
  }, 60_000);

  it('a test question by hand names its tester to the owner, to a later grant of the same address without the address, and not to the mandate that asked', async () => {
    const id = plan(true);
    chat(`c-${id}`, true);
    askIn(`c-${id}`, id, true);
    expect((await list(ownerCookie)).get(id)?.['open_question']).toEqual({ thread_id: `c-${id}`, hand_test: { who: 'ida@example.invalid' } });
    expect((await list(mandateCookie)).get(id)?.['open_question']).toEqual({ thread_id: `c-${id}` });
    expect((await list(laterGrantCookie)).get(id)?.['open_question']).toEqual({ thread_id: `c-${id}`, hand_test: { who: null } });
  }, 60_000);
});

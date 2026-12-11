import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import { Session } from '../core/session.js';
import type { RequestPrincipal } from '../core/request-principal.js';

/**
 * Only the owner's own chat in the web UI counts as watched by the owner (`IAgent.ownerWatching`):
 * the chat's run route marks its session for the owner signed in with the session cookie, and for
 * no one else — not a bearer token, which may be a script, not a mandate, not an instance without
 * a secret, where a browser and a script look the same. A session nothing marked is not watched.
 * The flag decides whether a bulk planning may clear others' previews over the cap.
 *
 * No model is called: `Session.run` is a spy that keeps the flag the run started with, and the
 * provider key the route's preflight wants is a dummy.
 */

/** The flag of each run the route started, in order. */
const started: boolean[] = [];
/** While set, a started run waits on it: the run is still going. */
let hold: Promise<void> | null = null;
beforeAll(() => {
  vi.spyOn(Session.prototype, 'run').mockImplementation(async function (this: Session) {
    started.push(this.ownerWatching);
    if (hold) await hold;
    return 'ok';
  });
});
afterEach(() => { started.length = 0; hold = null; });

type Engine = {
  createSession(): Session;
  getThreadStore(): { createThread(id: string, row: { title: string; created_by: string }): unknown } | null;
  getMandateEnds(): { record: (p: RequestPrincipal, issuedAtS: number) => void } | null;
  getBulkLedger(): { planUndo(id: string, params: { ownerWatching?: boolean }): unknown; isPurged(id: string): boolean } | null;
};

/** A real API on a free port, with or without the instance secret. */
function instance(withSecret: boolean): {
  call: (method: string, path: string, auth: 'bearer' | 'cookie' | 'none', body?: Record<string, unknown>) => Promise<{ status: number; text: string }>;
  api: () => LynoxHTTPApi;
  secret: string;
} {
  // Built at runtime, never a literal: a key-shaped fixture string is what the commit-time
  // secret scan looks for, and this repo is public.
  const secret = `t-${randomBytes(12).toString('hex')}`;
  const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'ANTHROPIC_API_KEY'];
  const saved: Record<string, string | undefined> = {};
  let api: LynoxHTTPApi | undefined;
  let base = '';
  let dir: string | undefined;
  let ownerCookie = '';

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-owner-watching-'));
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_DATA_DIR'] = dir;
    if (withSecret) process.env['LYNOX_HTTP_SECRET'] = secret; else delete process.env['LYNOX_HTTP_SECRET'];
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    // The run route's preflight wants a provider key; no model is called (`Session.run` is a spy).
    process.env['ANTHROPIC_API_KEY'] = `k-${randomBytes(12).toString('hex')}`;
    reloadConfig();
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    const addr = (api as unknown as { server: Server | null }).server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('no port');
    base = `http://127.0.0.1:${String(addr.port)}`;
    if (withSecret) {
      const { loginSession } = await import('../../packages/web-ui/src/lib/server/auth.js');
      const o = loginSession(secret, null)?.token;
      if (o === undefined) throw new Error('fixture: no cookie');
      ownerCookie = o;
    }
  }, 120_000);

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
    }
  });

  return {
    secret,
    api: () => api!,
    call: async (method, path, auth, body) => {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (auth === 'bearer') headers['Authorization'] = `Bearer ${secret}`;
      // The web UI's own page: same origin, as a browser sends it.
      if (auth === 'cookie') { headers['cookie'] = `lynox_session=${ownerCookie}`; headers['origin'] = base; headers['sec-fetch-site'] = 'same-origin'; }
      const res = await fetch(`${base}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, text: await res.text() };
    },
  };
}

const sessionOf = (api: LynoxHTTPApi, id: string): Session | undefined =>
  (api as unknown as { sessionStore: { get(id: string): Session | undefined } }).sessionStore.get(id);
const engineOf = (api: LynoxHTTPApi): Engine => (api as unknown as { engine: Engine }).engine;

describe('which chat runs the owner watches, on an instance with a secret (real engine)', () => {
  const it_ = instance(true);
  let ownerResolver: unknown;
  beforeAll(() => { ownerResolver = (it_.api() as unknown as { _principalResolver: unknown })._principalResolver; });
  afterEach(() => { (it_.api() as unknown as { _principalResolver: unknown })._principalResolver = ownerResolver; });

  async function chat(auth: 'bearer' | 'cookie'): Promise<string> {
    const created = await it_.call('POST', '/api/sessions', auth, {});
    expect(created.status, created.text).toBeLessThan(300);
    return (JSON.parse(created.text) as { sessionId: string }).sessionId;
  }

  it('the owner in the web UI: the session is not watched until its run route runs it, then it and its agent are, across a rebuild', async () => {
    const id = await chat('cookie');
    const session = sessionOf(it_.api(), id)!;
    expect(session.ownerWatching).toBe(false);
    const run = await it_.call('POST', `/api/sessions/${id}/run`, 'cookie', { task: 'hello' });
    expect(run.status, run.text).not.toBe(403);
    expect(started, 'the run started watched').toEqual([true]);
    expect(session.ownerWatching).toBe(true);
    expect(session.getAgent()?.ownerWatching).toBe(true);
    // A rebuild of the agent keeps it.
    const before = session.getAgent();
    session.setEffort('high');
    expect(session.getAgent(), 'a new agent').not.toBe(before);
    expect(session.getAgent()?.ownerWatching).toBe(true);
  });

  it('the same owner with the bearer token is not watched, and a token run after the web UI turns it off', async () => {
    const id = await chat('cookie');
    const session = sessionOf(it_.api(), id)!;
    await it_.call('POST', `/api/sessions/${id}/run`, 'cookie', { task: 'hello' });
    expect(session.ownerWatching, 'the web UI ran it').toBe(true);
    const run = await it_.call('POST', `/api/sessions/${id}/run`, 'bearer', { task: 'hello' });
    expect(run.status, run.text).not.toBe(403);
    expect(started).toEqual([true, false]);
    expect(session.ownerWatching).toBe(false);
    expect(session.getAgent()?.ownerWatching).toBe(false);
  });

  it('a mandate\'s run on the same route leaves its chat unwatched, even after the owner ran it', async () => {
    const helper: RequestPrincipal = { kind: 'mandate', email: 'helper@example.invalid', mandateId: 'grant-1' };
    const now = Math.floor(Date.now() / 1000);
    engineOf(it_.api()).getMandateEnds()?.record({ ...helper, mandateExp: now + 3600 } as RequestPrincipal, now);
    // The mandate starts the conversation: the run route lets a mandate run only in one it started.
    it_.api().setPrincipalResolverForTesting(() => helper);
    const id = await chat('cookie');
    engineOf(it_.api()).getThreadStore()!.createThread(id, { title: 't', created_by: `mandate:${helper.email}` });
    (it_.api() as unknown as { _principalResolver: unknown })._principalResolver = ownerResolver;
    await it_.call('POST', `/api/sessions/${id}/run`, 'cookie', { task: 'hello' });
    const session = sessionOf(it_.api(), id)!;
    expect(session.ownerWatching, 'the owner ran it').toBe(true);
    it_.api().setPrincipalResolverForTesting(() => helper);
    const run = await it_.call('POST', `/api/sessions/${id}/run`, 'cookie', { task: 'hello' });
    // The route let the mandate in: a refusal before it would leave the flag as it stood.
    expect(run.status, run.text).not.toBe(403);
    expect(run.status, run.text).not.toBe(404);
    expect(started, 'the owner\'s run, then the mandate\'s').toEqual([true, false]);
    expect(session.ownerWatching).toBe(false);
    expect(session.getAgent()?.ownerWatching).toBe(false);
  });

  it('a request the route turns away changes nothing: the owner\'s flag stands', async () => {
    const id = await chat('cookie');
    await it_.call('POST', `/api/sessions/${id}/run`, 'cookie', { task: 'hello' });
    const session = sessionOf(it_.api(), id)!;
    expect(session.ownerWatching, 'the owner ran it').toBe(true);
    // A token request without a task: turned away before any run.
    const refused = await it_.call('POST', `/api/sessions/${id}/run`, 'bearer', {});
    expect(refused.status, refused.text).toBe(400);
    expect(started, 'only the owner\'s run started').toEqual([true]);
    expect(session.ownerWatching).toBe(true);
  });

  it('a token request turned away late, while the owner\'s run still goes, leaves that run watched', async () => {
    const id = await chat('cookie');
    let release = (): void => {};
    hold = new Promise<void>((r) => { release = r; });
    const running = it_.call('POST', `/api/sessions/${id}/run`, 'cookie', { task: 'hello' });
    try {
      await vi.waitFor(() => expect(started, 'the owner\'s run is going').toEqual([true]), { timeout: 5000 });
      const session = sessionOf(it_.api(), id)!;
      const busy = await it_.call('POST', `/api/sessions/${id}/run`, 'bearer', { task: 'hello' });
      expect(busy.status, busy.text).toBe(409);
      expect(session.getAgent()?.ownerWatching, 'the running agent').toBe(true);
    } finally {
      release();
      await running;
    }
    expect(started).toEqual([true]);
  });

  it('the undo route plans as watched only for the owner in the web UI, not for the same owner\'s token', async () => {
    const planUndo = vi.fn(() => ({ ok: false as const, reason: 'not_found' as const }));
    // The route asks whether the run was emptied before it plans the undo: here it was not.
    const ledgerSpy = vi.spyOn(engineOf(it_.api()), 'getBulkLedger').mockReturnValue({ planUndo, isPurged: () => false });
    try {
      await it_.call('POST', '/api/bulk/runs/u1/undo', 'cookie');
      await it_.call('POST', '/api/bulk/runs/u1/undo', 'bearer');
      expect(planUndo.mock.calls).toEqual([['u1', { ownerWatching: true }], ['u1', { ownerWatching: false }]]);
    } finally {
      ledgerSpy.mockRestore();
    }
  });

  it('a session the engine makes for anything else, as the worker does, is not watched', () => {
    const session = engineOf(it_.api()).createSession();
    expect(session.ownerWatching).toBe(false);
    expect(session.getAgent()?.ownerWatching).toBe(false);
  });
});

describe('on an instance without a secret, where a browser and a script look the same (real engine)', () => {
  const it_ = instance(false);

  it('the owner\'s chat run is not watched', async () => {
    const created = await it_.call('POST', '/api/sessions', 'none', {});
    expect(created.status, created.text).toBeLessThan(300);
    const id = (JSON.parse(created.text) as { sessionId: string }).sessionId;
    const run = await it_.call('POST', `/api/sessions/${id}/run`, 'none', { task: 'hello' });
    expect(run.status, run.text).not.toBe(403);
    const session = sessionOf(it_.api(), id)!;
    expect(started, 'the route ran this session').toEqual([false]);
    expect(session.ownerWatching).toBe(false);
  });
});

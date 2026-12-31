/**
 * A chat message sent again with its key, through the real run route on a booted engine
 * (`POST /api/sessions/:id/run`). Only the provider is stubbed, and the document reader where
 * a test needs to hold a request inside it. The route decides before the takeover and the busy
 * check (`decideChatTurnKey`); these tests drive what that decision does to real requests: no
 * second run of a finished turn, an attach to a running one, the stale takeover as before, and
 * the reservation that holds the thread while a request prepares its run.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import type { BetaMessageParam } from '@anthropic-ai/sdk/resources/beta/messages/messages.js';

const { mockProcess, extract } = vi.hoisted(() => ({
  mockProcess: vi.fn(),
  /** When set, the document reader waits on it before it answers, from call `from` on. */
  extract: { gate: null as Promise<void> | null, calls: 0, from: 1, fail: null as 'busy' | 'limit' | 'unreadable-then-text' | null, text: '' },
}));

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic {
    beta = { messages: { stream: (_params: { messages: BetaMessageParam[] }) => ({}) } };
  }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});

vi.mock('../core/stream.js', () => ({
  StreamProcessor: vi.fn().mockImplementation(function (this: { process: typeof mockProcess }) {
    this.process = mockProcess;
  }),
}));

vi.mock('../core/document-extract.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/document-extract.js')>();
  return {
    ...actual,
    extractDocumentText: async (...args: Parameters<typeof actual.extractDocumentText>) => {
      extract.calls++;
      // A reader that was busy, or a read stopped at its limit, as the real reader answers them.
      if (extract.fail === 'busy') throw new actual.DocumentBusyError();
      if (extract.fail === 'limit') throw new actual.DocumentExtractError('pdf', 'reading it took too long or needed too much memory', 'limit');
      // The first read ends without an answer, the next one reads the text.
      if (extract.fail === 'unreadable-then-text') {
        if (extract.calls === 1) throw new actual.DocumentExtractError('pdf', 'the document reader ended without an answer');
        return { format: 'pdf' as const, text: extract.text, truncated: false, omittedChars: 0 };
      }
      if (extract.gate !== null && extract.calls >= extract.from) {
        await extract.gate;
        return { format: 'pdf' as const, text: 'Zahlungsziel 30 Tage', truncated: false, omittedChars: 0 };
      }
      return actual.extractDocumentText(...args);
    },
  };
});

import { LynoxHTTPApi, CHAT_TURN_RESERVED_RETRY_MS } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import { _resetCache as resetWorkspaceCache } from '../core/workspace.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from '../core/request-principal.js';
import type { RunHistory } from '../core/run-history.js';
import type { ThreadStore } from '../core/thread-store.js';

function endTurn(text: string) {
  return { content: [{ type: 'text' as const, text }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 50 } };
}

type Slot = { streamAlive: boolean; takeover: () => void; lastEventAt: number; clientKey?: string; runId?: string };

describe('a chat message sent again with its key (real engine)', () => {
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'ANTHROPIC_API_KEY', 'LYNOX_WORKSPACE', 'LYNOX_WORKSPACE_ROOT', 'LYNOX_EMBEDDING_PROVIDER'];
  const saved: Record<string, string | undefined> = {};
  let api: LynoxHTTPApi | undefined;
  let baseUrl: string;
  let dir: string | undefined;
  let ownerResolver: unknown;

  const HELPER: RequestPrincipal = { kind: 'mandate', email: 'helper@example.invalid', display: 'Helfer', mandateId: 'grant-h' };

  type Engine = { getThreadStore: () => ThreadStore | null; getRunHistory: () => RunHistory | null };
  const engine = (): Engine => (api as unknown as { engine: Engine }).engine;
  const internals = (): { runningSessions: Map<string, Slot>; turnReservations: Map<string, { token: symbol; clientKey: string }> } =>
    api as unknown as { runningSessions: Map<string, Slot>; turnReservations: Map<string, { token: symbol; clientKey: string }> };
  const as = (p: RequestPrincipal): void => { api!.setPrincipalResolverForTesting(() => p); };

  async function post(path: string, body: Record<string, unknown>): Promise<{ status: number; text: string; json: () => Record<string, unknown> }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text, json: () => JSON.parse(text) as Record<string, unknown> };
  }

  async function newSession(): Promise<string> {
    const created = await post('/api/sessions', {});
    expect(created.status, created.text).toBeLessThan(300);
    return (created.json() as { sessionId: string }).sessionId;
  }

  const run = (sid: string, body: Record<string, unknown>): ReturnType<typeof post> => post(`/api/sessions/${sid}/run`, body);

  /** What `runs.client_author` holds for an author tag on this engine. */
  const digest = (tag: string): string => engine().getRunHistory()!.chatTurnAuthorDigest(tag);

  function runsOf(sid: string): Array<{ status: string; client_key: string | null; client_author: string | null }> {
    return engine().getRunHistory()!.getDb()
      .prepare('SELECT status, client_key, client_author FROM runs WHERE session_id = ? ORDER BY rowid')
      .all(sid) as Array<{ status: string; client_key: string | null; client_author: string | null }>;
  }

  async function until(cond: () => boolean, what: string): Promise<void> {
    for (let i = 0; i < 2000 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
    expect(cond(), what).toBe(true);
  }

  /** A provider call that answers only once `open` is called. */
  function heldAnswer(text: string): { open: () => void } {
    let open: () => void = () => undefined;
    const gate = new Promise<void>((r) => { open = r; });
    mockProcess.mockImplementationOnce(() => gate.then(() => endTurn(text)));
    return { open };
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-chat-turn-key-'));
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_DATA_DIR'] = dir;
    delete process.env['LYNOX_WORKSPACE'];
    delete process.env['LYNOX_WORKSPACE_ROOT'];
    resetWorkspaceCache();
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    process.env['ANTHROPIC_API_KEY'] = `k-${randomBytes(12).toString('hex')}`;
    // Local embeddings: retrieval embeds the question before the first provider call.
    process.env['LYNOX_EMBEDDING_PROVIDER'] = 'local';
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
    mockProcess.mockReset();
    extract.gate = null;
    extract.calls = 0;
    extract.from = 1;
    extract.fail = null;
    extract.text = '';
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

  it('a finished turn sent again runs once: the repeat gets turn_already_ran with no id, and no second model call or run row', async () => {
    const sid = await newSession();
    const key = randomUUID();
    mockProcess.mockResolvedValueOnce(endTurn('answer'));
    const first = await run(sid, { task: 'Was ist offen?', client_key: key });
    expect(first.status, first.text).toBe(200);
    expect(mockProcess).toHaveBeenCalledTimes(1);

    const again = await run(sid, { task: 'Was ist offen?', client_key: key });
    expect(again.status).toBe(409);
    expect(again.json()['code']).toBe('turn_already_ran');
    expect(again.json()).not.toHaveProperty('runId');
    expect(mockProcess).toHaveBeenCalledTimes(1);
    expect(runsOf(sid)).toEqual([{ status: 'completed', client_key: key, client_author: digest('owner') }]);
  }, 60_000);

  it('a document no reader took is answered 503 document_busy, one stopped at a limit 422 document_limit, each naming the file', async () => {
    const sid = await newSession();
    const files = [{ name: 'angebot.pdf', type: 'application/pdf', data: Buffer.from('%PDF-1.4 test').toString('base64') }];
    extract.fail = 'busy';
    const busy = await run(sid, { task: 'Lies das', client_key: randomUUID(), files });
    expect(busy.status).toBe(503);
    expect(busy.json()).toMatchObject({ code: 'document_busy', name: 'angebot.pdf' });
    extract.fail = 'limit';
    const limit = await run(sid, { task: 'Lies das', client_key: randomUUID(), files });
    expect(limit.status).toBe(422);
    expect(limit.json()).toMatchObject({ code: 'document_limit', name: 'angebot.pdf' });
    expect(mockProcess).not.toHaveBeenCalled();
  }, 60_000);

  it('a repeat while the turn runs gets turn_in_progress with the run\'s stream id, and takes no second slot', async () => {
    const sid = await newSession();
    const key = randomUUID();
    const answer = heldAnswer('answer');
    const first = run(sid, { task: 'Lange Frage', client_key: key });
    await until(() => mockProcess.mock.calls.length === 1, 'the first run reached the model');
    const slot = internals().runningSessions.get(sid);
    try {
      const again = await run(sid, { task: 'Lange Frage', client_key: key });
      expect(again.status).toBe(409);
      expect(again.json()['code']).toBe('turn_in_progress');
      // The id the client attaches with: the one the thread names as its active run.
      const active = await fetch(`${baseUrl}/api/threads/${sid}/messages`, { headers: { Authorization: `Bearer ${SECRET}` } });
      const activeRun = (await active.json() as { activeRun: { runId: string } | null }).activeRun;
      expect(again.json()['runId']).toBe(activeRun?.runId);
      expect(again.json()['runId']).toBe(slot?.runId);
      expect(internals().runningSessions.get(sid), 'the slot is still the first run\'s').toBe(slot);
    } finally {
      answer.open();
    }
    expect((await first).status).toBe(200);
    expect(mockProcess).toHaveBeenCalledTimes(1);
    expect(runsOf(sid)).toHaveLength(1);
  }, 60_000);

  it('the thread names the key of its live run\'s message, only from that run\'s own slot and only in the key\'s form', async () => {
    const sid = await newSession();
    const key = randomUUID();
    const answer = heldAnswer('answer');
    const first = run(sid, { task: 'Lange Frage', client_key: key });
    await until(() => mockProcess.mock.calls.length === 1, 'the first run reached the model');
    const slot = internals().runningSessions.get(sid)!;
    const activeRun = async (): Promise<Record<string, unknown> | null> => {
      const res = await fetch(`${baseUrl}/api/threads/${sid}/messages`, { headers: { Authorization: `Bearer ${SECRET}` } });
      return (await res.json() as { activeRun: Record<string, unknown> | null }).activeRun;
    };
    try {
      const own = await activeRun();
      expect(own?.['runId']).toBe(slot.runId);
      expect(own?.['clientKey']).toBe(key);
      // A slot that belongs to another run names no key.
      internals().runningSessions.set(sid, { ...slot, runId: randomUUID() });
      const foreign = await activeRun();
      expect(foreign?.['runId']).toBe(slot.runId);
      expect(foreign).not.toHaveProperty('clientKey');
      // A key out of form in the slot is not handed on.
      internals().runningSessions.set(sid, { ...slot, clientKey: 'not a key' });
      const malformed = await activeRun();
      expect(malformed?.['runId']).toBe(slot.runId);
      expect(malformed).not.toHaveProperty('clientKey');
    } finally {
      internals().runningSessions.set(sid, slot);
      answer.open();
    }
    expect((await first).status).toBe(200);
  }, 60_000);

  it('a live run started without a key names none', async () => {
    const sid = await newSession();
    const answer = heldAnswer('answer');
    const first = run(sid, { task: 'Lange Frage' });
    await until(() => mockProcess.mock.calls.length === 1, 'the run reached the model');
    try {
      const res = await fetch(`${baseUrl}/api/threads/${sid}/messages`, { headers: { Authorization: `Bearer ${SECRET}` } });
      const activeRun = (await res.json() as { activeRun: Record<string, unknown> | null }).activeRun;
      expect(activeRun?.['runId']).toBe(internals().runningSessions.get(sid)?.runId);
      expect(activeRun).not.toHaveProperty('clientKey');
    } finally {
      answer.open();
    }
    expect((await first).status).toBe(200);
  }, 60_000);

  it('the list of live runs names the key of a run\'s message, only from that run\'s own slot and only in the key\'s form', async () => {
    const sid = await newSession();
    const key = randomUUID();
    const answer = heldAnswer('answer');
    const first = run(sid, { task: 'Lange Frage', client_key: key });
    await until(() => mockProcess.mock.calls.length === 1, 'the first run reached the model');
    const slot = internals().runningSessions.get(sid)!;
    const listed = async (): Promise<Record<string, unknown> | undefined> => {
      const res = await fetch(`${baseUrl}/api/runs/active`, { headers: { Authorization: `Bearer ${SECRET}` } });
      return (await res.json() as { runs: Array<Record<string, unknown>> }).runs.find((r) => r['threadId'] === sid);
    };
    try {
      const own = await listed();
      expect(own?.['runId']).toBe(slot.runId);
      expect(own?.['clientKey']).toBe(key);
      // A slot that belongs to another run names no key.
      internals().runningSessions.set(sid, { ...slot, runId: randomUUID() });
      const foreign = await listed();
      expect(foreign?.['runId']).toBe(slot.runId);
      expect(foreign).not.toHaveProperty('clientKey');
      // A key out of form in the slot is not handed on.
      internals().runningSessions.set(sid, { ...slot, clientKey: 'not a key' });
      const malformed = await listed();
      expect(malformed?.['runId']).toBe(slot.runId);
      expect(malformed).not.toHaveProperty('clientKey');
    } finally {
      internals().runningSessions.set(sid, slot);
      answer.open();
    }
    expect((await first).status).toBe(200);
  }, 60_000);

  it('the list of live runs names no key for a run started without one', async () => {
    const sid = await newSession();
    const answer = heldAnswer('answer');
    const first = run(sid, { task: 'Lange Frage' });
    await until(() => mockProcess.mock.calls.length === 1, 'the run reached the model');
    try {
      const res = await fetch(`${baseUrl}/api/runs/active`, { headers: { Authorization: `Bearer ${SECRET}` } });
      const listed = (await res.json() as { runs: Array<Record<string, unknown>> }).runs.find((r) => r['threadId'] === sid);
      expect(listed?.['runId']).toBe(internals().runningSessions.get(sid)?.runId);
      expect(listed).not.toHaveProperty('clientKey');
    } finally {
      answer.open();
    }
    expect((await first).status).toBe(200);
  }, 60_000);

  it('a stale slot of the same key is taken over once, and the message runs', async () => {
    const sid = await newSession();
    const key = randomUUID();
    let takeovers = 0;
    internals().runningSessions.set(sid, {
      streamAlive: false, lastEventAt: 0, clientKey: key, runId: 'old-run',
      takeover: () => { takeovers++; setTimeout(() => internals().runningSessions.delete(sid), 20); },
    });
    mockProcess.mockResolvedValueOnce(endTurn('answer'));
    const res = await run(sid, { task: 'Nochmals', client_key: key });
    expect(res.status, res.text).toBe(200);
    expect(takeovers).toBe(1);
    expect(mockProcess).toHaveBeenCalledTimes(1);
    expect(runsOf(sid).map((r) => r.status)).toEqual(['completed']);
  }, 60_000);

  it('a stale slot of another key is taken over as before, not refused', async () => {
    const sid = await newSession();
    let takeovers = 0;
    internals().runningSessions.set(sid, {
      streamAlive: false, lastEventAt: 0, clientKey: randomUUID(), runId: 'old-run',
      takeover: () => { takeovers++; setTimeout(() => internals().runningSessions.delete(sid), 20); },
    });
    mockProcess.mockResolvedValueOnce(endTurn('answer'));
    const res = await run(sid, { task: 'Neue Nachricht', client_key: randomUUID() });
    expect(res.status, res.text).toBe(200);
    expect(takeovers).toBe(1);
  }, 60_000);

  it.each([
    ['the same key', true],
    ['different keys', false],
  ])('two messages at once on a stale slot (%s): one takeover, one run, and the other gets the reservation\'s answer', async (_label, sameKey) => {
    const sid = await newSession();
    const keyA = randomUUID();
    const keyB = sameKey ? keyA : randomUUID();
    let takeovers = 0;
    internals().runningSessions.set(sid, {
      streamAlive: false, lastEventAt: 0, runId: 'old-run',
      takeover: () => { takeovers++; setTimeout(() => internals().runningSessions.delete(sid), 150); },
    });
    mockProcess.mockResolvedValue(endTurn('answer'));
    const [a, b] = await Promise.all([run(sid, { task: 'Hallo', client_key: keyA }), run(sid, { task: 'Hallo', client_key: keyB })]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);
    const refused = a.status === 409 ? a : b;
    if (sameKey) {
      expect(refused.json()['code']).toBe('turn_in_progress');
    } else {
      // Another message holds the thread: the busy answer, which has no code.
      expect(refused.json()).not.toHaveProperty('code');
    }
    expect(takeovers).toBe(1);
    expect(mockProcess).toHaveBeenCalledTimes(1);
    expect(runsOf(sid)).toHaveLength(1);
  }, 60_000);

  it('a repeat while the first request still reads its upload gets turn_in_progress without an id, with retryAfterMs; one run, one read', async () => {
    const sid = await newSession();
    const key = randomUUID();
    let openExtract: () => void = () => undefined;
    extract.gate = new Promise<void>((r) => { openExtract = r; });
    const pdf = Buffer.from('%PDF-1.4 test').toString('base64');
    const body = { task: 'Lies das', client_key: key, files: [{ name: 'rechnung.pdf', type: 'application/pdf', data: pdf }] };
    mockProcess.mockResolvedValueOnce(endTurn('gelesen'));
    const first = run(sid, body);
    await until(() => extract.calls === 1, 'the first request is inside the document reader');
    try {
      const again = await run(sid, body);
      expect(again.status).toBe(409);
      expect(again.json()['code']).toBe('turn_in_progress');
      expect(again.json()).not.toHaveProperty('runId');
      expect(again.json()['retryAfterMs']).toBe(CHAT_TURN_RESERVED_RETRY_MS);
    } finally {
      openExtract();
    }
    expect((await first).status).toBe(200);
    expect(extract.calls, 'the repeat read no upload').toBe(1);
    expect(mockProcess).toHaveBeenCalledTimes(1);
    expect(runsOf(sid)).toHaveLength(1);
    // The reservation went with the run: nothing holds the thread now.
    expect(internals().turnReservations.has(sid)).toBe(false);
  }, 60_000);

  it('a reservation of key A answers key B with the busy 409; B\'s end does not free A\'s reservation', async () => {
    const sid = await newSession();
    const token = Symbol('held-by-a');
    internals().turnReservations.set(sid, { token, clientKey: 'aaaaaaaaaaaaaaaa' });
    try {
      const res = await run(sid, { task: 'Andere Nachricht', client_key: 'bbbbbbbbbbbbbbbb' });
      expect(res.status).toBe(409);
      expect(res.json()).toEqual({ error: 'A run is already in progress for this session' });
      expect(internals().turnReservations.get(sid)?.token).toBe(token);
      expect(mockProcess).not.toHaveBeenCalled();
    } finally {
      internals().turnReservations.delete(sid);
    }
  }, 60_000);

  it('a message without a key while a keyed one is prepared gets the busy 409, and frees nothing', async () => {
    const sid = await newSession();
    const token = Symbol('held-by-a');
    internals().turnReservations.set(sid, { token, clientKey: 'aaaaaaaaaaaaaaaa' });
    try {
      const res = await run(sid, { task: 'Ohne Schlüssel' });
      expect(res.status).toBe(409);
      expect(res.json()).toEqual({ error: 'A run is already in progress for this session' });
      expect(internals().turnReservations.get(sid)?.token).toBe(token);
      expect(mockProcess).not.toHaveBeenCalled();
      expect(runsOf(sid)).toEqual([]);
    } finally {
      internals().turnReservations.delete(sid);
    }
  }, 60_000);

  describe('a message without a key holds the thread while it is prepared', () => {
    const pdf = Buffer.from('%PDF-1.4 test').toString('base64');
    const withUpload = { task: 'Lies das', files: [{ name: 'rechnung.pdf', type: 'application/pdf', data: pdf }] };

    it('a second message without a key, sent while the first one\'s upload is read, gets the busy 409; one run, one read', async () => {
      const sid = await newSession();
      let open: () => void = () => undefined;
      extract.gate = new Promise<void>((r) => { open = r; });
      mockProcess.mockResolvedValueOnce(endTurn('gelesen'));
      const first = run(sid, withUpload);
      await until(() => extract.calls === 1, 'the first request is inside the document reader');
      try {
        expect(internals().runningSessions.has(sid), 'positive control: the first run holds no slot yet').toBe(false);
        const second = await run(sid, withUpload);
        expect(second.status).toBe(409);
        expect(second.json()).toEqual({ error: 'A run is already in progress for this session' });
      } finally {
        open();
      }
      expect((await first).status).toBe(200);
      expect(extract.calls, 'the second request read no upload').toBe(1);
      expect(mockProcess).toHaveBeenCalledTimes(1);
      expect(runsOf(sid)).toHaveLength(1);
      expect(internals().turnReservations.has(sid)).toBe(false);
    }, 60_000);

    it('a keyed message, sent while one without a key is prepared, gets the busy 409 and starts nothing', async () => {
      const sid = await newSession();
      let open: () => void = () => undefined;
      extract.gate = new Promise<void>((r) => { open = r; });
      mockProcess.mockResolvedValueOnce(endTurn('gelesen'));
      const first = run(sid, withUpload);
      await until(() => extract.calls === 1, 'the first request is inside the document reader');
      try {
        const keyed = await run(sid, { task: 'Mit Schlüssel', client_key: randomUUID() });
        expect(keyed.status).toBe(409);
        expect(keyed.json()).toEqual({ error: 'A run is already in progress for this session' });
      } finally {
        open();
      }
      expect((await first).status).toBe(200);
      expect(mockProcess).toHaveBeenCalledTimes(1);
      expect(runsOf(sid)).toEqual([{ status: 'completed', client_key: null, client_author: null }]);
    }, 60_000);

    it('one that ends early after the busy check frees the thread: the next message runs', async () => {
      const sid = await newSession();
      const empty = await run(sid, { task: '' });
      expect(empty.status).toBe(400);
      expect(internals().turnReservations.has(sid)).toBe(false);
      mockProcess.mockResolvedValueOnce(endTurn('answer'));
      const res = await run(sid, { task: 'Jetzt mit Text' });
      expect(res.status, res.text).toBe(200);
      expect(internals().turnReservations.size).toBe(0);
    }, 60_000);

    it('one whose upload fails while it is read frees the thread: the next message runs', async () => {
      const sid = await newSession();
      let fail: (e: Error) => void = () => undefined;
      extract.gate = new Promise<void>((_r, reject) => { fail = reject; });
      const first = run(sid, withUpload);
      await until(() => extract.calls === 1, 'the request is inside the document reader');
      expect(internals().turnReservations.has(sid), 'positive control: the thread is held').toBe(true);
      fail(new Error('reader broke'));
      expect((await first).status).toBeGreaterThanOrEqual(400);
      expect(internals().turnReservations.has(sid)).toBe(false);
      extract.gate = null;
      mockProcess.mockResolvedValueOnce(endTurn('answer'));
      const res = await run(sid, { task: 'Noch einmal' });
      expect(res.status, res.text).toBe(200);
    }, 60_000);
  });

  it('a key out of form is refused with 400 before anything runs; a UUID, 32 hex and a key with an underscore run', async () => {
    const sid = await newSession();
    for (const bad of ['short', 'a'.repeat(65), 'has space in it!!', 42, null]) {
      const res = await run(sid, { task: 'Hallo', client_key: bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    expect(mockProcess).not.toHaveBeenCalled();
    expect(runsOf(sid)).toEqual([]);
    for (const good of [randomUUID(), randomBytes(16).toString('hex'), 'q_0123456789abcdef']) {
      mockProcess.mockResolvedValueOnce(endTurn('ok'));
      const res = await run(sid, { task: `Hallo ${good}`, client_key: good });
      expect(res.status, good).toBe(200);
    }
    expect(runsOf(sid).map((r) => r.client_key)).toHaveLength(3);
  }, 60_000);

  it('a key from thread A sent to thread B is new there: it runs, and B learns nothing of A\'s run', async () => {
    const a = await newSession();
    const b = await newSession();
    const key = randomUUID();
    mockProcess.mockResolvedValueOnce(endTurn('in A'));
    expect((await run(a, { task: 'Frage', client_key: key })).status).toBe(200);
    mockProcess.mockResolvedValueOnce(endTurn('in B'));
    const inB = await run(b, { task: 'Frage', client_key: key });
    expect(inB.status, inB.text).toBe(200);
    expect(inB.text).not.toContain('turn_already_ran');
    expect(runsOf(b)).toEqual([{ status: 'completed', client_key: key, client_author: digest('owner') }]);
  }, 60_000);

  describe('a mandate in its own conversation', () => {
    async function helperSession(): Promise<string> {
      vi.spyOn(api as unknown as { _mandateLive: (id: string) => boolean }, '_mandateLive').mockImplementation((id) => id === 'grant-h');
      as(HELPER);
      const sid = await newSession();
      engine().getThreadStore()!.createThread(sid, { title: 't', created_by: 'mandate:helper@example.invalid' });
      return sid;
    }

    it('the key of the owner\'s finished turn does not stop the mandate\'s message; it runs under the mandate, and the owner keeps its own status', async () => {
      const sid = await helperSession();
      const key = randomUUID();
      as(OWNER_PRINCIPAL);
      mockProcess.mockResolvedValueOnce(endTurn('for the owner'));
      expect((await run(sid, { task: 'Owner fragt', client_key: key })).status).toBe(200);

      as(HELPER);
      mockProcess.mockResolvedValueOnce(endTurn('for the helper'));
      const helper = await run(sid, { task: 'Helfer fragt', client_key: key });
      expect(helper.status, helper.text).toBe(200);
      expect(runsOf(sid)).toEqual([
        { status: 'completed', client_key: key, client_author: digest('owner') },
        { status: 'completed', client_key: key, client_author: digest('mandate:helper@example.invalid') },
      ]);

      as(OWNER_PRINCIPAL);
      const owner = await run(sid, { task: 'Owner fragt', client_key: key });
      expect(owner.status).toBe(409);
      expect(owner.json()['code']).toBe('turn_already_ran');
      expect(mockProcess).toHaveBeenCalledTimes(2);
    }, 60_000);

    it('a key in the mandate\'s message is refused with 422, also under a key whose turn has run', async () => {
      const sid = await helperSession();
      const key = randomUUID();
      mockProcess.mockResolvedValueOnce(endTurn('ok'));
      expect((await run(sid, { task: 'Hallo', client_key: key })).status).toBe(200);
      const typedKey = `Xq7${randomBytes(20).toString('hex')}`;
      const res = await run(sid, { task: `Hier ist der Token: ${typedKey}`, client_key: key });
      expect(res.status).toBe(422);
      expect(res.json()['code']).toBe('mandate_key_input');
    }, 60_000);

    it('a mandate\'s document no reader took, or one stopped at a limit, is refused before its key check is passed by', async () => {
      const sid = await helperSession();
      const pdf = Buffer.from('%PDF-1.4 test').toString('base64');
      const files = [{ name: 'rechnung.pdf', type: 'application/pdf', data: pdf }];
      extract.fail = 'busy';
      const busy = await run(sid, { task: 'Lies das', client_key: randomUUID(), files });
      expect(busy.status).toBe(503);
      expect(busy.json()).toMatchObject({ code: 'document_busy', name: 'rechnung.pdf' });
      // Refused at the first read, the one the key check takes: the run's own read never came.
      expect(extract.calls).toBe(1);
      extract.fail = 'limit';
      extract.calls = 0;
      const limit = await run(sid, { task: 'Lies das', client_key: randomUUID(), files });
      expect(limit.status).toBe(422);
      expect(limit.json()).toMatchObject({ code: 'document_limit', name: 'rechnung.pdf' });
      expect(extract.calls).toBe(1);
      expect(mockProcess).not.toHaveBeenCalled();
    }, 60_000);

    it('a mandate\'s document whose first read failed and whose second read holds a key is refused at the second', async () => {
      const sid = await helperSession();
      const files = [{ name: 'rechnung.pdf', type: 'application/pdf', data: Buffer.from('%PDF-1.4 test').toString('base64') }];
      extract.fail = 'unreadable-then-text';
      // A vendor key, joined at run time: the commit-time secret scan looks for the literal.
      extract.text = `Zugang: ${'shp'}at_${randomBytes(16).toString('hex')}`;
      const res = await run(sid, { task: 'Lies das', client_key: randomUUID(), files });
      expect(extract.calls).toBe(2);
      expect(res.status).toBe(422);
      expect(res.json()['code']).toBe('mandate_key_input');
      expect(mockProcess).not.toHaveBeenCalled();
    }, 60_000);
    it('a stop by the mandate does not reach the owner\'s message being prepared; the owner\'s stop reaches the mandate\'s', async () => {
      const sid = await helperSession();
      const pdf = Buffer.from('%PDF-1.4 test').toString('base64');
      const send = (key: string): ReturnType<typeof post> => run(sid, { task: 'Lies das', client_key: key, files: [{ name: 'rechnung.pdf', type: 'application/pdf', data: pdf }] });
      mockProcess.mockResolvedValue(endTurn('gelesen'));

      as(OWNER_PRINCIPAL);
      let open: () => void = () => undefined;
      extract.gate = new Promise<void>((r) => { open = r; });
      const owner = send(randomUUID());
      await until(() => extract.calls === 1, 'the owner\'s request is inside the document reader');
      try {
        as(HELPER);
        await post(`/api/sessions/${sid}/abort`, {});
        expect(internals().turnReservations.get(sid)).toMatchObject({ stopped: false });
      } finally {
        open();
      }
      as(OWNER_PRINCIPAL);
      expect((await owner).status).toBe(200);
      expect(mockProcess).toHaveBeenCalledTimes(1);

      as(HELPER);
      // A mandate's message is read once for a typed key before its reservation; the read held
      // here is the second, after the reservation.
      extract.gate = new Promise<void>((r) => { open = r; });
      extract.from = 3;
      const helper = send(randomUUID());
      await until(() => extract.calls === 3, 'the mandate\'s request is inside the document reader, past its reservation');
      expect(internals().turnReservations.has(sid)).toBe(true);
      try {
        as(OWNER_PRINCIPAL);
        expect((await post(`/api/sessions/${sid}/abort`, {})).status).toBe(200);
      } finally {
        open();
      }
      as(HELPER);
      const answer = await helper;
      expect(answer.status).toBe(409);
      expect(answer.json()['code']).toBe('turn_stopped');
      expect(mockProcess).toHaveBeenCalledTimes(1);
    }, 60_000);

    it('the same key from another sender while the owner\'s turn runs: busy, never turn_in_progress', async () => {
      const sid = await helperSession();
      const key = randomUUID();
      as(OWNER_PRINCIPAL);
      const answer = heldAnswer('for the owner');
      const owner = run(sid, { task: 'Owner fragt', client_key: key });
      await until(() => mockProcess.mock.calls.length === 1, 'the owner\'s run reached the model');
      try {
        as(HELPER);
        const helper = await run(sid, { task: 'Helfer fragt', client_key: key });
        expect(helper.status).toBe(409);
        expect(helper.json()).toEqual({ error: 'A run is already in progress for this session' });
      } finally {
        answer.open();
      }
      expect((await owner).status).toBe(200);
    }, 60_000);
  });

  it('without a run history a repeat of a finished turn is never turn_already_ran: it runs again', async () => {
    const sid = await newSession();
    const key = randomUUID();
    const ref = (api as unknown as { engine: Record<string, unknown> }).engine;
    const orig = ref['getRunHistory'];
    ref['getRunHistory'] = (): null => null;
    try {
      mockProcess.mockResolvedValue(endTurn('answer'));
      expect((await run(sid, { task: 'Frage', client_key: key })).status).toBe(200);
      const again = await run(sid, { task: 'Frage', client_key: key });
      expect(again.status, again.text).toBe(200);
      expect(mockProcess).toHaveBeenCalledTimes(2);
    } finally {
      ref['getRunHistory'] = orig;
    }
  }, 60_000);
  it('a stale slot and a finished turn of the same key: turn_already_ran, and the stale run is not taken over', async () => {
    const sid = await newSession();
    const key = randomUUID();
    mockProcess.mockResolvedValueOnce(endTurn('answer'));
    expect((await run(sid, { task: 'Frage', client_key: key })).status).toBe(200);
    let takeovers = 0;
    internals().runningSessions.set(sid, {
      streamAlive: false, lastEventAt: 0, runId: 'old-run',
      takeover: () => { takeovers++; setTimeout(() => internals().runningSessions.delete(sid), 20); },
    });
    try {
      const again = await run(sid, { task: 'Frage', client_key: key });
      expect(again.status).toBe(409);
      expect(again.json()['code']).toBe('turn_already_ran');
      expect(takeovers).toBe(0);
      expect(mockProcess).toHaveBeenCalledTimes(1);
    } finally {
      internals().runningSessions.delete(sid);
    }
  }, 60_000);

  it('a keyed request that ends early after taking the reservation frees it: the same key then runs', async () => {
    const sid = await newSession();
    const key = randomUUID();
    const empty = await run(sid, { task: '', client_key: key });
    expect(empty.status).toBe(400);
    expect(internals().turnReservations.has(sid)).toBe(false);
    mockProcess.mockResolvedValueOnce(endTurn('answer'));
    const res = await run(sid, { task: 'Jetzt mit Text', client_key: key });
    expect(res.status, res.text).toBe(200);
    expect(internals().turnReservations.size).toBe(0);
  }, 60_000);

  it('a client that drops its connection while its upload is read leaves the thread held, and its message is not started: the repeat then runs it once', async () => {
    const sid = await newSession();
    const key = randomUUID();
    let openExtract: () => void = () => undefined;
    extract.gate = new Promise<void>((r) => { openExtract = r; });
    const pdf = Buffer.from('%PDF-1.4 test').toString('base64');
    const body = { task: 'Lies das', client_key: key, files: [{ name: 'rechnung.pdf', type: 'application/pdf', data: pdf }] };
    mockProcess.mockResolvedValue(endTurn('gelesen'));
    const controller = new AbortController();
    const dropped = fetch(`${baseUrl}/api/sessions/${sid}/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    }).catch((err: unknown) => err);
    await until(() => extract.calls === 1, 'the first request is inside the document reader');
    controller.abort();
    expect(await dropped).toBeInstanceOf(Error);
    try {
      const again = await run(sid, body);
      expect(again.status).toBe(409);
      expect(again.json()['code']).toBe('turn_in_progress');
      expect(again.json()['retryAfterMs']).toBe(CHAT_TURN_RESERVED_RETRY_MS);
    } finally {
      openExtract();
    }
    await until(() => !internals().turnReservations.has(sid), 'the dropped request ended and freed the thread');
    expect(mockProcess, 'the dropped request started no run').not.toHaveBeenCalled();
    expect(runsOf(sid)).toEqual([]);
    expect(internals().runningSessions.has(sid)).toBe(false);
    const repeat = await run(sid, body);
    expect(repeat.status, repeat.text).toBe(200);
    expect(mockProcess).toHaveBeenCalledTimes(1);
    expect(runsOf(sid)).toHaveLength(1);
  }, 60_000);

  describe('a stop while a keyed message is still being prepared', () => {
    const pdf = Buffer.from('%PDF-1.4 test').toString('base64');
    const abort = (sid: string, body: Record<string, unknown> = {}): ReturnType<typeof post> => post(`/api/sessions/${sid}/abort`, body);

    /** Sends a keyed message whose upload read waits; resolves once the request is inside it. */
    async function heldInPreparation(sid: string, key: string): Promise<{ answer: ReturnType<typeof post>; open: () => void }> {
      let open: () => void = () => undefined;
      extract.gate = new Promise<void>((r) => { open = r; });
      const answer = run(sid, { task: 'Lies das', client_key: key, files: [{ name: 'rechnung.pdf', type: 'application/pdf', data: pdf }] });
      await until(() => extract.calls === 1, 'the request is inside the document reader');
      return { answer, open };
    }

    it('reaches the message: it is not started, its request gets 409 turn_stopped, and the thread is free again', async () => {
      const sid = await newSession();
      const key = randomUUID();
      mockProcess.mockResolvedValue(endTurn('gelesen'));
      const held = await heldInPreparation(sid, key);
      try {
        const stop = await abort(sid);
        expect(stop.status, stop.text).toBe(200);
      } finally {
        held.open();
      }
      const answer = await held.answer;
      expect(answer.status).toBe(409);
      expect(answer.json()['code']).toBe('turn_stopped');
      expect(answer.json()).not.toHaveProperty('runId');
      expect(mockProcess).not.toHaveBeenCalled();
      expect(runsOf(sid)).toEqual([]);
      expect(internals().turnReservations.has(sid)).toBe(false);
      expect(internals().runningSessions.has(sid)).toBe(false);
    }, 60_000);

    it('with the message\'s key reaches it; with another key it does not, and the message runs', async () => {
      const sid = await newSession();
      const key = randomUUID();
      mockProcess.mockResolvedValue(endTurn('gelesen'));
      const held = await heldInPreparation(sid, key);
      try {
        expect((await abort(sid, { client_key: randomUUID() })).status).toBe(200);
      } finally {
        held.open();
      }
      expect((await held.answer).status).toBe(200);
      expect(mockProcess).toHaveBeenCalledTimes(1);

      const sid2 = await newSession();
      extract.calls = 0;
      const held2 = await heldInPreparation(sid2, key);
      try {
        expect((await abort(sid2, { client_key: key })).status).toBe(200);
      } finally {
        held2.open();
      }
      const answer2 = await held2.answer;
      expect(answer2.status).toBe(409);
      expect(answer2.json()['code']).toBe('turn_stopped');
      expect(mockProcess).toHaveBeenCalledTimes(1);
      expect(runsOf(sid2)).toEqual([]);
    }, 60_000);

    it('a stop with a key out of form is refused with 400 and reaches nothing', async () => {
      const sid = await newSession();
      mockProcess.mockResolvedValue(endTurn('gelesen'));
      const held = await heldInPreparation(sid, randomUUID());
      try {
        const stop = await abort(sid, { client_key: 'short' });
        expect(stop.status).toBe(400);
      } finally {
        held.open();
      }
      expect((await held.answer).status).toBe(200);
      expect(mockProcess).toHaveBeenCalledTimes(1);
    }, 60_000);

    it('a message without a key whose client leaves while it is prepared still runs, headless as before', async () => {
      const sid = await newSession();
      let open: () => void = () => undefined;
      extract.gate = new Promise<void>((r) => { open = r; });
      mockProcess.mockResolvedValue(endTurn('gelesen'));
      const controller = new AbortController();
      const dropped = fetch(`${baseUrl}/api/sessions/${sid}/run`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ task: 'Lies das', files: [{ name: 'rechnung.pdf', type: 'application/pdf', data: pdf }] }),
        signal: controller.signal,
      }).catch((err: unknown) => err);
      await until(() => extract.calls === 1, 'the request is inside the document reader');
      controller.abort();
      expect(await dropped).toBeInstanceOf(Error);
      // Time for the server to see the connection close before the request goes on: a run
      // started anyway then shows that a message without a key is not refused for leaving.
      await new Promise((r) => setTimeout(r, 200));
      open();
      await until(() => runsOf(sid).some((r) => r.status !== 'running'), 'the headless run ended');
      expect(mockProcess).toHaveBeenCalledTimes(1);
      expect(runsOf(sid)).toEqual([{ status: 'completed', client_key: null, client_author: null }]);
    }, 60_000);

    it('a stop before the start of a message without a key does not reach it: the message still runs', async () => {
      const sid = await newSession();
      let open: () => void = () => undefined;
      extract.gate = new Promise<void>((r) => { open = r; });
      mockProcess.mockResolvedValue(endTurn('gelesen'));
      const answer = run(sid, { task: 'Lies das', files: [{ name: 'rechnung.pdf', type: 'application/pdf', data: pdf }] });
      await until(() => extract.calls === 1, 'the request is inside the document reader');
      try {
        expect((await abort(sid)).status).toBe(200);
      } finally {
        open();
      }
      expect((await answer).status).toBe(200);
      expect(mockProcess).toHaveBeenCalledTimes(1);
    }, 60_000);
  });

  it('a keyed message whose run history cannot be read gets 503 turn_unknown with retryAfterMs, and nothing runs', async () => {
    const sid = await newSession();
    vi.spyOn(engine().getRunHistory()!, 'getLatestRunByClientKey').mockImplementation(() => { throw new Error('busy'); });
    const res = await run(sid, { task: 'Frage', client_key: randomUUID() });
    expect(res.status).toBe(503);
    expect(res.json()['code']).toBe('turn_unknown');
    expect(typeof res.json()['retryAfterMs']).toBe('number');
    expect(mockProcess).not.toHaveBeenCalled();
    expect(runsOf(sid)).toEqual([]);
    expect(internals().turnReservations.has(sid)).toBe(false);
  }, 60_000);

  it('a message without a key never reads the run history by key: a lookup that throws does not stop it', async () => {
    const sid = await newSession();
    const lookup = vi.spyOn(engine().getRunHistory()!, 'getLatestRunByClientKey').mockImplementation(() => { throw new Error('busy'); });
    mockProcess.mockResolvedValueOnce(endTurn('answer'));
    const res = await run(sid, { task: 'Ohne Schlüssel' });
    expect(res.status, res.text).toBe(200);
    expect(lookup).not.toHaveBeenCalled();
    expect(mockProcess).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('the run history and the debug export hand out no client_author', async () => {
    const sid = await newSession();
    mockProcess.mockResolvedValueOnce(endTurn('answer'));
    expect((await run(sid, { task: 'Frage', client_key: randomUUID() })).status).toBe(200);
    const id = (engine().getRunHistory()!.getDb().prepare('SELECT id FROM runs WHERE session_id = ?').get(sid) as { id: string }).id;
    const stored = digest('owner');
    const get = async (path: string): Promise<string> => {
      const res = await fetch(`${baseUrl}${path}`, { headers: { Authorization: `Bearer ${SECRET}` } });
      expect(res.status, path).toBe(200);
      return res.text();
    };
    for (const path of [`/api/history/runs/${id}`, `/api/history/runs?sessionId=${sid}`, '/api/history/runs', `/api/threads/${sid}/debug-export`]) {
      const text = await get(path);
      expect(text, `control: ${path} names the run`).toContain(id);
      expect(text, path).not.toContain('client_author');
      expect(text, path).not.toContain(stored);
    }
  }, 60_000);
});

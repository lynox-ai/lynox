/**
 * What a chat message sent with its key gets (`decideChatTurnKey`), row by row, and the refusal
 * bodies the route sends for it, captured from the real serializer against the golden fixtures.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import {
  buildClientErrorBody,
  chatTurnConflict,
  decideChatTurnKey,
  CHAT_TURN_RESERVED_RETRY_MS,
  CHAT_TURN_UNKNOWN_RETRY_MS,
  type ChatTurnKeyState,
} from './http-api.js';
import { isChatRunConflictCode } from '../contract/http.js';

const KEY = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const ME = 'author-digest-me';
const SOMEONE = 'author-digest-someone';

const state = (over: Partial<ChatTurnKeyState>): ChatTurnKeyState => ({
  clientKey: KEY, author: ME, reservation: null, slot: null, latestRun: null, ...over,
});
const live = (clientKey: string | undefined, author: string | undefined = ME) => ({ stale: false, clientKey, author, runId: 'run-1' });
const stale = (clientKey: string | undefined, author: string | undefined = ME) => ({ stale: true, clientKey, author, runId: 'run-1' });

describe('decideChatTurnKey', () => {
  it('the same key from the same sender reserved, no slot yet: reserved', () => {
    expect(decideChatTurnKey(state({ reservation: { clientKey: KEY, author: ME } }))).toEqual({ kind: 'reserved' });
  });

  it('another key reserved: busy', () => {
    expect(decideChatTurnKey(state({ reservation: { clientKey: OTHER, author: ME } }))).toEqual({ kind: 'busy' });
  });

  it('the same key reserved by another sender: busy, never reserved', () => {
    expect(decideChatTurnKey(state({ reservation: { clientKey: KEY, author: SOMEONE } }))).toEqual({ kind: 'busy' });
  });

  it('a reservation answers before any slot and before the run history', () => {
    expect(decideChatTurnKey(state({ reservation: { clientKey: KEY, author: ME }, slot: stale(KEY) }))).toEqual({ kind: 'reserved' });
    expect(decideChatTurnKey(state({ reservation: { clientKey: OTHER, author: ME }, slot: stale(KEY) }))).toEqual({ kind: 'busy' });
    expect(decideChatTurnKey(state({ reservation: { clientKey: KEY, author: ME }, latestRun: 'completed' }))).toEqual({ kind: 'reserved' });
  });

  it('a live slot of the same key from the same sender: in progress, with the slot\'s stream id', () => {
    expect(decideChatTurnKey(state({ slot: live(KEY) }))).toEqual({ kind: 'in-progress', runId: 'run-1' });
  });

  it('a live slot of the same key from another sender: busy, never in progress', () => {
    expect(decideChatTurnKey(state({ slot: live(KEY, SOMEONE) }))).toEqual({ kind: 'busy' });
  });

  it('a live slot of another key, or of none: busy', () => {
    expect(decideChatTurnKey(state({ slot: live(OTHER) }))).toEqual({ kind: 'busy' });
    expect(decideChatTurnKey(state({ slot: live(undefined, undefined) }))).toEqual({ kind: 'busy' });
  });

  it('a live slot of the same key without a stream id: busy, never an in-progress without an id', () => {
    expect(decideChatTurnKey(state({ slot: { stale: false, clientKey: KEY, author: ME, runId: undefined } }))).toEqual({ kind: 'busy' });
  });

  it('a live slot answers before the run history', () => {
    expect(decideChatTurnKey(state({ slot: live(OTHER), latestRun: 'completed' }))).toEqual({ kind: 'busy' });
  });

  it('a stale slot is taken over whatever key and sender it carries, when the message has not run to its end', () => {
    for (const slot of [stale(KEY), stale(OTHER), stale(undefined, undefined), stale(KEY, SOMEONE)]) {
      for (const latestRun of [null, 'failed', 'aborted', 'running', 'no-history']) {
        expect(decideChatTurnKey(state({ slot, latestRun })), `${String(latestRun)}`).toEqual({ kind: 'take-over' });
      }
    }
  });

  it('a stale slot and a completed run of the message: already ran, no takeover', () => {
    expect(decideChatTurnKey(state({ slot: stale(KEY), latestRun: 'completed' }))).toEqual({ kind: 'already-ran' });
    expect(decideChatTurnKey(state({ slot: stale(OTHER), latestRun: 'completed' }))).toEqual({ kind: 'already-ran' });
  });

  it('no slot and a completed run of the key: already ran', () => {
    expect(decideChatTurnKey(state({ latestRun: 'completed' }))).toEqual({ kind: 'already-ran' });
  });

  it('no slot and a failed, aborted or slotless running run of the key: runs', () => {
    for (const latestRun of ['failed', 'aborted', 'running']) {
      expect(decideChatTurnKey(state({ latestRun })), latestRun).toEqual({ kind: 'run' });
    }
  });

  it('no slot and no run of the key: runs', () => {
    expect(decideChatTurnKey(state({ latestRun: null }))).toEqual({ kind: 'run' });
  });

  it('without a run history a key never reads as already run, and a running turn stays protected', () => {
    expect(decideChatTurnKey(state({ latestRun: 'no-history' }))).toEqual({ kind: 'run' });
    expect(decideChatTurnKey(state({ latestRun: 'no-history', reservation: { clientKey: KEY, author: ME } }))).toEqual({ kind: 'reserved' });
    expect(decideChatTurnKey(state({ latestRun: 'no-history', slot: live(KEY) }))).toEqual({ kind: 'in-progress', runId: 'run-1' });
  });
});

describe('chatTurnConflict', () => {
  it('answers a busy thread with today\'s sentence, status 409 and no code', () => {
    const busy = chatTurnConflict({ kind: 'busy' });
    expect(busy.status).toBe(409);
    expect(busy.code).toBeUndefined();
    expect(busy.extra).toBeUndefined();
    expect(buildClientErrorBody(busy.message, busy.code, busy.extra)).toEqual({ error: 'A run is already in progress for this session' });
  });

  it('answers every other refusal with a contract code, and an unreadable history with 503', () => {
    for (const verdict of [{ kind: 'reserved' as const }, { kind: 'in-progress' as const, runId: 'run-1' }, { kind: 'already-ran' as const }]) {
      const c = chatTurnConflict(verdict);
      expect(isChatRunConflictCode(c.code), verdict.kind).toBe(true);
      expect(c.status, verdict.kind).toBe(409);
    }
    const unknown = chatTurnConflict({ kind: 'unknown' });
    expect(unknown.status).toBe(503);
    expect(unknown.code).toBe('turn_unknown');
  });
});

/**
 * Generator tests of the golden fixtures (`src/contract/fixtures/README.md`): the body the route
 * sends, built by the same two functions it uses (`chatTurnConflict`, then `buildClientErrorBody`
 * inside `errorResponse`). The sentence is copy and not contract, so a stand-in goes through
 * the serializer; the fixture pins the keys, the codes and the values beside them.
 */
describe('chat run conflict contract fixtures', () => {
  const fixturesDir = resolve(dirname(fileURLToPath(import.meta.url)), '../contract/fixtures');
  const load = (name: string): unknown => JSON.parse(readFileSync(resolve(fixturesDir, name), 'utf8'));
  const body = (verdict: Parameters<typeof chatTurnConflict>[0]): Record<string, unknown> => {
    const c = chatTurnConflict(verdict);
    return buildClientErrorBody('TEST-ERROR', c.code, c.extra);
  };

  it('the real serializer produces exactly the turn-in-progress fixture (generator test)', () => {
    expect(body({ kind: 'in-progress', runId: 'TEST-RUN-0001' })).toEqual(load('chat-run-conflict.turn-in-progress.json'));
  });

  it('the real serializer produces exactly the reserved turn-in-progress fixture (generator test)', () => {
    const produced = body({ kind: 'reserved' });
    expect(produced).toEqual(load('chat-run-conflict.turn-in-progress.reserved.json'));
    expect(produced['retryAfterMs']).toBe(CHAT_TURN_RESERVED_RETRY_MS);
    expect(produced).not.toHaveProperty('runId');
  });

  it('the real serializer produces exactly the turn-already-ran fixture (generator test)', () => {
    const produced = body({ kind: 'already-ran' });
    expect(produced).toEqual(load('chat-run-conflict.turn-already-ran.json'));
    expect(produced).not.toHaveProperty('runId');
  });

  it('the real serializer produces exactly the turn-unknown fixture (generator test)', () => {
    const produced = body({ kind: 'unknown' });
    expect(produced).toEqual(load('chat-run-conflict.turn-unknown.json'));
    expect(produced['retryAfterMs']).toBe(CHAT_TURN_UNKNOWN_RETRY_MS);
  });

  it('the real serializer produces exactly the turn-stopped fixture (generator test)', () => {
    const produced = body({ kind: 'stopped' });
    expect(produced).toEqual(load('chat-run-conflict.turn-stopped.json'));
    expect(produced).not.toHaveProperty('runId');
    expect(produced).not.toHaveProperty('retryAfterMs');
  });
});

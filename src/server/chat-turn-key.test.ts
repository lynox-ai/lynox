/**
 * What a chat message sent with its key gets (`decideChatTurnKey`), row by row, and the 409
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
  type ChatTurnKeyState,
} from './http-api.js';
import { isChatRunConflictCode } from '../contract/http.js';

const KEY = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';

const state = (over: Partial<ChatTurnKeyState>): ChatTurnKeyState => ({
  clientKey: KEY, reservation: null, slot: null, latestRun: null, ...over,
});

describe('decideChatTurnKey', () => {
  it('the same key reserved, no slot yet: reserved', () => {
    expect(decideChatTurnKey(state({ reservation: { clientKey: KEY } }))).toEqual({ kind: 'reserved' });
  });

  it('another key reserved: busy', () => {
    expect(decideChatTurnKey(state({ reservation: { clientKey: OTHER } }))).toEqual({ kind: 'busy' });
  });

  it('a reservation answers before any slot, a stale one included', () => {
    const stale = { stale: true, clientKey: KEY, runId: 'run-1' };
    expect(decideChatTurnKey(state({ reservation: { clientKey: KEY }, slot: stale }))).toEqual({ kind: 'reserved' });
    expect(decideChatTurnKey(state({ reservation: { clientKey: OTHER }, slot: stale }))).toEqual({ kind: 'busy' });
    // And before a completed run of the same key.
    expect(decideChatTurnKey(state({ reservation: { clientKey: KEY }, latestRun: 'completed' }))).toEqual({ kind: 'reserved' });
  });

  it('a live slot of the same key: in progress, with the slot\'s stream id', () => {
    expect(decideChatTurnKey(state({ slot: { stale: false, clientKey: KEY, runId: 'run-1' } }))).toEqual({ kind: 'in-progress', runId: 'run-1' });
  });

  it('a live slot of another key, or of none: busy', () => {
    expect(decideChatTurnKey(state({ slot: { stale: false, clientKey: OTHER, runId: 'run-1' } }))).toEqual({ kind: 'busy' });
    expect(decideChatTurnKey(state({ slot: { stale: false, clientKey: undefined, runId: 'run-1' } }))).toEqual({ kind: 'busy' });
  });

  it('a live slot of the same key without a stream id: busy, never an in-progress without an id', () => {
    expect(decideChatTurnKey(state({ slot: { stale: false, clientKey: KEY, runId: undefined } }))).toEqual({ kind: 'busy' });
  });

  it('a stale slot is taken over whatever key it carries', () => {
    for (const clientKey of [KEY, OTHER, undefined]) {
      expect(decideChatTurnKey(state({ slot: { stale: true, clientKey, runId: 'run-1' } }))).toEqual({ kind: 'take-over' });
    }
  });

  it('a slot answers before the run history: a completed row does not refuse a stale takeover', () => {
    expect(decideChatTurnKey(state({ slot: { stale: true, clientKey: KEY, runId: 'run-1' }, latestRun: 'completed' }))).toEqual({ kind: 'take-over' });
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
    expect(decideChatTurnKey(state({ latestRun: 'no-history', reservation: { clientKey: KEY } }))).toEqual({ kind: 'reserved' });
    expect(decideChatTurnKey(state({ latestRun: 'no-history', slot: { stale: false, clientKey: KEY, runId: 'run-1' } }))).toEqual({ kind: 'in-progress', runId: 'run-1' });
  });
});

describe('chatTurnConflict', () => {
  it('answers a busy thread with today\'s sentence and no code', () => {
    const busy = chatTurnConflict({ kind: 'busy' });
    expect(busy.code).toBeUndefined();
    expect(busy.extra).toBeUndefined();
    expect(buildClientErrorBody(busy.message, busy.code, busy.extra)).toEqual({ error: 'A run is already in progress for this session' });
  });

  it('answers every other refusal with a contract code', () => {
    for (const verdict of [{ kind: 'reserved' as const }, { kind: 'in-progress' as const, runId: 'run-1' }, { kind: 'already-ran' as const }]) {
      expect(isChatRunConflictCode(chatTurnConflict(verdict).code), verdict.kind).toBe(true);
    }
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
});

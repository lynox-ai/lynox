/**
 * The chat run's message key and its 409 codes (`src/contract/http.ts`, engine ↔ web-ui).
 *
 * Pinned as exact values because both sides read them from the vendored file: the browser
 * makes the key and branches on the codes, the engine checks the key's form and sends the
 * codes. A code or a form that changes on one side only turns a repeated message into a
 * second paid run, or every message into a 400.
 */
import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  CHAT_RUN_CONFLICT_CODES,
  isChatRunClientKey,
  isChatRunConflictCode,
} from '../src/contract/http.js';
import { MIGRATED } from '../src/contract/migrated.js';

describe('the chat run key form (isChatRunClientKey)', () => {
  it('accepts a UUID, 32 hex characters, and a key with an underscore', () => {
    expect(isChatRunClientKey(randomUUID())).toBe(true);
    expect(isChatRunClientKey('0123456789abcdef0123456789abcdef')).toBe(true);
    expect(isChatRunClientKey('q_0123456789abcdef')).toBe(true);
  });

  it('accepts the bounds of its length: 16 and 64 characters', () => {
    expect(isChatRunClientKey('a'.repeat(16))).toBe(true);
    expect(isChatRunClientKey('a'.repeat(64))).toBe(true);
  });

  it('refuses a key too short or too long, with another character, or not a string', () => {
    for (const bad of [
      'a'.repeat(15),
      'a'.repeat(65),
      '',
      'abcdefghijklmnop ',
      'abcdefghijklmnop/',
      'abcdefghijklmnop.q',
      'abcdefghijklmnop\n',
      'äbcdefghijklmnopq',
      undefined,
      null,
      12345678901234567,
      { key: 'abcdefghijklmnopq' },
    ]) {
      expect(isChatRunClientKey(bad), JSON.stringify(bad) ?? String(bad)).toBe(false);
    }
  });
});

describe('the chat run 409 codes', () => {
  it('are exactly the six codes the run route refuses a message with', () => {
    expect([...CHAT_RUN_CONFLICT_CODES]).toEqual(['review_pending', 'review_pending_owner', 'turn_in_progress', 'turn_already_ran', 'turn_unknown', 'turn_stopped']);
  });

  it('isChatRunConflictCode accepts every member and nothing else', () => {
    for (const code of CHAT_RUN_CONFLICT_CODES) expect(isChatRunConflictCode(code)).toBe(true);
    for (const other of ['turn_in_progress ', 'TURN_ALREADY_RAN', 'review', 'mandate_key_input', '', undefined, null, 409]) {
      expect(isChatRunConflictCode(other)).toBe(false);
    }
  });
});

describe('the chat run symbols are registered as migrated', () => {
  // The orphan-twin sweep (`contract-drift.test.ts`) hunts only what `MIGRATED` names.
  it('names all six symbols, owned by http.ts', () => {
    const rows = MIGRATED.filter((m) => m.contractFile === 'http.ts').map((m) => m.name);
    for (const name of ['ChatRunIdempotency', 'isChatRunClientKey', 'CHAT_RUN_CONFLICT_CODES', 'ChatRunConflictCode', 'isChatRunConflictCode', 'ChatRunConflictBody']) {
      expect(rows, name).toContain(name);
    }
  });
});

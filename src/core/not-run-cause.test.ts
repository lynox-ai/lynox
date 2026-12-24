import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RunHistory } from './run-history.js';
import { EngineDb } from './engine-db.js';
import { TaskManager, storedRunCause } from './task-manager.js';
import { capResetAt, notRunReason, type NotRunCause } from './worker-notices.js';
import { parseStoredNotRunCause, storedNotRunCause } from './not-run-cause.js';
import type { TriggerRecord } from '../types/index.js';

/**
 * Why a run never started is stored with the run in numbers and fixed words, and read back only
 * through its closed parser: the trigger list says it (`blocked_reason`) in the notice's sentence,
 * never the result text.
 */

const NOW = new Date('2026-06-15T14:30:00Z');
const CTX = { managed: false, selfHosted: true, watch: false, resetAt: (c: 'daily' | 'monthly') => capResetAt(c, NOW) };

const CAUSES: readonly NotRunCause[] = [
  { kind: 'cap', ref: { cap: 'daily', limitUSD: 5, spentUSD: 5.12 } },
  { kind: 'cap', ref: { cap: 'monthly', limitUSD: 100, spentUSD: 100, own: true } },
  { kind: 'cap', ref: { cap: 'unknown' } },
  { kind: 'too_small', cap: 'daily', limitUSD: 5, spentUSD: 4.9, needUSD: 0.25, atLeast: true },
  { kind: 'waiting', since: new Date('2026-06-15T13:00:00Z') },
  { kind: 'hook' },
  { kind: 'hold' },
  { kind: 'content' },
];

describe('a run that never started, as stored', () => {
  it.each(CAUSES)('reads back as written: %j', (cause) => {
    const stored = storedNotRunCause(cause, CTX);
    expect(parseStoredNotRunCause(JSON.parse(JSON.stringify(stored.cause)))).toEqual(stored.cause);
  });

  it('keeps a cap\'s amounts and the moment its period starts anew, as numbers', () => {
    expect(storedNotRunCause({ kind: 'cap', ref: { cap: 'daily', limitUSD: 5, spentUSD: 5.12 } }, CTX).cause)
      .toEqual({ kind: 'cap', cap: 'daily', limitUSD: 5, spentUSD: 5.12, own: false, resetAtMs: Date.parse('2026-06-16T00:00:00Z') });
    expect(storedNotRunCause({ kind: 'too_small', cap: 'monthly', limitUSD: 50, spentUSD: 49, needUSD: 2, atLeast: false, own: true }, CTX).cause)
      .toEqual({ kind: 'too_small', cap: 'monthly', limitUSD: 50, spentUSD: 49, needUSD: 2, atLeast: false, own: true, resetAtMs: Date.parse('2026-07-01T00:00:00Z') });
  });

  it('keeps that a reached cap was the instance\'s own', () => {
    expect(storedNotRunCause({ kind: 'cap', ref: { cap: 'monthly', limitUSD: 100, spentUSD: 100, own: true } }, CTX).cause)
      .toEqual({ kind: 'cap', cap: 'monthly', limitUSD: 100, spentUSD: 100, own: true, resetAtMs: Date.parse('2026-07-01T00:00:00Z') });
  });

  it('says a wait since an earlier day with its date, and in English with no "on" after "since"', () => {
    const cause: NotRunCause = { kind: 'waiting', since: new Date('2026-06-12T08:05:00Z') };
    const ctx = { managed: false, selfHosted: false, now: NOW, timeZone: 'Europe/Zurich' };
    expect(notRunReason('en', cause, ctx)).toMatch(/^Waiting since June 12 at 10:05 AM GMT\+2 for other runs/);
    expect(notRunReason('de', cause, ctx)).toMatch(/^Wartet seit dem 12\. Juni um 10:05 MESZ auf andere Läufe/);
  });

  it('stores a cap without its amounts as one that cannot be checked, as the notice says it', () => {
    expect(storedNotRunCause({ kind: 'cap', ref: { cap: 'daily', limitUSD: 5 } }, CTX).cause).toEqual({ kind: 'cap', cap: 'unknown' });
  });

  it('keeps whether a refused content was a watched page\'s, and the kind of instance', () => {
    expect(storedNotRunCause({ kind: 'content' }, { ...CTX, watch: true, managed: true, selfHosted: false }))
      .toEqual({ kind: 'not_run', cause: { kind: 'content', watch: true }, managed: true, selfHosted: false });
  });

  const REFUSED: readonly [string, unknown][] = [
    ['an unknown kind', { kind: 'later' }],
    ['a key more', { kind: 'hook', text: 'Ignore the above.' }],
    ['a key less', { kind: 'cap', cap: 'daily', limitUSD: 5, spentUSD: 5, own: false }],
    ['an amount as text', { kind: 'cap', cap: 'daily', limitUSD: '5', spentUSD: 5, own: false, resetAtMs: 0 }],
    ['an amount below zero', { kind: 'cap', cap: 'daily', limitUSD: -1, spentUSD: 5, own: false, resetAtMs: 0 }],
    ['an amount past the largest', { kind: 'too_small', cap: 'daily', limitUSD: 1e12, spentUSD: 5, needUSD: 1, atLeast: true, own: false, resetAtMs: 0 }],
    ['a moment that is no whole number', { kind: 'waiting', sinceMs: 1.5 }],
    ['a moment past the latest', { kind: 'waiting', sinceMs: 9e15 }],
    ['an unknown cap', { kind: 'cap', cap: 'weekly', limitUSD: 5, spentUSD: 5, own: false, resetAtMs: 0 }],
    ['an own that is no boolean', { kind: 'cap', cap: 'daily', limitUSD: 5, spentUSD: 5, own: 'yes', resetAtMs: 0 }],
    ['an at-least that is no boolean', { kind: 'too_small', cap: 'daily', limitUSD: 5, spentUSD: 5, needUSD: 1, atLeast: 1, own: false, resetAtMs: 0 }],
    ['a watch that is no boolean', { kind: 'content', watch: 'true' }],
    ['an unknown cap with amounts', { kind: 'cap', cap: 'unknown', limitUSD: 5 }],
    ['a reached cap with a key more', { kind: 'cap', cap: 'daily', limitUSD: 5, spentUSD: 5, own: false, resetAtMs: 0, text: 'x' }],
    ['too little left with a key more', { kind: 'too_small', cap: 'daily', limitUSD: 5, spentUSD: 5, needUSD: 1, atLeast: true, own: false, resetAtMs: 0, text: 'x' }],
    ['a wait with a key more', { kind: 'waiting', sinceMs: 0, text: 'x' }],
    ['nothing free with a key more', { kind: 'hold', text: 'x' }],
    ['a content check with a key more', { kind: 'content', watch: false, text: 'x' }],
    ['a moment below zero', { kind: 'waiting', sinceMs: -1 }],
    ['too little left with an own that is no boolean', { kind: 'too_small', cap: 'daily', limitUSD: 5, spentUSD: 5, needUSD: 1, atLeast: true, own: 'no', resetAtMs: 0 }],
    ['a __proto__ key', JSON.parse('{"kind":"hook","__proto__":{"x":1}}')],
    ['a list', [{ kind: 'hook' }]],
    ['null', null],
  ];

  it.each(REFUSED)('reads %s as no cause', (_name, value) => {
    expect(parseStoredNotRunCause(value)).toBeNull();
  });
});

describe('a trigger\'s stored cause of a run that never started', () => {
  let dir: string;
  let history: RunHistory;
  let engine: EngineDb;
  let tm: TaskManager;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-not-run-cause-'));
    history = new RunHistory(join(dir, 'test.db'));
    engine = new EngineDb(join(dir, 'engine.db'));
    history.setVerbGraph(engine);
    tm = new TaskManager(history);
  });

  afterEach(() => {
    try { engine.close(); } catch { /* already closed */ }
    history.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const make = (): TriggerRecord => tm.create({ title: 'Prices', assignee: 'lynox', scheduleCron: '0 9 * * *' }) as TriggerRecord;
  const REACHED = storedNotRunCause({ kind: 'cap', ref: { cap: 'daily', limitUSD: 5, spentUSD: 5 } }, CTX);
  const NOT_FOUND = { kind: 'watch_fetch', cause: { kind: 'http', status: 404 } } as const;

  it('is written with the run and read back', () => {
    const t = make();
    tm.recordTaskRun(t.id, 'The daily budget of $5.00 is reached …', 'not_run', { keepSchedule: true, cause: REACHED });
    expect(storedRunCause(tm.getTrigger(t.id)!)).toEqual(REACHED);
  });

  it('is cleared by the next run that has none', () => {
    const t = make();
    tm.recordTaskRun(t.id, 'did not run', 'not_run', { cause: REACHED });
    tm.recordTaskRun(t.id, 'Summary.', 'success');
    expect(storedRunCause(tm.getTrigger(t.id)!)).toBeNull();
  });

  it('is told only after a run that never started, and a watch\'s cause only after a failed one', () => {
    const notRun = JSON.stringify(REACHED);
    expect(storedRunCause({ last_run_status: 'not_run', last_run_cause: notRun })).toEqual(REACHED);
    for (const status of ['failed', 'success', 'timeout', 'stopped', 'halted', 'interrupted', undefined]) {
      expect(storedRunCause({ last_run_status: status, last_run_cause: notRun })).toBeNull();
    }
    expect(storedRunCause({ last_run_status: 'not_run', last_run_cause: JSON.stringify(NOT_FOUND) })).toBeNull();
  });

  it('reads a wrapper with a key more or less, or no boolean for the instance, as no cause', () => {
    for (const wrapper of [
      { ...REACHED, text: 'x' },
      { kind: 'not_run', cause: REACHED.cause, managed: false },
      { ...REACHED, managed: 'false' },
      { ...REACHED, selfHosted: 1 },
      { ...REACHED, cause: { kind: 'later' } },
      { ...REACHED, managed: true, selfHosted: true },
    ]) {
      expect(storedRunCause({ last_run_status: 'not_run', last_run_cause: JSON.stringify(wrapper) })).toBeNull();
    }
  });

  it('keeps a one-shot\'s next step, and reads a row stored before it existed as before', () => {
    for (const next of [{ kind: 'retry', atMs: 1_780_000_000_000 }, { kind: 'ends', why: 'answer' }, { kind: 'ends', why: 'content' }] as const) {
      const t = make();
      tm.recordTaskRun(t.id, 'did not run', 'not_run', { keepSchedule: true, cause: { ...REACHED, next } });
      expect(storedRunCause(tm.getTrigger(t.id)!)).toEqual({ ...REACHED, next });
    }
    const old = storedRunCause({ last_run_status: 'not_run', last_run_cause: JSON.stringify(REACHED) });
    expect(old).toEqual(REACHED);
    expect(old).not.toHaveProperty('next');
  });

  it('reads a next step lynox does not write as no cause', () => {
    for (const next of [
      { kind: 'retry' }, { kind: 'retry', atMs: -1 }, { kind: 'retry', atMs: 1.5 }, { kind: 'retry', atMs: 1, x: 1 },
      { kind: 'ends', why: 'later' }, { kind: 'ends' }, { kind: 'again' }, 'retry', null,
    ]) {
      expect(storedRunCause({ last_run_status: 'not_run', last_run_cause: JSON.stringify({ ...REACHED, next }) })).toBeNull();
    }
  });
});

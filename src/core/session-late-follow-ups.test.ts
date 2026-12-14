import { describe, it, expect, vi } from 'vitest';
import { Session } from './session.js';
import { currentRunGroup } from './run-group.js';
import type { FollowUpSuggestion } from '../types/index.js';

/**
 * The follow-up chips are fetched after the run (`Session.followUpsAfterRun`), while the run's
 * slot is already free. What this file pins is the one thing that makes that safe: the chip call
 * can never append to a history something else is changing. A new run, a reset, a load, a stop
 * and a compaction each cancel it first.
 *
 * The sessions are built with `Object.create`: the chip call reads `agent`, the two fields it
 * owns, and `_persistMessages`; a new run reads `_mayWriteHere` and goes to `_run`.
 */
type Chips = { suggestions: FollowUpSuggestion[] } | null;
const CHIPS: Chips = { suggestions: [{ label: 'Weiter', task: 'Mach weiter.' }] };

interface Fake {
  session: Session;
  agentCall: ReturnType<typeof vi.fn>;
  persist: ReturnType<typeof vi.fn>;
  innerRun: ReturnType<typeof vi.fn>;
  /** The signal the agent's chip call got, once it was made. */
  signal: () => AbortSignal | undefined;
}

/** A session whose agent's chip call answers with `answer` (a promise, so a test controls when). */
function fake(answer: (signal: AbortSignal | undefined) => Promise<Chips>): Fake {
  let seen: AbortSignal | undefined;
  const agentCall = vi.fn((signal?: AbortSignal) => { seen = signal; return answer(signal); });
  const persist = vi.fn();
  const innerRun = vi.fn(async () => 'next run');
  const s = Object.create(Session.prototype) as Record<string, unknown>;
  s['agent'] = { followUpsAfterRun: agentCall, loadMessages: vi.fn(), reset: vi.fn(), abort: vi.fn(), abortScope: { members: new Set() } };
  s['_lateFollowUps'] = null;
  s['_lastRunGroup'] = null;
  s['_persistMessages'] = persist;
  s['_mayWriteHere'] = () => true;
  s['_run'] = innerRun;
  return { session: s as unknown as Session, agentCall, persist, innerRun, signal: () => seen };
}

/** A chip call that ends only when its signal is aborted, and then with no chips. */
const untilAborted = (signal: AbortSignal | undefined): Promise<Chips> =>
  new Promise((resolve) => { signal?.addEventListener('abort', () => { resolve(null); }); });

describe('Session.followUpsAfterRun', () => {
  it('returns the chips and persists the pair the agent appended', async () => {
    const f = fake(async () => CHIPS);
    await expect(f.session.followUpsAfterRun()).resolves.toEqual(CHIPS);
    expect(f.persist).toHaveBeenCalledTimes(1);
  });

  it('persists nothing when there are no chips', async () => {
    const f = fake(async () => null);
    await expect(f.session.followUpsAfterRun()).resolves.toBeNull();
    expect(f.persist).not.toHaveBeenCalled();
  });

  it('turns a failure into no chips', async () => {
    const f = fake(async () => { throw new Error('boom'); });
    await expect(f.session.followUpsAfterRun()).resolves.toBeNull();
    expect(f.persist).not.toHaveBeenCalled();
  });

  it('passes the caller\'s signal through: a closed connection cancels the call', async () => {
    const f = fake(untilAborted);
    const caller = new AbortController();
    const out = f.session.followUpsAfterRun(caller.signal);
    await vi.waitFor(() => expect(f.signal()).toBeDefined());
    expect(f.signal()!.aborted).toBe(false);
    caller.abort();
    expect(f.signal()!.aborted).toBe(true);
    await expect(out).resolves.toBeNull();
  });

  it('runs one call at a time: a second one while the first is out makes no call', async () => {
    const f = fake(untilAborted);
    const first = f.session.followUpsAfterRun();
    await expect(f.session.followUpsAfterRun()).resolves.toBeNull();
    expect(f.agentCall).toHaveBeenCalledTimes(1);
    f.session.abort();
    await first;
  });

  it('reports in the group of the run the chips belong to', async () => {
    let group: string | undefined;
    const f = fake(async () => { group = currentRunGroup(); return CHIPS; });
    (f.session as unknown as { _lastRunGroup: string })._lastRunGroup = 'run-group-of-the-turn';
    await f.session.followUpsAfterRun();
    expect(group).toBe('run-group-of-the-turn');
  });
});

describe('what cancels a chip call that is still out', () => {
  it('a new run cancels it and starts only once it has cleared', async () => {
    let finish!: () => void;
    const f = fake((signal) => new Promise((resolve) => {
      // Cancelled, the call still takes a moment to come back; the run must wait for that.
      signal?.addEventListener('abort', () => { finish = () => { resolve(null); }; });
    }));
    const chips = f.session.followUpsAfterRun();
    await vi.waitFor(() => expect(f.signal()).toBeDefined());

    const next = f.session.run('next', { internal: true });
    expect(f.signal()!.aborted, 'the call is cancelled').toBe(true);
    await Promise.resolve();
    expect(f.innerRun, 'and the run waits until it has cleared').not.toHaveBeenCalled();

    finish();
    await expect(next).resolves.toBe('next run');
    expect(f.innerRun).toHaveBeenCalledTimes(1);
    await expect(chips).resolves.toBeNull();
    expect(f.persist).not.toHaveBeenCalled();
  });

  it('a run with no chip call out starts at once', async () => {
    const f = fake(async () => CHIPS);
    await expect(f.session.run('next', { internal: true })).resolves.toBe('next run');
    expect(f.agentCall).not.toHaveBeenCalled();
  });

  it.each([
    ['a stop', (s: Session) => { s.abort(); }],
    ['a reset', (s: Session) => { s.reset(); }],
    ['loading another history', (s: Session) => { s.loadMessages([]); }],
  ])('%s cancels it', async (_name, act) => {
    const f = fake(untilAborted);
    const out = f.session.followUpsAfterRun();
    await vi.waitFor(() => expect(f.signal()).toBeDefined());
    act(f.session);
    expect(f.signal()!.aborted).toBe(true);
    await expect(out).resolves.toBeNull();
  });
});
